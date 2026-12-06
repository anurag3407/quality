// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import Fastify, { FastifyInstance } from "fastify";
import { registerDashboardRoutes, DashboardRoutesDeps } from "./routes/dashboard";
import { handleGitHubWebhook, verifyGitHubSignature, WebhookDeps } from "./webhook";

export type AppConfig = WebhookDeps &
  DashboardRoutesDeps & {
    corsOrigin?: string;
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

  registerDashboardRoutes(app, deps);
  return app;
}
