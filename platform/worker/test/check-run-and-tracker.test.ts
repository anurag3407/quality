// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, ReviewJobPayload } from "@quality/shared";
import { completeCheckRun, evaluateMergeGate, startCheckRun } from "../src/check-run";
import { PosterGitHubClient } from "../src/github-auth";
import { extractTicketIds, fetchIssueTrackerContext } from "../src/issue-tracker";

test("evaluateMergeGate and completeCheckRun enforce critical/high and SAST gates with annotations", async () => {
  const gate1 = evaluateMergeGate(
    [{ path: "a.ts", start_line: 4, end_line: 4, severity: "high", category: "security", content: "XSS" }],
    [],
    { block_on_severity: "critical" }
  );
  assert.equal(gate1.conclusion, "success");

  const gate2 = evaluateMergeGate(
    [{ path: "a.ts", start_line: 4, end_line: 4, severity: "high", category: "security", content: "XSS" }],
    [],
    { block_on_severity: "high" }
  );
  assert.equal(gate2.conclusion, "action_required");

  const gateSast = evaluateMergeGate([], [{ path: "a.ts", severity: "critical", message: "Leaked key" }], {
    require_sast_pass: true,
  });
  assert.equal(gateSast.conclusion, "action_required");

  let updatedPayload: Record<string, unknown> | undefined;
  const gh = {
    rest: {
      issues: {},
      pulls: {},
      users: { getAuthenticated: async () => ({ data: { login: "quality[bot]" } }) },
      checks: {
        create: async () => ({ data: { id: 888 } }),
        update: async (p: Record<string, unknown>) => {
          updatedPayload = p;
          return { data: {} };
        },
      },
    },
    graphql: async () => ({}),
  } as unknown as PosterGitHubClient;

  const checkId = await startCheckRun(gh, { owner: "acme", repo: "app", headSha: "abc" });
  assert.equal(checkId, 888);

  const conclusion = await completeCheckRun(gh, {
    owner: "acme",
    repo: "app",
    checkRunId: checkId,
    comments: [{ path: "a.ts", start_line: 4, end_line: 4, severity: "high", category: "security", content: "XSS" }],
    sastFindings: [],
    mergeGate: { block_on_severity: "high" },
    summaryUrl: "https://github.com/acme/app/pull/1#issuecomment-1",
  });
  assert.equal(conclusion, "action_required");
  assert.equal((updatedPayload as { conclusion: string }).conclusion, "action_required");
});

test("extractTicketIds and fetchIssueTrackerContext enrich Linear and Jira ticket details", async () => {
  assert.deepEqual(extractTicketIds("feat: ENG-42 auth", "feat/ENG-42-jwt", "Fixes PAY-9"), ["ENG-42", "PAY-9"]);

  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const linearToken = encryptSecret("lin_api_secret", masterKey, "tenant:t1");

  const payload: ReviewJobPayload = {
    jobId: "j1",
    tenantId: "t1",
    installationId: 1,
    repoId: "r1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    defaultBranch: "main",
    prNumber: 3,
    prTitle: "ENG-42: Implement rate limiter",
    baseRef: "main",
    baseSha: "a",
    headSha: "b",
    trigger: "pull_request",
    settings: {
      issue_tracker: { provider: "linear", encrypted_token: linearToken },
    },
  };

  const bg = await fetchIssueTrackerContext(payload, masterKey, async () =>
    new Response(
      JSON.stringify({
        data: {
          issue: {
            identifier: "ENG-42",
            title: "Implement edge rate limiter",
            description: "Limit login to 5 req/min per IP.",
            state: { name: "In Progress" },
          },
        },
      }),
      { status: 200 }
    )
  );
  assert.ok(bg.includes("ENG-42"));
  assert.ok(bg.includes("Limit login to 5 req/min per IP."));
});
