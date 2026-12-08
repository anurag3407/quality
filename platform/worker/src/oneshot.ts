// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from "path";
import { BYOKCredentials, ReviewJobPayload, TeamMemoryContext } from "@quality/shared";
import { processReviewJob, WorkerRuntimeDeps } from "./review-worker";

interface RemoteReviewJobBundle {
  kind: "review";
  payload: ReviewJobPayload;
  installationToken?: string;
  memories?: TeamMemoryContext[];
  llmMeta?: {
    provider?: string;
    protocol?: string;
    model?: string;
    authHeader?: string;
  };
}

export interface OneShotReviewEnv {
  apiUrl: string;
  jobId: string;
  jobToken: string;
  binaryPath: string;
  appSlug: string;
  workRoot?: string;
  reviewDepsOverride?: Partial<WorkerRuntimeDeps>;
}

export async function runOneShotReview(
  cfg: OneShotReviewEnv,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<void> {
  const base = cfg.apiUrl.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${cfg.jobToken}`,
    "Content-Type": "application/json",
  };

  const payloadRes = await fetchImpl(`${base}/internal/jobs/${encodeURIComponent(cfg.jobId)}/payload`, {
    method: "GET",
    headers,
  });
  if (!payloadRes.ok) {
    throw new Error(`Failed to fetch job payload (${payloadRes.status}): ${await payloadRes.text()}`);
  }
  const bundle = (await payloadRes.json()) as RemoteReviewJobBundle;

  const llmOverride: BYOKCredentials | undefined = bundle.llmMeta
    ? {
        provider: bundle.llmMeta.provider,
        protocol: bundle.llmMeta.protocol,
        model: bundle.llmMeta.model,
        authHeader: bundle.llmMeta.authHeader,
        url: `${base}/internal/llm-proxy/${encodeURIComponent(cfg.jobId)}`,
        apiKey: cfg.jobToken,
      }
    : undefined;

  let completionBody: Record<string, unknown>;
  try {
    const outcome = await processReviewJob(bundle.payload, {
      masterKey: "",
      binaryPath: cfg.binaryPath,
      appId: "",
      privateKey: "",
      appSlug: cfg.appSlug,
      workRoot: cfg.workRoot,
      indexerUrl: base,
      indexerToken: cfg.jobToken,
      preMintedToken: bundle.installationToken,
      memoriesOverride: bundle.memories,
      llmOverride,
      fetchImpl,
      ...cfg.reviewDepsOverride,
    });
    completionBody = {
      kind: "review",
      status: outcome.status,
      tokensUsed: outcome.tokensUsed,
      commentsPosted: outcome.commentsPosted,
      summaryUrl: outcome.summaryUrl,
    };
  } catch (err) {
    completionBody = {
      kind: "review",
      status: "failed",
      tokensUsed: 0,
      commentsPosted: 0,
      summaryUrl: "",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
    await fetchImpl(`${base}/internal/jobs/${encodeURIComponent(cfg.jobId)}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify(completionBody),
    }).catch(() => undefined);
    throw err;
  }

  const completeRes = await fetchImpl(`${base}/internal/jobs/${encodeURIComponent(cfg.jobId)}/complete`, {
    method: "POST",
    headers,
    body: JSON.stringify(completionBody),
  });
  if (!completeRes.ok) {
    throw new Error(`Failed to report job completion (${completeRes.status}): ${await completeRes.text()}`);
  }
}

async function main(): Promise<void> {
  const apiUrl = process.env.QUALITY_API_URL || "";
  const jobId = process.env.QUALITY_JOB_ID || "";
  const jobToken = process.env.QUALITY_JOB_TOKEN || "";
  if (!apiUrl || !jobId || !jobToken) {
    throw new Error("QUALITY_API_URL, QUALITY_JOB_ID, and QUALITY_JOB_TOKEN are required");
  }
  const binaryPath = process.env.QUALITY_BINARY_PATH || path.resolve(__dirname, "../../../../dist/quality");
  await runOneShotReview({
    apiUrl,
    jobId,
    jobToken,
    binaryPath,
    appSlug: process.env.GITHUB_APP_SLUG || "quality",
    workRoot: process.env.QUALITY_WORK_ROOT,
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[worker:oneshot] fatal:", err);
    process.exit(1);
  });
}
