// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import http from "http";
import test from "node:test";
import { defaultMetrics } from "@quality/shared";
import { startEphemeralLLMProxy } from "../src/sandbox/llm-proxy";
import { buildNsjailArgs, buildSandboxDockerArgs, probeAvailableLinters } from "../src/sast";

test("startEphemeralLLMProxy isolates raw API keys behind single-job ephemeral bearer tokens", async () => {
  const seenAuths: string[] = [];
  const upstream = http.createServer((req, res) => {
    seenAuths.push(String(req.headers.authorization || ""));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const addr = upstream.address() as { port: number };

  const proxy = await startEphemeralLLMProxy({
    url: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: "sk-super-secret-tenant-key",
    model: "gpt-4o",
  });
  assert.ok(proxy);

  try {
    const unauthorized = await fetch(`${proxy.proxyBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o" }),
    });
    assert.equal(unauthorized.status, 401);

    const authorized = await fetch(`${proxy.proxyBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.ephemeralToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o" }),
    });
    assert.equal(authorized.status, 200);
    const json = (await authorized.json()) as { ok: boolean; path: string };
    assert.equal(json.ok, true);
    assert.equal(json.path, "/v1/chat/completions");
    assert.deepEqual(seenAuths, ["Bearer sk-super-secret-tenant-key"]);
    assert.equal(proxy.requestCount(), 1);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test("buildNsjailArgs, gVisor docker args, and probeAvailableLinters expose hardened flags and gauges", async () => {
  const nsArgs = buildNsjailArgs("/tmp/repo", "semgrep", ["scan"]);
  assert.ok(nsArgs.includes("--disable_clone_newnet=false"));
  assert.ok(nsArgs.includes("/tmp/repo:/workspace"));

  const gvisorArgs = buildSandboxDockerArgs("/tmp/repo", "quality-linters:latest", "ruff", ["check"], true);
  assert.ok(gvisorArgs.includes("--runtime=runsc"));
  assert.ok(gvisorArgs.includes("--network=none"));
  assert.ok(gvisorArgs.includes("--pids-limit=256"));

  const probe = await probeAvailableLinters(async (cmd) => {
    if (cmd === "ruff" || cmd === "gitleaks") return { stdout: "1.0.0", stderr: "" };
    throw new Error("ENOENT");
  });
  assert.deepEqual(probe.available, ["gitleaks", "ruff"]);
  assert.ok(probe.missing.includes("semgrep"));
  assert.ok(defaultMetrics.render().includes('quality_linter_available{linter="ruff"} 1'));
});
