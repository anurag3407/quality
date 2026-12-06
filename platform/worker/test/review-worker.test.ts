// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { encryptSecret, ReviewJobPayload } from "@quality/shared";
import { processReviewJob } from "../src/review-worker";
import { PosterGitHubClient } from "../src/github-auth";

function createTestGitRepo(rootDir: string): { bareRepo: string; baseSha: string; headSha: string } {
  const bareRepo = path.join(rootDir, "remote.git");
  const workRepo = path.join(rootDir, "seed");
  execFileSync("git", ["init", "--bare", bareRepo]);
  execFileSync("git", ["clone", bareRepo, workRepo]);
  execFileSync("git", ["-C", workRepo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", workRepo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", workRepo, "checkout", "-b", "main"]);

  fs.mkdirSync(path.join(workRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(workRepo, "src/auth.ts"), "export function verify(token: string) {\n  return token.length > 0;\n}\n");
  execFileSync("git", ["-C", workRepo, "add", "."]);
  execFileSync("git", ["-C", workRepo, "commit", "-m", "base"]);
  const baseSha = execFileSync("git", ["-C", workRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", workRepo, "push", "origin", "main"]);

  execFileSync("git", ["-C", workRepo, "checkout", "-b", "feat/jwt"]);
  fs.writeFileSync(
    path.join(workRepo, "src/auth.ts"),
    "export function verify(token: string) {\n  if (!token) return false;\n  return token.startsWith('Bearer ');\n}\n"
  );
  execFileSync("git", ["-C", workRepo, "add", "."]);
  execFileSync("git", ["-C", workRepo, "commit", "-m", "feat"]);
  const headSha = execFileSync("git", ["-C", workRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", workRepo, "push", "origin", "feat/jwt"]);

  return { bareRepo, baseSha, headSha };
}

function createFakeQualityBinary(dir: string): string {
  const scriptPath = path.join(dir, "fake-quality");
  const script = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
function getArg(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : "";
}
const outPath = getArg("--output");
const ctxPath = getArg("--context-file");
const toSha = getArg("--to");
const ctx = JSON.parse(fs.readFileSync(ctxPath, "utf8"));
if (!process.env.OCR_HOME || !process.env.OCR_LLM_TOKEN) {
  console.error("missing OCR_HOME or OCR_LLM_TOKEN");
  process.exit(2);
}
if (!Array.isArray(ctx.blast_radius) || ctx.blast_radius.length === 0) {
  console.error("missing blast_radius in context");
  process.exit(3);
}
if (!Array.isArray(ctx.team_memories) || ctx.team_memories[0].rule_text !== "Enforce strict token check") {
  console.error("missing team_memories in context");
  process.exit(4);
}
const report = {
  status: "complete",
  summary: { files_reviewed: 1, comments: 1, total_tokens: 1450 },
  walkthrough: {
    summary: "Tightens token validation in auth.ts.",
    diagram: "flowchart TD\\n  API --> Verify[src/auth.ts::verify]",
    files: [{ path: "src/auth.ts", change_type: "modified", summary: "Checks Bearer prefix" }]
  },
  comments: [
    {
      path: "src/auth.ts",
      start_line: 3,
      end_line: 3,
      category: "security",
      severity: "high",
      content: "Validate JWT signature instead of only prefix.",
      existing_code: "  return token.startsWith('Bearer ');",
      suggestion_code: "  return verifyJwtSignature(token);"
    }
  ],
  manifest: {
    schema_version: "ocr.run-manifest/v1",
    terminal_state: "complete",
    input: { resolved_base: getArg("--from"), resolved_head: toSha }
  }
};
fs.writeFileSync(outPath, JSON.stringify(report));
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("processReviewJob runs isolated quality CLI, injects graph+memory context, posts sticky summary+walkthrough+suggestion, and cleans workspace", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-worker-test-"));
  const workRoot = path.join(tmpDir, "work");
  const { bareRepo, baseSha, headSha } = createTestGitRepo(tmpDir);
  const fakeBinary = createFakeQualityBinary(tmpDir);

  // Start mock indexer HTTP server
  const indexerServer = http.createServer((req, res) => {
    if (req.url === "/internal/graph/blast-radius") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        items: [{ file: "src/auth.ts", symbol: "verify", callers: ["src/routes.ts:12"], dependents: ["src/app.ts"] }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => indexerServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = indexerServer.address() as { port: number };
  const indexerUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const encryptedKey = encryptSecret("sk-byok-secret", masterKey, "tenant:t1");

    const issueComments: Array<{ id: number; body: string; html_url: string; user: { login: string; type: string } }> = [];
    const createdReviews: Array<Record<string, unknown>> = [];
    const resolvedThreadIds: string[] = [];

    const mockGitHub: PosterGitHubClient = {
      rest: {
        issues: {
          listComments: (async () => ({ data: issueComments })) as unknown as PosterGitHubClient["rest"]["issues"]["listComments"],
          createComment: (async ({ body }: { body: string }) => {
            const c = {
              id: issueComments.length + 100,
              body,
              html_url: `https://github.com/acme/app/pull/7#issuecomment-${issueComments.length + 100}`,
              user: { login: "quality[bot]", type: "Bot" },
            };
            issueComments.push(c);
            return { data: c, headers: {} };
          }) as unknown as PosterGitHubClient["rest"]["issues"]["createComment"],
          updateComment: (async ({ comment_id, body }: { comment_id: number; body: string }) => {
            const target = issueComments.find((c) => c.id === comment_id);
            if (target) target.body = body;
            return { data: target, headers: {} };
          }) as unknown as PosterGitHubClient["rest"]["issues"]["updateComment"],
        },
        pulls: {
          get: (async () => ({ data: { head: { sha: headSha } } })) as unknown as PosterGitHubClient["rest"]["pulls"]["get"],
          listFiles: (async () => ({ data: [{ filename: "src/auth.ts", patch: "@@ -1,3 +1,4 @@" }] })) as unknown as PosterGitHubClient["rest"]["pulls"]["listFiles"],
          listReviewComments: (async () => ({ data: [] })) as unknown as PosterGitHubClient["rest"]["pulls"]["listReviewComments"],
          listReviews: (async () => ({ data: [] })) as unknown as PosterGitHubClient["rest"]["pulls"]["listReviews"],
          createReplyForReviewComment: (async () => ({ data: {} })) as unknown as PosterGitHubClient["rest"]["pulls"]["createReplyForReviewComment"],
          createReview: (async (params: Record<string, unknown>) => {
            createdReviews.push(params);
            return { data: { id: 500 }, headers: { "x-ratelimit-remaining": "4999" } };
          }) as unknown as PosterGitHubClient["rest"]["pulls"]["createReview"],
        },
        users: {
          getAuthenticated: async () => ({ data: { login: "quality[bot]" } }),
        },
      },
      graphql: (async (query: string, vars?: Record<string, unknown>) => {
        if (query.includes("reviewThreads")) {
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "THREAD_OLD_1",
                      isResolved: false,
                      isOutdated: true,
                      path: "src/auth.ts",
                      line: 2,
                      startLine: 2,
                      originalLine: 2,
                      originalStartLine: 2,
                      root: {
                        nodes: [
                          {
                            author: { login: "quality", __typename: "Bot" },
                            body: "Old stale thread <!-- ocr-1-1-abcdef01 -->",
                          },
                        ],
                      },
                      comments: {
                        totalCount: 1,
                        nodes: [
                          {
                            author: { login: "quality", __typename: "Bot" },
                            body: "Old stale thread <!-- ocr-1-1-abcdef01 -->",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        if (query.includes("resolveReviewThread")) {
          resolvedThreadIds.push(String((vars as { threadId?: string })?.threadId || ""));
          return { resolveReviewThread: { thread: { isResolved: true } } };
        }
        return {};
      }) as unknown as PosterGitHubClient["graphql"],
    };

    const payload: ReviewJobPayload = {
      jobId: "job-test-1",
      tenantId: "t1",
      installationId: 99,
      repoId: "repo-1",
      owner: "acme",
      repo: "app",
      fullName: "acme/app",
      defaultBranch: "main",
      prNumber: 7,
      baseRef: "main",
      baseSha,
      headSha,
      trigger: "pull_request",
      settings: {
        effort: "medium",
        checkpoint_range: true,
        resolve_outdated: "true",
        sast_enabled: false,
        byok: {
          provider: "openai",
          model: "gpt-4o",
          encrypted_api_key: encryptedKey,
        },
      },
    };

    // Mock pool returning a team memory
    const mockPool = {
      query: async (sql: string) => {
        if (sql.includes("FROM team_memories")) {
          return {
            rows: [
              {
                id: "m1",
                path_glob: "src/**",
                rule_text: "Enforce strict token check",
                polarity: "positive",
                confidence: 0.95,
                source_pr: 3,
              },
            ],
          };
        }
        return { rows: [] };
      },
    } as unknown as import("pg").Pool;

    const outcome = await processReviewJob(payload, {
      pool: mockPool,
      masterKey,
      binaryPath: fakeBinary,
      appId: "1",
      privateKey: "unused",
      appSlug: "quality",
      indexerUrl,
      workRoot,
      mintToken: async () => "inst-token",
      createGitHubClient: () => mockGitHub,
      cloneUrlForRepo: () => bareRepo,
    });

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.tokensUsed, 1450);
    assert.equal(outcome.commentsPosted, 1);
    assert.equal(outcome.checkpointAfter, headSha);

    // Sticky summary contains walkthrough + mermaid + checkpoint marker
    assert.equal(issueComments.length, 1);
    const summaryBody = issueComments[0].body;
    assert.ok(summaryBody.includes("### PR Walkthrough"));
    assert.ok(summaryBody.includes("```mermaid"));
    assert.ok(summaryBody.includes("Tightens token validation in auth.ts."));
    assert.ok(summaryBody.includes("<!-- ocr-checkpoint:v1"));

    // Inline comment has suggestion block
    assert.equal(createdReviews.length, 1);
    const inlineComments = createdReviews[0].comments as Array<{ body: string; path: string; line: number }>;
    assert.equal(inlineComments.length, 1);
    assert.equal(inlineComments[0].path, "src/auth.ts");
    assert.ok(inlineComments[0].body.includes("```suggestion\n  return verifyJwtSignature(token);\n```"));

    // Outdated thread resolved via GraphQL
    assert.deepEqual(resolvedThreadIds, ["THREAD_OLD_1"]);

    // Ephemeral workspace must be cleaned up
    assert.equal(fs.existsSync(path.join(workRoot, "job-test-1")), false);
  } finally {
    indexerServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("processReviewJob cleans up ephemeral workspace even when quality binary throws", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-worker-fail-"));
  const workRoot = path.join(tmpDir, "work");
  const { bareRepo, baseSha, headSha } = createTestGitRepo(tmpDir);
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  try {
    const payload: ReviewJobPayload = {
      jobId: "job-fail-1",
      tenantId: "t1",
      installationId: 99,
      repoId: "repo-1",
      owner: "acme",
      repo: "app",
      fullName: "acme/app",
      defaultBranch: "main",
      prNumber: 8,
      baseRef: "main",
      baseSha,
      headSha,
      trigger: "pull_request",
      settings: {},
    };

    await assert.rejects(
      () =>
        processReviewJob(payload, {
          masterKey,
          binaryPath: "/nonexistent/quality",
          appId: "1",
          privateKey: "unused",
          appSlug: "quality",
          workRoot,
          mintToken: async () => "inst-token",
          createGitHubClient: () =>
            ({
              rest: {
                issues: { listComments: async () => ({ data: [] }), createComment: async () => ({ data: {} }), updateComment: async () => ({ data: {} }) },
                pulls: { get: async () => ({ data: {} }), listFiles: async () => ({ data: [] }), listReviewComments: async () => ({ data: [] }), listReviews: async () => ({ data: [] }), createReview: async () => ({ data: {} }), createReplyForReviewComment: async () => ({ data: {} }) },
                users: { getAuthenticated: async () => ({ data: { login: "quality[bot]" } }) },
              },
              graphql: async () => ({}),
            }) as unknown as PosterGitHubClient,
          cloneUrlForRepo: () => bareRepo,
        }),
      /No LLM credentials/
    );

    assert.equal(fs.existsSync(path.join(workRoot, "job-fail-1")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
