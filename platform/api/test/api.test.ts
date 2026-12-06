// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  decryptSecret,
  FeedbackSyncJobPayload,
  IndexJobPayload,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared";
import { signSessionToken } from "../src/auth";
import { JobDispatcher } from "../src/queue";
import { buildApp } from "../src/server";
import {
  AuditEventRow,
  CommentFeedbackRow,
  ControlPlaneStore,
  OrgMemberRow,
  RepositoryRow,
  ReviewJobRow,
  SubscriptionRow,
  TeamMemoryRow,
  TenantRow,
  UsageLedgerRow,
} from "../src/store";

class InMemoryStore implements ControlPlaneStore {
  tenants = new Map<string, TenantRow>();
  installations = new Map<number, { tenantId: string; status: string }>();
  repos = new Map<string, RepositoryRow>();
  jobs = new Map<string, ReviewJobRow>();
  memories = new Map<string, TeamMemoryRow>();
  feedback: CommentFeedbackRow[] = [];
  audits: AuditEventRow[] = [];
  members = new Map<string, OrgMemberRow[]>();
  subscriptions = new Map<string, SubscriptionRow>();
  usageLedger = new Map<string, UsageLedgerRow[]>();

  async syncInstallation(input: {
    installationId: number;
    accountId: number;
    accountLogin: string;
    accountType: string;
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>;
  }) {
    const tenantId = `gh-${input.accountId}`;
    this.tenants.set(tenantId, {
      id: tenantId,
      github_account_id: input.accountId,
      account_login: input.accountLogin,
      account_type: input.accountType,
      plan: "free",
      monthly_token_limit: 5_000_000,
      tokens_used_this_month: 0,
    });
    this.installations.set(input.installationId, { tenantId, status: "active" });
    for (const r of input.repositories) {
      this.repos.set(r.repoId, {
        repo_id: r.repoId,
        tenant_id: tenantId,
        installation_id: input.installationId,
        full_name: r.fullName,
        default_branch: r.defaultBranch || "main",
        enabled: true,
        settings: {},
        last_indexed_sha: null,
      });
    }
    return { tenantId };
  }

  async setInstallationStatus(installationId: number, status: "active" | "suspended" | "deleted") {
    const cur = this.installations.get(installationId);
    if (cur) cur.status = status;
  }

  async addInstallationRepositories(
    installationId: number,
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>
  ) {
    const inst = this.installations.get(installationId);
    if (!inst) return null;
    for (const r of repositories) {
      this.repos.set(r.repoId, {
        repo_id: r.repoId,
        tenant_id: inst.tenantId,
        installation_id: installationId,
        full_name: r.fullName,
        default_branch: r.defaultBranch || "main",
        enabled: true,
        settings: {},
        last_indexed_sha: null,
      });
    }
    return { tenantId: inst.tenantId };
  }

  async removeInstallationRepositories(repoIds: string[]) {
    for (const id of repoIds) {
      const r = this.repos.get(id);
      if (r) r.enabled = false;
    }
  }

