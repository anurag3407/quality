// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { BlastRadiusItem } from "@quality/shared";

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
