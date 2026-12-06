// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, ThreadReplyJobPayload } from "@quality/shared";
import {
  buildSandboxDockerArgs,
  parseActionlintJSON,
  parseBiomeJSON,
  parseGolangciLintJSON,
  parseRuffJSON,
  parseShellcheckJSON,
  parseTrivyJSON,
  runDeterministicSAST,
} from "../src/sast";
import { processThreadReplyJob, ThreadGitHubClient } from "../src/thread-worker";

test("multi-linter parsers normalize ruff, golangci-lint, trivy, biome, actionlint, shellcheck", () => {
  const changed = new Set(["app/main.py", "pkg/srv.go", "package-lock.json", "src/app.ts", ".github/workflows/ci.yml", "run.sh"]);

  assert.equal(
    parseRuffJSON(JSON.stringify([{ code: "F401", filename: "app/main.py", message: "unused import", location: { row: 3 } }]))[0].tool,
    "ruff"
  );
  assert.equal(
    parseGolangciLintJSON(
      JSON.stringify({ Issues: [{ FromLinter: "errcheck", Text: "unchecked err", Pos: { Filename: "pkg/srv.go", Line: 12 } }] }),
      changed
    )[0].rule_id,
    "errcheck"
  );
  assert.equal(
    parseTrivyJSON(
      JSON.stringify({ Results: [{ Target: "package-lock.json", Vulnerabilities: [{ VulnerabilityID: "CVE-2025-1", Severity: "CRITICAL", PkgName: "lodash", Title: "Prototype pollution" }] }] }),
      changed
    )[0].severity,
    "critical"
  );
  assert.equal(
    parseBiomeJSON(JSON.stringify({ diagnostics: [{ category: "lint/correctness", severity: "error", description: "bad hook", location: { path: { file: "src/app.ts" } } }] }))[0].severity,
    "high"
  );
  assert.equal(
    parseActionlintJSON(JSON.stringify([{ filepath: ".github/workflows/ci.yml", line: 8, kind: "expression", message: "bad expr" }]))[0].tool,
    "actionlint"
  );
  assert.equal(
    parseShellcheckJSON(JSON.stringify([{ file: "run.sh", line: 4, level: "warning", code: 2086, message: "quote var" }]))[0].rule_id,
    "SC2086"
  );
});

test("runDeterministicSAST supports rootless sandboxed docker mode", async () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const findings = await runDeterministicSAST("/tmp/repo", ["app/main.py", "run.sh"], {
    sandboxImage: "quality-linters:v1",
    enabledLinters: ["ruff", "shellcheck"],
    execCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      if (args.includes("ruff")) {
        return { stdout: JSON.stringify([{ code: "B001", filename: "app/main.py", message: "bare except", location: { row: 9 } }]), stderr: "" };
      }
      return { stdout: JSON.stringify([{ file: "run.sh", line: 2, level: "error", code: 2046, message: "word split" }]), stderr: "" };
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, "docker");
  assert.ok(calls[0].args.includes("--network=none"));
  assert.ok(calls[0].args.includes("--read-only"));
  assert.ok(calls[0].args.includes("--cap-drop=ALL"));
  assert.equal(findings.length, 2);

  const dockerArgs = buildSandboxDockerArgs("/tmp/r", "img:1", "ruff", ["check"]);
  assert.ok(dockerArgs.includes("/tmp/r:/workspace:ro"));
});

test("processThreadReplyJob handles @quality commit fix and @quality generate tests safely", async () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const encryptedKey = encryptSecret("sk-test", masterKey, "tenant:t1");

  const commits: Array<{ path: string; branch: string; message: string }> = [];
  const replies: string[] = [];

  const gh: ThreadGitHubClient = {
    rest: {
      pulls: {
        get: (async () => ({ data: { head: { ref: "feat/x", sha: "h1" } } })) as unknown as ThreadGitHubClient["rest"]["pulls"]["get"],
        listReviewComments: (async () => ({ data: [] })) as unknown as ThreadGitHubClient["rest"]["pulls"]["listReviewComments"],
        listFiles: (async () => ({ data: [{ filename: "src/calc.ts", patch: "+export const add = (a,b)=>a+b;" }] })) as unknown as ThreadGitHubClient["rest"]["pulls"]["listFiles"],
        createReplyForReviewComment: (async (p: { body: string }) => {
          replies.push(p.body);
          return { data: {} };
        }) as unknown as ThreadGitHubClient["rest"]["pulls"]["createReplyForReviewComment"],
      },
      repos: {
        getContent: (async () => ({
          data: { sha: "oldsha", content: Buffer.from("export const add = (a: number, b: number) => a + b;\n").toString("base64"), encoding: "base64" },
        })) as unknown as ThreadGitHubClient["rest"]["repos"]["getContent"],
        createOrUpdateFileContents: (async (p: { path: string; branch: string; message: string }) => {
          commits.push({ path: p.path, branch: p.branch, message: p.message });
          return { data: { commit: { sha: "abc123456789" } } };
        }) as unknown as ThreadGitHubClient["rest"]["repos"]["createOrUpdateFileContents"],
      },
    },
  };

  const base: Omit<ThreadReplyJobPayload, "jobId" | "commentId" | "body"> = {
    tenantId: "t1",
    installationId: 1,
    repoId: "r1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    headRepoFullName: "acme/app",
    prNumber: 5,
    path: "src/calc.ts",
    line: 1,
    authorLogin: "dev",
    authorAssociation: "MEMBER",
    headRef: "feat/x",
    headSha: "h1",
    settings: { byok: { provider: "openai", encrypted_api_key: encryptedKey } },
  };

  // Fork protection blocks commit fix on external forks
  const forkRes = await processThreadReplyJob(
    { ...base, jobId: "j-fork", commentId: 1, headRepoFullName: "forker/app", body: "@quality commit fix" },
    { masterKey, appId: "1", privateKey: "k", mintToken: async () => "t", createGitHubClient: () => gh, createLLMClient: () => ({ complete: async () => "" }) }
  );
  assert.ok(forkRes.replyBody.includes("external fork"));
  assert.equal(commits.length, 0);

  // Valid @quality commit fix
  const fixRes = await processThreadReplyJob(
    { ...base, jobId: "j-fix", commentId: 2, body: "@quality commit fix" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      mintToken: async () => "t",
      createGitHubClient: () => gh,
      createLLMClient: () => ({
        complete: async () => JSON.stringify({
          commit_message: "fix: guard NaN in add",
          files: [{ path: "src/calc.ts", content: "export const add = (a: number, b: number) => (Number.isFinite(a) && Number.isFinite(b) ? a + b : 0);\n" }],
        }),
      }),
    }
  );
  assert.equal(fixRes.commitSha, "abc123456789");
  assert.equal(commits.length, 1);

  // @quality generate tests
  const testRes = await processThreadReplyJob(
    { ...base, jobId: "j-tests", commentId: 3, body: "@quality generate tests" },
    {
      masterKey,
      appId: "1",
      privateKey: "k",
      mintToken: async () => "t",
      createGitHubClient: () => gh,
      createLLMClient: () => ({
        complete: async () => "```ts\nimport assert from 'node:assert';\nassert.equal(add(1, 2), 3);\n```",
      }),
    }
  );
  assert.equal(testRes.intent, "generate_tests");
  assert.ok(testRes.replyBody.includes("src/calc.test.ts"));
  assert.equal(replies.length, 3);
});