  async getRepositoryById(repoId: string) {
    return this.repos.get(repoId) || null;
  }
  async getRepositoryByFullName(fullName: string) {
    for (const r of this.repos.values()) if (r.full_name === fullName) return r;
    return null;
  }
  async getInstallationStatus(installationId: number) {
    return this.installations.get(installationId)?.status || null;
  }
  async getTenant(tenantId: string) {
    return this.tenants.get(tenantId) || null;
  }
  async upsertTenantFromOAuth(input: { accountId: number; accountLogin: string; accountType: string }) {
    const id = `gh-${input.accountId}`;
    const existing = this.tenants.get(id);
    if (existing) return existing;
    const row: TenantRow = {
      id,
      github_account_id: input.accountId,
      account_login: input.accountLogin,
      account_type: input.accountType,
      plan: "free",
      monthly_token_limit: 5_000_000,
      tokens_used_this_month: 0,
    };
    this.tenants.set(id, row);
    return row;
  }
  async listRepositoriesForTenant(tenantId: string) {
    return Array.from(this.repos.values()).filter((r) => r.tenant_id === tenantId);
  }
  async updateRepository(repoId: string, tenantId: string, patch: { enabled?: boolean; settings?: any }) {
    const r = this.repos.get(repoId);
    if (!r || r.tenant_id !== tenantId) return null;
    if (patch.enabled !== undefined) r.enabled = patch.enabled;
    if (patch.settings !== undefined) r.settings = patch.settings;
    return r;
  }
  async supersedeQueuedReviewJobs(repoId: string, prNumber: number) {
    const superseded: string[] = [];
    for (const j of this.jobs.values()) {
      if (j.repo_id === repoId && j.pr_number === prNumber && j.status === "queued") {
        j.status = "superseded";
        superseded.push(j.id);
      }
    }
    return superseded;
  }
  async createReviewJob(input: { id: string; repoId: string; prNumber: number; headSha: string }) {
    this.jobs.set(input.id, {
      id: input.id,
      repo_id: input.repoId,
      pr_number: input.prNumber,
      head_sha: input.headSha,
      status: "queued",
      tokens_used: 0,
      comments_posted: 0,
      summary_url: null,
      error_message: null,
      started_at: null,
      finished_at: null,
      created_at: new Date().toISOString(),
    });
  }
  async listReviewJobs(repoId: string) {
    return Array.from(this.jobs.values()).filter((j) => j.repo_id === repoId);
  }
  async listTeamMemories(repoId: string) {
    return Array.from(this.memories.values()).filter((m) => m.repo_id === repoId);
  }
  async createTeamMemory(input: any) {
    const row: TeamMemoryRow = {
      id: `mem-${this.memories.size + 1}`,
      repo_id: input.repoId,
      org_id: input.orgId,
      path_glob: input.pathGlob,
      rule_text: input.ruleText,
      polarity: input.polarity,
      source_pr: input.sourcePr ?? null,
      source_comment_id: input.sourceCommentId ?? null,
      confidence: input.confidence ?? 0.9,
      active: true,
      created_at: new Date().toISOString(),
    };
    this.memories.set(row.id, row);
    return row;
  }
  async updateTeamMemory(memoryId: string, tenantId: string, patch: any) {
    const m = this.memories.get(memoryId);
    if (!m || m.org_id !== tenantId) return null;
    Object.assign(m, patch);
    return m;
  }
  async deleteTeamMemory(memoryId: string, tenantId: string) {
    const m = this.memories.get(memoryId);
    if (!m || m.org_id !== tenantId) return false;
    this.memories.delete(memoryId);
    return true;
  }
  async listCommentFeedback(repoId: string) {
    return this.feedback.filter((f) => f.repo_id === repoId);
  }
  async recordAuditEvent(input: {
    tenantId: string;
    actorLogin: string;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }) {
    this.audits.push({
      id: `aud-${this.audits.length + 1}`,
      tenant_id: input.tenantId,
      actor_login: input.actorLogin,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      metadata: input.metadata || {},
      created_at: new Date().toISOString(),
    });
  }
  async listAuditEvents(tenantId: string) {
    return this.audits.filter((a) => a.tenant_id === tenantId);
  }
  async upsertOrgMembership(input: { tenantId: string; userLogin: string; githubUserId?: number; role: any }) {
    const list = this.members.get(input.tenantId) || [];
    const existing = list.find((m) => m.login === input.userLogin);
    if (existing) {
      existing.role = input.role;
      return existing;
    }
    const row: OrgMemberRow = {
      tenant_id: input.tenantId,
      user_id: `usr-${input.userLogin}`,
      login: input.userLogin,
      role: input.role,
      created_at: new Date().toISOString(),
    };
    list.push(row);
    this.members.set(input.tenantId, list);
    return row;
  }
  async listOrgMembers(tenantId: string) {
    return this.members.get(tenantId) || [];
  }
  async connectVcsRepository(input: any) {
    const repoId = input.externalId || `${input.vcsProvider}-${this.repos.size + 1}`;
    const row: RepositoryRow = {
      repo_id: repoId,
      tenant_id: input.tenantId,
      installation_id: -1,
      vcs_provider: input.vcsProvider,
      full_name: input.fullName,
      default_branch: input.defaultBranch || "main",
      enabled: true,
      settings: input.settings || {},
      last_indexed_sha: null,
    };
    this.repos.set(repoId, row);
    return row;
  }
  async upsertSubscription(input: any) {
    const row: SubscriptionRow = {
      tenant_id: input.tenantId,
      stripe_customer_id: input.stripeCustomerId || null,
      stripe_subscription_id: input.stripeSubscriptionId || null,
      plan: input.plan,
      status: input.status,
      seat_limit: input.seatLimit,
      monthly_token_limit: input.monthlyTokenLimit,
      updated_at: new Date().toISOString(),
    };
    this.subscriptions.set(input.tenantId, row);
    const t = this.tenants.get(input.tenantId);
    if (t) {
      t.plan = input.plan;
      t.monthly_token_limit = input.monthlyTokenLimit;
    }
    return row;
  }
  async getSubscription(tenantId: string) {
    return this.subscriptions.get(tenantId) || null;
  }
  async listUsageLedger(tenantId: string) {
    return this.usageLedger.get(tenantId) || [];
  }
}

