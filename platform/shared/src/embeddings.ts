// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { defaultMetrics } from "./metrics";

export const EMBEDDING_DIM = 1024;

export type EmbeddingBackendMode = "voyage" | "openai" | "ollama" | "tei" | "hash_fallback";

export function getEmbeddingBackendMode(): EmbeddingBackendMode {
  const provider = (process.env.EMBEDDING_PROVIDER || "").trim().toLowerCase();
  const apiUrl = (process.env.EMBEDDING_API_URL || "").trim();
  const apiKey = (process.env.EMBEDDING_API_KEY || "").trim();
  if (apiUrl && (provider === "tei" || provider === "onnx_http")) return "tei";
  if (apiUrl && provider === "ollama") return "ollama";
  if (apiUrl && apiKey && provider === "voyage") return "voyage";
  if (apiUrl && apiKey) return "openai";
  return "hash_fallback";
}

export function isNeuralEmbeddingsEnabled(): boolean {
  return getEmbeddingBackendMode() !== "hash_fallback";
}

/**
 * Computes normalized embeddings in batches via Voyage Code, OpenAI, Ollama, or TEI/ONNX HTTP
 * when configured, falling back deterministically to a local multi-hash embedding offline.
 */
export async function generateEmbeddingsBatch(texts: string[], dim = EMBEDDING_DIM): Promise<number[][]> {
  if (texts.length === 0) return [];
  const mode = getEmbeddingBackendMode();
  const apiUrl = (process.env.EMBEDDING_API_URL || "").trim();
  const apiKey = (process.env.EMBEDDING_API_KEY || "").trim();

  if (mode === "tei") {
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ inputs: texts.map((t) => t.slice(0, 8000)), truncate: true }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const data = (await res.json()) as number[][] | { data?: Array<{ embedding?: number[] }> };
        const rawVecs = Array.isArray(data) ? data : (data.data || []).map((d) => d.embedding || []);
        if (rawVecs.length === texts.length && rawVecs.every((v) => Array.isArray(v) && v.length > 0)) {
          defaultMetrics.inc("quality_embedding_requests_total", "Embedding generations", { mode: "tei" }, texts.length);
          return rawVecs.map((v) => fitVectorDim(v, dim));
        }
      }
    } catch {
      // Fall through to hash fallback.
    }
  } else if (mode === "ollama") {
    try {
      const model = (process.env.EMBEDDING_MODEL || "mxbai-embed-large").trim();
      const out: number[][] = [];
      for (const text of texts) {
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, prompt: text.slice(0, 8000) }),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error("ollama error");
        const data = (await res.json()) as { embedding?: number[] };
        if (!Array.isArray(data.embedding) || data.embedding.length === 0) throw new Error("empty ollama vec");
        out.push(fitVectorDim(data.embedding, dim));
      }
      defaultMetrics.inc("quality_embedding_requests_total", "Embedding generations", { mode: "ollama" }, texts.length);
      return out;
    } catch {
      // Fall through to hash fallback.
    }
  } else if (mode === "voyage" || mode === "openai") {
    try {
      const defaultModel = mode === "voyage" ? "voyage-code-3" : "text-embedding-3-small";
      const model = (process.env.EMBEDDING_MODEL || defaultModel).trim();
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 64) {
        const chunk = texts.slice(i, i + 64).map((t) => t.slice(0, 8000));
        const body: Record<string, unknown> =
          mode === "voyage"
            ? { input: chunk, model, output_dimension: dim }
            : { input: chunk, model, dimensions: dim };
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) throw new Error(`Embedding HTTP ${res.status}`);
        const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const vecs = (data.data || []).map((d) => d.embedding || []);
        if (vecs.length !== chunk.length || vecs.some((v) => v.length === 0)) {
          throw new Error("Incomplete batch embedding response");
        }
        out.push(...vecs.map((v) => fitVectorDim(v, dim)));
      }
      defaultMetrics.inc("quality_embedding_requests_total", "Embedding generations", { mode }, texts.length);
      return out;
    } catch {
      // Fall through to hash fallback.
    }
  }

  defaultMetrics.inc("quality_embedding_requests_total", "Embedding generations", { mode: "hash_fallback" }, texts.length);
  return texts.map((t) => localHashEmbedding(t, dim));
}

export async function generateEmbedding(text: string, dim = EMBEDDING_DIM): Promise<number[]> {
  const [vec] = await generateEmbeddingsBatch([text], dim);
  return vec;
}

export function fitVectorDim(vec: number[], dim: number): number[] {
  if (vec.length === dim) return normalizeVector(vec);
  const out = new Array<number>(dim).fill(0);
  for (let i = 0; i < Math.min(vec.length, dim); i++) {
    out[i] = vec[i];
  }
  return normalizeVector(out);
}

export function localHashEmbedding(text: string, dim = EMBEDDING_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_./:-]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) {
    vec[0] = 1;
    return vec;
  }
  for (const token of tokens) {
    const digest = crypto.createHash("sha256").update(token).digest();
    const bucket1 = digest.readUInt32BE(0) % dim;
    const bucket2 = digest.readUInt32BE(4) % dim;
    vec[bucket1] += (digest[8] & 1) === 0 ? 1 : -1;
    vec[bucket2] += 0.5 * ((digest[9] & 1) === 0 ? 1 : -1);

    if (token.length >= 4) {
      for (let i = 0; i <= token.length - 3; i++) {
        const tri = token.slice(i, i + 3);
        const triDigest = crypto.createHash("md5").update(tri).digest();
        const triBucket = triDigest.readUInt32BE(0) % dim;
        vec[triBucket] += 0.25 * ((triDigest[4] & 1) === 0 ? 1 : -1);
      }
    }
  }
  return normalizeVector(vec);
}

export function normalizeVector(vec: number[]): number[] {
  let normSq = 0;
  for (const v of vec) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function toPgVectorLiteral(vec: number[]): string {
  return `[${vec.join(",")}]`;
}
