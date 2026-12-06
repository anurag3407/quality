// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import {
  defaultMetrics,
  normalizeBitbucketWebhook,
  normalizeGitLabWebhook,
  verifyBitbucketSignature,
  verifyGitLabWebhookToken,
} from "@quality/shared";
import Fastify, { FastifyInstance } from "fastify";
import { handleStripeWebhook, verifyStripeSignature } from "./billing";
import { registerDashboardRoutes, DashboardRoutesDeps } from "./routes/dashboard";
import {
  handleGitHubWebhook,
  handleNormalizedVCSWebhook,
  verifyGitHubSignature,
  WebhookDeps,
} from "./webhook";

export type AppConfig = WebhookDeps &
  DashboardRoutesDeps & {
    corsOrigin?: string;
    gitlabWebhookSecret?: string;
    bitbucketWebhookSecret?: string;
    stripeWebhookSecret?: string;
  };

export function buildApp(deps: AppConfig): FastifyInstance {
  const app = Fastify({ logger: false });

  app.register(cookie);
  app.register(cors, {
    origin: deps.corsOrigin || true,
    credentials: true,
  });

  // Preserve raw bytes on JSON payloads so GitHub HMAC-SHA256 verification matches exact wire bytes.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as { rawBody?: Buffer }).rawBody = body as Buffer;
    try {
      const parsed = (body as Buffer).length > 0 ? JSON.parse((body as Buffer).toString("utf8")) : {};
      done(null, parsed);
    } catch (err) {
      done(err as Error);
    }
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/metrics", async (_req, reply) => {
    reply.header("Content-Type", "text/plain; version=0.0.4");
    return defaultMetrics.render();
  });

  app.post("/webhooks/github", async (req, reply) => {
    const rawBody = (req as { rawBody?: Buffer }).rawBody || Buffer.from(JSON.stringify(req.body || {}), "utf8");
    const sig = req.headers["x-hub-signature-256"] as string | undefined;
    if (!verifyGitHubSignature(rawBody, sig, deps.webhookSecret)) {
      return reply.code(401).send({ error: "Invalid webhook signature" });
    }
    const eventName = String(req.headers["x-github-event"] || "");
    const payload = (req.body || {}) as Record<string, any>;
    const result = await handleGitHubWebhook(eventName, payload, deps);
    return reply.code(result.status).send(result.body);
  });

  app.post("/webhooks/gitlab", async (req, reply) => {
    const token = req.headers["x-gitlab-token"] as string | undefined;
    const secret = deps.gitlabWebhookSecret || deps.webhookSecret;
    if (!verifyGitLabWebhookToken(token, secret)) {
      return reply.code(401).send({ error: "Invalid GitLab webhook token" });
    }
    const ev = normalizeGitLabWebhook(req.headers["x-gitlab-event"] as string | undefined, (req.body || {}) as Record<string, any>);
    const result = await handleNormalizedVCSWebhook(ev, deps);
    return reply.code(result.status).send(result.body);
  });

  app.post("/webhooks/bitbucket", async (req, reply) => {
    const rawBody = (req as { rawBody?: Buffer }).rawBody || Buffer.from(JSON.stringify(req.body || {}), "utf8");
    const sig = req.headers["x-hub-signature"] as string | undefined;
    const secret = deps.bitbucketWebhookSecret || deps.webhookSecret;
    if (!verifyBitbucketSignature(rawBody, sig, secret)) {
      return reply.code(401).send({ error: "Invalid Bitbucket signature" });
    }
    const ev = normalizeBitbucketWebhook(req.headers["x-event-key"] as string | undefined, (req.body || {}) as Record<string, any>);
    const result = await handleNormalizedVCSWebhook(ev, deps);
    return reply.code(result.status).send(result.body);
  });

  app.post("/webhooks/stripe", async (req, reply) => {
    const rawBody = (req as { rawBody?: Buffer }).rawBody || Buffer.from(JSON.stringify(req.body || {}), "utf8");
    const sig = req.headers["stripe-signature"] as string | undefined;
    const secret = deps.stripeWebhookSecret || deps.webhookSecret;
    if (!verifyStripeSignature(rawBody, sig, secret)) {
      return reply.code(401).send({ error: "Invalid Stripe signature" });
    }
    const result = await handleStripeWebhook((req.body || {}) as Record<string, any>, deps.store);
    return reply.code(result.status).send(result.body);
  });

  registerDashboardRoutes(app, deps);
  return app;
}
