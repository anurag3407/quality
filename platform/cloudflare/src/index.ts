// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import {
  handleGitHubWebhook,
  handleNormalizedVCSWebhook,
  handleStripeWebhook,
  PostgresControlPlaneStore,
  verifyGitHubSignature,
  verifyStripeSignature,
} from "@quality/api/core";
import {
  BYOKCredentials,
  decryptSecret,
  defaultMetrics,
  ensureSchema,
  fitVectorDim,
  IndexJobPayload,
  normalizeBitbucketWebhook,
  normalizeGitLabWebhook,
  ReviewJobPayload,
  TeamMemoryContext,
  verifyBitbucketSignature,
  verifyGitLabWebhookToken,
} from "@quality/shared/edge";
import { handleDashboardRequest } from "./dashboard.js";
import { CloudflareJobDispatcher, QueueMessagePayload } from "./dispatcher.js";
import { WorkerEnv } from "./env.js";
import {
  fetchGitHubPullRequestDetails,
  fetchGitHubReviewCommentParent,
  mintGitHubInstallationToken,
} from "./github-app.js";
import { queryBlastRadiusSql, queryCallersSql, semanticSearchSql } from "./graph.js";
import { extractBearerToken, timingSafeEqualStr, verifyJobToken } from "./job-token.js";
import { forwardLLMProxyRequest } from "./llm-proxy.js";
import { handleQueueBatch } from "./queue-consumer.js";

function createRequestPool(env: WorkerEnv): Pool {
  const connectionString = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("HYPERDRIVE binding or DATABASE_URL is required");
  }
  return new Pool({ connectionString, max: 5 });
}

function getSigningSecret(env: WorkerEnv): string {
  return env.INTERNAL_SERVICE_TOKEN || env.SESSION_SECRET || "";
}

function getDefaultLLM(env: WorkerEnv): BYOKCredentials | undefined {
  if (!env.OCR_LLM_TOKEN) return undefined;
  return {
    apiKey: env.OCR_LLM_TOKEN,
    url: env.OCR_LLM_URL,
    model: env.OCR_LLM_MODEL,
    protocol: env.OCR_LLM_PROTOCOL,
    authHeader: env.OCR_LLM_AUTH_HEADER,
  };
}

function resolveJobLLMCredentials(
  payload: ReviewJobPayload,
  env: WorkerEnv
): BYOKCredentials | undefined {
  const byok = payload.settings?.byok;
  if (byok?.encrypted_api_key && env.QUALITY_MASTER_KEY) {
    const apiKey = decryptSecret(byok.encrypted_api_key, env.QUALITY_MASTER_KEY, `tenant:${payload.tenantId}`);
    return {
      provider: byok.provider,
      protocol: byok.protocol,
      url: byok.url,
      model: byok.model,
      authHeader: byok.auth_header,
      apiKey,
    };
  }
  return getDefaultLLM(env);
}

async function fetchActiveTeamMemories(pool: Pool, repoId: string, orgId: string): Promise<TeamMemoryContext[]> {
  const res = await pool.query<{
    id: string;
    path_glob: string;
    rule_text: string;
    polarity: "positive" | "negative";
    confidence: number;
    source_pr: number | null;
  }>(
    `SELECT id, path_glob, rule_text, polarity, confidence, source_pr
     FROM team_memories
     WHERE active = TRUE
       AND (repo_id = $1 OR (repo_id IS NULL AND org_id = $2))
     ORDER BY confidence DESC, created_at DESC
     LIMIT 100`,
    [repoId, orgId]
  );
  return res.rows.map((r) => ({
    id: r.id,
    path_glob: r.path_glob,
    rule_text: r.rule_text,
    polarity: r.polarity,
    suppress: r.polarity === "negative",
    confidence: r.confidence,
    source_pr: r.source_pr ?? undefined,
  }));
}

function authorizeInternalOrJob(
  request: Request,
  env: WorkerEnv,
  requiredJobId?: string
): { ok: true; jobId?: string } | { ok: false } {
  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (!bearer) return { ok: false };
  if (env.INTERNAL_SERVICE_TOKEN && timingSafeEqualStr(bearer, env.INTERNAL_SERVICE_TOKEN)) {
    return { ok: true };
  }
  const claims = verifyJobToken(bearer, getSigningSecret(env));
  if (!claims) return { ok: false };
  if (requiredJobId && claims.jobId !== requiredJobId) return { ok: false };
  return { ok: true, jobId: claims.jobId };
}

