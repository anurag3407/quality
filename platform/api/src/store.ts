// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { Pool } from "pg";
import {
  generateEmbedding,
  RepositorySettings,
  toPgVectorLiteral,
} from "@quality/shared";
import { OrgRole } from "./auth";

export interface TenantRow {
  id: string;
  github_account_id: number;
  account_login: string;
  account_type: string;
  plan: string;
  monthly_token_limit: number;
  tokens_used_this_month: number;
}

export interface CommentFeedbackRow {
  id: string;
  repo_id: string;
  pr_number: number;
  github_comment_id: number;
  path: string;
  category: string | null;
  severity: string | null;
  comment_excerpt: string;
  reactions_plus: number;
  reactions_minus: number;
  resolved_by_human: boolean;
  merged_without_fix: boolean;
  fixed_in_pr: boolean;
  signal_score: number;
  created_at: string;
}

export interface AuditEventRow {
  id: string;
  tenant_id: string;
  actor_login: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface OrgMemberRow {
  tenant_id: string;
  user_id: string;
  login: string;
  role: OrgRole;
  created_at: string;
}

export interface SubscriptionRow {
  tenant_id: string;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  plan: string;
  status: string;
  seat_limit: number;
  monthly_token_limit: number;
  updated_at: string;
}

export interface UsageLedgerRow {
  id: string;
  tenant_id: string;
  repo_id?: string | null;
  job_id: string;
  tokens_used: number;
  cost_micros: number;
  created_at: string;
}

export interface RepositoryRow {
  repo_id: string;
  tenant_id: string;
  installation_id: number;
  vcs_provider?: string;
  full_name: string;
  default_branch: string;
  enabled: boolean;
  settings: RepositorySettings;
  last_indexed_sha: string | null;
}

export interface ReviewJobRow {
  id: string;
  repo_id: string;
  pr_number: number;
  head_sha: string;
  status: string;
  tokens_used: number;
  comments_posted: number;
  summary_url: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface TeamMemoryRow {
  id: string;
  repo_id: string | null;
  org_id: string;
  path_glob: string;
  rule_text: string;
  polarity: "positive" | "negative";
  source_pr: number | null;
  source_comment_id: number | null;
  confidence: number;
  active: boolean;
  created_at: string;
}

export interface ControlPlaneStore {
  syncInstallation(input: {
    installationId: number;
    accountId: number;
    accountLogin: string;
    accountType: string;
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>;
  }): Promise<{ tenantId: string }>;
  setInstallationStatus(installationId: number, status: "active" | "suspended" | "deleted"): Promise<void>;
  addInstallationRepositories(
    installationId: number,
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>
  ): Promise<{ tenantId: string } | null>;
  removeInstallationRepositories(repoIds: string[]): Promise<void>;
  getRepositoryById(repoId: string): Promise<RepositoryRow | null>;
  getRepositoryByFullName(fullName: string): Promise<RepositoryRow | null>;
  getInstallationStatus(installationId: number): Promise<string | null>;
  getTenant(tenantId: string): Promise<TenantRow | null>;
  upsertTenantFromOAuth(input: { accountId: number; accountLogin: string; accountType: string }): Promise<TenantRow>;
  listRepositoriesForTenant(tenantId: string): Promise<RepositoryRow[]>;
  updateRepository(
    repoId: string,
    tenantId: string,
    patch: { enabled?: boolean; settings?: RepositorySettings }
  ): Promise<RepositoryRow | null>;
  supersedeQueuedReviewJobs(repoId: string, prNumber: number): Promise<string[]>;
  createReviewJob(input: { id: string; repoId: string; prNumber: number; headSha: string }): Promise<void>;
  listReviewJobs(repoId: string, limit?: number): Promise<ReviewJobRow[]>;
  listTeamMemories(repoId: string): Promise<TeamMemoryRow[]>;
  createTeamMemory(input: {
    repoId: string;
    orgId: string;
    pathGlob: string;
    ruleText: string;
    polarity: "positive" | "negative";
    sourcePr?: number;
    sourceCommentId?: number;
    confidence?: number;
  }): Promise<TeamMemoryRow>;
  updateTeamMemory(
    memoryId: string,
    tenantId: string,
    patch: { path_glob?: string; rule_text?: string; polarity?: "positive" | "negative"; active?: boolean }
  ): Promise<TeamMemoryRow | null>;
  deleteTeamMemory(memoryId: string, tenantId: string): Promise<boolean>;
  listCommentFeedback(repoId: string, limit?: number): Promise<CommentFeedbackRow[]>;
  recordAuditEvent(input: {
    tenantId: string;
    actorLogin: string;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  listAuditEvents(tenantId: string, limit?: number): Promise<AuditEventRow[]>;
  upsertOrgMembership(input: { tenantId: string; userLogin: string; githubUserId?: number; role: OrgRole }): Promise<OrgMemberRow>;
  listOrgMembers(tenantId: string): Promise<OrgMemberRow[]>;
  connectVcsRepository(input: {
    tenantId: string;
    vcsProvider: "gitlab" | "bitbucket";
    fullName: string;
    defaultBranch: string;
    externalId?: string;
    settings: RepositorySettings;
  }): Promise<RepositoryRow>;
  upsertSubscription(input: {
    tenantId: string;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    plan: string;
    status: string;
    seatLimit: number;
    monthlyTokenLimit: number;
  }): Promise<SubscriptionRow>;
  getSubscription(tenantId: string): Promise<SubscriptionRow | null>;
  listUsageLedger(tenantId: string, limit?: number): Promise<UsageLedgerRow[]>;
}

export class PostgresControlPlaneStore implements ControlPlaneStore {
  constructor(private readonly pool: Pool) {}

  async syncInstallation(input: {
    installationId: number;
    accountId: number;
    accountLogin: string;
    accountType: string;
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>;
  }): Promise<{ tenantId: string }> {
    const tenantId = `gh-${input.accountId}`;
    await this.pool.query(
      `INSERT INTO tenants (id, github_account_id, account_login, account_type)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (github_account_id)
       DO UPDATE SET account_login = EXCLUDED.account_login, account_type = EXCLUDED.account_type, updated_at = NOW()`,
      [tenantId, input.accountId, input.accountLogin, input.accountType]
    );
    const tenantRes = await this.pool.query<{ id: string }>(
      `SELECT id FROM tenants WHERE github_account_id = $1`,
      [input.accountId]
    );
    const resolvedTenantId = tenantRes.rows[0]?.id || tenantId;

    await this.pool.query(
      `INSERT INTO installations (installation_id, tenant_id, account_login, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (installation_id)
       DO UPDATE SET tenant_id = EXCLUDED.tenant_id, account_login = EXCLUDED.account_login, status = 'active', updated_at = NOW()`,
      [input.installationId, resolvedTenantId, input.accountLogin]
    );

    for (const r of input.repositories) {
      await this.pool.query(
        `INSERT INTO repositories (repo_id, tenant_id, installation_id, full_name, default_branch, enabled)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         ON CONFLICT (repo_id)
         DO UPDATE SET full_name = EXCLUDED.full_name, installation_id = EXCLUDED.installation_id, updated_at = NOW()`,
        [r.repoId, resolvedTenantId, input.installationId, r.fullName, r.defaultBranch || "main"]
      );
    }

    return { tenantId: resolvedTenantId };
  }

  async setInstallationStatus(installationId: number, status: "active" | "suspended" | "deleted"): Promise<void> {
    await this.pool.query(
      `UPDATE installations SET status = $2, updated_at = NOW() WHERE installation_id = $1`,
      [installationId, status]
    );
  }

  async addInstallationRepositories(
    installationId: number,
    repositories: Array<{ repoId: string; fullName: string; defaultBranch?: string }>
  ): Promise<{ tenantId: string } | null> {
    const inst = await this.pool.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM installations WHERE installation_id = $1`,
      [installationId]
    );
    const tenantId = inst.rows[0]?.tenant_id;
    if (!tenantId) return null;
    for (const r of repositories) {
      await this.pool.query(
        `INSERT INTO repositories (repo_id, tenant_id, installation_id, full_name, default_branch, enabled)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         ON CONFLICT (repo_id)
         DO UPDATE SET full_name = EXCLUDED.full_name, installation_id = EXCLUDED.installation_id, updated_at = NOW()`,
        [r.repoId, tenantId, installationId, r.fullName, r.defaultBranch || "main"]
      );
    }
    return { tenantId };
  }

  async removeInstallationRepositories(repoIds: string[]): Promise<void> {
    if (repoIds.length === 0) return;
    await this.pool.query(`UPDATE repositories SET enabled = FALSE, updated_at = NOW() WHERE repo_id = ANY($1::text[])`, [repoIds]);
  }

  async getRepositoryById(repoId: string): Promise<RepositoryRow | null> {
    const res = await this.pool.query<RepositoryRow>(`SELECT * FROM repositories WHERE repo_id = $1`, [repoId]);
    return res.rows[0] || null;
  }

  async getRepositoryByFullName(fullName: string): Promise<RepositoryRow | null> {
    const res = await this.pool.query<RepositoryRow>(`SELECT * FROM repositories WHERE full_name = $1`, [fullName]);
    return res.rows[0] || null;
  }

  async getInstallationStatus(installationId: number): Promise<string | null> {
    const res = await this.pool.query<{ status: string }>(
      `SELECT status FROM installations WHERE installation_id = $1`,
      [installationId]
    );
    return res.rows[0]?.status || null;
  }

  async getTenant(tenantId: string): Promise<TenantRow | null> {
    const res = await this.pool.query<TenantRow>(`SELECT * FROM tenants WHERE id = $1`, [tenantId]);
    return res.rows[0] || null;
  }

  async upsertTenantFromOAuth(input: { accountId: number; accountLogin: string; accountType: string }): Promise<TenantRow> {
    const tenantId = `gh-${input.accountId}`;
    const res = await this.pool.query<TenantRow>(
      `INSERT INTO tenants (id, github_account_id, account_login, account_type)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (github_account_id)
       DO UPDATE SET account_login = EXCLUDED.account_login, updated_at = NOW()
       RETURNING *`,
      [tenantId, input.accountId, input.accountLogin, input.accountType]
    );
    return res.rows[0];
  }

  async listRepositoriesForTenant(tenantId: string): Promise<RepositoryRow[]> {
    const res = await this.pool.query<RepositoryRow>(
      `SELECT * FROM repositories WHERE tenant_id = $1 ORDER BY full_name ASC`,
      [tenantId]
    );
    return res.rows;
  }

  async updateRepository(
    repoId: string,
    tenantId: string,
    patch: { enabled?: boolean; settings?: RepositorySettings }
  ): Promise<RepositoryRow | null> {
    const existing = await this.pool.query<RepositoryRow>(
      `SELECT * FROM repositories WHERE repo_id = $1 AND tenant_id = $2`,
      [repoId, tenantId]
    );
    if (!existing.rows[0]) return null;
    const current = existing.rows[0];
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
    const nextSettings = patch.settings !== undefined ? patch.settings : current.settings;

    const updated = await this.pool.query<RepositoryRow>(
      `UPDATE repositories SET enabled = $3, settings = $4::jsonb, updated_at = NOW()
       WHERE repo_id = $1 AND tenant_id = $2
       RETURNING *`,
      [repoId, tenantId, nextEnabled, JSON.stringify(nextSettings)]
    );
    return updated.rows[0] || null;
  }

  async supersedeQueuedReviewJobs(repoId: string, prNumber: number): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `UPDATE review_jobs
       SET status = 'superseded', finished_at = NOW()
       WHERE repo_id = $1 AND pr_number = $2 AND status = 'queued'
       RETURNING id`,
      [repoId, prNumber]
    );
    return res.rows.map((r) => r.id);
  }

  async createReviewJob(input: { id: string; repoId: string; prNumber: number; headSha: string }): Promise<void> {
    await this.pool.query(
      `INSERT INTO review_jobs (id, repo_id, pr_number, head_sha, status)
       VALUES ($1, $2, $3, $4, 'queued')`,
      [input.id, input.repoId, input.prNumber, input.headSha]
    );
  }

  async listReviewJobs(repoId: string, limit = 50): Promise<ReviewJobRow[]> {
    const res = await this.pool.query<ReviewJobRow>(
      `SELECT * FROM review_jobs WHERE repo_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [repoId, limit]
    );
    return res.rows;
  }

  async listTeamMemories(repoId: string): Promise<TeamMemoryRow[]> {
    const res = await this.pool.query<TeamMemoryRow>(
      `SELECT id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, active, created_at
       FROM team_memories
       WHERE repo_id = $1
       ORDER BY created_at DESC`,
      [repoId]
    );
    return res.rows;
  }

  async createTeamMemory(input: {
    repoId: string;
    orgId: string;
    pathGlob: string;
    ruleText: string;
    polarity: "positive" | "negative";
    sourcePr?: number;
    sourceCommentId?: number;
    confidence?: number;
  }): Promise<TeamMemoryRow> {
    const id = `mem-${crypto.randomUUID()}`;
    const vec = await generateEmbedding(input.ruleText);
    const res = await this.pool.query<TeamMemoryRow>(
      `INSERT INTO team_memories (id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, embedding, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::vector, TRUE)
       RETURNING id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, active, created_at`,
      [
        id,
        input.repoId,
        input.orgId,
        input.pathGlob || "*",
        input.ruleText,
        input.polarity,
        input.sourcePr ?? null,
        input.sourceCommentId ?? null,
        input.confidence ?? 0.9,
        toPgVectorLiteral(vec),
      ]
    );
    return res.rows[0];
  }

  async updateTeamMemory(
    memoryId: string,
    tenantId: string,
    patch: { path_glob?: string; rule_text?: string; polarity?: "positive" | "negative"; active?: boolean }
  ): Promise<TeamMemoryRow | null> {
    const existing = await this.pool.query<TeamMemoryRow>(
      `SELECT * FROM team_memories WHERE id = $1 AND org_id = $2`,
      [memoryId, tenantId]
    );
    const cur = existing.rows[0];
    if (!cur) return null;

    const ruleText = patch.rule_text !== undefined ? patch.rule_text : cur.rule_text;
    const vec = patch.rule_text !== undefined ? await generateEmbedding(ruleText) : null;

    const res = await this.pool.query<TeamMemoryRow>(
      `UPDATE team_memories
       SET path_glob = $3,
           rule_text = $4,
           polarity = $5,
           active = $6,
           embedding = COALESCE($7::vector, embedding),
           updated_at = NOW()
       WHERE id = $1 AND org_id = $2
       RETURNING id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, active, created_at`,
      [
        memoryId,
        tenantId,
        patch.path_glob !== undefined ? patch.path_glob : cur.path_glob,
        ruleText,
        patch.polarity !== undefined ? patch.polarity : cur.polarity,
        patch.active !== undefined ? patch.active : cur.active,
        vec ? toPgVectorLiteral(vec) : null,
      ]
    );
    return res.rows[0] || null;
  }

  async deleteTeamMemory(memoryId: string, tenantId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM team_memories WHERE id = $1 AND org_id = $2`,
      [memoryId, tenantId]
    );
    return (res.rowCount || 0) > 0;
  }

  async listCommentFeedback(repoId: string, limit = 50): Promise<CommentFeedbackRow[]> {
    const res = await this.pool.query<CommentFeedbackRow>(
      `SELECT * FROM comment_feedback WHERE repo_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [repoId, limit]
    );
    return res.rows;
  }

