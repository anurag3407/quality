// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import { BlastRadiusItem, generateEmbedding, toPgVectorLiteral } from "@quality/shared";
import { ExtractedChunk, ExtractedEdge, ExtractedNode } from "./ast-parser";

export interface IndexedChunkInput extends ExtractedChunk {
  embedding: number[];
}

export interface CallerReference {
  source_file: string;
  source_symbol: string;
  target_symbol: string;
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
  replaceFileIndex(
    repoId: string,
    filePath: string,
    nodes: ExtractedNode[],
    edges: ExtractedEdge[],
    chunks: IndexedChunkInput[]
  ): Promise<void>;
  deleteFileIndex(repoId: string, filePath: string): Promise<void>;
  updateLastIndexedSha(repoId: string, sha: string): Promise<void>;
  queryBlastRadius(repoId: string, paths: string[]): Promise<BlastRadiusItem[]>;
  queryCallers(repoId: string, symbol: string, path?: string): Promise<CallerReference[]>;
  semanticSearch(repoId: string, query: string, topK?: number): Promise<SearchHit[]>;
}

export class PostgresGraphStore implements GraphStore {
  constructor(private readonly pool: Pool) {}

  async replaceFileIndex(
    repoId: string,
    filePath: string,
    nodes: ExtractedNode[],
    edges: ExtractedEdge[],
    chunks: IndexedChunkInput[]
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM repo_graph_nodes WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);
      await client.query(`DELETE FROM repo_graph_edges WHERE repo_id = $1 AND source_file = $2`, [repoId, filePath]);
      await client.query(`DELETE FROM code_chunks WHERE repo_id = $1 AND file_path = $2`, [repoId, filePath]);

      for (const n of nodes) {
        await client.query(
          `INSERT INTO repo_graph_nodes (repo_id, file_path, symbol_name, symbol_kind, signature, start_line, end_line, exported)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (repo_id, file_path, symbol_name, symbol_kind, start_line) DO UPDATE
           SET signature = EXCLUDED.signature, end_line = EXCLUDED.end_line, exported = EXCLUDED.exported`,
          [repoId, filePath, n.symbolName, n.symbolKind, n.signature, n.startLine, n.endLine, n.exported]
        );
      }

      for (const e of edges) {
        await client.query(
          `INSERT INTO repo_graph_edges (repo_id, source_file, source_symbol, target_symbol, edge_kind, line_number)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [repoId, filePath, e.sourceSymbol, e.targetSymbol, e.edgeKind, e.lineNumber]
        );
      }

      for (const c of chunks) {
        await client.query(
          `INSERT INTO code_chunks (repo_id, file_path, symbol_name, start_line, end_line, content, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
           ON CONFLICT (repo_id, file_path, start_line, end_line) DO UPDATE
           SET symbol_name = EXCLUDED.symbol_name, content = EXCLUDED.content, embedding = EXCLUDED.embedding`,
          [repoId, filePath, c.symbolName, c.startLine, c.endLine, c.content, toPgVectorLiteral(c.embedding)]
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

  async queryBlastRadius(repoId: string, paths: string[]): Promise<BlastRadiusItem[]> {
    if (paths.length === 0) return [];
    const symbolsRes = await this.pool.query<{ file_path: string; symbol_name: string; symbol_kind: string }>(
      `SELECT file_path, symbol_name, symbol_kind
       FROM repo_graph_nodes
       WHERE repo_id = $1 AND file_path = ANY($2::text[])`,
      [repoId, paths]
    );
    const items: BlastRadiusItem[] = [];
    for (const sym of symbolsRes.rows) {
      const callersRes = await this.pool.query<{ source_file: string; source_symbol: string; line_number: number }>(
        `SELECT DISTINCT source_file, source_symbol, line_number
         FROM repo_graph_edges
         WHERE repo_id = $1 AND target_symbol = $2 AND source_file <> $3
         LIMIT 25`,
        [repoId, sym.symbol_name, sym.file_path]
      );
      if (callersRes.rows.length === 0) continue;
      const callers = callersRes.rows.map((r) => `${r.source_file}:${r.line_number} (${r.source_symbol || "module"})`);
      const dependents = Array.from(new Set(callersRes.rows.map((r) => r.source_file)));
      items.push({
        file: sym.file_path,
        symbol: sym.symbol_name,
        kind: sym.symbol_kind,
        callers,
        dependents,
        summary: `${callers.length} cross-file reference(s) across ${dependents.length} file(s)`,
      });
    }
    return items;
  }

  async queryCallers(repoId: string, symbol: string, filePath?: string): Promise<CallerReference[]> {
    const res = await this.pool.query<CallerReference>(
      `SELECT source_file, source_symbol, target_symbol, edge_kind, line_number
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

  async semanticSearch(repoId: string, query: string, topK = 10): Promise<SearchHit[]> {
    const vec = await generateEmbedding(query);
    const res = await this.pool.query<SearchHit>(
      `SELECT file_path, symbol_name, start_line, end_line, content,
              (1 - (embedding <=> $2::vector)) AS score
       FROM code_chunks
       WHERE repo_id = $1
       ORDER BY embedding <=> $2::vector ASC
       LIMIT $3`,
      [repoId, toPgVectorLiteral(vec), topK]
    );
    return res.rows;
  }
}
