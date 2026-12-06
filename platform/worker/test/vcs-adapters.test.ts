// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import test from "node:test";
import { promisify } from "util";
import { encryptSecret } from "@quality/shared";
import { processReviewJob } from "../src/review-worker";
import { processThreadReplyJob } from "../src/thread-worker";
import { BitbucketVCSAdapter } from "../src/vcs/bitbucket-adapter";
import { GitLabVCSAdapter } from "../src/vcs/gitlab-adapter";

const execFileAsync = promisify(execFile);

test("GitLabVCSAdapter publishes sticky walkthrough, diff discussions, suggestions, and commit status", async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body: parsedBody });

    if (url.endsWith("/notes?per_page=100") && method === "GET") {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.endsWith("/notes") && method === "POST") {
      return new Response(JSON.stringify({ id: 901 }), { status: 201 });
    }
    if (url.includes("/discussions?per_page=100") && method === "GET") {
      return new Response(
        JSON.stringify([
          {
            id: "disc-old",
            notes: [{ id: 77, body: "<!-- quality-inline:active --> Old warning", resolvable: true, resolved: false }],
          },
        ]),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ id: 500 }), { status: 201 });
  }) as typeof fetch;

  const adapter = new GitLabVCSAdapter({
    baseUrl: "https://gitlab.example.com",
    token: "glpat-test",
    fetchImpl: fakeFetch,
  });

  const cloneSpec = await adapter.resolveCloneSpec("acme/service", 12);
  assert.equal(cloneSpec.cloneUrl, "https://gitlab.example.com/acme/service.git");
  assert.equal(cloneSpec.authUsername, "oauth2");
  assert.equal(cloneSpec.prRef, "refs/merge-requests/12/head");

  await adapter.startCheck({ fullName: "acme/service", headSha: "deadbeef", state: "running", summary: "running" });
  const pub = await adapter.publishReview({
    owner: "acme",
    repo: "service",
    fullName: "acme/service",
    prNumber: 12,
    baseSha: "base123",
    headSha: "deadbeef",
    fingerprint: "fp-1",
    summaryText: "Looks mostly solid",
    walkthrough: { summary: "Updated auth", diagram: "flowchart LR\nA-->B" },
    comments: [
      {
        path: "src/auth.ts",
        end_line: 14,
        severity: "high",
        category: "security",
        content: "**Bypass risk**\n\nUse strict check:\n```suggestion\nverifyStrict(tok)\n```",
      },
    ],
    resolveOutdated: true,
  });

  assert.equal(pub.commentsPosted, 1);
  assert.equal(pub.resolvedThreads, 1);
  assert.ok(pub.summaryUrl.includes("#note_901"));

  const discCall = calls.find((c) => c.url.endsWith("/discussions") && c.method === "POST");
  assert.ok(discCall);
  assert.ok(String((discCall.body as { body: string }).body).includes("```suggestion:-0+0"));
  assert.ok(calls.some((c) => c.url.includes("/discussions/disc-old?resolved=true") && c.method === "PUT"));
});

