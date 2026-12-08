// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { BYOKCredentials } from "@quality/shared/edge";

const DEFAULT_PROVIDER_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  deepseek: "https://api.deepseek.com",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  mistral: "https://api.mistral.ai/v1",
};

export function resolveUpstreamUrl(creds: BYOKCredentials, suffixPath: string): string | null {
  const rawBase =
    creds.url && /^https?:\/\//i.test(creds.url)
      ? creds.url.replace(/\/+$/, "")
      : DEFAULT_PROVIDER_URLS[(creds.provider || "").trim().toLowerCase()];
  if (!rawBase) return null;
  const suffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
  return `${rawBase}${suffix}`;
}

export async function forwardLLMProxyRequest(
  request: Request,
  creds: BYOKCredentials,
  suffixPath: string,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
  const targetUrl = resolveUpstreamUrl(creds, suffixPath);
  if (!targetUrl) {
    return Response.json({ error: "No upstream LLM URL configured" }, { status: 400 });
  }

  const fwdHeaders = new Headers();
  const authHeaderName = (creds.authHeader || "authorization").toLowerCase();
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "content-length" || lower === "connection" || lower === authHeaderName) {
      return;
    }
    fwdHeaders.set(key, value);
  });

  if (creds.authHeader && creds.authHeader.toLowerCase() !== "authorization") {
    fwdHeaders.set(creds.authHeader, creds.apiKey);
  } else {
    fwdHeaders.set("Authorization", `Bearer ${creds.apiKey}`);
  }

  const method = request.method || "POST";
  const upstreamRes = await fetchImpl(targetUrl, {
    method,
    headers: fwdHeaders,
    body: method !== "GET" && method !== "HEAD" ? request.body : undefined,
  });

  const outHeaders = new Headers();
  upstreamRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "transfer-encoding" || lower === "content-encoding") return;
    outHeaders.set(key, value);
  });

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders,
  });
}
