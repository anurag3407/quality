// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

export interface WorkerSecrets {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GITLAB_WEBHOOK_SECRET?: string;
  BITBUCKET_WEBHOOK_SECRET?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITHUB_RUNNER_TOKEN?: string;
  QUALITY_MASTER_KEY?: string;
  SESSION_SECRET?: string;
  INTERNAL_SERVICE_TOKEN?: string;
  OCR_LLM_TOKEN?: string;
  OCR_LLM_AUTH_HEADER?: string;
  DATABASE_URL?: string;
}

export type WorkerEnv = Omit<
  Env,
  | "GITHUB_APP_SLUG"
  | "GITHUB_APP_INSTALL_URL"
  | "WEB_BASE_URL"
  | "GITHUB_RUNNER_REPO"
  | "GITHUB_RUNNER_WORKFLOW"
  | "GITHUB_RUNNER_REF"
  | "EMBEDDING_PROVIDER"
  | "OCR_LLM_PROTOCOL"
  | "OCR_LLM_URL"
  | "OCR_LLM_MODEL"
  | "AUTO_INDEX_ENABLED"
  | "HYPERDRIVE"
  | "JOBS_QUEUE"
  | "AI"
  | "ASSETS"
> &
  WorkerSecrets & {
    GITHUB_APP_SLUG?: string;
    GITHUB_APP_INSTALL_URL?: string;
    WEB_BASE_URL?: string;
    GITHUB_RUNNER_REPO?: string;
    GITHUB_RUNNER_WORKFLOW?: string;
    GITHUB_RUNNER_REF?: string;
    EMBEDDING_PROVIDER?: string;
    OCR_LLM_PROTOCOL?: string;
    OCR_LLM_URL?: string;
    OCR_LLM_MODEL?: string;
    AUTO_INDEX_ENABLED?: string;
    HYPERDRIVE?: Hyperdrive;
    JOBS_QUEUE?: Queue;
    AI?: Ai;
    ASSETS?: Fetcher;
  };
