// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { ControlPlaneStore, signSessionToken } from "@quality/api/core";
import { encryptSecret } from "@quality/shared/edge";
import { handleDashboardRequest } from "../src/dashboard.js";
import { CloudflareJobDispatcher, QueueMessagePayload } from "../src/dispatcher.js";
import { createGitHubAppJwt } from "../src/github-app.js";
import { signJobToken, verifyJobToken } from "../src/job-token.js";
import { forwardLLMProxyRequest } from "../src/llm-proxy.js";

test("signJobToken and verifyJobToken validate HMAC signatures and expiry", () => {
  const secret = "test-signing-secret-123";
  const token = signJobToken(
    { jobId: "rev-1", tenantId: "t-1", repoId: "r-1", kind: "review", exp: Date.now() + 60_000 },
    secret
  );
  const claims = verifyJobToken(token, secret);
  assert.equal(claims?.jobId, "rev-1");
  assert.equal(claims?.tenantId, "t-1");
  assert.equal(verifyJobToken(`${token}tamper`, secret), null);

  const expired = signJobToken(
    { jobId: "rev-2", tenantId: "t-1", repoId: "r-1", kind: "review", exp: Date.now() - 1_000 },
    secret
  );
  assert.equal(verifyJobToken(expired, secret), null);
});

test("CloudflareJobDispatcher dispatches review/index via GitHub workflow_dispatch and threads via Queue", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  } as unknown as import("pg").Pool;

  const sentQueueMessages: QueueMessagePayload[] = [];
  const fakeQueue = {
    send: async (msg: QueueMessagePayload) => {
      sentQueueMessages.push(msg);
    },
  } as unknown as Queue<QueueMessagePayload>;

  const dispatchCalls: Array<{ url: string; body: Record<string, any>; auth: string }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    dispatchCalls.push({
      url,
      body: JSON.parse(String(init?.body || "{}")),
      auth: hdrs.Authorization || "",
    });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const signingSecret = "internal-secret-xyz";
  const dispatcher = new CloudflareJobDispatcher({
    pool: fakePool,
    queue: fakeQueue,
    runnerRepo: "acme/ocr-runner",
    runnerWorkflow: "cloudflare-runner.yml",
    runnerRef: "main",
    githubToken: "ghp-runner-token",
    callbackBaseUrl: "https://ocr.example.workers.dev",
    jobSigningSecret: signingSecret,
    fetchImpl: fakeFetch,
  });

  await dispatcher.enqueueReview(
    {
      jobId: "rev-100",
      tenantId: "t-1",
      installationId: 42,
      repoId: "repo-1",
      owner: "acme",
      repo: "app",
      fullName: "acme/app",
      defaultBranch: "main",
      prNumber: 7,
      baseRef: "main",
      baseSha: "aaa",
      headSha: "bbb",
      trigger: "pull_request",
      settings: {},
    },
    ["rev-99"]
  );

  assert.equal(queries.length, 2);
  assert.ok(queries[0].sql.includes("DELETE FROM dispatched_jobs"));
  assert.ok(queries[1].sql.includes("INSERT INTO dispatched_jobs"));
  assert.equal(dispatchCalls.length, 1);
  assert.ok(dispatchCalls[0].url.includes("/repos/acme/ocr-runner/actions/workflows/cloudflare-runner.yml/dispatches"));
  assert.equal(dispatchCalls[0].auth, "Bearer ghp-runner-token");
  assert.equal(dispatchCalls[0].body.inputs.job_id, "rev-100");
  assert.equal(dispatchCalls[0].body.inputs.kind, "review");
  assert.equal(dispatchCalls[0].body.inputs.api_url, "https://ocr.example.workers.dev");
  const decoded = verifyJobToken(dispatchCalls[0].body.inputs.job_token, signingSecret);
  assert.equal(decoded?.jobId, "rev-100");

  await dispatcher.enqueueThreadReply({
    jobId: "thr-1",
    tenantId: "t-1",
    installationId: 42,
    repoId: "repo-1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    prNumber: 7,
    commentId: 11,
    path: "src/index.ts",
    authorLogin: "alice",
    authorAssociation: "MEMBER",
    body: "@quality explain",
    settings: {},
  });
  await dispatcher.enqueueFeedbackSync({
    jobId: "fb-1",
    tenantId: "t-1",
    installationId: 42,
    repoId: "repo-1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    prNumber: 7,
    merged: true,
    headSha: "bbb",
    settings: {},
  });

  assert.equal(sentQueueMessages.length, 2);
  assert.equal(sentQueueMessages[0].kind, "thread_reply");
  assert.equal(sentQueueMessages[1].kind, "feedback_sync");
});

