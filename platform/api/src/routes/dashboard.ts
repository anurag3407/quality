// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { FastifyInstance } from "fastify";
import { encryptSecret, RepositorySettings } from "@quality/shared";
import { clearSessionCookie, getSessionFromRequest, hasRequiredRole, OrgRole, setSessionCookie } from "../auth";
import { JobDispatcher } from "../queue";
import { ControlPlaneStore, RepositoryRow } from "../store";

export interface DashboardRoutesDeps {
  store: ControlPlaneStore;
  dispatcher: JobDispatcher;
  masterKey: string;
  sessionSecret: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  githubAppInstallUrl?: string;
  webBaseUrl?: string;
  indexerUrl?: string;
  indexerToken?: string;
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

export function registerDashboardRoutes(app: FastifyInstance, deps: DashboardRoutesDeps): void {
  app.get("/api/auth/github", async (_req, reply) => {
    if (!deps.oauthClientId) {
      return reply.code(503).send({ error: "GitHub OAuth is not configured" });
    }
    const redirectUri = `${deps.webBaseUrl || "http://localhost:3000"}/api/auth/callback`;
    const url = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(
      deps.oauthClientId
    )}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read:user,read:org`;
    return reply.redirect(url);
  });

  app.get("/api/auth/callback", async (req, reply) => {
    const code = (req.query as Record<string, string>).code;
    if (!code || !deps.oauthClientId || !deps.oauthClientSecret) {
      return reply.code(400).send({ error: "Missing OAuth code or configuration" });
    }
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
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
      return reply.code(401).send({ error: "OAuth token exchange failed" });
    }
    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: "application/vnd.github+json",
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
    setSessionCookie(reply, tenant, deps.sessionSecret, {
      userId: member?.user_id,
      role: member?.role || "owner",
    });
    return reply.redirect(deps.webBaseUrl || "http://localhost:3000");
  });

  app.get("/api/auth/me", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) {
      return reply.send({ authenticated: false, installUrl: deps.githubAppInstallUrl || "https://github.com/apps/quality/installations/new" });
    }
    const tenant = await deps.store.getTenant(claims.tenantId);
    return reply.send({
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
      installUrl: deps.githubAppInstallUrl || "https://github.com/apps/quality/installations/new",
    });
  });

  app.post("/api/auth/logout", async (_req, reply) => {
    clearSessionCookie(reply);
    return reply.send({ ok: true });
  });

  app.get("/api/repos", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const repos = await deps.store.listRepositoriesForTenant(claims.tenantId);
    const tenant = await deps.store.getTenant(claims.tenantId);
    return reply.send({
      repositories: repos.map(sanitizeRepositoryForResponse),
      quota: tenant
        ? {
            monthly_token_limit: tenant.monthly_token_limit,
            tokens_used_this_month: tenant.tokens_used_this_month,
          }
        : null,
    });
  });

  app.patch("/api/repos/:repoId", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const { repoId } = req.params as { repoId: string };
    const body = (req.body || {}) as {
      enabled?: boolean;
      settings?: RepositorySettings & {
        issue_tracker?: {
          provider?: "linear" | "jira";
          base_url?: string;
          email?: string;
          token?: string;
        };
        byok?: {
          provider?: string;
          protocol?: string;
          url?: string;
          model?: string;
          auth_header?: string;
          apiKey?: string;
        };
      };
    };

    const existing = await deps.store.getRepositoryById(repoId);
    if (!existing || existing.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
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
    if (!updated) return reply.code(404).send({ error: "Repository not found" });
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
    return reply.send({ repository: sanitizeRepositoryForResponse(updated) });
  });

  app.get("/api/repos/:repoId/reviews", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const jobs = await deps.store.listReviewJobs(repoId, 50);
    return reply.send({ reviews: jobs });
  });

  app.get("/api/repos/:repoId/memories", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const memories = await deps.store.listTeamMemories(repoId);
    return reply.send({ memories });
  });

  app.post("/api/repos/:repoId/memories", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const body = (req.body || {}) as {
      path_glob?: string;
      rule_text?: string;
      polarity?: "positive" | "negative";
    };
    if (!body.rule_text || !body.rule_text.trim()) {
      return reply.code(400).send({ error: "rule_text is required" });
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
    return reply.code(201).send({ memory: created });
  });

  app.patch("/api/memories/:memoryId", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const { memoryId } = req.params as { memoryId: string };
    const body = (req.body || {}) as {
      path_glob?: string;
      rule_text?: string;
      polarity?: "positive" | "negative";
      active?: boolean;
    };
    const updated = await deps.store.updateTeamMemory(memoryId, claims.tenantId, body);
    if (!updated) return reply.code(404).send({ error: "Memory not found" });
    await deps.store.recordAuditEvent({
      tenantId: claims.tenantId,
      actorLogin: claims.login,
      action: "memory.updated",
      resourceType: "team_memory",
      resourceId: memoryId,
      metadata: { active: updated.active },
    });
    return reply.send({ memory: updated });
  });

  app.delete("/api/memories/:memoryId", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const { memoryId } = req.params as { memoryId: string };
    const deleted = await deps.store.deleteTeamMemory(memoryId, claims.tenantId);
    if (!deleted) return reply.code(404).send({ error: "Memory not found" });
    await deps.store.recordAuditEvent({
      tenantId: claims.tenantId,
      actorLogin: claims.login,
      action: "memory.deleted",
      resourceType: "team_memory",
      resourceId: memoryId,
    });
    return reply.send({ ok: true });
  });

  app.get("/api/repos/:repoId/feedback", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const feedback = await deps.store.listCommentFeedback(repoId, 50);
    return reply.send({ feedback });
  });

  app.get("/api/audit", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const events = await deps.store.listAuditEvents(claims.tenantId, 100);
    return reply.send({ events });
  });

  app.get("/api/org/members", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const members = await deps.store.listOrgMembers(claims.tenantId);
    return reply.send({ members });
  });

  app.post("/api/org/members", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const body = (req.body || {}) as { login?: string; role?: OrgRole };
    const role: OrgRole = body.role && ["owner", "admin", "member", "viewer"].includes(body.role) ? body.role : "member";
    if (!body.login?.trim()) return reply.code(400).send({ error: "login is required" });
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
    return reply.code(201).send({ member });
  });

  app.get("/api/billing", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const [tenant, subscription, usage] = await Promise.all([
      deps.store.getTenant(claims.tenantId),
      deps.store.getSubscription(claims.tenantId),
      deps.store.listUsageLedger(claims.tenantId, 30),
    ]);
    return reply.send({ tenant, subscription, usage });
  });

  app.post("/api/repos/connect-vcs", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const body = (req.body || {}) as {
      vcs_provider?: "gitlab" | "bitbucket";
      full_name?: string;
      default_branch?: string;
      external_id?: string;
      base_url?: string;
      token?: string;
    };
    if (!body.vcs_provider || !["gitlab", "bitbucket"].includes(body.vcs_provider) || !body.full_name?.includes("/")) {
      return reply.code(400).send({ error: "vcs_provider (gitlab|bitbucket) and full_name (owner/repo) are required" });
    }
    if (!body.token?.trim()) {
      return reply.code(400).send({ error: "token is required for GitLab/Bitbucket connection" });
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
    });
    await deps.store.recordAuditEvent({
      tenantId: claims.tenantId,
      actorLogin: claims.login,
      action: "repository.vcs_connected",
      resourceType: "repository",
      resourceId: repo.repo_id,
      metadata: { vcs_provider: body.vcs_provider, full_name: repo.full_name },
    });
    return reply.code(201).send({ repository: sanitizeRepositoryForResponse(repo) });
  });

  app.post("/api/repos/:repoId/scip", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    if (!hasRequiredRole(claims, ["owner", "admin"])) {
      return reply.code(403).send({ error: "Forbidden: admin or owner role required" });
    }
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    if (!deps.indexerUrl) {
      return reply.code(503).send({ error: "Graph indexer URL is not configured" });
    }
    const body = (req.body || {}) as { scip_base64?: string; index_json?: unknown };
    const fwd = await fetch(`${deps.indexerUrl.replace(/\/+$/, "")}/internal/graph/scip-upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(deps.indexerToken ? { Authorization: `Bearer ${deps.indexerToken}` } : {}),
      },
      body: JSON.stringify({
        repo_id: repoId,
        org_id: claims.tenantId,
        scip_base64: body.scip_base64,
        index_json: body.index_json,
      }),
    });
    const json = await fwd.json().catch(() => ({ ok: false }));
    return reply.code(fwd.status).send(json);
  });

  app.post("/api/repos/:repoId/reindex", async (req, reply) => {
    const claims = getSessionFromRequest(req, deps.sessionSecret);
    if (!claims) return reply.code(401).send({ error: "Unauthorized" });
    const { repoId } = req.params as { repoId: string };
    const repo = await deps.store.getRepositoryById(repoId);
    if (!repo || repo.tenant_id !== claims.tenantId) {
      return reply.code(404).send({ error: "Repository not found" });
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
    });
    return reply.code(202).send({ ok: true, jobId });
  });
}
