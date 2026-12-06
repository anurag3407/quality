// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import {
  BlastRadiusItem,
  generateEmbedding,
  isNeuralEmbeddingsEnabled,
  toPgVectorLiteral,
} from "@quality/shared";
import { ExtractedChunk, ExtractedEdge, ExtractedNode } from "./ast-parser";

export interface IndexedChunkInput extends ExtractedChunk {
  embedding: number[];
}

export interface CallerReference {
  source_file: string;
  source_symbol: string;
  target_symbol: string;
  target_symbol_id?: string | null;
  edge_kind: string;
  line_number: number;
}

export interface SearchHit {
  file_path: string;
  symbol_name: string | null;
  start_line: number;
  end_line: number;
  content: string;
  score: number;
}

export interface GraphStore {
  getExistingChunkEmbeddings?(repoId: string, filePath: string): Promise<Map<string, number[]>>;
  replaceFileIndex(
    repoId: string,
    filePath: string,
    nodes: ExtractedNode[],
    edges: ExtractedEdge[],
    chunks: IndexedChunkInput[],
    orgId?: string
  ): Promise<void>;
  deleteFileIndex(repoId: string, filePath: string): Promise<void>;
  updateLastIndexedSha(repoId: string, sha: string): Promise<void>;
  queryBlastRadius(repoId: string, paths: string[], orgId?: string): Promise<BlastRadiusItem[]>;
  queryCallers(repoId: string, symbol: string, path?: string): Promise<CallerReference[]>;
  semanticSearch(repoId: string, query: string, topK?: number): Promise<SearchHit[]>;
}

export class PostgresGraphStore implements GraphStore {
  constructor(private readonly pool: Pool) {}

  async getExistingChunkEmbeddings(repoId: string, filePath: string): Promise<Map<string, number[]>> {
    const res = await this.pool.query<{ content_sha256: string; embedding_text: string }>(
      `SELECT content_sha256, embedding::text AS embedding_text
       FROM code_chunks
       WHERE repo_id = $1 AND file_path = $2 AND content_sha256 <> ''`,
      [repoId, filePath]
    );
    const out = new Map<string, number[]>();
    for (const row of res.rows) {
      const nums = row.embedding_text
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((n) => Number(n));
      if (nums.length > 0 && nums.every((n) => Number.isFinite(n))) {
        out.set(row.content_sha256, nums);
      }
    }
    return out;
  }

