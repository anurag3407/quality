// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";

export interface JobTokenClaims {
  jobId: string;
  tenantId: string;
  repoId: string;
  kind: "review" | "index";
  exp: number;
}

export function timingSafeEqualStr(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function signJobToken(claims: JobTokenClaims, secret: string): string {
  if (!secret) {
    throw new Error("INTERNAL_SERVICE_TOKEN or SESSION_SECRET is required to sign job tokens");
  }
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyJobToken(token: string | undefined, secret: string): JobTokenClaims | null {
  if (!token || !secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as JobTokenClaims;
    if (!parsed.jobId || !parsed.tenantId || !parsed.exp || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function extractBearerToken(headerValue: string | null | undefined): string | undefined {
  if (!headerValue) return undefined;
  const m = headerValue.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : undefined;
}
