// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

export const QUEUE_NAMES = {
  REVIEW: "quality-review-jobs",
  THREAD_REPLY: "quality-thread-reply-jobs",
  INDEX: "quality-index-jobs",
  FEEDBACK_SYNC: "quality-feedback-sync-jobs",
} as const;

export type VCSProviderKind = "github" | "gitlab" | "bitbucket";

export interface BYOKCredentials {
  provider?: string;
  protocol?: string;
  url?: string;
  model?: string;
  apiKey: string;
  authHeader?: string;
}

export interface RepositorySettings {
  effort?: "low" | "medium" | "high";
  language?: string;
  route_severity_below?: string;
  route_categories?: string;
  resolve_outdated?: "true" | "false" | "report";
  checkpoint_range?: boolean;
  incremental?: boolean;
  sast_enabled?: boolean;
  linters?: string[];
  verify_command?: string;
  verify_timeout_seconds?: number;
  max_tokens_budget?: number;
  timeout_minutes?: number;
  custom_rules?: unknown;
  vcs_auth?: {
    base_url?: string;
    encrypted_token?: string;
    token_type?: "github_app" | "gitlab_pat" | "gitlab_oauth" | "bitbucket_token";
    webhook_secret_encrypted?: string;
  };
  merge_gate?: {
    block_on_severity?: "critical" | "high" | "none";
    require_sast_pass?: boolean;
  };
  issue_tracker?: {
    provider?: "linear" | "jira";
    base_url?: string;
    email?: string;
    encrypted_token?: string;
  };
  byok?: {
    provider?: string;
    protocol?: string;
    url?: string;
    model?: string;
    auth_header?: string;
    encrypted_api_key?: string;
  };
}

export interface ReviewJobPayload {
  jobId: string;
  tenantId: string;
  installationId: number;
  vcsProvider?: VCSProviderKind;
  repoId: string; // GitHub numeric or string repo id stored in DB
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch: string;
  prNumber: number;
  prTitle?: string;
  prBody?: string;
  headRepoFullName?: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  trigger: "pull_request" | "issue_comment" | "manual";
  triggeredBy?: string;
  settings: RepositorySettings;
}

export interface ThreadReplyJobPayload {
  jobId: string;
  tenantId: string;
  installationId: number;
  vcsProvider?: VCSProviderKind;
  repoId: string;
  owner: string;
  repo: string;
  fullName: string;
  headRepoFullName?: string;
  prNumber: number;
  commentId: number;
  discussionId?: string;
  inReplyToId?: number;
  threadRootId?: number;
  path: string;
  line?: number;
  startLine?: number;
  diffHunk?: string;
  authorLogin: string;
  authorAssociation: string;
  body: string;
  headRef?: string;
  headSha?: string;
  settings: RepositorySettings;
}

export interface FeedbackSyncJobPayload {
  jobId: string;
  tenantId: string;
  installationId: number;
  vcsProvider?: VCSProviderKind;
  repoId: string;
  owner: string;
  repo: string;
  fullName: string;
  prNumber: number;
  merged: boolean;
  headSha: string;
  settings: RepositorySettings;
}

export interface IndexJobPayload {
  jobId: string;
  tenantId: string;
  orgId?: string;
  installationId: number;
  vcsProvider?: VCSProviderKind;
  repoId: string;
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch: string;
  beforeSha?: string;
  afterSha: string;
  mode: "full" | "incremental";
  settings?: RepositorySettings;
}

export interface BlastRadiusItem {
  file: string;
  symbol?: string;
  kind?: string;
  callers?: string[];
  dependents?: string[];
  summary?: string;
}

export interface SASTFinding {
  tool?: string;
  rule_id?: string;
  severity?: string;
  path: string;
  start_line?: number;
  end_line?: number;
  message: string;
}

export interface TeamMemoryContext {
  id?: string;
  path_glob?: string;
  rule_text: string;
  polarity?: "positive" | "negative";
  suppress?: boolean;
  confidence?: number;
  source_pr?: number;
}

export interface ContextFilePayload {
  repo_id: string;
  pr_number: number;
  graph_endpoint?: string;
  graph_token?: string;
  blast_radius?: BlastRadiusItem[];
  sast_findings?: SASTFinding[];
  team_memories?: TeamMemoryContext[];
  negative_memories?: TeamMemoryContext[];
}

export interface WalkthroughResult {
  summary: string;
  diagram?: string;
  files?: Array<{
    path: string;
    change_type: string;
    summary: string;
  }>;
}
