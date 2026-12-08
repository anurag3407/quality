// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "util";
import { runOneShotReview } from "../src/oneshot";

const execFileAsync = promisify(execFile);

test("runOneShotReview fetches payload, runs quality binary with remote LLM proxy, and reports completion", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "quality-oneshot-test-"));
  const remoteRepo = path.join(tmpDir, "remote.git");
  const seedRepo = path.join(tmpDir, "seed");
  const fakeBinary = path.join(tmpDir, "fake-quality.sh");
  const capturedEnvFile = path.join(tmpDir, "captured-llm-env.txt");

  try {
    await execFileAsync("git", ["init", "--bare", remoteRepo]);
    await execFileAsync("git", ["clone", remoteRepo, seedRepo]);
    await execFileAsync("git", ["-C", seedRepo, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", seedRepo, "config", "user.name", "Test"]);
    await execFileAsync("git", ["-C", seedRepo, "checkout", "-b", "main"]);
    await fs.writeFile(path.join(seedRepo, "app.ts"), "export const x = 1;\n", "utf8");
    await execFileAsync("git", ["-C", seedRepo, "add", "."]);
    await execFileAsync("git", ["-C", seedRepo, "commit", "-m", "init"]);
    await execFileAsync("git", ["-C", seedRepo, "push", "-u", "origin", "main"]);
    const baseSha = (await execFileAsync("git", ["-C", seedRepo, "rev-parse", "HEAD"])).stdout.trim();

    await execFileAsync("git", ["-C", seedRepo, "checkout", "-b", "feat/pr"]);
    await fs.writeFile(path.join(seedRepo, "app.ts"), "export const x = 2;\n", "utf8");
    await execFileAsync("git", ["-C", seedRepo, "add", "."]);
    await execFileAsync("git", ["-C", seedRepo, "commit", "-m", "update x"]);
    await execFileAsync("git", ["-C", seedRepo, "push", "-u", "origin", "feat/pr"]);
    const headSha = (await execFileAsync("git", ["-C", seedRepo, "rev-parse", "HEAD"])).stdout.trim();

    await fs.writeFile(
      fakeBinary,
      [
        "#!/bin/sh",
        'OUT=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "--output" ]; then OUT="$2"; shift 2; continue; fi',
        "  shift",
        "done",
        `echo "$OCR_LLM_URL|$OCR_LLM_MODEL" > "${capturedEnvFile}"`,
        'cat <<EOF > "$OUT"',
        '{"status":"ok","summary":{"total_tokens":321,"comments":0},"walkthrough":{"summary":"Looks good"},"comments":[]}',
        "EOF",
      ].join("\n"),
      { mode: 0o755 }
    );

    const completedPayloads: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/internal/jobs/rev-oneshot-1/payload")) {
        return new Response(
          JSON.stringify({
            kind: "review",
            installationToken: "ghs-ephemeral-token",
            memories: [{ id: "m1", path_glob: "*.ts", rule_text: "Use const", polarity: "positive" }],
            llmMeta: { provider: "gemini", protocol: "openai", model: "gemini-2.5-flash" },
            payload: {
              jobId: "rev-oneshot-1",
              tenantId: "t-1",
              installationId: 1,
              vcsProvider: "github",
              repoId: "gh-1",
              owner: "acme",
              repo: "app",
              fullName: "acme/app",
              defaultBranch: "main",
              prNumber: 5,
              baseRef: "main",
              baseSha,
              headSha,
              trigger: "pull_request",
              settings: {
                sast_enabled: false,
                checkpoint_range: false,
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/internal/jobs/rev-oneshot-1/complete")) {
        completedPayloads.push(JSON.parse(String(init?.body || "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as typeof fetch;

    const fakeGitHubClient = {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async () => ({ data: { id: 1, html_url: "https://github.com/acme/app/pull/5#issuecomment-1" } }),
          updateComment: async () => ({ data: { id: 1, html_url: "https://github.com/acme/app/pull/5#issuecomment-1" } }),
        },
        pulls: {
          get: async () => ({ data: { base: { ref: "main", sha: baseSha }, head: { sha: headSha } } }),
          listFiles: async () => ({ data: [{ filename: "app.ts", status: "modified", patch: "@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;" }] }),
          listReviewComments: async () => ({ data: [] }),
          listReviews: async () => ({ data: [] }),
          createReview: async () => ({ data: { id: 10, html_url: "https://github.com/acme/app/pull/5#pullrequestreview-10" } }),
          createReplyForReviewComment: async () => ({ data: { id: 11 } }),
        },
        checks: {
          create: async () => ({ data: { id: 500 } }),
          update: async () => ({ data: { id: 500 } }),
        },
        users: {
          getAuthenticated: async () => ({ data: { login: "quality[bot]" } }),
        },
      },
      graphql: async () => ({}),
    } as unknown as import("../src/github-auth").PosterGitHubClient;

    await runOneShotReview(
      {
        apiUrl: "https://ocr.workers.dev",
        jobId: "rev-oneshot-1",
        jobToken: "job-tok-123",
        binaryPath: fakeBinary,
        appSlug: "quality",
        workRoot: path.join(tmpDir, "work"),
        reviewDepsOverride: {
          cloneUrlForRepo: () => remoteRepo,
          createGitHubClient: () => fakeGitHubClient,
        },
      },
      fakeFetch
    );

    const captured = await fs.readFile(capturedEnvFile, "utf8");
    assert.ok(captured.includes("https://ocr.workers.dev/internal/llm-proxy/rev-oneshot-1") || captured.includes("127.0.0.1"));
    assert.ok(captured.includes("gemini-2.5-flash"));
    assert.equal(completedPayloads.length, 1);
    assert.equal(completedPayloads[0].kind, "review");
    assert.equal(completedPayloads[0].status, "completed");
    assert.equal(completedPayloads[0].tokensUsed, 321);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