  async replaceFileIndex(
    repoId: string,
    filePath: string,
    nodes: ExtractedNode[],
    edges: ExtractedEdge[],
    chunks: IndexedChunkInput[],
    orgId?: string
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM repo_graph_nodes WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);
      await client.query(`DELETE FROM repo_graph_edges WHERE repo_id = $1 AND source_file = $2`, [repoId, filePath]);
      await client.query(`DELETE FROM code_chunks WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);

      for (const n of nodes) {
        await client.query(
          `INSERT INTO repo_graph_nodes (repo_id, org_id, file_path, symbol_id, symbol_name, symbol_kind, package_name, signature, start_line, end_line, exported)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (repo_id, file_path, symbol_name, symbol_kind, start_line) DO UPDATE
           SET symbol_id = EXCLUDED.symbol_id, package_name = EXCLUDED.package_name, signature = EXCLUDED.signature, end_line = EXCLUDED.end_line, exported = EXCLUDED.exported`,
          [
            repoId,
            orgId || null,
            filePath,
            n.symbolId || null,
            n.symbolName,
            n.symbolKind,
            n.packageName || null,
            n.signature,
            n.startLine,
            n.endLine,
            n.exported,
          ]
        );
      }

      for (const e of edges) {
        await client.query(
          `INSERT INTO repo_graph_edges (repo_id, source_file, source_symbol, source_symbol_id, target_symbol, target_symbol_id, edge_kind, line_number)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            repoId,
            filePath,
            e.sourceSymbol,
            e.sourceSymbolId || null,
            e.targetSymbol,
            e.targetSymbolId || null,
            e.edgeKind,
            e.lineNumber,
          ]
        );
      }

      for (const c of chunks) {
        await client.query(
          `INSERT INTO code_chunks (repo_id, file_path, symbol_name, start_line, end_line, content, content_sha256, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)
           ON CONFLICT (repo_id, file_path, start_line, end_line) DO UPDATE
           SET symbol_name = EXCLUDED.symbol_name, content = EXCLUDED.content, content_sha256 = EXCLUDED.content_sha256, embedding = EXCLUDED.embedding`,
          [repoId, filePath, c.symbolName, c.startLine, c.endLine, c.content, c.contentSha256 || "", toPgVectorLiteral(c.embedding)]
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteFileIndex(repoId: string, filePath: string): Promise<void> {
    await this.pool.query(`DELETE FROM repo_graph_nodes WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);
    await this.pool.query(`DELETE FROM repo_graph_edges WHERE repo_id = $1 AND source_file = $2`, [repoId, filePath]);
    await this.pool.query(`DELETE FROM code_chunks WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);
  }

  async updateLastIndexedSha(repoId: string, sha: string): Promise<void> {
    await this.pool.query(`UPDATE repositories SET last_indexed_sha = $2, updated_at = NOW() WHERE repo_id = $1`, [
      repoId,
      sha,
    ]);
  }

  async queryBlastRadius(repoId: string, paths: string[], orgId?: string): Promise<BlastRadiusItem[]> {
    if (paths.length === 0) return [];
    const symbolsRes = await this.pool.query<{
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
      // Multi-hop transitive caller traversal up to depth 3, matching qualified symbol_id when available.
      const callersRes = await this.pool.query<{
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

      // Cross-repo org callers if orgId is provided and symbol is exported.
      let crossRepoDependents: string[] = [];
      if (orgId) {
        const crossRes = await this.pool.query<{ full_name: string; source_file: string; line_number: number }>(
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

  async queryCallers(repoId: string, symbol: string, filePath?: string): Promise<CallerReference[]> {
    const qualifiedPrefix = filePath ? `${filePath}#${symbol}` : null;
    const res = await this.pool.query<CallerReference>(
      `SELECT source_file, source_symbol, target_symbol, target_symbol_id, edge_kind, line_number
       FROM repo_graph_edges
       WHERE repo_id = $1
         AND ($3::text IS NULL OR source_file <> $3)
         AND (
           ($4::text IS NOT NULL AND target_symbol_id = $4)
           OR (target_symbol_id IS NULL AND target_symbol = $2)
           OR (target_symbol = $2)
         )
       ORDER BY (CASE WHEN target_symbol_id = $4 THEN 0 ELSE 1 END), source_file ASC, line_number ASC
       LIMIT 50`,
      [repoId, symbol, filePath || null, qualifiedPrefix]
    );
    return res.rows;
  }

  async semanticSearch(repoId: string, query: string, topK = 10): Promise<SearchHit[]> {
    const vec = await generateEmbedding(query);
    const neural = isNeuralEmbeddingsEnabled();
    const vecWeight = neural ? 1.0 : 0.25;
    const ftsWeight = neural ? 1.0 : 2.0;
    // Hybrid Reciprocal Rank Fusion (RRF): blend pgvector cosine rank + tsvector BM25 rank.
    const res = await this.pool.query<SearchHit>(
      `WITH vec_hits AS (
         SELECT id, file_path, symbol_name, start_line, end_line, content,
                ROW_NUMBER() OVER (ORDER BY embedding <=> $2::vector ASC) AS vec_rank
         FROM code_chunks
         WHERE repo_id = $1
         ORDER BY embedding <=> $2::vector ASC
         LIMIT 40
       ),
       fts_hits AS (
         SELECT id, file_path, symbol_name, start_line, end_line, content,
                ROW_NUMBER() OVER (ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', $3)) DESC) AS fts_rank
         FROM code_chunks
         WHERE repo_id = $1 AND search_tsv @@ plainto_tsquery('simple', $3)
         LIMIT 40
       ),
       combined AS (
         SELECT COALESCE(v.file_path, f.file_path) AS file_path,
                COALESCE(v.symbol_name, f.symbol_name) AS symbol_name,
                COALESCE(v.start_line, f.start_line) AS start_line,
                COALESCE(v.end_line, f.end_line) AS end_line,
                COALESCE(v.content, f.content) AS content,
                ($5::real * COALESCE(1.0 / (60.0 + v.vec_rank), 0.0)) +
                ($6::real * COALESCE(1.0 / (60.0 + f.fts_rank), 0.0)) AS score
         FROM vec_hits v
         FULL OUTER JOIN fts_hits f ON v.id = f.id
       )
       SELECT file_path, symbol_name, start_line, end_line, content, score
       FROM combined
       ORDER BY score DESC
       LIMIT $4`,
      [repoId, toPgVectorLiteral(vec), query, topK, vecWeight, ftsWeight]
    );
    return res.rows;
  }
}
