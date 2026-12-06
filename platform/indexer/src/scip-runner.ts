// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import fs from "fs/promises";
import path from "path";
import { ExtractedEdge, ExtractedNode } from "./ast-parser";

export interface SCIPOccurrence {
  range: [number, number, number] | [number, number, number, number];
  symbol: string;
  symbol_roles?: number; // bit 0 (1) = Definition
}

export interface SCIPSymbolInfo {
  symbol: string;
  documentation?: string[];
  kind?: number;
  display_name?: string;
}

export interface SCIPDocument {
  relative_path: string;
  occurrences?: SCIPOccurrence[];
  symbols?: SCIPSymbolInfo[];
}

export interface SCIPIndexJSON {
  documents?: SCIPDocument[];
}

const SCIP_DEFINITION_ROLE = 1;

function shortNameFromScipSymbol(symbol: string): string {
  const cleaned = symbol.replace(/[`()[\].#]+$/g, "");
  const parts = cleaned.split(/[/.#]/).filter(Boolean);
  return parts[parts.length - 1] || symbol;
}

/**
 * Parses a SCIP JSON index (such as `index.scip.json` produced by `scip print --json`
 * or `scip-typescript`/`scip-go` pipelines) into per-file type-resolved nodes and edges.
 */
export function parseSCIPIndexJSON(
  scip: SCIPIndexJSON
): Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }> {
  const perFile = new Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }>();
  const definitions = new Map<string, { file: string; startLine: number; name: string }>();

  for (const doc of scip.documents || []) {
    const filePath = doc.relative_path;
    if (!filePath) continue;
    const entry = perFile.get(filePath) || { nodes: [], edges: [] };

    const infoMap = new Map<string, SCIPSymbolInfo>();
    for (const s of doc.symbols || []) {
      infoMap.set(s.symbol, s);
    }

    for (const occ of doc.occurrences || []) {
      const startLine = (occ.range[0] ?? 0) + 1;
      const isDef = Boolean((occ.symbol_roles || 0) & SCIP_DEFINITION_ROLE);
      const name = infoMap.get(occ.symbol)?.display_name || shortNameFromScipSymbol(occ.symbol);
      if (isDef) {
        definitions.set(occ.symbol, { file: filePath, startLine, name });
        entry.nodes.push({
          symbolId: occ.symbol,
          symbolName: name,
          symbolKind: "symbol",
          signature: infoMap.get(occ.symbol)?.documentation?.[0] || name,
          startLine,
          endLine: startLine,
          exported: !occ.symbol.startsWith("local "),
        });
      }
    }
    perFile.set(filePath, entry);
  }

  // Second pass: resolve cross-file references into typed edges.
  for (const doc of scip.documents || []) {
    const filePath = doc.relative_path;
    if (!filePath) continue;
    const entry = perFile.get(filePath)!;
    for (const occ of doc.occurrences || []) {
      const isDef = Boolean((occ.symbol_roles || 0) & SCIP_DEFINITION_ROLE);
      if (isDef || occ.symbol.startsWith("local ")) continue;
      const def = definitions.get(occ.symbol);
      if (!def || def.file === filePath) continue;
      entry.edges.push({
        sourceSymbol: "<scip>",
        sourceSymbolId: `${filePath}#<module>`,
        targetSymbol: def.name,
        targetSymbolId: occ.symbol,
        edgeKind: "calls",
        lineNumber: (occ.range[0] ?? 0) + 1,
      });
    }
  }

  return perFile;
}

export async function loadOptionalSCIPIndex(repoDir: string): Promise<Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }> | null> {
  const candidates = [
    path.join(repoDir, ".quality", "index.scip.json"),
    path.join(repoDir, "index.scip.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as SCIPIndexJSON;
      return parseSCIPIndexJSON(parsed);
    } catch {
      // File not present or unreadable; fall through.
    }
  }
  return null;
}
