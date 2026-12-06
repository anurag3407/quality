// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { defaultMetrics, getEmbeddingBackendMode } from "@quality/shared";
import { GraphStore } from "./graph-store";
import { parseSCIPBinaryBuffer, parseSCIPIndexJSON, SCIPIndexJSON } from "./scip-runner";

export interface IndexerServerDeps {
  store: GraphStore;
  internalToken?: string;
}

function checkBearer(req: FastifyRequest, expectedToken?: string): boolean {
  if (!expectedToken) return true;
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return false;
  const actual = Buffer.from(auth.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function buildIndexerApp(deps: IndexerServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/healthz", async () => ({ ok: true, embeddingMode: getEmbeddingBackendMode() }));
  app.get("/metrics", async (_req, reply) => {
    reply.header("Content-Type", "text/plain; version=0.0.4");
    return defaultMetrics.render();
  });

  const guard = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!checkBearer(req, deps.internalToken)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  };

  app.post("/internal/graph/blast-radius", { preHandler: guard }, async (req, reply) => {
    const body = (req.body || {}) as { repo_id?: string; org_id?: string; paths?: string[] };
    if (!body.repo_id) return reply.code(400).send({ error: "repo_id is required" });
    defaultMetrics.inc("quality_graph_queries_total", "Graph queries served", { endpoint: "blast_radius" });
    const items = await deps.store.queryBlastRadius(body.repo_id, body.paths || [], body.org_id);
    return { items };
  });

  app.post("/internal/graph/callers", { preHandler: guard }, async (req, reply) => {
    const body = (req.body || {}) as { repo_id?: string; symbol?: string; path?: string };
    if (!body.repo_id || !body.symbol) return reply.code(400).send({ error: "repo_id and symbol are required" });
    const callers = await deps.store.queryCallers(body.repo_id, body.symbol, body.path);
    return { callers };
  });

  app.post("/internal/graph/search", { preHandler: guard }, async (req, reply) => {
    const body = (req.body || {}) as { repo_id?: string; query?: string; top_k?: number };
    if (!body.repo_id || !body.query) return reply.code(400).send({ error: "repo_id and query are required" });
    const chunks = await deps.store.semanticSearch(body.repo_id, body.query, Math.min(25, Math.max(1, Number(body.top_k || 10))));
    return { chunks };
  });

  /**
   * Tier-2 CI SCIP upload endpoint: ingests precomputed `index.scip` (base64 protobuf) or `index.scip.json`.
   */
  app.post("/internal/graph/scip-upload", { preHandler: guard }, async (req, reply) => {
    const body = (req.body || {}) as {
      repo_id?: string;
      org_id?: string;
      scip_base64?: string;
      index_json?: SCIPIndexJSON;
    };
    if (!body.repo_id || (!body.scip_base64 && !body.index_json)) {
      return reply.code(400).send({ error: "repo_id and either scip_base64 or index_json are required" });
    }
    const perFile = body.scip_base64
      ? parseSCIPBinaryBuffer(Buffer.from(body.scip_base64, "base64"))
      : parseSCIPIndexJSON(body.index_json!);

    let filesUpdated = 0;
    let nodesStored = 0;
    let edgesStored = 0;
    for (const [filePath, data] of perFile.entries()) {
      await deps.store.replaceFileIndex(body.repo_id, filePath, data.nodes, data.edges, [], body.org_id);
      filesUpdated++;
      nodesStored += data.nodes.length;
      edgesStored += data.edges.length;
    }
    defaultMetrics.inc("quality_scip_uploads_total", "CI SCIP index uploads ingested", { status: "ok" });
    return { ok: true, filesUpdated, nodesStored, edgesStored };
  });

  return app;
}
