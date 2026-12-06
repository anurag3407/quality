// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseSourceFile } from "@quality/indexer/dist/src/ast-parser";
import { GraphStore, IndexedChunkInput } from "@quality/indexer/dist/src/graph-store";
import { buildIndexerApp } from "@quality/indexer/dist/src/server";
import { processReviewJob } from "@quality/worker/dist/src/review-worker";

class LiveTestGraphStore implements GraphStore {
  private readonly nodes = new Map<string, any[]>();
  private readonly edges = new Map<string, any[]>();

  async replaceFileIndex(repoId: string, filePath: string, nodes: any[], edges: any[], _chunks: IndexedChunkInput[]) {
    this.nodes.set(`${repoId}:${filePath}`, nodes);
    this.edges.set(`${repoId}:${filePath}`, edges);
  }
  async deleteFileIndex() {}
  async updateLastIndexedSha() {}
  async queryBlastRadius(repoId: string, paths: string[]) {
    const out = [];
    for (const p of paths) {
      for (const n of this.nodes.get(`${repoId}:${p}`) || []) {
        const callers: string[] = [];
        for (const [k, edgeList] of this.edges.entries()) {
          const srcFile = k.slice(repoId.length + 1);
          if (srcFile === p) continue;
          for (const e of edgeList) {
            if (e.targetSymbol === n.symbolName || e.targetSymbolId === n.symbolId) {
              callers.push(`${srcFile}:${e.lineNumber}`);
            }
          }
        }
        if (callers.length > 0) {
          out.push({ file: p, symbol: n.symbolName, kind: n.symbolKind, callers, dependents: callers });
        }
      }
    }
    return out;
  }
  async queryCallers() {
    return [];
  }
  async semanticSearch() {
    return [];
  }
}