test("processReviewJob supports non-GitHub Bitbucket provider via VCSAdapter and builds real git checkout", async () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const encryptedToken = encryptSecret("bb-secret-token", masterKey, "tenant:t-bb");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quality-bb-test-"));
  const remoteDir = path.join(root, "remote.git");
  const seedDir = path.join(root, "seed");
  const workRoot = path.join(root, "work");

  const bbCalls: Array<{ url: string; method: string }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    bbCalls.push({ url, method });
    if (method === "GET" && url.includes("/comments")) {
      return new Response(JSON.stringify({ values: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 333 }), { status: 201 });
  }) as typeof fetch;

  try {
    await execFileAsync("git", ["init", "--bare", remoteDir]);
    await execFileAsync("git", ["clone", remoteDir, seedDir]);
    await execFileAsync("git", ["-C", seedDir, "config", "user.email", "dev@example.com"]);
    await execFileAsync("git", ["-C", seedDir, "config", "user.name", "Dev"]);
    await execFileAsync("git", ["-C", seedDir, "checkout", "-b", "main"]);
    await fs.writeFile(path.join(seedDir, "app.ts"), "export const v = 1;\n");
    await execFileAsync("git", ["-C", seedDir, "add", "."]);
    await execFileAsync("git", ["-C", seedDir, "commit", "-m", "init"]);
    await execFileAsync("git", ["-C", seedDir, "push", "origin", "main"]);
    const baseSha = (await execFileAsync("git", ["-C", seedDir, "rev-parse", "HEAD"])).stdout.trim();

    await execFileAsync("git", ["-C", seedDir, "checkout", "-b", "feat/bb"]);
    await fs.writeFile(path.join(seedDir, "app.ts"), "export const v = 2;\n");
    await execFileAsync("git", ["-C", seedDir, "add", "."]);
    await execFileAsync("git", ["-C", seedDir, "commit", "-m", "bump"]);
    await execFileAsync("git", ["-C", seedDir, "push", "origin", "feat/bb"]);
    const headSha = (await execFileAsync("git", ["-C", seedDir, "rev-parse", "HEAD"])).stdout.trim();

    const outcome = await processReviewJob(
      {
        jobId: "job-bb-1",
        tenantId: "t-bb",
        installationId: 0,
        vcsProvider: "bitbucket",
        repoId: "bb-repo-1",
        owner: "ws",
        repo: "app",
        fullName: "ws/app",
        defaultBranch: "main",
        prNumber: 7,
        baseRef: "main",
        baseSha,
        headSha,
        trigger: "pull_request",
        settings: {
          sast_enabled: false,
          vcs_auth: {
            token_type: "bitbucket_token",
            encrypted_token: encryptedToken,
          },
          merge_gate: { block_on_severity: "critical" },
        },
      },
      {
        masterKey,
        binaryPath: "/usr/bin/true",
        appId: "0",
        privateKey: "unused",
        appSlug: "quality",
        workRoot,
        defaultLLM: { apiKey: "k", model: "m" },
        cloneUrlForRepo: () => remoteDir,
        fetchImpl: fakeFetch,
        runQuality: async (opts) => {
          await fs.writeFile(
            opts.resultPath,
            JSON.stringify({
              status: "ok",
              summary: { total_tokens: 420 },
              walkthrough: { summary: "Updated v constant" },
              comments: [{ path: "app.ts", line: 1, severity: "medium", category: "style", message: "nit" }],
            })
          );
          return {
            exitCode: 0,
            stderr: "",
            rawJson: {
              status: "ok",
              summary: { total_tokens: 420 },
              walkthrough: { summary: "Updated v constant" },
              comments: [{ path: "app.ts", end_line: 1, severity: "medium", category: "style", content: "nit" }],
            },
          };
        },
      }
    );

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.commentsPosted, 1);
    assert.ok(bbCalls.some((c) => c.url.includes("/statuses/build") && c.method === "POST"));
    assert.ok(bbCalls.some((c) => c.url.includes("/pullrequests/7/comments") && c.method === "POST"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("processThreadReplyJob aborts @quality commit fix when verify_command fails and commits multi-file atomic fix on GitLab when passing", async () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const encryptedToken = encryptSecret("gl-tok", masterKey, "tenant:t-gl");
  const committedRequests: unknown[] = [];

  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    if (url.includes("/discussions?per_page=100")) {
      return new Response(
        JSON.stringify([{ id: "disc-1", notes: [{ id: 10, body: "bug", author: { username: "quality" } }] }]),
        { status: 200 }
      );
    }
    if (url.includes("/merge_requests/4/changes")) {
      return new Response(JSON.stringify({ changes: [{ new_path: "src/a.ts", diff: "+bad()" }] }), { status: 200 });
    }
    if (url.includes("/repository/files/")) {
      const encoded = Buffer.from("export const a = 1;\n", "utf8").toString("base64");
      return new Response(JSON.stringify({ content: encoded }), { status: 200 });
    }
    if (url.endsWith("/repository/commits") && method === "POST") {
      committedRequests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "deadcafebabe" }), { status: 201 });
    }
    return new Response(JSON.stringify({ id: 99 }), { status: 201 });
  }) as typeof fetch;

  const basePayload = {
    jobId: "thr-gl-1",
    tenantId: "t-gl",
    installationId: 0,
    vcsProvider: "gitlab" as const,
    repoId: "gl-1",
    owner: "acme",
    repo: "web",
    fullName: "acme/web",
    prNumber: 4,
    commentId: 10,
    discussionId: "disc-1",
    path: "src/a.ts",
    line: 1,
    authorLogin: "alice",
    authorAssociation: "MEMBER",
    body: "@quality commit fix",
    headRef: "feat/fix",
    headSha: "abc123",
    settings: {
      verify_command: "npm test",
      vcs_auth: { token_type: "gitlab_pat" as const, encrypted_token: encryptedToken },
    },
  };

  // First run: verify command fails -> must abort commit!
  const aborted = await processThreadReplyJob(basePayload, {
    masterKey,
    appId: "0",
    privateKey: "",
    defaultLLM: { apiKey: "k", model: "m" },
    fetchImpl: fakeFetch,
    createLLMClient: () => ({
      complete: async () =>
        JSON.stringify({
          commit_message: "fix: update a and b",
          files: [
            { path: "src/a.ts", content: "export const a = 2;\n" },
            { path: "src/b.ts", content: "export const b = 2;\n" },
          ],
        }),
    }),
    runVerifyCommand: async () => ({ ok: false, output: "Test failed: expected 2" }),
  });

  assert.equal(aborted.intent, "commit_fix");
  assert.equal(aborted.commitSha, undefined);
  assert.ok(aborted.replyBody.includes("Aborted `@quality commit fix`"));
  assert.equal(committedRequests.length, 0);

  // Second run: verify passes -> single atomic multi-file commit!
  const committed = await processThreadReplyJob(basePayload, {
    masterKey,
    appId: "0",
    privateKey: "",
    defaultLLM: { apiKey: "k", model: "m" },
    fetchImpl: fakeFetch,
    createLLMClient: () => ({
      complete: async () =>
        JSON.stringify({
          commit_message: "fix: update a and b",
          files: [
            { path: "src/a.ts", content: "export const a = 2;\n" },
            { path: "src/b.ts", content: "export const b = 2;\n" },
          ],
        }),
    }),
    runVerifyCommand: async () => ({ ok: true, output: "All tests pass" }),
  });

  assert.equal(committed.commitSha, "deadcafebabe");
  assert.equal(committedRequests.length, 1);
  assert.equal((committedRequests[0] as { actions: unknown[] }).actions.length, 2);

  // Sanity: Bitbucket adapter commitFiles check
  const bb = new BitbucketVCSAdapter({ token: "tok", fetchImpl: fakeFetch });
  const bbSpec = await bb.resolveCloneSpec("ws/repo", 9);
  assert.equal(bbSpec.authUsername, "x-token-auth");
  assert.equal(bbSpec.prRef, "refs/pull-requests/9/from");
});
