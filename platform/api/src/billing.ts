// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { defaultMetrics } from "@quality/shared";
import { ControlPlaneStore } from "./store";

export const PLAN_LIMITS: Record<string, { monthlyTokens: number; seats: number }> = {
  free: { monthlyTokens: 5_000_000, seats: 5 },
  pro: { monthlyTokens: 50_000_000, seats: 25 },
  enterprise: { monthlyTokens: 500_000_000, seats: 500 },
};

/**
 * Verifies Stripe webhook signatures (`Stripe-Signature: t=...,v1=...`) using constant-time comparison.
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  sigHeader: string | undefined,
  secret: string,
  toleranceSeconds = 300
): boolean {
  if (!sigHeader || !secret) return false;
  const parts = sigHeader.split(",").map((s) => s.trim());
  const tsPart = parts.find((p) => p.startsWith("t="));
  const v1Parts = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!tsPart || v1Parts.length === 0) return false;

  const ts = Number(tsPart.slice(2));
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > toleranceSeconds) {
    return false;
  }

  const signedPayload = `${ts}.${rawBody.toString("utf8")}`;
  const expectedHex = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  return v1Parts.some((candidate) => {
    const candBuf = Buffer.from(candidate, "utf8");
    return candBuf.length === expectedBuf.length && crypto.timingSafeEqual(candBuf, expectedBuf);
  });
}

export async function handleStripeWebhook(
  event: Record<string, any>,
  store: ControlPlaneStore
): Promise<{ status: number; body: Record<string, unknown> }> {
  const evType = String(event.type || "");
  const obj = (event.data?.object || {}) as Record<string, any>;
  const tenantId = String(obj.metadata?.tenant_id || obj.client_reference_id || "");

  if (!tenantId) {
    return { status: 200, body: { ok: true, ignored: "missing_tenant_id" } };
  }

  if (evType === "checkout.session.completed" || evType === "customer.subscription.updated") {
    const rawPlan = String(obj.metadata?.plan || "pro").toLowerCase();
    const plan = PLAN_LIMITS[rawPlan] ? rawPlan : "pro";
    const limits = PLAN_LIMITS[plan];
    const subStatus = String(obj.status || "active");

    await store.upsertSubscription({
      tenantId,
      stripeCustomerId: obj.customer ? String(obj.customer) : undefined,
      stripeSubscriptionId: obj.subscription ? String(obj.subscription) : obj.id ? String(obj.id) : undefined,
      plan,
      status: subStatus,
      seatLimit: limits.seats,
      monthlyTokenLimit: limits.monthlyTokens,
    });
    await store.recordAuditEvent({
      tenantId,
      actorLogin: "stripe",
      action: "billing.subscription_updated",
      resourceType: "subscription",
      resourceId: tenantId,
      metadata: { plan, status: subStatus, monthlyTokenLimit: limits.monthlyTokens },
    });
    defaultMetrics.inc("quality_billing_events_total", "Stripe billing events processed", { event: evType, plan });
    return { status: 200, body: { ok: true, tenantId, plan, status: subStatus } };
  }

  if (evType === "customer.subscription.deleted" || evType === "invoice.payment_failed") {
    const nextPlan = evType === "customer.subscription.deleted" ? "free" : "pro";
    const limits = PLAN_LIMITS[nextPlan];
    const status = evType === "customer.subscription.deleted" ? "canceled" : "past_due";

    await store.upsertSubscription({
      tenantId,
      stripeCustomerId: obj.customer ? String(obj.customer) : undefined,
      stripeSubscriptionId: obj.id ? String(obj.id) : undefined,
      plan: nextPlan,
      status,
      seatLimit: limits.seats,
      monthlyTokenLimit: limits.monthlyTokens,
    });
    await store.recordAuditEvent({
      tenantId,
      actorLogin: "stripe",
      action: "billing.subscription_downgraded",
      resourceType: "subscription",
      resourceId: tenantId,
      metadata: { plan: nextPlan, status },
    });
    return { status: 200, body: { ok: true, tenantId, plan: nextPlan, status } };
  }

  return { status: 200, body: { ok: true, ignored: evType } };
}