test("forwardLLMProxyRequest swaps ephemeral token for BYOK secret and streams response", async () => {
  let seenUrl = "";
  let seenAuthHeader = "";
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    seenUrl = url;
    const h = init?.headers as Headers;
    seenAuthHeader = h.get("x-api-key") || h.get("Authorization") || "";
    return new Response(JSON.stringify({ id: "msg_1", content: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const req = new Request("https://ocr.workers.dev/internal/llm-proxy/rev-1/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": "ephemeral-job-token",
    },
    body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
  });

  const res = await forwardLLMProxyRequest(
    req,
    {
      provider: "anthropic",
      protocol: "anthropic",
      authHeader: "x-api-key",
      apiKey: "real-secret-key",
    },
    "/v1/messages",
    fakeFetch
  );

  assert.equal(res.status, 200);
  assert.equal(seenUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(seenAuthHeader, "real-secret-key");
  const json = (await res.json()) as { id: string };
  assert.equal(json.id, "msg_1");
});

test("handleDashboardRequest handles auth, BYOK encryption, RBAC, and reindex", async () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const sessionSecret = "sess-secret-123";
  let storedRepo = {
    repo_id: "r-1",
    tenant_id: "t-1",
    installation_id: 42,
    vcs_provider: "github",
    full_name: "acme/app",
    default_branch: "main",
    enabled: true,
    settings: {
      byok: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        encrypted_api_key: encryptSecret("initial-key", masterKey, "tenant:t-1"),
      },
    },
    last_indexed_sha: null,
  };

  let reindexCount = 0;
  const fakeStore = {
    getTenant: async (id: string) =>
      id === "t-1"
        ? {
            id: "t-1",
            github_account_id: 100,
            account_login: "acme",
            account_type: "Organization",
            plan: "free",
            monthly_token_limit: 5_000_000,
            tokens_used_this_month: 1200,
          }
        : null,
    listRepositoriesForTenant: async () => [storedRepo],
    getRepositoryById: async (id: string) => (id === "r-1" ? storedRepo : null),
    updateRepository: async (_repoId: string, _tenantId: string, patch: any) => {
      storedRepo = { ...storedRepo, ...patch };
      return storedRepo;
    },
    recordAuditEvent: async () => undefined,
  } as unknown as ControlPlaneStore;

  const fakeDispatcher = {
    enqueueReview: async () => undefined,
    enqueueThreadReply: async () => undefined,
    enqueueFeedbackSync: async () => undefined,
    enqueueIndex: async () => {
      reindexCount++;
    },
    close: async () => undefined,
  };

  const adminToken = signSessionToken(
    { tenantId: "t-1", login: "alice", role: "admin", exp: Date.now() + 60_000 },
    sessionSecret
  );
  const viewerToken = signSessionToken(
    { tenantId: "t-1", login: "bob", role: "viewer", exp: Date.now() + 60_000 },
    sessionSecret
  );

  const listReq = new Request("https://ocr.workers.dev/api/repos", {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const listRes = await handleDashboardRequest(listReq, new URL(listReq.url), {
    store: fakeStore,
    dispatcher: fakeDispatcher,
    masterKey,
    sessionSecret,
  });
  assert.equal(listRes?.status, 200);
  const listJson = (await listRes!.json()) as { repositories: Array<{ settings: { byok: Record<string, unknown> } }> };
  assert.equal(listJson.repositories[0].settings.byok.has_api_key, true);
  assert.equal(listJson.repositories[0].settings.byok.encrypted_api_key, undefined);

  const viewerPatchReq = new Request("https://ocr.workers.dev/api/repos/r-1", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  const viewerPatchRes = await handleDashboardRequest(viewerPatchReq, new URL(viewerPatchReq.url), {
    store: fakeStore,
    dispatcher: fakeDispatcher,
    masterKey,
    sessionSecret,
  });
  assert.equal(viewerPatchRes?.status, 403);

  const reindexReq = new Request("https://ocr.workers.dev/api/repos/r-1/reindex", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const reindexRes = await handleDashboardRequest(reindexReq, new URL(reindexReq.url), {
    store: fakeStore,
    dispatcher: fakeDispatcher,
    masterKey,
    sessionSecret,
  });
  assert.equal(reindexRes?.status, 202);
  assert.equal(reindexCount, 1);
});

test("createGitHubAppJwt signs valid RS256 JWT from GitHub PKCS#1 RSA private key", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const escaped = privateKey.replace(/\n/g, "\\n");
  const jwt = await createGitHubAppJwt("123456", escaped);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const verified = crypto
    .createVerify("RSA-SHA256")
    .update(`${parts[0]}.${parts[1]}`)
    .verify(publicKey, Buffer.from(parts[2], "base64url"));
  assert.equal(verified, true);
});