export async function handleWorkerFetch(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/healthz") {
    return Response.json({
      ok: true,
      runtime: "cloudflare-workers",
      embeddingMode: env.EMBEDDING_PROVIDER || "hash_fallback",
    });
  }

  if (method === "GET" && path === "/metrics") {
    return new Response(defaultMetrics.render(), {
      status: 200,
      headers: { "Content-Type": "text/plain; version=0.0.4" },
    });
  }

  const isWorkerRoute =
    path.startsWith("/api/") || path.startsWith("/webhooks/") || path.startsWith("/internal/");
  if (!isWorkerRoute) {
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const pool = createRequestPool(env);
  try {
    const store = new PostgresControlPlaneStore(pool);
    const dispatcher = new CloudflareJobDispatcher({
      pool,
      queue: env.JOBS_QUEUE as Queue<QueueMessagePayload>,
      runnerRepo: env.GITHUB_RUNNER_REPO || "",
      runnerWorkflow: env.GITHUB_RUNNER_WORKFLOW || "cloudflare-runner.yml",
      runnerRef: env.GITHUB_RUNNER_REF || "main",
      githubToken: env.GITHUB_RUNNER_TOKEN || "",
      callbackBaseUrl: env.WEB_BASE_URL || url.origin,
      jobSigningSecret: getSigningSecret(env),
      autoIndexEnabled: env.AUTO_INDEX_ENABLED === "true",
      fetchImpl,
    });

    const appId = env.GITHUB_APP_ID || "";
    const privateKey = env.GITHUB_APP_PRIVATE_KEY || "";
    const appSlug = env.GITHUB_APP_SLUG || "quality";

    if (method === "POST" && path === "/webhooks/github") {
      const rawBuf = Buffer.from(await request.arrayBuffer());
      const sig = request.headers.get("x-hub-signature-256") || undefined;
      if (!verifyGitHubSignature(rawBuf, sig, env.GITHUB_WEBHOOK_SECRET || "")) {
        return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
      }
      const eventName = request.headers.get("x-github-event") || "";
      const payload = rawBuf.length > 0 ? (JSON.parse(rawBuf.toString("utf8")) as Record<string, any>) : {};
      const res = await handleGitHubWebhook(eventName, payload, {
        store,
        dispatcher,
        webhookSecret: env.GITHUB_WEBHOOK_SECRET || "",
        appSlug,
        fetchPullRequestDetails: async (installationId, owner, repo, prNumber) => {
          const tok = await mintGitHubInstallationToken(appId, privateKey, installationId, fetchImpl);
          return fetchGitHubPullRequestDetails(tok, owner, repo, prNumber, fetchImpl);
        },
        fetchReviewCommentParent: async (installationId, owner, repo, commentId) => {
          const tok = await mintGitHubInstallationToken(appId, privateKey, installationId, fetchImpl);
          return fetchGitHubReviewCommentParent(tok, owner, repo, commentId, fetchImpl);
        },
      });
      return Response.json(res.body, { status: res.status });
    }

    if (method === "POST" && path === "/webhooks/gitlab") {
      const token = request.headers.get("x-gitlab-token") || undefined;
      const secret = env.GITLAB_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET || "";
      if (!verifyGitLabWebhookToken(token, secret)) {
        return Response.json({ error: "Invalid GitLab webhook token" }, { status: 401 });
      }
      const payload = (await request.json().catch(() => ({}))) as Record<string, any>;
      const ev = normalizeGitLabWebhook(request.headers.get("x-gitlab-event") || undefined, payload);
      const res = await handleNormalizedVCSWebhook(ev, {
        store,
        dispatcher,
      });
      return Response.json(res.body, { status: res.status });
    }

    if (method === "POST" && path === "/webhooks/bitbucket") {
      const rawBuf = Buffer.from(await request.arrayBuffer());
      const sig = request.headers.get("x-hub-signature") || undefined;
      const secret = env.BITBUCKET_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET || "";
      if (!verifyBitbucketSignature(rawBuf, sig, secret)) {
        return Response.json({ error: "Invalid Bitbucket signature" }, { status: 401 });
      }
      const payload = rawBuf.length > 0 ? (JSON.parse(rawBuf.toString("utf8")) as Record<string, any>) : {};
      const ev = normalizeBitbucketWebhook(request.headers.get("x-event-key") || undefined, payload);
      const res = await handleNormalizedVCSWebhook(ev, {
        store,
        dispatcher,
      });
      return Response.json(res.body, { status: res.status });
    }

    if (method === "POST" && path === "/webhooks/stripe") {
      const rawBuf = Buffer.from(await request.arrayBuffer());
      const sig = request.headers.get("stripe-signature") || undefined;
      const secret = env.STRIPE_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET || "";
      if (!verifyStripeSignature(rawBuf, sig, secret)) {
        return Response.json({ error: "Invalid Stripe signature" }, { status: 401 });
      }
      const payload = rawBuf.length > 0 ? (JSON.parse(rawBuf.toString("utf8")) as Record<string, any>) : {};
      const res = await handleStripeWebhook(payload, store);
      return Response.json(res.body, { status: res.status });
    }

    if (method === "POST" && path === "/internal/admin/migrate") {
      const token = extractBearerToken(request.headers.get("authorization"));
      if (!token || !env.INTERNAL_SERVICE_TOKEN || !timingSafeEqualStr(token, env.INTERNAL_SERVICE_TOKEN)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      await ensureSchema(pool);
      return Response.json({ ok: true });
    }

    const payloadMatch = path.match(/^\/internal\/jobs\/([^/]+)\/payload$/);
    if (method === "GET" && payloadMatch) {
      const jobId = decodeURIComponent(payloadMatch[1]);
      if (!authorizeInternalOrJob(request, env, jobId).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const rowRes = await pool.query<{ kind: "review" | "index"; payload: ReviewJobPayload | IndexJobPayload }>(
        `SELECT kind, payload FROM dispatched_jobs WHERE id = $1`,
        [jobId]
      );
      const row = rowRes.rows[0];
      if (!row) {
        return Response.json({ error: "Dispatched job not found" }, { status: 404 });
      }
      const payload = row.payload;
      const isGitHub = (payload.vcsProvider || "github") === "github";
      const installationToken =
        isGitHub && payload.installationId > 0 && appId && privateKey
          ? await mintGitHubInstallationToken(appId, privateKey, payload.installationId, fetchImpl)
          : undefined;

      if (row.kind === "review") {
        const rev = payload as ReviewJobPayload;
        const memories = await fetchActiveTeamMemories(pool, rev.repoId, rev.tenantId);
        const llm = resolveJobLLMCredentials(rev, env);
        const sanitizedSettings = { ...rev.settings };
        if (sanitizedSettings.byok) {
          sanitizedSettings.byok = {
            ...sanitizedSettings.byok,
            encrypted_api_key: undefined,
          };
        }
        return Response.json({
          kind: "review",
          payload: { ...rev, settings: sanitizedSettings },
          installationToken,
          memories,
          llmMeta: llm
            ? {
                provider: llm.provider,
                protocol: llm.protocol,
                model: llm.model,
                authHeader: llm.authHeader,
              }
            : undefined,
        });
      }

      return Response.json({
        kind: "index",
        payload,
        installationToken,
      });
    }

    const completeMatch = path.match(/^\/internal\/jobs\/([^/]+)\/complete$/);
    if (method === "POST" && completeMatch) {
      const jobId = decodeURIComponent(completeMatch[1]);
      if (!authorizeInternalOrJob(request, env, jobId).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        kind?: "review" | "index";
        status?: string;
        tokensUsed?: number;
        commentsPosted?: number;
        summaryUrl?: string;
        errorMessage?: string;
      };
      const rowRes = await pool.query<{ payload: ReviewJobPayload | IndexJobPayload }>(
        `DELETE FROM dispatched_jobs WHERE id = $1 RETURNING payload`,
        [jobId]
      );
      const payload = rowRes.rows[0]?.payload;
      if (body.kind === "review" || payload?.jobId) {
        const status = body.status === "completed" || body.status === "skipped_noop" ? "completed" : "failed";
        const tokensUsed = Number(body.tokensUsed || 0);
        const commentsPosted = Number(body.commentsPosted || 0);
        await pool.query(
          `UPDATE review_jobs
           SET status = $2, tokens_used = $3, comments_posted = $4, summary_url = $5, error_message = $6, finished_at = NOW()
           WHERE id = $1`,
          [jobId, status, tokensUsed, commentsPosted, body.summaryUrl || "", body.errorMessage || null]
        );
        if (tokensUsed > 0 && payload) {
          await pool.query(
            `UPDATE tenants SET tokens_used_this_month = tokens_used_this_month + $2, updated_at = NOW() WHERE id = $1`,
            [payload.tenantId, tokensUsed]
          );
          await pool.query(
            `INSERT INTO usage_ledger (id, tenant_id, repo_id, job_id, tokens_used, cost_micros)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING`,
            [`usg-${jobId}`, payload.tenantId, payload.repoId, jobId, tokensUsed, Math.round(tokensUsed * 2)]
          );
        }
      }
      return Response.json({ ok: true });
    }

    const proxyMatch = path.match(/^\/internal\/llm-proxy\/([^/]+)(\/.*)?$/);
    if (proxyMatch) {
      const jobId = decodeURIComponent(proxyMatch[1]);
      const suffixPath = proxyMatch[2] || "/";
      if (!authorizeInternalOrJob(request, env, jobId).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const rowRes = await pool.query<{ payload: ReviewJobPayload }>(
        `SELECT payload FROM dispatched_jobs WHERE id = $1 AND kind = 'review'`,
        [jobId]
      );
      const jobPayload = rowRes.rows[0]?.payload;
      if (!jobPayload) {
        return Response.json({ error: "Active review job not found" }, { status: 404 });
      }
      const creds = resolveJobLLMCredentials(jobPayload, env);
      if (!creds) {
        return Response.json({ error: "No LLM credentials configured for job" }, { status: 400 });
      }
      return forwardLLMProxyRequest(request, creds, suffixPath, fetchImpl);
    }

    if (method === "POST" && path === "/internal/graph/blast-radius") {
      if (!authorizeInternalOrJob(request, env).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { repo_id?: string; org_id?: string; paths?: string[] };
      if (!body.repo_id) return Response.json({ error: "repo_id is required" }, { status: 400 });
      const items = await queryBlastRadiusSql(pool, body.repo_id, body.paths || [], body.org_id);
      return Response.json({ items });
    }

    if (method === "POST" && path === "/internal/graph/callers") {
      if (!authorizeInternalOrJob(request, env).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { repo_id?: string; symbol?: string; path?: string };
      if (!body.repo_id || !body.symbol) {
        return Response.json({ error: "repo_id and symbol are required" }, { status: 400 });
      }
      const callers = await queryCallersSql(pool, body.repo_id, body.symbol, body.path);
      return Response.json({ callers });
    }

    if (method === "POST" && path === "/internal/graph/search") {
      if (!authorizeInternalOrJob(request, env).ok) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { repo_id?: string; query?: string; top_k?: number };
      if (!body.repo_id || !body.query) {
        return Response.json({ error: "repo_id and query are required" }, { status: 400 });
      }
      const ai = env.AI;
      const embedder =
        ai && env.EMBEDDING_PROVIDER === "workers_ai"
          ? async (q: string) => {
              const out = (await ai.run("@cf/baai/bge-large-en-v1.5", { text: [q.slice(0, 2000)] })) as {
                data?: number[][];
              };
              const vec = out?.data?.[0];
              if (!Array.isArray(vec) || vec.length === 0) {
                throw new Error("Empty Workers AI embedding");
              }
              return fitVectorDim(vec, 1024);
            }
          : undefined;
      const chunks = await semanticSearchSql(pool, body.repo_id, body.query, Number(body.top_k || 10), embedder);
      return Response.json({ chunks });
    }

    if (path.startsWith("/api/")) {
      const dashRes = await handleDashboardRequest(request, url, {
        store,
        dispatcher,
        masterKey: env.QUALITY_MASTER_KEY || "",
        sessionSecret: env.SESSION_SECRET || "dev-session-secret",
        oauthClientId: env.GITHUB_OAUTH_CLIENT_ID,
        oauthClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
        githubAppInstallUrl: env.GITHUB_APP_INSTALL_URL,
        webBaseUrl: env.WEB_BASE_URL || url.origin,
        fetchImpl,
      });
      if (dashRes) return dashRes;
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } finally {
    ctx.waitUntil(pool.end().catch(() => undefined));
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env, ctx);
  },
  async queue(batch: MessageBatch<QueueMessagePayload>, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const pool = createRequestPool(env);
    try {
      await handleQueueBatch(batch, env, pool);
    } finally {
      ctx.waitUntil(pool.end().catch(() => undefined));
    }
  },
} satisfies ExportedHandler<WorkerEnv, QueueMessagePayload>;
