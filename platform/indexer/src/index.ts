// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { createAppAuth } from "@octokit/auth-app";
import { createPool, ensureSchema, IndexJobPayload, QUEUE_NAMES } from "@quality/shared";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import { PostgresGraphStore } from "./graph-store";
import { indexRepository } from "./repo-indexer";
import { buildIndexerApp } from "./server";

async function main(): Promise<void> {
  const pool = createPool(process.env.DATABASE_URL);
  await ensureSchema(pool);
  const store = new PostgresGraphStore(pool);

  const redis = new IORedis(process.env.REDIS_URL || "redis://localhost:6379", { maxRetriesPerRequest: null });
  const appId = process.env.GITHUB_APP_ID || "";
  const privateKey = (process.env.GITHUB_APP_PRIVATE_KEY || "").replace(/\\n/g, "\n");

  const mintToken = async (installationId: number): Promise<string> => {
    const auth = createAppAuth({ appId, privateKey, installationId });
    const { token } = await auth({ type: "installation" });
    return token;
  };

  const worker = new Worker<IndexJobPayload>(
    QUEUE_NAMES.INDEX,
    async (job) => indexRepository(job.data, { store, mintToken }),
    { connection: redis, concurrency: Number(process.env.INDEXER_CONCURRENCY || 2) }
  );
  worker.on("failed", (job, err) => {
    console.error(`[indexer] job ${job?.id} failed:`, err);
  });

  const app = buildIndexerApp({
    store,
    internalToken: process.env.INTERNAL_SERVICE_TOKEN,
  });
  const port = Number(process.env.PORT || 8081);
  await app.listen({ host: "0.0.0.0", port });
  console.log(`[indexer] listening on :${port}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[indexer] fatal:", err);
    process.exit(1);
  });
}