class MemoryDispatcher implements JobDispatcher {
  reviews: Array<{ payload: ReviewJobPayload; superseded: string[] }> = [];
  threadReplies: ThreadReplyJobPayload[] = [];
  indexes: IndexJobPayload[] = [];
  feedbackSyncs: FeedbackSyncJobPayload[] = [];
  async enqueueReview(payload: ReviewJobPayload, superseded: string[]) {
    this.reviews.push({ payload, superseded });
  }
  async enqueueThreadReply(payload: ThreadReplyJobPayload) {
    this.threadReplies.push(payload);
  }
  async enqueueIndex(payload: IndexJobPayload) {
    this.indexes.push(payload);
  }
  async enqueueFeedbackSync(payload: FeedbackSyncJobPayload) {
    this.feedbackSyncs.push(payload);
  }
  async close() {}
}

function signWebhook(body: string, secret: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

test("API webhooks enforce HMAC, sync installations, supersede PR jobs, gate commands, and encrypt BYOK keys", async () => {
  const store = new InMemoryStore();
  const dispatcher = new MemoryDispatcher();
  const webhookSecret = "whsec-test-123";
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const sessionSecret = "sess-secret";

  const app = buildApp({
    store,
    dispatcher,
    webhookSecret,
    appSlug: "quality",
    masterKey,
    sessionSecret,
    fetchPullRequestDetails: async () => ({
      baseRef: "main",
      baseSha: "base111",
      headSha: "head222",
      defaultBranch: "main",
    }),
    fetchReviewCommentParent: async (_inst, _o, _r, id) =>
      id === 501
        ? { authorLogin: "quality[bot]", authorType: "Bot", body: "Flagged issue <!-- ocr-1-1-abc -->" }
        : { authorLogin: "human", authorType: "User", body: "Random comment" },
  });

  // 1. Reject bad signature
  const badSig = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": "sha256=deadbeef" },
    payload: "{}",
  });
  assert.equal(badSig.statusCode, 401);

  // 2. installation.created syncs repo and enqueues initial index job
  const installBody = JSON.stringify({
    action: "created",
    installation: { id: 42, account: { id: 1001, login: "acme", type: "Organization" } },
    repositories: [{ id: 777, full_name: "acme/web", default_branch: "main" }],
  });
  const installRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "installation",
      "x-hub-signature-256": signWebhook(installBody, webhookSecret),
    },
    payload: installBody,
  });
  assert.equal(installRes.statusCode, 200);
  assert.equal(dispatcher.indexes.length, 1);
  assert.equal(dispatcher.indexes[0].mode, "full");

  // 3. pull_request opened then synchronize supersedes first job
  const prOpen = JSON.stringify({
    action: "opened",
    repository: { id: 777, full_name: "acme/web" },
    pull_request: { number: 12, draft: false, base: { ref: "main", sha: "aaa" }, head: { sha: "bbb" } },
    sender: { login: "alice" },
  });
  const res1 = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signWebhook(prOpen, webhookSecret),
    },
    payload: prOpen,
  });
  assert.equal(res1.statusCode, 202);
  const firstJobId = res1.json().jobId;

  const prSync = JSON.stringify({
    action: "synchronize",
    repository: { id: 777, full_name: "acme/web" },
    pull_request: { number: 12, draft: false, base: { ref: "main", sha: "aaa" }, head: { sha: "ccc" } },
    sender: { login: "alice" },
  });
  const res2 = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signWebhook(prSync, webhookSecret),
    },
    payload: prSync,
  });
  assert.equal(res2.statusCode, 202);
  assert.deepEqual(res2.json().superseded, [firstJobId]);
  assert.equal(store.jobs.get(firstJobId)?.status, "superseded");

  // 4. issue_comment slash command gated by author_association
  const unauthorizedComment = JSON.stringify({
    action: "created",
    repository: { id: 777, full_name: "acme/web" },
    issue: { number: 12, pull_request: {} },
    comment: { body: "/quality", author_association: "NONE", user: { login: "stranger", type: "User" } },
    sender: { login: "stranger", type: "User" },
  });
  const unauthRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-hub-signature-256": signWebhook(unauthorizedComment, webhookSecret),
    },
    payload: unauthorizedComment,
  });
  assert.equal(unauthRes.json().ignored, "unauthorized_association");

  const memberComment = JSON.stringify({
    action: "created",
    repository: { id: 777, full_name: "acme/web" },
    issue: { number: 12, pull_request: {} },
    comment: { body: "/quality", author_association: "MEMBER", user: { login: "bob", type: "User" } },
    sender: { login: "bob", type: "User" },
  });
  const memberRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-hub-signature-256": signWebhook(memberComment, webhookSecret),
    },
    payload: memberComment,
  });
  assert.equal(memberRes.statusCode, 202);
  assert.equal(dispatcher.reviews.length, 3);

  // 5. pull_request_review_comment ignores bots and routes quality replies
  const botReply = JSON.stringify({
    action: "created",
    repository: { id: 777, full_name: "acme/web" },
    pull_request: { number: 12, head: { sha: "ccc" } },
    comment: { id: 901, in_reply_to_id: 501, body: "bot reply", user: { login: "quality[bot]", type: "Bot" } },
    sender: { login: "quality[bot]", type: "Bot" },
  });
  const botRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request_review_comment",
      "x-hub-signature-256": signWebhook(botReply, webhookSecret),
    },
    payload: botReply,
  });
  assert.equal(botRes.json().ignored, "bot_comment");

  const humanReply = JSON.stringify({
    action: "created",
    repository: { id: 777, full_name: "acme/web" },
    pull_request: { number: 12, head: { sha: "ccc" } },
    comment: {
      id: 902,
      in_reply_to_id: 501,
      path: "src/app.ts",
      line: 10,
      body: "@quality learn: gateway validates auth tokens",
      author_association: "MEMBER",
      user: { login: "bob", type: "User" },
    },
    sender: { login: "bob", type: "User" },
  });
  const replyRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request_review_comment",
      "x-hub-signature-256": signWebhook(humanReply, webhookSecret),
    },
    payload: humanReply,
  });
  assert.equal(replyRes.statusCode, 202);
  assert.equal(dispatcher.threadReplies.length, 1);

  // 6. push to default branch triggers incremental index
  const pushMain = JSON.stringify({
    ref: "refs/heads/main",
    before: "aaa",
    after: "ddd1234567890",
    repository: { id: 777, full_name: "acme/web" },
  });
  const pushRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-hub-signature-256": signWebhook(pushMain, webhookSecret),
    },
    payload: pushMain,
  });
  assert.equal(pushRes.statusCode, 202);
  assert.equal(dispatcher.indexes.length, 2);
  assert.equal(dispatcher.indexes[1].mode, "incremental");

  // 7. Dashboard BYOK encryption & memories CRUD
  const token = signSessionToken({ tenantId: "gh-1001", login: "acme", exp: Date.now() + 60_000 }, sessionSecret);
  const patchRes = await app.inject({
    method: "PATCH",
    url: "/api/repos/777",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({
      settings: {
        effort: "high",
        byok: { provider: "openai", model: "gpt-4o", apiKey: "sk-super-secret" },
      },
    }),
  });
  assert.equal(patchRes.statusCode, 200);
  const sanitized = patchRes.json().repository;
  assert.equal(sanitized.settings.byok.has_api_key, true);
  assert.equal(sanitized.settings.byok.encrypted_api_key, undefined);
  assert.equal(sanitized.settings.byok.apiKey, undefined);

  const storedEncrypted = store.repos.get("777")!.settings.byok!.encrypted_api_key!;
  assert.equal(decryptSecret(storedEncrypted, masterKey, "tenant:gh-1001"), "sk-super-secret");

  const memCreate = await app.inject({
    method: "POST",
    url: "/api/repos/777/memories",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({ path_glob: "api/**", rule_text: "Use zod schemas", polarity: "positive" }),
  });
  assert.equal(memCreate.statusCode, 201);
  const memId = memCreate.json().memory.id;

  const memList = await app.inject({
    method: "GET",
    url: "/api/repos/777/memories",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(memList.json().memories.length, 1);

  const memDel = await app.inject({
    method: "DELETE",
    url: `/api/memories/${memId}`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(memDel.statusCode, 200);

  // 8. pull_request closed triggers feedback sync job
  const prClosed = JSON.stringify({
    action: "closed",
    repository: { id: 777, full_name: "acme/web" },
    pull_request: { number: 12, merged: true, head: { sha: "ccc" } },
  });
  const closedRes = await app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signWebhook(prClosed, webhookSecret),
    },
    payload: prClosed,
  });
  assert.equal(closedRes.statusCode, 202);
  assert.equal(dispatcher.feedbackSyncs.length, 1);

  // 9. GitLab & Bitbucket webhooks + issue_tracker encryption + audit log + metrics
  const glPayload = JSON.stringify({
    object_kind: "merge_request",
    project: { id: 777, path_with_namespace: "acme/web", default_branch: "main" },
    object_attributes: {
      iid: 20,
      action: "open",
      title: "ENG-99 fix",
      target_branch: "main",
      diff_refs: { base_sha: "111", head_sha: "222" },
    },
    user: { username: "alice" },
  });
  const glRes = await app.inject({
    method: "POST",
    url: "/webhooks/gitlab",
    headers: { "content-type": "application/json", "x-gitlab-token": webhookSecret, "x-gitlab-event": "Merge Request Hook" },
    payload: glPayload,
  });
  assert.equal(glRes.statusCode, 202);
  assert.equal(glRes.json().provider, "gitlab");

  const bbPayload = JSON.stringify({
    repository: { full_name: "acme/web", mainbranch: { name: "main" } },
    pullrequest: {
      id: 21,
      title: "Bitbucket PR",
      destination: { branch: { name: "main" }, commit: { hash: "aaa" } },
      source: { commit: { hash: "bbb" } },
    },
    actor: { nickname: "bob" },
  });
  const bbRes = await app.inject({
    method: "POST",
    url: "/webhooks/bitbucket",
    headers: {
      "content-type": "application/json",
      "x-event-key": "pullrequest:created",
      "x-hub-signature": signWebhook(bbPayload, webhookSecret),
    },
    payload: bbPayload,
  });
  assert.equal(bbRes.statusCode, 202);
  assert.equal(bbRes.json().provider, "bitbucket");

  const trackerPatch = await app.inject({
    method: "PATCH",
    url: "/api/repos/777",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({
      settings: {
        merge_gate: { block_on_severity: "high", require_sast_pass: true },
        issue_tracker: { provider: "linear", token: "lin_secret_token" },
      },
    }),
  });
  assert.equal(trackerPatch.statusCode, 200);
  assert.equal(trackerPatch.json().repository.settings.issue_tracker.has_token, true);
  assert.equal(trackerPatch.json().repository.settings.issue_tracker.encrypted_token, undefined);

  const auditRes = await app.inject({
    method: "GET",
    url: "/api/audit",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(auditRes.statusCode, 200);
  assert.ok(auditRes.json().events.length >= 4);

  const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(metricsRes.statusCode, 200);
  assert.ok(metricsRes.body.includes("quality_webhooks_accepted_total"));

  // 10. Org RBAC + Stripe billing webhook + Connect GitLab VCS repository
  const memberToken = signSessionToken(
    { tenantId: "gh-1001", login: "viewer-user", role: "member", exp: Date.now() + 60_000 },
    sessionSecret
  );
  const deniedPatch = await app.inject({
    method: "PATCH",
    url: "/api/repos/777",
    headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
    payload: JSON.stringify({ enabled: false }),
  });
  assert.equal(deniedPatch.statusCode, 403);

  const deniedAudit = await app.inject({
    method: "GET",
    url: "/api/audit",
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert.equal(deniedAudit.statusCode, 403);

  const addMemberRes = await app.inject({
    method: "POST",
    url: "/api/org/members",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({ login: "dev2", role: "admin" }),
  });
  assert.equal(addMemberRes.statusCode, 201);
  assert.equal(addMemberRes.json().member.role, "admin");

  const connectVcsRes = await app.inject({
    method: "POST",
    url: "/api/repos/connect-vcs",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({
      vcs_provider: "gitlab",
      full_name: "acme/gitlab-api",
      default_branch: "main",
      base_url: "https://gitlab.acme.internal",
      token: "glpat-super-secret",
    }),
  });
  assert.equal(connectVcsRes.statusCode, 201);
  assert.equal(connectVcsRes.json().repository.settings.vcs_auth.has_vcs_token, true);
  assert.equal(connectVcsRes.json().repository.settings.vcs_auth.encrypted_token, undefined);

  const stripePayload = JSON.stringify({
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        customer: "cus_123",
        subscription: "sub_456",
        status: "active",
        metadata: { tenant_id: "gh-1001", plan: "pro" },
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  const stripeSig = crypto.createHmac("sha256", webhookSecret).update(`${ts}.${stripePayload}`).digest("hex");
  const stripeRes = await app.inject({
    method: "POST",
    url: "/webhooks/stripe",
    headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${stripeSig}` },
    payload: stripePayload,
  });
  assert.equal(stripeRes.statusCode, 200);
  assert.equal(stripeRes.json().plan, "pro");

  const billingRes = await app.inject({
    method: "GET",
    url: "/api/billing",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(billingRes.statusCode, 200);
  assert.equal(billingRes.json().tenant.monthly_token_limit, 50_000_000);
  assert.equal(billingRes.json().subscription.plan, "pro");
});
