// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { PostgresControlPlaneStore } from "@quality/api/dist/src/store";
import { PostgresGraphStore } from "@quality/indexer/dist/src/graph-store";
import { createPool, EMBEDDING_DIM, ensureSchema, localHashEmbedding, QUEUE_NAMES } from "@quality/shared";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

const dbUrl = process.env.INTEGRATION_DATABASE_URL;
const redisUrl = process.env.INTEGRATION_REDIS_URL;
const requireLive = process.env.REQUIRE_LIVE_INTEGRATION === "1";

test(
  "Live Postgres (pgvector) + Redis (BullMQ) integration: schema, CTE blast-radius, RRF search, RBAC, and queue",
  { skip: !dbUrl || !redisUrl ? (requireLive ? false : "Set INTEGRATION_DATABASE_URL & INTEGRATION_REDIS_URL to run live DB/Redis tests") : false },
  async () => {
    assert.ok(dbUrl && redisUrl, "INTEGRATION_DATABASE_URL and INTEGRATION_REDIS_URL must be set when REQUIRE_LIVE_INTEGRATION=1");

    const pool = createPool(dbUrl);
    const redis = new IORedis(redisUrl, { maxRetriesPerRequest: null });

    try {
      await ensureSchema(pool);
      await ensureSchema(pool); // idempotent re-run

      const cpStore = new PostgresControlPlaneStore(pool);
      const graphStore = new PostgresGraphStore(pool);

      const { tenantId } = await cpStore.syncInstallation({
        installationId: 9001,
        accountId: 9001,
        accountLogin: "live-org",
        accountType: "Organization",
        repositories: [
          { repoId: "live-r1", fullName: "live-org/core", defaultBranch: "main" },
          { repoId: "live-r2", fullName: "live-org/edge", defaultBranch: "main" },
        ],
      });

      await graphStore.replaceFileIndex(
        "live-r1",
        "src/auth.ts",
        [{ symbolId: "src/auth#verify", symbolName: "verify", symbolKind: "function", signature: "verify()", startLine: 1, endLine: 3, exported: true }],
        [],
        [{ symbolName: "verify", startLine: 1, endLine: 3, content: "export function verify() { return true; }", contentSha256: "sha-verify", embedding: localHashEmbedding("verify auth token", EMBEDDING_DIM) }],
        tenantId
      );
      await graphStore.replaceFileIndex(
        "live-r2",
        "src/gateway.ts",
        [],
        [{ sourceSymbol: "proxy", sourceSymbolId: "src/gateway#proxy", targetSymbol: "verify", targetSymbolId: "src/auth#verify", edgeKind: "calls", lineNumber: 12 }],
        [],
        tenantId
      );

      const blast = await graphStore.queryBlastRadius("live-r1", ["src/auth.ts"], tenantId);
      assert.ok(blast.some((b) => b.dependents?.some((d) => d.includes("live-org/edge:src/gateway.ts:12"))));

      const hits = await graphStore.semanticSearch("live-r1", "verify auth", 5);
      assert.ok(hits.length >= 1);

      const cached = await graphStore.getExistingChunkEmbeddings("live-r1", "src/auth.ts");
      assert.ok(cached.has("sha-verify"));

      await cpStore.connectVcsRepository({
        tenantId,
        vcsProvider: "gitlab",
        fullName: "live-org/gl-service",
        defaultBranch: "main",
        settings: {},
      });
      await cpStore.upsertOrgMembership({ tenantId, userLogin: "sec-admin", role: "admin" });
      const members = await cpStore.listOrgMembers(tenantId);
      assert.ok(members.some((m) => m.login === "sec-admin" && m.role === "admin"));

      const queueName = `${QUEUE_NAMES.REVIEW}-it-${crypto.randomUUID().slice(0, 6)}`;
      const q = new Queue(queueName, { connection: redis });
      let processedJobId = "";
      const worker = new Worker(
        queueName,
        async (job) => {
          processedJobId = String(job.id);
          return { ok: true };
        },
        { connection: redis }
      );
      await q.add("review", { hello: "world" }, { jobId: "job-it-1" });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(processedJobId, "job-it-1");
      await worker.close();
      await q.obliterate({ force: true }).catch(() => undefined);
      await q.close();
    } finally {
      await redis.quit().catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  }
);
