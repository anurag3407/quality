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

function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let idx = pos;
  while (idx < buf.length) {
    const byte = buf[idx++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: idx };
    shift += 7;
    if (shift > 35) break;
  }
  return { value: result >>> 0, next: idx };
}

function skipWireField(buf: Uint8Array, pos: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, pos).next;
  if (wireType === 1) return Math.min(buf.length, pos + 8);
  if (wireType === 2) {
    const { value: len, next } = readVarint(buf, pos);
    return Math.min(buf.length, next + len);
  }
  if (wireType === 5) return Math.min(buf.length, pos + 4);
  return buf.length;
}

function decodeSCIPOccurrence(buf: Uint8Array): SCIPOccurrence {
  const occ: SCIPOccurrence = { range: [0, 0, 0], symbol: "" };
  const rangeNums: number[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNo === 1 && wireType === 2) {
      const len = readVarint(buf, pos);
      let end = Math.min(buf.length, len.next + len.value);
      let p = len.next;
      while (p < end) {
        const v = readVarint(buf, p);
        rangeNums.push(v.value | 0);
        p = v.next;
      }
      pos = end;
    } else if (fieldNo === 1 && wireType === 0) {
      const v = readVarint(buf, pos);
      rangeNums.push(v.value | 0);
      pos = v.next;
    } else if (fieldNo === 2 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      occ.symbol = Buffer.from(buf.subarray(len.next, pos)).toString("utf8");
    } else if (fieldNo === 3 && wireType === 0) {
      const v = readVarint(buf, pos);
      occ.symbol_roles = v.value | 0;
      pos = v.next;
    } else {
      pos = skipWireField(buf, pos, wireType);
    }
  }
  if (rangeNums.length >= 4) {
    occ.range = [rangeNums[0], rangeNums[1], rangeNums[2], rangeNums[3]];
  } else if (rangeNums.length >= 3) {
    occ.range = [rangeNums[0], rangeNums[1], rangeNums[2]];
  } else if (rangeNums.length > 0) {
    occ.range = [rangeNums[0], rangeNums[1] || 0, rangeNums[2] || 0];
  }
  return occ;
}

function decodeSCIPSymbolInfo(buf: Uint8Array): SCIPSymbolInfo {
  const info: SCIPSymbolInfo = { symbol: "", documentation: [] };
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNo === 1 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      info.symbol = Buffer.from(buf.subarray(len.next, pos)).toString("utf8");
    } else if (fieldNo === 3 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      info.documentation!.push(Buffer.from(buf.subarray(len.next, pos)).toString("utf8"));
    } else if (fieldNo === 7 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      info.display_name = Buffer.from(buf.subarray(len.next, pos)).toString("utf8");
    } else {
      pos = skipWireField(buf, pos, wireType);
    }
  }
  return info;
}

function decodeSCIPDocument(buf: Uint8Array): SCIPDocument {
  const doc: SCIPDocument = { relative_path: "", occurrences: [], symbols: [] };
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNo === 1 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      doc.relative_path = Buffer.from(buf.subarray(len.next, pos)).toString("utf8");
    } else if (fieldNo === 2 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      doc.occurrences!.push(decodeSCIPOccurrence(buf.subarray(len.next, pos)));
    } else if (fieldNo === 3 && wireType === 2) {
      const len = readVarint(buf, pos);
      pos = Math.min(buf.length, len.next + len.value);
      doc.symbols!.push(decodeSCIPSymbolInfo(buf.subarray(len.next, pos)));
    } else {
      pos = skipWireField(buf, pos, wireType);
    }
  }
  return doc;
}

/**
 * Decodes a binary `.scip` protobuf file directly without shelling out to `scip print`.
 */
export function parseSCIPBinaryBuffer(
  buffer: Uint8Array
): Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }> {
  const index: SCIPIndexJSON = { documents: [] };
  let pos = 0;
  while (pos < buffer.length) {
    const tag = readVarint(buffer, pos);
    pos = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNo === 2 && wireType === 2) {
      const len = readVarint(buffer, pos);
      pos = Math.min(buffer.length, len.next + len.value);
      index.documents!.push(decodeSCIPDocument(buffer.subarray(len.next, pos)));
    } else {
      pos = skipWireField(buffer, pos, wireType);
    }
  }
  return parseSCIPIndexJSON(index);
}

export async function loadOptionalSCIPIndex(repoDir: string): Promise<Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }> | null> {
  const binCandidates = [path.join(repoDir, ".quality", "index.scip"), path.join(repoDir, "index.scip")];
  for (const file of binCandidates) {
    try {
      const raw = await fs.readFile(file);
      if (raw.length > 0) {
        return parseSCIPBinaryBuffer(raw);
      }
    } catch {
      // Binary index not present.
    }
  }
  const jsonCandidates = [
    path.join(repoDir, ".quality", "index.scip.json"),
    path.join(repoDir, "index.scip.json"),
  ];
  for (const file of jsonCandidates) {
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
