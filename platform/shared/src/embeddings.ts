// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";

export const EMBEDDING_DIM = 384;

/**
 * Computes a deterministic normalized 384-d token-hashed embedding locally.
 * When EMBEDDING_API_URL and EMBEDDING_API_KEY are configured, calls the remote
 * OpenAI-compatible embeddings endpoint and falls back locally on failure.
 */
export async function generateEmbedding(text: string, dim = EMBEDDING_DIM): Promise<number[]> {
  const apiUrl = (process.env.EMBEDDING_API_URL || "").trim();
  const apiKey = (process.env.EMBEDDING_API_KEY || "").trim();
  if (apiUrl && apiKey) {
    try {
      const model = (process.env.EMBEDDING_MODEL || "text-embedding-3-small").trim();
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ input: text.slice(0, 8000), model, dimensions: dim }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const vec = data?.data?.[0]?.embedding;
        if (Array.isArray(vec) && vec.length === dim) {
          return normalizeVector(vec);
        }
      }
    } catch {
      // Fall back to deterministic local hash embedding.
    }
  }
  return localHashEmbedding(text, dim);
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
    const bucket = digest.readUInt32BE(0) % dim;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    vec[bucket] += sign;
    // Character trigram hashing boosts partial symbol matching.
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
