// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import http from "http";
import { BYOKCredentials } from "@quality/shared";

export interface CredentialProxyHandle {
  proxyBaseUrl: string;
  ephemeralToken: string;
  requestCount: () => number;
  close: () => Promise<void>;
}

const DEFAULT_PROVIDER_URLS: Record<string, string> = {
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  deepseek: "https://api.deepseek.com",
  openrouter: "https://openrouter.ai/api",
  groq: "https://api.groq.com/openai",
};

export function resolveUpstreamBaseUrl(llm: BYOKCredentials): string | null {
  if (llm.url && /^https?:\/\//i.test(llm.url)) {
    return llm.url.replace(/\/+$/, "");
  }
  const p = (llm.provider || "").trim().toLowerCase();
  return DEFAULT_PROVIDER_URLS[p] || null;
}

/**
 * Starts an ephemeral loopback proxy bound to 127.0.0.1 that validates a single-job
 * random nonce and swaps it for the tenant's decrypted BYOK credential before forwarding
 * upstream. Child review processes never receive raw API keys in environment variables.
 */
export async function startEphemeralLLMProxy(
  llm: BYOKCredentials,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<CredentialProxyHandle | null> {
  const upstreamBase = resolveUpstreamBaseUrl(llm);
  if (!upstreamBase) {
    return null;
  }

  const ephemeralToken = `qjob-${crypto.randomBytes(24).toString("hex")}`;
  const expectedBuf = Buffer.from(ephemeralToken, "utf8");
  let count = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const authHeaderName = (llm.authHeader || "authorization").toLowerCase();
      const rawAuth = String(req.headers[authHeaderName] || req.headers.authorization || "");
      const candidate = rawAuth.replace(/^Bearer\s+/i, "").trim();
      const candBuf = Buffer.from(candidate, "utf8");
      if (candBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(candBuf, expectedBuf)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid ephemeral proxy token" }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const reqBody = Buffer.concat(chunks);

      const relUrl = req.url || "/";
      const upstreamParsed = new URL(upstreamBase);
      const targetUrl = `${upstreamParsed.origin}${relUrl.startsWith("/") ? "" : "/"}${relUrl}`;

      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (lower === "host" || lower === "content-length" || lower === "connection" || lower === authHeaderName) {
          continue;
        }
        if (typeof v === "string") fwdHeaders[k] = v;
      }
      if (llm.authHeader && llm.authHeader.toLowerCase() !== "authorization") {
        fwdHeaders[llm.authHeader] = llm.apiKey;
      } else {
        fwdHeaders.Authorization = `Bearer ${llm.apiKey}`;
      }

      count++;
      const upstreamRes = await fetchImpl(targetUrl, {
        method: req.method || "POST",
        headers: fwdHeaders,
        body: reqBody.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? reqBody : undefined,
      });

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-encoding") return;
        outHeaders[k] = v;
      });
      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Proxy upstream error" }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    return null;
  }

  const upstreamPath = new URL(upstreamBase).pathname.replace(/\/+$/, "");
  return {
    proxyBaseUrl: `http://127.0.0.1:${addr.port}${upstreamPath}`,
    ephemeralToken,
    requestCount: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
