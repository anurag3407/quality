// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";

export const EMBEDDING_DIM = 1536;

/**
 * Computes a normalized 1536-d embedding via Voyage Code, OpenAI, or Ollama
 * when configured, falling back deterministically to a local multi-hash
 * embedding so vector search works offline and in tests.
 */
export async function generateEmbedding(text: string, dim = EMBEDDING_DIM): Promise<number[]> {
  const provider = (process.env.EMBEDDING_PROVIDER || "").trim().toLowerCase();
  const apiUrl = (process.env.EMBEDDING_API_URL || "").trim();
  const apiKey = (process.env.EMBEDDING_API_KEY || "").trim();

  if (apiUrl && (apiKey || provider === "ollama")) {
    try {
      if (provider === "ollama") {
        const model = (process.env.EMBEDDING_MODEL || "nomic-embed-text").trim();
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, prompt: text.slice(0, 8000) }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = (await res.json()) as { embedding?: number[] };
          if (Array.isArray(data.embedding) && data.embedding.length > 0) {
            return fitVectorDim(data.embedding, dim);
          }
        }
      } else {
        const defaultModel = provider === "voyage" ? "voyage-code-3" : "text-embedding-3-small";
        const model = (process.env.EMBEDDING_MODEL || defaultModel).trim();
        const body: Record<string, unknown> =
          provider === "voyage"
            ? { input: [text.slice(0, 8000)], model, output_dimension: dim }
            : { input: text.slice(0, 8000), model, dimensions: dim };
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
          const vec = data?.data?.[0]?.embedding;
          if (Array.isArray(vec) && vec.length > 0) {
            return fitVectorDim(vec, dim);
          }
        }
      }
    } catch {
      // Fall back to deterministic local hash embedding.
    }
  }
  return localHashEmbedding(text, dim);
}

function fitVectorDim(vec: number[], dim: number): number[] {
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
