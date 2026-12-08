// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import {
  ControlPlaneStore,
  hasRequiredRole,
  JobDispatcher,
  OrgRole,
  RepositoryRow,
  SessionClaims,
  signSessionToken,
  verifySessionToken,
} from "@quality/api/core";
import { encryptSecret, RepositorySettings } from "@quality/shared/edge";

const COOKIE_NAME = "quality_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface EdgeDashboardDeps {
  store: ControlPlaneStore;
  dispatcher: JobDispatcher;
  masterKey: string;
  sessionSecret: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  githubAppInstallUrl?: string;
  webBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function getSessionFromRequest(request: Request, secret: string): SessionClaims | null {
  const auth = request.headers.get("authorization");
  if (auth && auth.startsWith("Bearer ")) {
    const parsed = verifySessionToken(auth.slice("Bearer ".length).trim(), secret);
    if (parsed) return parsed;
  }
  const cookies = parseCookies(request.headers.get("cookie"));
  return verifySessionToken(cookies[COOKIE_NAME], secret);
}

function buildSessionCookieHeader(token: string, webBaseUrl?: string, maxAge = SESSION_TTL_SECONDS): string {
  const isHttps = Boolean(webBaseUrl && webBaseUrl.startsWith("https://"));
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${
    isHttps ? "; Secure" : ""
  }`;
}

function sanitizeRepositoryForResponse(row: RepositoryRow) {
  const settings = { ...(row.settings || {}) } as Record<string, unknown>;
  if (settings.byok && typeof settings.byok === "object") {
    const byok = { ...(settings.byok as Record<string, unknown>) };
    const hasKey = Boolean(byok.encrypted_api_key);
    delete byok.encrypted_api_key;
    delete byok.apiKey;
    byok.has_api_key = hasKey;
    settings.byok = byok;
  }
  if (settings.issue_tracker && typeof settings.issue_tracker === "object") {
    const tracker = { ...(settings.issue_tracker as Record<string, unknown>) };
    const hasToken = Boolean(tracker.encrypted_token);
    delete tracker.encrypted_token;
    delete tracker.token;
    tracker.has_token = hasToken;
    settings.issue_tracker = tracker;
  }
  if (settings.vcs_auth && typeof settings.vcs_auth === "object") {
    const vcsAuth = { ...(settings.vcs_auth as Record<string, unknown>) };
    const hasToken = Boolean(vcsAuth.encrypted_token);
    delete vcsAuth.encrypted_token;
    delete vcsAuth.token;
    delete vcsAuth.webhook_secret_encrypted;
    vcsAuth.has_vcs_token = hasToken;
    settings.vcs_auth = vcsAuth;
  }
  return { ...row, settings };
}

async function readJsonBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}

export async function handleDashboardRequest(
  request: Request,
  url: URL,
  deps: EdgeDashboardDeps
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const fetchImpl = deps.fetchImpl || globalThis.fetch;

  if (method === "GET" && path === "/api/auth/github") {
    if (!deps.oauthClientId) {
      return Response.json({ error: "GitHub OAuth is not configured" }, { status: 503 });
    }
    const base = deps.webBaseUrl || url.origin;
    const redirectUri = `${base.replace(/\/+$/, "")}/api/auth/callback`;
    const authUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(
      deps.oauthClientId
    )}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read:user,read:org`;
    return Response.redirect(authUrl, 302);
  }

  if (method === "GET" && path === "/api/auth/callback") {
    const code = url.searchParams.get("code");
    if (!code || !deps.oauthClientId || !deps.oauthClientSecret) {
      return Response.json({ error: "Missing OAuth code or configuration" }, { status: 400 });
    }
    const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: deps.oauthClientId,
        client_secret: deps.oauthClientSecret,
        code,
      }),
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return Response.json({ error: "OAuth token exchange failed" }, { status: 401 });
    }
    const userRes = await fetchImpl("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "open-code-review-cloudflare",
      },
    });
    const ghUser = (await userRes.json()) as { id: number; login: string; type?: string };
    const tenant = await deps.store.upsertTenantFromOAuth({
      accountId: ghUser.id,
      accountLogin: ghUser.login,
      accountType: ghUser.type || "User",
    });
    const member = await deps.store
      .upsertOrgMembership({
        tenantId: tenant.id,
        userLogin: ghUser.login,
        githubUserId: ghUser.id,
        role: "owner",
      })
      .catch(() => null);

    const token = signSessionToken(
      {
        tenantId: tenant.id,
        login: tenant.account_login,
        userId: member?.user_id,
        role: member?.role || "owner",
        exp: Date.now() + SESSION_TTL_SECONDS * 1000,
      },
      deps.sessionSecret
    );
    const targetUrl = deps.webBaseUrl || url.origin;
    return new Response(null, {
      status: 302,
      headers: {
        Location: targetUrl,
        "Set-Cookie": buildSessionCookieHeader(token, targetUrl),
      },
    });
  }

  if (method === "GET" && path === "/api/auth/me") {
    const claims = getSessionFromRequest(request, deps.sessionSecret);
    const installUrl = deps.githubAppInstallUrl || "https://github.com/apps/quality/installations/new";
    if (!claims) {
      return Response.json({ authenticated: false, installUrl });
    }
    const tenant = await deps.store.getTenant(claims.tenantId);
    return Response.json({
      authenticated: Boolean(tenant),
      role: claims.role || "owner",
      tenant: tenant
        ? {
            id: tenant.id,
            login: tenant.account_login,
            plan: tenant.plan,
            monthly_token_limit: tenant.monthly_token_limit,
            tokens_used_this_month: tenant.tokens_used_this_month,
          }
        : null,
      installUrl,
    });
  }

  if (method === "POST" && path === "/api/auth/logout") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": buildSessionCookieHeader("", deps.webBaseUrl || url.origin, 0),
      },
    });
  }

  if (!path.startsWith("/api/")) {
    return null;
  }

  const claims = getSessionFromRequest(request, deps.sessionSecret);
  if (!claims) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (method === "GET" && path === "/api/repos") {
    const [repos, tenant] = await Promise.all([
      deps.store.listRepositoriesForTenant(claims.tenantId),
      deps.store.getTenant(claims.tenantId),
    ]);
    return Response.json({
      repositories: repos.map(sanitizeRepositoryForResponse),
      quota: tenant
        ? {
            monthly_token_limit: tenant.monthly_token_limit,
            tokens_used_this_month: tenant.tokens_used_this_month,
          }
        : null,
    });
  }

  if (method === "POST" && path === "/api/repos/connect-vcs") {
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
    }
    const body = await readJsonBody<{
      vcs_provider?: "gitlab" | "bitbucket";
      full_name?: string;
      default_branch?: string;
      external_id?: string;
      base_url?: string;
      token?: string;
    }>(request);
    if (!body.vcs_provider || !["gitlab", "bitbucket"].includes(body.vcs_provider) || !body.full_name?.includes("/")) {
      return Response.json({ error: "vcs_provider (gitlab|bitbucket) and full_name (owner/repo) are required" }, { status: 400 });
    }
    if (!body.token?.trim()) {
      return Response.json({ error: "token is required for GitLab/Bitbucket connection" }, { status: 400 });
    }
    const encryptedToken = encryptSecret(body.token.trim(), deps.masterKey, `tenant:${claims.tenantId}`);
    const repo = await deps.store.connectVcsRepository({
      tenantId: claims.tenantId,
      vcsProvider: body.vcs_provider,
      fullName: body.full_name.trim(),
      defaultBranch: (body.default_branch || "main").trim(),
      externalId: body.external_id?.trim(),
      settings: {
        vcs_auth: {
          base_url: body.base_url?.trim() || undefined,
          token_type: body.vcs_provider === "gitlab" ? "gitlab_pat" : "bitbucket_token",
          encrypted_token: encryptedToken,
        },
      },
    });
    const [owner, name] = repo.full_name.split("/");
    await deps.dispatcher.enqueueIndex({
      jobId: `idx-${repo.repo_id}-${Date.now()}`,
      tenantId: claims.tenantId,
      orgId: claims.tenantId,
      installationId: repo.installation_id,
      vcsProvider: body.vcs_provider,
      repoId: repo.repo_id,
      owner,
      repo: name,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      afterSha: "HEAD",
      mode: "full",
      settings: repo.settings,
    }, { manual: true });
    await deps.store.recordAuditEvent({
      tenantId: claims.tenantId,
      actorLogin: claims.login,
      action: "repository.vcs_connected",
      resourceType: "repository",
      resourceId: repo.repo_id,
      metadata: { vcs_provider: body.vcs_provider, full_name: repo.full_name },
    });
    return Response.json({ repository: sanitizeRepositoryForResponse(repo) }, { status: 201 });
  }

  const repoMatch = path.match(/^\/api\/repos\/([^/]+)$/);
  if (method === "PATCH" && repoMatch) {
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
    }
    const repoId = decodeURIComponent(repoMatch[1]);
    const body = await readJsonBody<{
      enabled?: boolean;
      settings?: RepositorySettings & {
        issue_tracker?: { provider?: "linear" | "jira"; base_url?: string; email?: string; token?: string };
        byok?: {
          provider?: string;
          protocol?: string;
          url?: string;
          model?: string;
          auth_header?: string;
          apiKey?: string;
        };
      };
    }>(request);

    const existing = await deps.store.getRepositoryById(repoId);
    if (!existing || existing.tenant_id !== claims.tenantId) {
      return Response.json({ error: "Repository not found" }, { status: 404 });
    }

    let nextSettings: RepositorySettings | undefined;
    if (body.settings) {
      const merged: RepositorySettings = {
        ...(existing.settings || {}),
        ...body.settings,
      };
      if (body.settings.byok) {
        const incomingByok = body.settings.byok;
        const prevByok = existing.settings?.byok;
        const encryptedApiKey = incomingByok.apiKey
          ? encryptSecret(incomingByok.apiKey, deps.masterKey, `tenant:${claims.tenantId}`)
          : prevByok?.encrypted_api_key;
        merged.byok = {
          provider: incomingByok.provider ?? prevByok?.provider,
          protocol: incomingByok.protocol ?? prevByok?.protocol,
          url: incomingByok.url ?? prevByok?.url,
          model: incomingByok.model ?? prevByok?.model,
          auth_header: incomingByok.auth_header ?? prevByok?.auth_header,
          encrypted_api_key: encryptedApiKey,
        };
      }
      if (body.settings.issue_tracker) {
        const incomingTracker = body.settings.issue_tracker;
        const prevTracker = existing.settings?.issue_tracker;
        const encryptedToken = incomingTracker.token
          ? encryptSecret(incomingTracker.token, deps.masterKey, `tenant:${claims.tenantId}`)
          : prevTracker?.encrypted_token;
        merged.issue_tracker = {
          provider: incomingTracker.provider ?? prevTracker?.provider,
          base_url: incomingTracker.base_url ?? prevTracker?.base_url,
          email: incomingTracker.email ?? prevTracker?.email,
          encrypted_token: encryptedToken,
        };
      }
      nextSettings = merged;
    }

    const updated = await deps.store.updateRepository(repoId, claims.tenantId, {
      enabled: body.enabled,
      settings: nextSettings,
    });
    if (!updated) return Response.json({ error: "Repository not found" }, { status: 404 });
    await deps.store.recordAuditEvent({
      tenantId: claims.tenantId,
      actorLogin: claims.login,
      action: "repository.updated",
      resourceType: "repository",
      resourceId: repoId,
      metadata: {
        enabled: body.enabled,
        byok_updated: Boolean(body.settings?.byok?.apiKey),
        merge_gate: body.settings?.merge_gate,
      },
    });
    return Response.json({ repository: sanitizeRepositoryForResponse(updated) });
  }

  const reviewsMatch = path.match(/^\/api\/repos\/([^/]+)\/reviews$/);
  if (method === "GET" && reviewsMatch) {
    const repoId = decodeURIComponent(reviewsMatch[1]);
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return Response.json({ error: "Repository not found" }, { status: 404 });
    }
    const reviews = await deps.store.listReviewJobs(repoId, 50);
    return Response.json({ reviews });
  }

  const memoriesMatch = path.match(/^\/api\/repos\/([^/]+)\/memories$/);
  if (memoriesMatch) {
    const repoId = decodeURIComponent(memoriesMatch[1]);
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return Response.json({ error: "Repository not found" }, { status: 404 });
    }
    if (method === "GET") {
      const memories = await deps.store.listTeamMemories(repoId);
      return Response.json({ memories });
    }
    if (method === "POST") {
      if (!hasRequiredRole(claims, ["owner", "admin"])) {
        return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
      }
      const body = await readJsonBody<{ path_glob?: string; rule_text?: string; polarity?: "positive" | "negative" }>(request);
      if (!body.rule_text || !body.rule_text.trim()) {
        return Response.json({ error: "rule_text is required" }, { status: 400 });
      }
      const created = await deps.store.createTeamMemory({
        repoId,
        orgId: claims.tenantId,
        pathGlob: body.path_glob || "*",
        ruleText: body.rule_text.trim(),
        polarity: body.polarity === "negative" ? "negative" : "positive",
      });
      await deps.store.recordAuditEvent({
        tenantId: claims.tenantId,
        actorLogin: claims.login,
        action: "memory.created",
        resourceType: "team_memory",
        resourceId: created.id,
        metadata: { repoId, polarity: created.polarity },
      });
      return Response.json({ memory: created }, { status: 201 });
    }
  }

  const memoryIdMatch = path.match(/^\/api\/memories\/([^/]+)$/);
  if (memoryIdMatch) {
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
    }
    const memoryId = decodeURIComponent(memoryIdMatch[1]);
    if (method === "PATCH") {
      const body = await readJsonBody<{
        path_glob?: string;
        rule_text?: string;
        polarity?: "positive" | "negative";
        active?: boolean;
      }>(request);
      const updated = await deps.store.updateTeamMemory(memoryId, claims.tenantId, body);
      if (!updated) return Response.json({ error: "Memory not found" }, { status: 404 });
      await deps.store.recordAuditEvent({
        tenantId: claims.tenantId,
        actorLogin: claims.login,
        action: "memory.updated",
        resourceType: "team_memory",
        resourceId: memoryId,
        metadata: { active: updated.active },
      });
      return Response.json({ memory: updated });
    }
    if (method === "DELETE") {
      const deleted = await deps.store.deleteTeamMemory(memoryId, claims.tenantId);
      if (!deleted) return Response.json({ error: "Memory not found" }, { status: 404 });
      await deps.store.recordAuditEvent({
        tenantId: claims.tenantId,
        actorLogin: claims.login,
        action: "memory.deleted",
        resourceType: "team_memory",
        resourceId: memoryId,
      });
      return Response.json({ ok: true });
    }
  }

  const feedbackMatch = path.match(/^\/api\/repos\/([^/]+)\/feedback$/);
  if (method === "GET" && feedbackMatch) {
    const repoId = decodeURIComponent(feedbackMatch[1]);
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return Response.json({ error: "Repository not found" }, { status: 404 });
    }
    const feedback = await deps.store.listCommentFeedback(repoId, 50);
    return Response.json({ feedback });
  }

  const reindexMatch = path.match(/^\/api\/repos\/([^/]+)\/reindex$/);
  if (method === "POST" && reindexMatch) {
    const repoId = decodeURIComponent(reindexMatch[1]);
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return Response.json({ error: "Repository not found" }, { status: 404 });
    }
    const [owner, name] = repo.full_name.split("/");
    const jobId = `idx-${repo.repo_id}-${Date.now()}`;
    await deps.dispatcher.enqueueIndex({
      jobId,
      tenantId: repo.tenant_id,
      orgId: repo.tenant_id,
      installationId: repo.installation_id,
      vcsProvider: (repo.vcs_provider as "github" | "gitlab" | "bitbucket" | undefined) || "github",
      repoId: repo.repo_id,
      owner,
      repo: name,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      afterSha: "HEAD",
      mode: "full",
      settings: repo.settings,
    }, { manual: true });
    return Response.json({ ok: true, jobId }, { status: 202 });
  }

  if (method === "GET" && path === "/api/audit") {
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
    }
    const events = await deps.store.listAuditEvents(claims.tenantId, 100);
    return Response.json({ events });
  }

  if (path === "/api/org/members") {
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return Response.json({ error: "Forbidden: admin or owner role required" }, { status: 403 });
    }
    if (method === "GET") {
      const members = await deps.store.listOrgMembers(claims.tenantId);
      return Response.json({ members });
    }
    if (method === "POST") {
      const body = await readJsonBody<{ login?: string; role?: OrgRole }>(request);
      const role: OrgRole = body.role && ["owner", "admin", "member", "viewer"].includes(body.role) ? body.role : "member";
      if (!body.login?.trim()) {
        return Response.json({ error: "login is required" }, { status: 400 });
      }
      const member = await deps.store.upsertOrgMembership({
        tenantId: claims.tenantId,
        userLogin: body.login.trim(),
        role,
      });
      await deps.store.recordAuditEvent({
        tenantId: claims.tenantId,
        actorLogin: claims.login,
        action: "org.member_updated",
        resourceType: "org_member",
        resourceId: member.login,
        metadata: { role: member.role },
      });
      return Response.json({ member }, { status: 201 });
    }
  }

  if (method === "GET" && path === "/api/billing") {
    const [tenant, subscription, usage] = await Promise.all([
      deps.store.getTenant(claims.tenantId),
      deps.store.getSubscription(claims.tenantId),
      deps.store.listUsageLedger(claims.tenantId, 30),
    ]);
    return Response.json({ tenant, subscription, usage });
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}