  async recordAuditEvent(input: {
    tenantId: string;
    actorLogin: string;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_events (id, tenant_id, actor_login, action, resource_type, resource_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        `aud-${crypto.randomUUID()}`,
        input.tenantId,
        input.actorLogin,
        input.action,
        input.resourceType,
        input.resourceId,
        JSON.stringify(input.metadata || {}),
      ]
    );
  }

  async listAuditEvents(tenantId: string, limit = 50): Promise<AuditEventRow[]> {
    const res = await this.pool.query<AuditEventRow>(
      `SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenantId, limit]
    );
    return res.rows;
  }

  async upsertOrgMembership(input: {
    tenantId: string;
    userLogin: string;
    githubUserId?: number;
    role: OrgRole;
  }): Promise<OrgMemberRow> {
    const userId = input.githubUserId ? `usr-${input.githubUserId}` : `usr-${input.userLogin}`;
    await this.pool.query(
      `INSERT INTO users (id, github_user_id, login)
       VALUES ($1, $2, $3)
       ON CONFLICT (login) DO UPDATE SET github_user_id = COALESCE(EXCLUDED.github_user_id, users.github_user_id)`,
      [userId, input.githubUserId ?? null, input.userLogin]
    );
    const uRes = await this.pool.query<{ id: string }>(`SELECT id FROM users WHERE login = $1`, [input.userLogin]);
    const resolvedUserId = uRes.rows[0]?.id || userId;
    const mRes = await this.pool.query<{ tenant_id: string; user_id: string; role: OrgRole; created_at: string }>(
      `INSERT INTO org_memberships (tenant_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()
       RETURNING tenant_id, user_id, role, created_at`,
      [input.tenantId, resolvedUserId, input.role]
    );
    return { ...mRes.rows[0], login: input.userLogin };
  }

  async listOrgMembers(tenantId: string): Promise<OrgMemberRow[]> {
    const res = await this.pool.query<OrgMemberRow>(
      `SELECT m.tenant_id, m.user_id, u.login, m.role, m.created_at
       FROM org_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.tenant_id = $1
       ORDER BY m.created_at ASC`,
      [tenantId]
    );
    return res.rows;
  }

  async connectVcsRepository(input: {
    tenantId: string;
    vcsProvider: "gitlab" | "bitbucket";
    fullName: string;
    defaultBranch: string;
    externalId?: string;
    settings: RepositorySettings;
  }): Promise<RepositoryRow> {
    // Deterministic negative installation ID for non-GitHub VCS bindings so FK stays satisfied.
    const synthHash = crypto.createHash("sha256").update(`vcs:${input.tenantId}:${input.vcsProvider}`).digest();
    const synthInstId = -1 * (synthHash.readUInt32BE(0) || 1);
    const tenant = await this.getTenant(input.tenantId);
    await this.pool.query(
      `INSERT INTO installations (installation_id, tenant_id, account_login, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (installation_id) DO NOTHING`,
      [synthInstId, input.tenantId, tenant?.account_login || input.tenantId]
    );

    const repoId = input.externalId || `${input.vcsProvider === "gitlab" ? "gl" : "bb"}-${crypto.randomUUID().slice(0, 12)}`;
    const res = await this.pool.query<RepositoryRow>(
      `INSERT INTO repositories (repo_id, tenant_id, installation_id, vcs_provider, full_name, default_branch, enabled, settings)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7::jsonb)
       ON CONFLICT (full_name) DO UPDATE
       SET vcs_provider = EXCLUDED.vcs_provider, default_branch = EXCLUDED.default_branch, settings = EXCLUDED.settings, enabled = TRUE, updated_at = NOW()
       RETURNING *`,
      [repoId, input.tenantId, synthInstId, input.vcsProvider, input.fullName, input.defaultBranch || "main", JSON.stringify(input.settings || {})]
    );
    return res.rows[0];
  }

  async upsertSubscription(input: {
    tenantId: string;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    plan: string;
    status: string;
    seatLimit: number;
    monthlyTokenLimit: number;
  }): Promise<SubscriptionRow> {
    const res = await this.pool.query<SubscriptionRow>(
      `INSERT INTO subscriptions (tenant_id, stripe_customer_id, stripe_subscription_id, plan, status, seat_limit, monthly_token_limit)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id) DO UPDATE
       SET stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, subscriptions.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, subscriptions.stripe_subscription_id),
           plan = EXCLUDED.plan,
           status = EXCLUDED.status,
           seat_limit = EXCLUDED.seat_limit,
           monthly_token_limit = EXCLUDED.monthly_token_limit,
           updated_at = NOW()
       RETURNING *`,
      [
        input.tenantId,
        input.stripeCustomerId || null,
        input.stripeSubscriptionId || null,
        input.plan,
        input.status,
        input.seatLimit,
        input.monthlyTokenLimit,
      ]
    );
    await this.pool.query(
      `UPDATE tenants SET plan = $2, monthly_token_limit = $3, updated_at = NOW() WHERE id = $1`,
      [input.tenantId, input.plan, input.monthlyTokenLimit]
    );
    return res.rows[0];
  }

  async getSubscription(tenantId: string): Promise<SubscriptionRow | null> {
    const res = await this.pool.query<SubscriptionRow>(`SELECT * FROM subscriptions WHERE tenant_id = $1`, [tenantId]);
    return res.rows[0] || null;
  }

  async listUsageLedger(tenantId: string, limit = 50): Promise<UsageLedgerRow[]> {
    const res = await this.pool.query<UsageLedgerRow>(
      `SELECT * FROM usage_ledger WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenantId, limit]
    );
    return res.rows;
  }
}
