// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { FastifyInstance } from "fastify";
import { encryptSecret, RepositorySettings } from "@quality/shared";
import { clearSessionCookie, getSessionFromRequest, setSessionCookie } from "../auth";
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
    setSessionCookie(reply, tenant, deps.sessionSecret);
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
    const events = await deps.store.listAuditEvents(claims.tenantId, 100);
    return reply.send({ events });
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
      installationId: repo.installation_id,
      repoId: repo.repo_id,
      owner,
      repo: name,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      afterSha: "HEAD",
      mode: "full",
    });
    return reply.code(202).send({ ok: true, jobId });
  });
}
