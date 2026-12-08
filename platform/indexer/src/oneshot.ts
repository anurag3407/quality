// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { createPool, ensureSchema, IndexJobPayload } from "@quality/shared";
import { PostgresGraphStore } from "./graph-store";
import { indexRepository } from "./repo-indexer";

interface RemoteIndexJobBundle {
  kind: "index";
  payload: IndexJobPayload;
  installationToken?: string;
}

async function main(): Promise<void> {
  const apiUrl = (process.env.QUALITY_API_URL || "").replace(/\/+$/, "");
  const jobId = process.env.QUALITY_JOB_ID || "";
  const jobToken = process.env.QUALITY_JOB_TOKEN || "";
  if (!apiUrl || !jobId || !jobToken) {
    throw new Error("QUALITY_API_URL, QUALITY_JOB_ID, and QUALITY_JOB_TOKEN are required");
  }

  const res = await fetch(`${apiUrl}/internal/jobs/${encodeURIComponent(jobId)}/payload`, {
    headers: { Authorization: `Bearer ${jobToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch index job payload (${res.status}): ${await res.text()}`);
  }
  const bundle = (await res.json()) as RemoteIndexJobBundle;

  const pool = createPool(process.env.DATABASE_URL);
  try {
    await ensureSchema(pool);
    const store = new PostgresGraphStore(pool);
    const result = await indexRepository(bundle.payload, {
      store,
      mintToken: bundle.installationToken ? async () => bundle.installationToken! : undefined,
      masterKey: process.env.QUALITY_MASTER_KEY || "",
      autoScip: process.env.AUTO_SCIP_ENABLED === "true",
    });

    await fetch(`${apiUrl}/internal/jobs/${encodeURIComponent(jobId)}/complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jobToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "index", status: "completed", result }),
    });
    console.log(`[indexer:oneshot] completed ${bundle.payload.fullName}:`, JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[indexer:oneshot] fatal:", err);
    process.exit(1);
  });
}
