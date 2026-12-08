// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import http from "http";
import path from "path";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import {
  createPool,
  defaultMetrics,
  ensureSchema,
  FeedbackSyncJobPayload,
  QUEUE_NAMES,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared";
import { processFeedbackSyncJob } from "./feedback-worker";
import { processReviewJob } from "./review-worker";
import { probeAvailableLinters } from "./sast";
import { processThreadReplyJob } from "./thread-worker";
import { verifyPatchedFilesIfConfigured } from "./verify-command";

async function main(): Promise<void> {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  const databaseUrl = process.env.DATABASE_URL;
  const pool = databaseUrl ? createPool(databaseUrl) : undefined;
  if (pool) {
    await ensureSchema(pool);
  }

  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const binaryPath = process.env.QUALITY_BINARY_PATH || path.resolve(__dirname, "../../../../dist/quality");
  const masterKey = process.env.QUALITY_MASTER_KEY || "";
  const appId = process.env.GITHUB_APP_ID || "";
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY || "";
  const appSlug = process.env.GITHUB_APP_SLUG || "quality";
  const indexerUrl = process.env.INDEXER_URL;
  const indexerToken = process.env.INTERNAL_SERVICE_TOKEN;

  const defaultLLM = process.env.OCR_LLM_TOKEN
    ? {
        apiKey: process.env.OCR_LLM_TOKEN,
        url: process.env.OCR_LLM_URL,
        model: process.env.OCR_LLM_MODEL,
        protocol: process.env.OCR_LLM_PROTOCOL,
        authHeader: process.env.OCR_LLM_AUTH_HEADER,
      }
    : undefined;

  const reviewWorker = new Worker<ReviewJobPayload>(
    QUEUE_NAMES.REVIEW,
    async (job) => {
      return processReviewJob(job.data, {
        pool,
        masterKey,
        binaryPath,
        appId,
        privateKey,
        appSlug,
        indexerUrl,
        indexerToken,
        defaultLLM,
      });
    },
    {
      connection,
      concurrency: Number(process.env.WORKER_CONCURRENCY || 4),
    }
  );

  reviewWorker.on("failed", (job, err) => {
    console.error(`[worker] review job ${job?.id} failed:`, err);
  });

  const threadWorker = new Worker<ThreadReplyJobPayload>(
    QUEUE_NAMES.THREAD_REPLY,
    async (job) => {
      return processThreadReplyJob(job.data, {
        pool,
        masterKey,
        appId,
        privateKey,
        appSlug,
        indexerUrl,
        indexerToken,
        defaultLLM,
        verifyPatchFiles: verifyPatchedFilesIfConfigured,
      });
    },
    {
      connection,
      concurrency: Number(process.env.WORKER_CONCURRENCY || 4),
    }
  );

  threadWorker.on("failed", (job, err) => {
    console.error(`[worker] thread job ${job?.id} failed:`, err);
  });

  const feedbackWorker = new Worker<FeedbackSyncJobPayload>(
    QUEUE_NAMES.FEEDBACK_SYNC,
    async (job) => {
      return processFeedbackSyncJob(job.data, {
        pool,
        masterKey,
        appId,
        privateKey,
        appSlug,
        defaultLLM,
      });
    },
    {
      connection,
      concurrency: Number(process.env.WORKER_CONCURRENCY || 2),
    }
  );

  feedbackWorker.on("failed", (job, err) => {
    console.error(`[worker] feedback job ${job?.id} failed:`, err);
  });

  const metricsPort = Number(process.env.WORKER_METRICS_PORT || 9091);
  probeAvailableLinters().catch(() => undefined);
  http
    .createServer((req, res) => {
      if (req.url === "/metrics") {
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
        res.end(defaultMetrics.render());
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    })
    .listen(metricsPort, "0.0.0.0");

  console.log(
    `[worker] listening on queues ${QUEUE_NAMES.REVIEW}, ${QUEUE_NAMES.THREAD_REPLY}, ${QUEUE_NAMES.FEEDBACK_SYNC} (metrics :${metricsPort})`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[worker] fatal:", err);
    process.exit(1);
  });
}
