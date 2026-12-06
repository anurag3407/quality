// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { FeedbackSyncJobPayload } from "@quality/shared";
import {
  CommentFeedbackRecord,
  FeedbackGitHubClient,
  FeedbackMemoryCandidate,
  FeedbackStore,
  processFeedbackSyncJob,
} from "../src/feedback-worker";

test("processFeedbackSyncJob records reaction/resolution signals and promotes negative team memories", async () => {
  const feedbackRows: CommentFeedbackRecord[] = [];
  const candidates: FeedbackMemoryCandidate[] = [];
  let negativeCount = 2; // Simulate 2 prior dismissals -> 3rd triggers autoActivate=true

  const store: FeedbackStore = {
    async upsertFeedback(rec) {
      feedbackRows.push(rec);
    },
    async countNegativeByPathGlob() {
      return negativeCount;
    },
    async saveCandidateMemory(mem) {
      candidates.push(mem);
    },
  };

  const gh: FeedbackGitHubClient = {
    rest: {
      pulls: {
        listReviewComments: (async () => ({
          data: [
            {
              id: 201,
              path: "api/orders.ts",
              user: { login: "quality[bot]" },
              body: "**[maintainability · medium]** Missing null guard <!-- ocr-1-1-aaa111 -->",
            },
            {
              id: 202,
              path: "api/orders.ts",
              user: { login: "quality[bot]" },
              body: "**[security · high]** SQL string interpolation <!-- ocr-1-2-bbb222 -->",
            },
          ],
        })) as unknown as FeedbackGitHubClient["rest"]["pulls"]["listReviewComments"],
      },
      reactions: {
        listForPullRequestReviewComment: (async ({ comment_id }: { comment_id: number }) => ({
          data: comment_id === 201 ? [{ content: "-1" }] : [{ content: "+1" }],
        })) as unknown as FeedbackGitHubClient["rest"]["reactions"]["listForPullRequestReviewComment"],
      },
    },
    graphql: (async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              { isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 201 }] } },
              { isResolved: true, isOutdated: true, comments: { nodes: [{ databaseId: 202 }] } },
            ],
          },
        },
      },
    })) as unknown as FeedbackGitHubClient["graphql"],
  };

  const payload: FeedbackSyncJobPayload = {
    jobId: "fb-1",
    tenantId: "t1",
    installationId: 42,
    repoId: "repo-1",
    owner: "acme",
    repo: "app",
    fullName: "acme/app",
    prNumber: 15,
    merged: true,
    headSha: "sha123",
    settings: {},
  };

  const res1 = await processFeedbackSyncJob(payload, {
    feedbackStore: store,
    masterKey: "k",
    appId: "1",
    privateKey: "p",
    appSlug: "quality",
    mintToken: async () => "tok",
    createGitHubClient: () => gh,
  });

  assert.equal(res1.processed, 2);
  assert.equal(res1.candidatesCreated, 1);
  assert.equal(feedbackRows[0].signalScore, -3.5);
  assert.equal(feedbackRows[1].signalScore, 3.0);
  // First run had negativeCount=2 (<3), so candidate is staged for review (active=false)
  assert.equal(candidates[0].active, false);
  assert.equal(candidates[0].polarity, "negative");
  assert.equal(candidates[0].pathGlob, "api/**");

  // Once >=3 dismissals exist, candidate auto-activates
  negativeCount = 3;
  await processFeedbackSyncJob(payload, {
    feedbackStore: store,
    masterKey: "k",
    appId: "1",
    privateKey: "p",
    appSlug: "quality",
    mintToken: async () => "tok",
    createGitHubClient: () => gh,
  });
  assert.equal(candidates[1].active, true);
});