test("Multi-service E2E pipeline: Indexer HTTP + Credential Proxy + Real Compiled quality Binary + Poster", async () => {
  const binaryPath = path.resolve(__dirname, "../../../..", "dist/quality");
  assert.ok(fs.existsSync(binaryPath), `Expected quality binary at ${binaryPath}`);

  // 1. Seed real git repo & index it into real Indexer Fastify HTTP server
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quality-e2e-live-"));
  const remoteDir = path.join(tmp, "remote.git");
  const seedDir = path.join(tmp, "seed");
  const mirrorRoot = path.join(tmp, "mirrors");

  execFileSync("git", ["init", "--bare", remoteDir]);
  execFileSync("git", ["clone", remoteDir, seedDir], { stdio: "ignore" });
  execFileSync("git", ["-C", seedDir, "config", "user.email", "dev@example.com"]);
  execFileSync("git", ["-C", seedDir, "config", "user.name", "Dev"]);
  execFileSync("git", ["-C", seedDir, "checkout", "-b", "main"]);
  fs.mkdirSync(path.join(seedDir, "src"), { recursive: true });
  const authSrc = "export function verifyJwt(tok: string): boolean {\n  return Boolean(tok);\n}\n";
  const routesSrc = "import { verifyJwt } from './auth';\nexport function route(t: string) {\n  return verifyJwt(t);\n}\n";
  fs.writeFileSync(path.join(seedDir, "src/auth.ts"), authSrc);
  fs.writeFileSync(path.join(seedDir, "src/routes.ts"), routesSrc);
  execFileSync("git", ["-C", seedDir, "add", "."]);
  execFileSync("git", ["-C", seedDir, "commit", "-m", "base"]);
  execFileSync("git", ["-C", seedDir, "push", "origin", "main"], { stdio: "ignore" });
  const baseSha = execFileSync("git", ["-C", seedDir, "rev-parse", "HEAD"]).toString().trim();

  execFileSync("git", ["-C", seedDir, "checkout", "-b", "feat/pr"]);
  fs.writeFileSync(
    path.join(seedDir, "src/auth.ts"),
    "export function verifyJwt(tok: string, requiredAud: string): boolean {\n  return Boolean(tok && requiredAud);\n}\n"
  );
  execFileSync("git", ["-C", seedDir, "add", "."]);
  execFileSync("git", ["-C", seedDir, "commit", "-m", "require audience"]);
  execFileSync("git", ["-C", seedDir, "push", "origin", "feat/pr"], { stdio: "ignore" });
  const headSha = execFileSync("git", ["-C", seedDir, "rev-parse", "HEAD"]).toString().trim();

  const graphStore = new LiveTestGraphStore();
  const parsedAuth = await parseSourceFile("src/auth.ts", authSrc);
  const parsedRoutes = await parseSourceFile("src/routes.ts", routesSrc);
  await graphStore.replaceFileIndex("repo-e2e", "src/auth.ts", parsedAuth!.nodes, parsedAuth!.edges, []);
  await graphStore.replaceFileIndex("repo-e2e", "src/routes.ts", parsedRoutes!.nodes, parsedRoutes!.edges, []);

  const indexerApp = buildIndexerApp({ store: graphStore, internalToken: "idx-secret" });
  const indexerUrl = await indexerApp.listen({ host: "127.0.0.1", port: 0 });

  // 2. Start fake OpenAI HTTP server asserting real BYOK key comes ONLY from worker LLM proxy!
  const llmAuthSeen: string[] = [];
  let sawBlastContextInPrompt = false;
  let llmSeq = 0;
  const fakeLLM = http.createServer(async (req, res) => {
    llmAuthSeen.push(String(req.headers.authorization || ""));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      messages?: Array<{ role: string; content?: string }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    llmSeq++;
    const promptAll = (body.messages || []).map((m) => m.content || "").join("\n");
    if (promptAll.includes("src/routes.ts:3")) {
      sawBlastContextInPrompt = true;
    }

    const lastMsg = body.messages?.[body.messages.length - 1];
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const canComment = body.tools?.some((t) => t.function?.name === "code_comment");
    const canFinish = body.tools?.some((t) => t.function?.name === "task_done");
    const canFilter = body.tools?.some((t) => t.function?.name === "report_incorrect_comments");

    if (canFilter) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `e2e-${llmSeq}`,
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: `flt-${llmSeq}`,
                    type: "function",
                    function: { name: "report_incorrect_comments", arguments: JSON.stringify({ comment_ids: [], analysis: [] }) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        })
      );
      return;
    }

    if (!hasTools) {
      let content = "Done";
      if (promptAll.includes("REVIEW_FILTER") || promptAll.includes("reflection")) content = "[]";
      else if (promptAll.includes("walkthrough") || promptAll.includes("Mermaid")) {
        content = JSON.stringify({
          summary: "Updates verifyJwt parameter list",
          diagram: "flowchart TD\n  routes-->auth",
          files: [{ path: "src/auth.ts", change_type: "modified", summary: "Added requiredAud param" }],
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `e2e-${llmSeq}`,
          choices: [{ message: { role: "assistant", content } }],
          usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
        })
      );
      return;
    }

    if (lastMsg?.role === "tool") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `e2e-${llmSeq}`,
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: canFinish
                  ? [{ id: `done-${llmSeq}`, type: "function", function: { name: "task_done", arguments: "{}" } }]
                  : undefined,
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        })
      );
      return;
    }

    const commentArgs = {
      comments: [
        {
          path: "src/auth.ts",
          severity: "high",
          category: "bug",
          existing_code: "export function verifyJwt(tok: string, requiredAud: string): boolean {",
          content: "Adding requiredAud breaks caller src/routes.ts:3.",
        },
      ],
    };
    const toolCalls = canComment
      ? [{ id: `cmt-${llmSeq}`, type: "function", function: { name: "code_comment", arguments: JSON.stringify(commentArgs) } }]
      : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `e2e-${llmSeq}`,
        choices: [{ message: { role: "assistant", content: "", tool_calls: toolCalls } }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      })
    );
  });
  await new Promise<void>((r) => fakeLLM.listen(0, "127.0.0.1", r));
  const llmPort = (fakeLLM.address() as { port: number }).port;

  // 3. Collect Check Runs & PR review comments on mock GitHub client
  let checkCreated = false;
  let checkConclusion = "";
  const postedReviews: unknown[] = [];
  const stickyComments: string[] = [];

  try {
    process.env.GIT_MIRROR_ROOT = mirrorRoot;
    const outcome = await processReviewJob(
      {
        jobId: "job-e2e-live-1",
        tenantId: "t-e2e",
        installationId: 1,
        repoId: "repo-e2e",
        owner: "acme",
        repo: "app",
        fullName: "acme/app",
        defaultBranch: "main",
        prNumber: 99,
        baseRef: "main",
        baseSha,
        headSha,
        trigger: "pull_request",
        settings: {
          effort: "low",
          sast_enabled: false,
          merge_gate: { block_on_severity: "high" },
        },
      },
      {
        masterKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        binaryPath,
        appId: "1",
        privateKey: "unused",
        appSlug: "quality",
        indexerUrl,
        indexerToken: "idx-secret",
        workRoot: path.join(tmp, "work"),
        defaultLLM: {
          provider: "openai",
          protocol: "openai",
          url: `http://127.0.0.1:${llmPort}/v1/chat/completions`,
          model: "gpt-4o-mini",
          apiKey: "sk-real-e2e-secret",
        },
        mintToken: async () => "ghs_e2e_tok",
        cloneUrlForRepo: () => remoteDir,
        runQuality: async (opts) => {
          const { runQualityBinary } = await import("@quality/worker/dist/src/quality-runner");
          const res = await runQualityBinary(opts);
          if (res.exitCode !== 0 || !res.rawJson) {
            throw new Error(`quality binary failed (exit=${res.exitCode}): ${res.stderr}`);
          }
          return res;
        },
        createGitHubClient: () =>
          ({
            rest: {
              issues: {
                listComments: async () => ({ data: [] }),
                createComment: async ({ body }: { body: string }) => {
                  stickyComments.push(body);
                  return { data: { id: 1, html_url: "https://github.com/acme/app/pull/99#issuecomment-1" } };
                },
                updateComment: async ({ body }: { body: string }) => {
                  stickyComments.push(body);
                  return { data: { id: 1, html_url: "https://github.com/acme/app/pull/99#issuecomment-1" } };
                },
              },
              pulls: {
                get: async () => ({ data: { base: { ref: "main" }, head: { sha: headSha } } }),
                listFiles: async () => ({ data: [{ filename: "src/auth.ts", status: "modified" }] }),
                listReviewComments: async () => ({ data: [] }),
                listReviews: async () => ({ data: [] }),
                createReview: async (req: unknown) => {
                  postedReviews.push(req);
                  return { data: { id: 500 }, headers: { "x-ratelimit-remaining": "4999" } };
                },
                createReplyForReviewComment: async () => ({ data: { id: 1 } }),
              },
              checks: {
                create: async () => {
                  checkCreated = true;
                  return { data: { id: 888 } };
                },
                update: async ({ conclusion }: { conclusion?: string }) => {
                  checkConclusion = String(conclusion || "");
                  return { data: { id: 888 } };
                },
              },
              users: {
                getAuthenticated: async () => ({ data: { login: "quality[bot]" } }),
              },
            },
            graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } }),
          } as any),
      }
    );

    assert.equal(outcome.status, "completed");
    assert.ok(outcome.commentsPosted >= 1);
    assert.equal(checkCreated, true);
    assert.equal(checkConclusion, "action_required");
    assert.equal(sawBlastContextInPrompt, true);
    assert.ok(llmAuthSeen.length >= 1);
    assert.ok(llmAuthSeen.every((h) => h === "Bearer sk-real-e2e-secret"));
    assert.ok(stickyComments.some((b) => b.includes("flowchart TD")));
  } finally {
    delete process.env.GIT_MIRROR_ROOT;
    await indexerApp.close().catch(() => undefined);
    await new Promise<void>((r) => fakeLLM.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
