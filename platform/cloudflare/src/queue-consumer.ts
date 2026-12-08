// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import { BYOKCredentials } from "@quality/shared/edge";
import { processFeedbackSyncJob, processThreadReplyJob } from "@quality/worker/edge";
import { QueueMessagePayload } from "./dispatcher.js";
import { WorkerEnv } from "./env.js";
import { mintGitHubInstallationToken } from "./github-app.js";

export async function handleQueueBatch(
  batch: MessageBatch<QueueMessagePayload>,
  env: WorkerEnv,
  pool: Pool,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<void> {
  const masterKey = env.QUALITY_MASTER_KEY || "";
  const appId = env.GITHUB_APP_ID || "";
  const privateKey = env.GITHUB_APP_PRIVATE_KEY || "";
  const appSlug = env.GITHUB_APP_SLUG || "quality";

  const defaultLLM: BYOKCredentials | undefined = env.OCR_LLM_TOKEN
    ? {
        apiKey: env.OCR_LLM_TOKEN,
        url: env.OCR_LLM_URL,
        model: env.OCR_LLM_MODEL,
        protocol: env.OCR_LLM_PROTOCOL,
        authHeader: env.OCR_LLM_AUTH_HEADER,
      }
    : undefined;

  const mintToken = async (installationId: number): Promise<string> => {
    return mintGitHubInstallationToken(appId, privateKey, installationId, fetchImpl);
  };

  for (const msg of batch.messages) {
    const body = msg.body;
    try {
      if (body.kind === "thread_reply") {
        await processThreadReplyJob(body.payload, {
          pool,
          masterKey,
          appId,
          privateKey,
          appSlug,
          defaultLLM,
          mintToken,
          fetchImpl,
        });
      } else if (body.kind === "feedback_sync") {
        await processFeedbackSyncJob(body.payload, {
          pool,
          masterKey,
          appId,
          privateKey,
          appSlug,
          defaultLLM,
          mintToken,
          fetchImpl,
        });
      }
      msg.ack();
    } catch (err) {
      console.error("[cloudflare:queue] job failed:", err);
      msg.retry();
    }
  }
}
