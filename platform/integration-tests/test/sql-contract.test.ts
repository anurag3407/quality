// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { EMBEDDING_DIM, localHashEmbedding, SCHEMA_SQL, toPgVectorLiteral } from "@quality/shared";

test("SCHEMA_SQL vector dimension matches EMBEDDING_DIM and defines all control-plane/graph/billing tables", () => {
  const vecMatches = Array.from(SCHEMA_SQL.matchAll(/vector\((\d+)\)/g)).map((m) => Number(m[1]));
  assert.ok(vecMatches.length >= 2);
  for (const dim of vecMatches) {
    assert.equal(dim, EMBEDDING_DIM, `Expected vector(${dim}) in SCHEMA_SQL to match EMBEDDING_DIM=${EMBEDDING_DIM}`);
  }

  const sampleVec = localHashEmbedding("sql contract test");
  assert.equal(sampleVec.length, EMBEDDING_DIM);
  assert.ok(toPgVectorLiteral(sampleVec).startsWith("["));

  const requiredTables = [
    "tenants",
    "installations",
    "repositories",
    "review_jobs",
    "repo_graph_nodes",
    "repo_graph_edges",
    "code_chunks",
    "team_memories",
    "comment_feedback",
    "audit_events",
    "users",
    "org_memberships",
    "subscriptions",
    "usage_ledger",
  ];
  for (const tbl of requiredTables) {
    assert.ok(
      new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`).test(SCHEMA_SQL),
      `Missing table ${tbl} in SCHEMA_SQL`
    );
  }

  // Ensure new content_sha256, org_id, symbol_id, and check_run_id columns exist before store queries use them.
  const storeFiles = [
    path.resolve(__dirname, "../../../api/src/store.ts"),
    path.resolve(__dirname, "../../../indexer/src/graph-store.ts"),
    path.resolve(__dirname, "../../../worker/src/feedback-worker.ts"),
    path.resolve(__dirname, "../../../worker/src/review-worker.ts"),
  ];
  const combinedSource = storeFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  for (const col of ["content_sha256", "symbol_id", "target_symbol_id", "check_run_id", "vcs_provider", "usage_ledger"]) {
    assert.ok(SCHEMA_SQL.includes(col), `SCHEMA_SQL missing ${col}`);
    assert.ok(combinedSource.includes(col), `Store SQL doesn't reference ${col}`);
  }
});
