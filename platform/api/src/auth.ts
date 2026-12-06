// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { FastifyReply, FastifyRequest } from "fastify";
import { TenantRow } from "./store";

const COOKIE_NAME = "quality_session";

export type OrgRole = "owner" | "admin" | "member" | "viewer";

export interface SessionClaims {
  tenantId: string;
  login: string;
  userId?: string;
  role?: OrgRole;
  exp: number;
}

export function hasRequiredRole(claims: SessionClaims, allowed: OrgRole[]): boolean {
  const effectiveRole: OrgRole = claims.role || "owner";
  return allowed.includes(effectiveRole);
}

export function signSessionToken(claims: SessionClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined, secret: string): SessionClaims | null {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SessionClaims;
    if (!claims.tenantId || !claims.exp || Date.now() > claims.exp) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export function getSessionFromRequest(req: FastifyRequest, secret: string): SessionClaims | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    const parsed = verifySessionToken(token, secret);
    if (parsed) return parsed;
  }
  const cookieToken = (req.cookies as Record<string, string> | undefined)?.[COOKIE_NAME];
  return verifySessionToken(cookieToken, secret);
}

export function setSessionCookie(
  reply: FastifyReply,
  tenant: TenantRow,
  secret: string,
  extra?: { userId?: string; role?: OrgRole }
): string {
  const token = signSessionToken(
    {
      tenantId: tenant.id,
      login: tenant.account_login,
      userId: extra?.userId,
      role: extra?.role || "owner",
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    },
    secret
  );
  reply.setCookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60,
  });
  return token;
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { path: "/" });
}
