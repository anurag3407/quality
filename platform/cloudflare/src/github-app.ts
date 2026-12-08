// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function strToBase64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

export async function createGitHubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = strToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = strToBase64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signingInput = `${header}.${payload}`;
  const normalizedPem = privateKeyPem.replace(/\\n/g, "\n");
  const sig = crypto.createSign("RSA-SHA256").update(signingInput).sign(normalizedPem);
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function mintGitHubInstallationToken(
  appId: string,
  privateKeyPem: string,
  installationId: number,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<string> {
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  const res = await fetchImpl(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "open-code-review-cloudflare",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to mint GitHub installation token (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new Error("GitHub installation token response did not include token");
  }
  return data.token;
}

export async function fetchGitHubPullRequestDetails(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<{ baseRef: string; baseSha: string; headSha: string; defaultBranch: string }> {
  const res = await fetchImpl(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "open-code-review-cloudflare",
      },
    }
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch PR #${prNumber} (${res.status})`);
  }
  const data = (await res.json()) as {
    base: { ref: string; sha: string; repo: { default_branch?: string } };
    head: { sha: string };
  };
  return {
    baseRef: data.base.ref,
    baseSha: data.base.sha,
    headSha: data.head.sha,
    defaultBranch: data.base.repo?.default_branch || "main",
  };
}

export async function fetchGitHubReviewCommentParent(
  token: string,
  owner: string,
  repo: string,
  commentId: number,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<{ authorLogin: string; authorType: string; body: string }> {
  const res = await fetchImpl(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "open-code-review-cloudflare",
      },
    }
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch review comment ${commentId} (${res.status})`);
  }
  const data = (await res.json()) as { user?: { login?: string; type?: string }; body?: string };
  return {
    authorLogin: data.user?.login || "",
    authorType: data.user?.type || "User",
    body: data.body || "",
  };
}
