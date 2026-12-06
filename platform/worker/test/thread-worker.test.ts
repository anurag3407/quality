// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, ThreadReplyJobPayload } from "@quality/shared";
import { ExtractedTeamMemory, MemoryStore } from "../src/memory-extractor";
import { processThreadReplyJob, ThreadGitHubClient } from "../src/thread-worker";

test("processThreadReplyJob handles question, @quality fix suggestion, @quality learn, and false-positive memory extraction", async () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const encryptedKey = encryptSecret("sk-thread-test", masterKey, "tenant:t1");

  const postedReplies: Array<{ comment_id: number; body: string }> = [];
  const savedMemories: ExtractedTeamMemory[] = [];

  const memoryStore: MemoryStore = {
    async saveTeamMemory(mem) {
      savedMemories.push(mem);
    },
  };

  const ghClient: ThreadGitHubClient = {
    rest: {
      pulls: {
        get: (async () => ({
          data: { head: { ref: "feat/auth", sha: "headsha" } },
        })) as unknown as ThreadGitHubClient["rest"]["pulls"]["get"],
        listReviewComments: (async () => ({
          data: [
            { id: 100, user: { login: "quality[bot]" }, body: "Missing rate limit on login handler <!-- ocr-1-1-abc -->" },
          ],
        })) as unknown as ThreadGitHubClient["rest"]["pulls"]["listReviewComments"],
        listFiles: (async () => ({
          data: [{ filename: "api/login.ts", patch: "@@ -1,3 +1,4 @@\n+export function login() {}" }],
        })) as unknown as ThreadGitHubClient["rest"]["pulls"]["listFiles"],
        createReplyForReviewComment: (async (params: { comment_id: number; body: string }) => {
          postedReplies.push({ comment_id: params.comment_id, body: params.body });
          return { data: {} };
        }) as unknown as ThreadGitHubClient["rest"]["pulls"]["createReplyForReviewComment"],
      },
      repos: {
        getContent: (async () => ({
          data: {
            sha: "blobsha123",
            content: Buffer.from("export function login(req: Req) {\n  return authenticate(req);\n}\n").toString("base64"),
            encoding: "base64",
          },
        })) as unknown as ThreadGitHubClient["rest"]["repos"]["getContent"],
        createOrUpdateFileContents: (async () => ({
          data: { commit: { sha: "deadbeef1234567" } },
        })) as unknown as ThreadGitHubClient["rest"]["repos"]["createOrUpdateFileContents"],
      },
    },
  };

  const basePayload: Omit<ThreadReplyJobPayload, "jobId" | "commentId" | "body"> = {
    tenantId: "t1",
    installationId: 42,
    repoId: "repo-1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    prNumber: 9,
    inReplyToId: 100,
    threadRootId: 100,
    path: "api/login.ts",
    line: 2,
    startLine: 2,
    authorLogin: "alice",
    authorAssociation: "MEMBER",
    headSha: "headsha",
    settings: { byok: { provider: "openai", encrypted_api_key: encryptedKey } },
  };

  // 1. Question
  const qRes = await processThreadReplyJob(
    { ...basePayload, jobId: "t-q", commentId: 101, body: "@quality why does this matter?" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      memoryStore,
      mintToken: async () => "tok",
      createGitHubClient: () => ghClient,
      createLLMClient: () => ({
        complete: async () => "Unauthenticated endpoints can be brute-forced without rate limits.",
      }),
    }
  );
  assert.equal(qRes.intent, "question");
  assert.ok(postedReplies[0].body.includes("brute-forced"));

  // 2. @quality fix -> suggestion block
  const fRes = await processThreadReplyJob(
    { ...basePayload, jobId: "t-fix", commentId: 102, body: "@quality fix" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      memoryStore,
      mintToken: async () => "tok",
      createGitHubClient: () => ghClient,
      createLLMClient: () => ({
        complete: async () => "```suggestion\n  return authenticateWithLimit(req);\n```",
      }),
    }
  );
  assert.equal(fRes.intent, "fix");
  assert.ok(postedReplies[1].body.includes("```suggestion"));

  // 3. @quality learn: ...
  const lRes = await processThreadReplyJob(
    { ...basePayload, jobId: "t-learn", commentId: 103, body: "@quality learn: Always use Zod schemas in api/*" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      memoryStore,
      mintToken: async () => "tok",
      createGitHubClient: () => ghClient,
      createLLMClient: () => ({
        complete: async () => '{"path_glob":"api/**","rule_text":"Always validate payloads with Zod schemas","polarity":"positive"}',
      }),
    }
  );
  assert.equal(lRes.intent, "learn");
  assert.equal(savedMemories.length, 1);
  assert.equal(savedMemories[0].polarity, "positive");
  assert.equal(savedMemories[0].pathGlob, "api/**");

  // 4. False positive pushback -> negative memory
  const pRes = await processThreadReplyJob(
    { ...basePayload, jobId: "t-fb", commentId: 104, body: "We handle rate limiting at the API gateway, false positive" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      memoryStore,
      mintToken: async () => "tok",
      createGitHubClient: () => ghClient,
      createLLMClient: () => ({
        complete: async () => '{"path_glob":"api/**","rule_text":"Do not flag missing per-handler rate limits; handled at API gateway","polarity":"negative"}',
      }),
    }
  );
  assert.equal(pRes.intent, "feedback_memory");
  assert.equal(savedMemories.length, 2);
  assert.equal(savedMemories[1].polarity, "negative");

  // 5. Bot loop protection
  const botRes = await processThreadReplyJob(
    { ...basePayload, jobId: "t-bot", commentId: 105, authorLogin: "quality[bot]", body: "@quality fix" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      memoryStore,
      mintToken: async () => "tok",
      createGitHubClient: () => ghClient,
    }
  );
  assert.equal(botRes.intent, "ignored_bot");
  assert.equal(postedReplies.length, 4);
});
