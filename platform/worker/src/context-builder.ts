// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import fs from "fs/promises";
import { minimatch } from "minimatch";
import { Pool } from "pg";
import {
  BlastRadiusItem,
  ContextFilePayload,
  SASTFinding,
  TeamMemoryContext,
} from "@quality/shared";

export interface ContextBuildOptions {
  repoId: string;
  tenantId: string;
  prNumber: number;
  changedFiles: string[];
  contextFilePath: string;
  indexerUrl?: string;
  indexerToken?: string;
  pool?: Pool;
  sastFindings?: SASTFinding[];
  memoriesOverride?: TeamMemoryContext[];
}

export async function fetchBlastRadius(
  indexerUrl: string | undefined,
  indexerToken: string | undefined,
  repoId: string,
  changedFiles: string[]
): Promise<BlastRadiusItem[]> {
  if (!indexerUrl || changedFiles.length === 0) return [];
  try {
    const res = await fetch(`${indexerUrl.replace(/\/+$/, "")}/internal/graph/blast-radius`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(indexerToken ? { Authorization: `Bearer ${indexerToken}` } : {}),
      },
      body: JSON.stringify({ repo_id: repoId, paths: changedFiles }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { items?: BlastRadiusItem[] };
    return Array.isArray(data.items) ? data.items : [];
  } catch {
    return [];
  }
}

export async function fetchMatchingTeamMemories(
  pool: Pool | undefined,
  repoId: string,
  orgId: string,
  changedFiles: string[]
): Promise<TeamMemoryContext[]> {
  if (!pool) return [];
  const res = await pool.query<{
    id: string;
    path_glob: string;
    rule_text: string;
    polarity: "positive" | "negative";
    confidence: number;
    source_pr: number | null;
  }>(
    `SELECT id, path_glob, rule_text, polarity, confidence, source_pr
     FROM team_memories
     WHERE active = TRUE
       AND (repo_id = $1 OR (repo_id IS NULL AND org_id = $2))
     ORDER BY confidence DESC, created_at DESC
     LIMIT 100`,
    [repoId, orgId]
  );

  return res.rows
    .filter((row) => matchesGlob(row.path_glob, changedFiles))
    .map((row) => ({
      id: row.id,
      path_glob: row.path_glob,
      rule_text: row.rule_text,
      polarity: row.polarity,
      suppress: row.polarity === "negative",
      confidence: row.confidence,
      source_pr: row.source_pr ?? undefined,
    }));
}

function matchesGlob(glob: string, changedFiles: string[]): boolean {
  const pattern = (glob || "*").trim();
  if (!pattern || pattern === "*" || pattern === "**" || changedFiles.length === 0) {
    return true;
  }
  return changedFiles.some((f) => minimatch(f, pattern, { dot: true }));
}

export async function buildAndWriteContextFile(opts: ContextBuildOptions): Promise<ContextFilePayload> {
  const [blastRadius, dbMemories] = await Promise.all([
    fetchBlastRadius(opts.indexerUrl, opts.indexerToken, opts.repoId, opts.changedFiles),
    opts.memoriesOverride
      ? Promise.resolve(opts.memoriesOverride)
      : fetchMatchingTeamMemories(opts.pool, opts.repoId, opts.tenantId, opts.changedFiles),
  ]);

  const positive: TeamMemoryContext[] = [];
  const negative: TeamMemoryContext[] = [];
  for (const m of dbMemories) {
    if (m.suppress || m.polarity === "negative") {
      negative.push({ ...m, polarity: "negative", suppress: true });
    } else {
      positive.push({ ...m, polarity: "positive" });
    }
  }

  const payload: ContextFilePayload = {
    repo_id: opts.repoId,
    pr_number: opts.prNumber,
    ...(opts.indexerUrl ? { graph_endpoint: opts.indexerUrl } : {}),
    ...(opts.indexerToken ? { graph_token: opts.indexerToken } : {}),
    blast_radius: blastRadius,
    sast_findings: opts.sastFindings || [],
    team_memories: positive,
    negative_memories: negative,
  };

  await fs.writeFile(opts.contextFilePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return payload;
}
