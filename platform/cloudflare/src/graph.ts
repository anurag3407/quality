// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import { BlastRadiusItem, localHashEmbedding, toPgVectorLiteral } from "@quality/shared/edge";

export async function queryBlastRadiusSql(
  pool: Pool,
  repoId: string,
  paths: string[],
  orgId?: string
): Promise<BlastRadiusItem[]> {
  if (paths.length === 0) return [];
  const symbolsRes = await pool.query<{
    file_path: string;
    symbol_id: string | null;
    symbol_name: string;
    symbol_kind: string;
  }>(
    `SELECT file_path, symbol_id, symbol_name, symbol_kind
     FROM repo_graph_nodes
     WHERE repo_id = $1 AND file_path = ANY($2::text[])`,
    [repoId, paths]
  );

  const items: BlastRadiusItem[] = [];
  for (const sym of symbolsRes.rows) {
    const callersRes = await pool.query<{
      source_file: string;
      source_symbol: string;
      line_number: number;
      depth: number;
    }>(
      `WITH RECURSIVE caller_tree AS (
         SELECT e.source_file, e.source_symbol, e.source_symbol_id, e.line_number, 1 AS depth
         FROM repo_graph_edges e
         WHERE e.repo_id = $1
           AND e.source_file <> $4
           AND (
             ($2::text IS NOT NULL AND e.target_symbol_id = $2)
             OR (e.target_symbol_id IS NULL AND e.target_symbol = $3)
             OR ($2::text IS NOT NULL AND e.target_symbol_id LIKE '%' || '#' || $3)
           )
         UNION
         SELECT e2.source_file, e2.source_symbol, e2.source_symbol_id, e2.line_number, ct.depth + 1
         FROM repo_graph_edges e2
         JOIN caller_tree ct
           ON e2.repo_id = $1
           AND ct.depth < 3
           AND ct.source_symbol <> ''
           AND ct.source_symbol <> '<module>'
           AND (
             (ct.source_symbol_id IS NOT NULL AND e2.target_symbol_id = ct.source_symbol_id)
             OR (e2.target_symbol_id IS NULL AND e2.target_symbol = ct.source_symbol)
           )
       )
       SELECT DISTINCT source_file, source_symbol, line_number, MIN(depth) AS depth
       FROM caller_tree
       GROUP BY source_file, source_symbol, line_number
       ORDER BY depth ASC, source_file ASC
       LIMIT 35`,
      [repoId, sym.symbol_id, sym.symbol_name, sym.file_path]
    );

    let crossRepoDependents: string[] = [];
    if (orgId) {
      const crossRes = await pool.query<{ full_name: string; source_file: string; line_number: number }>(
        `SELECT r.full_name, e.source_file, e.line_number
         FROM repo_graph_edges e
         JOIN repositories r ON r.repo_id = e.repo_id
         WHERE r.tenant_id = $1
           AND e.repo_id <> $2
           AND (e.target_symbol = $3 OR ($4::text IS NOT NULL AND e.target_symbol_id = $4))
         LIMIT 15`,
        [orgId, repoId, sym.symbol_name, sym.symbol_id]
      );
      crossRepoDependents = crossRes.rows.map((r) => `${r.full_name}:${r.source_file}:${r.line_number}`);
    }

    if (callersRes.rows.length === 0 && crossRepoDependents.length === 0) continue;
    const callers = [
      ...callersRes.rows.map((r) => `${r.source_file}:${r.line_number} (${r.source_symbol || "module"}, hop=${r.depth})`),
      ...crossRepoDependents,
    ];
    const dependents = Array.from(
      new Set([...callersRes.rows.map((r) => r.source_file), ...crossRepoDependents])
    );
    items.push({
      file: sym.file_path,
      symbol: sym.symbol_name,
      kind: sym.symbol_kind,
      callers,
      dependents,
      summary: `${callers.length} cross-file/transitive reference(s) across ${dependents.length} dependent(s)`,
    });
  }
  return items;
}

export async function queryCallersSql(
  pool: Pool,
  repoId: string,
  symbol: string,
  filePath?: string
): Promise<Array<{ source_file: string; source_symbol: string; target_symbol: string; edge_kind: string; line_number: number }>> {
  const res = await pool.query<{
    source_file: string;
    source_symbol: string;
    target_symbol: string;
    edge_kind: string;
    line_number: number;
  }>(
    `SELECT source_file, COALESCE(source_symbol, '') AS source_symbol, target_symbol, edge_kind, line_number
     FROM repo_graph_edges
     WHERE repo_id = $1
       AND target_symbol = $2
       AND ($3::text IS NULL OR source_file <> $3)
     ORDER BY source_file ASC, line_number ASC
     LIMIT 50`,
    [repoId, symbol, filePath || null]
  );
  return res.rows;
}

export async function semanticSearchSql(
  pool: Pool,
  repoId: string,
  query: string,
  topK = 10,
  embedder?: (text: string) => Promise<number[]>
): Promise<Array<{ file_path: string; symbol_name: string | null; start_line: number; end_line: number; content: string; score: number }>> {
  const vec = embedder ? await embedder(query) : localHashEmbedding(query);
  const res = await pool.query<{
    file_path: string;
    symbol_name: string | null;
    start_line: number;
    end_line: number;
    content: string;
    score: number;
  }>(
    `SELECT file_path, symbol_name, start_line, end_line, content,
            1 - (embedding <=> $2::vector) AS score
     FROM code_chunks
     WHERE repo_id = $1
     ORDER BY embedding <=> $2::vector ASC
     LIMIT $3`,
    [repoId, toPgVectorLiteral(vec), Math.min(25, Math.max(1, topK))]
  );
  return res.rows;
}
