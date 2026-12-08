// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";

export const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  github_account_id BIGINT UNIQUE NOT NULL,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'Organization',
  plan TEXT NOT NULL DEFAULT 'free',
  encrypted_llm_credentials TEXT,
  monthly_token_limit BIGINT NOT NULL DEFAULT 5000000,
  tokens_used_this_month BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS installations (
  installation_id BIGINT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_login TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS repositories (
  repo_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id BIGINT NOT NULL REFERENCES installations(installation_id) ON DELETE CASCADE,
  vcs_provider TEXT NOT NULL DEFAULT 'github',
  full_name TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_indexed_sha TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS vcs_provider TEXT NOT NULL DEFAULT 'github';

CREATE TABLE IF NOT EXISTS review_jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  tokens_used BIGINT NOT NULL DEFAULT 0,
  comments_posted INTEGER NOT NULL DEFAULT 0,
  summary_url TEXT,
  check_run_id BIGINT,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS check_run_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_review_jobs_repo_pr ON review_jobs (repo_id, pr_number, created_at DESC);

CREATE TABLE IF NOT EXISTS repo_graph_nodes (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  org_id TEXT,
  file_path TEXT NOT NULL,
  symbol_id TEXT,
  symbol_name TEXT NOT NULL,
  symbol_kind TEXT NOT NULL,
  package_name TEXT,
  signature TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  exported BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (repo_id, file_path, symbol_name, symbol_kind, start_line)
);
ALTER TABLE repo_graph_nodes ADD COLUMN IF NOT EXISTS org_id TEXT;
ALTER TABLE repo_graph_nodes ADD COLUMN IF NOT EXISTS symbol_id TEXT;
ALTER TABLE repo_graph_nodes ADD COLUMN IF NOT EXISTS package_name TEXT;
CREATE INDEX IF NOT EXISTS idx_graph_nodes_symbol ON repo_graph_nodes (repo_id, symbol_name);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_symbol_id ON repo_graph_nodes (repo_id, symbol_id);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_org_pkg ON repo_graph_nodes (org_id, package_name, exported);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_file ON repo_graph_nodes (repo_id, file_path);

CREATE TABLE IF NOT EXISTS repo_graph_edges (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  source_file TEXT NOT NULL,
  source_symbol TEXT,
  source_symbol_id TEXT,
  target_symbol TEXT NOT NULL,
  target_symbol_id TEXT,
  target_file TEXT,
  edge_kind TEXT NOT NULL,
  line_number INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE repo_graph_edges ADD COLUMN IF NOT EXISTS source_symbol_id TEXT;
ALTER TABLE repo_graph_edges ADD COLUMN IF NOT EXISTS target_symbol_id TEXT;
CREATE INDEX IF NOT EXISTS idx_graph_edges_target ON repo_graph_edges (repo_id, target_symbol);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target_id ON repo_graph_edges (repo_id, target_symbol_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_source ON repo_graph_edges (repo_id, source_file);

CREATE TABLE IF NOT EXISTS code_chunks (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  symbol_name TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL DEFAULT '',
  embedding vector(1024) NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(file_path, '') || ' ' || coalesce(symbol_name, '') || ' ' || content)
  ) STORED,
  UNIQUE (repo_id, file_path, start_line, end_line)
);
ALTER TABLE code_chunks ADD COLUMN IF NOT EXISTS content_sha256 TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_code_chunks_repo ON code_chunks (repo_id, file_path);
CREATE INDEX IF NOT EXISTS idx_code_chunks_tsv ON code_chunks USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_code_chunks_hnsw ON code_chunks USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS team_memories (
  id TEXT PRIMARY KEY,
  repo_id TEXT REFERENCES repositories(repo_id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  path_glob TEXT NOT NULL DEFAULT '*',
  rule_text TEXT NOT NULL,
  polarity TEXT NOT NULL DEFAULT 'positive',
  source_pr INTEGER,
  source_comment_id BIGINT,
  confidence REAL NOT NULL DEFAULT 0.9,
  embedding vector(1024) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_team_memories_repo ON team_memories (repo_id, org_id, active);

CREATE TABLE IF NOT EXISTS comment_feedback (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  github_comment_id BIGINT NOT NULL,
  path TEXT NOT NULL,
  category TEXT,
  severity TEXT,
  comment_excerpt TEXT NOT NULL,
  reactions_plus INTEGER NOT NULL DEFAULT 0,
  reactions_minus INTEGER NOT NULL DEFAULT 0,
  resolved_by_human BOOLEAN NOT NULL DEFAULT FALSE,
  merged_without_fix BOOLEAN NOT NULL DEFAULT FALSE,
  fixed_in_pr BOOLEAN NOT NULL DEFAULT FALSE,
  signal_score REAL NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (repo_id, github_comment_id)
);
CREATE INDEX IF NOT EXISTS idx_comment_feedback_repo ON comment_feedback (repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_login TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant ON audit_events (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_user_id BIGINT UNIQUE,
  login TEXT NOT NULL UNIQUE,
  email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS org_memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'active',
  seat_limit INTEGER NOT NULL DEFAULT 5,
  monthly_token_limit BIGINT NOT NULL DEFAULT 5000000,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  repo_id TEXT REFERENCES repositories(repo_id) ON DELETE SET NULL,
  job_id TEXT NOT NULL,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_tenant ON usage_ledger (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dispatched_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export function createPool(connectionString = process.env.DATABASE_URL): Pool {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }
  return new Pool({ connectionString });
}

export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(SCHEMA_SQL);
}
