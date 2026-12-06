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
  full_name TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_indexed_sha TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS review_jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  tokens_used BIGINT NOT NULL DEFAULT 0,
  comments_posted INTEGER NOT NULL DEFAULT 0,
  summary_url TEXT,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_review_jobs_repo_pr ON review_jobs (repo_id, pr_number, created_at DESC);

CREATE TABLE IF NOT EXISTS repo_graph_nodes (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  symbol_kind TEXT NOT NULL,
  signature TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  exported BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (repo_id, file_path, symbol_name, symbol_kind, start_line)
);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_symbol ON repo_graph_nodes (repo_id, symbol_name);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_file ON repo_graph_nodes (repo_id, file_path);

CREATE TABLE IF NOT EXISTS repo_graph_edges (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  source_file TEXT NOT NULL,
  source_symbol TEXT,
  target_symbol TEXT NOT NULL,
  target_file TEXT,
  edge_kind TEXT NOT NULL,
  line_number INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target ON repo_graph_edges (repo_id, target_symbol);
CREATE INDEX IF NOT EXISTS idx_graph_edges_source ON repo_graph_edges (repo_id, source_file);

CREATE TABLE IF NOT EXISTS code_chunks (
  id BIGSERIAL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(repo_id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  symbol_name TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding vector(384) NOT NULL,
  UNIQUE (repo_id, file_path, start_line, end_line)
);
CREATE INDEX IF NOT EXISTS idx_code_chunks_repo ON code_chunks (repo_id, file_path);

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
  embedding vector(384) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_team_memories_repo ON team_memories (repo_id, org_id, active);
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
