// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { ReviewJobPayload, VCSProviderKind, WalkthroughResult } from "@quality/shared";
import { ReviewCommentSummary } from "../check-run";

export const STICKY_SUMMARY_MARKER = "<!-- quality:sticky-summary -->";
export const CHECKPOINT_MARKER_RE = /<!--\s*quality:checkpoint\s+({[\s\S]*?})\s*-->/;

export interface VCSCloneSpec {
  cloneUrl: string;
  token?: string;
  authUsername?: string;
  prRef?: string;
}

export interface VCSCheckpointState {
  lastReviewedSha: string;
  fingerprint: string;
  noop: boolean;
}

export interface VCSCommitFile {
  path: string;
  content: string;
  delete?: boolean;
}

export interface VCSDiscussionComment {
  id: number | string;
  discussionId?: string;
  authorLogin: string;
  body: string;
  path?: string;
  line?: number;
}

export interface VCSFeedbackItem {
  commentId: number;
  path: string;
  body: string;
  reactionsPlus: number;
  reactionsMinus: number;
  resolvedByHuman: boolean;
}

export interface VCSPublishReviewInput {
  owner: string;
  repo: string;
  fullName: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  headRef?: string;
  fingerprint: string;
  summaryText: string;
  walkthrough?: WalkthroughResult;
  comments: ReviewCommentSummary[];
  resolveOutdated?: boolean;
  appSlug?: string;
}

export interface VCSPublishResult {
  summaryUrl: string;
  commentsPosted: number;
  resolvedThreads: number;
}

export interface VCSStatusInput {
  fullName: string;
  headSha: string;
  state: "running" | "success" | "failure";
  summary: string;
  url?: string;
  blockedCount?: number;
}

export interface VCSAdapter {
  readonly provider: VCSProviderKind;
  resolveCloneSpec(fullName: string, prNumber?: number): Promise<VCSCloneSpec>;
  startCheck(input: VCSStatusInput): Promise<string | undefined>;
  completeCheck(checkId: string | undefined, input: VCSStatusInput): Promise<void>;
  readCheckpoint(fullName: string, prNumber: number, headSha: string, fingerprintInput: string): Promise<VCSCheckpointState>;
  publishReview(input: VCSPublishReviewInput): Promise<VCSPublishResult>;
  listPullRequestFiles(fullName: string, prNumber: number): Promise<Array<{ path: string; patch: string }>>;
  getFileContent(fullName: string, filePath: string, ref?: string): Promise<string>;
  listDiscussionComments(fullName: string, prNumber: number): Promise<VCSDiscussionComment[]>;
  replyToThread(input: {
    fullName: string;
    prNumber: number;
    commentId: number;
    discussionId?: string;
    body: string;
  }): Promise<void>;
  commitFiles(input: {
    fullName: string;
    branch: string;
    message: string;
    files: VCSCommitFile[];
  }): Promise<{ commitSha: string }>;
  collectFeedbackSignals(fullName: string, prNumber: number, appSlug: string): Promise<VCSFeedbackItem[]>;
}

export function fingerprintConfig(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function parseCheckpointMarker(body: string): { sha: string; fingerprint: string } | null {
  const m = body.match(CHECKPOINT_MARKER_RE);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]) as { sha?: string; fingerprint?: string };
    if (typeof parsed.sha === "string") {
      return { sha: parsed.sha, fingerprint: String(parsed.fingerprint || "") };
    }
  } catch {
    return null;
  }
  return null;
}

export function serializeCheckpointMarker(sha: string, fingerprint: string): string {
  return `<!-- quality:checkpoint ${JSON.stringify({ sha, fingerprint })} -->`;
}

export function getCommentLine(c: ReviewCommentSummary): number | undefined {
  return c.end_line || c.start_line;
}

export function getCommentBody(c: ReviewCommentSummary): string {
  return (c.content || "").trim();
}

export function formatStickySummaryMarkdown(input: {
  headSha: string;
  fingerprint: string;
  summaryText: string;
  walkthrough?: WalkthroughResult;
  routedComments?: ReviewCommentSummary[];
}): string {
  const parts: string[] = [
    STICKY_SUMMARY_MARKER,
    serializeCheckpointMarker(input.headSha, input.fingerprint),
    `## \`quality\` AI Code Review`,
  ];
  if (input.summaryText.trim()) {
    parts.push(input.summaryText.trim());
  }
  if (input.walkthrough?.summary) {
    parts.push(`### Walkthrough\n${input.walkthrough.summary}`);
  }
  if (input.walkthrough?.diagram) {
    parts.push("```mermaid\n" + input.walkthrough.diagram.trim() + "\n```");
  }
  if (input.walkthrough?.files && input.walkthrough.files.length > 0) {
    const rows = input.walkthrough.files
      .slice(0, 30)
      .map((f) => `| \`${f.path}\` | ${f.change_type} | ${f.summary.replace(/\|/g, "\\|")} |`);
    parts.push(["| File | Change | Summary |", "|---|---|---|", ...rows].join("\n"));
  }
  if (input.routedComments && input.routedComments.length > 0) {
    parts.push(
      "### Additional Observations\n" +
        input.routedComments
          .map((c) => `- **${c.path}:${getCommentLine(c) || 1}** [${c.severity || "info"}] ${getCommentBody(c)}`)
          .join("\n")
    );
  }
  return parts.join("\n\n");
}

export function resolveVcsBaseUrl(payload: Pick<ReviewJobPayload, "vcsProvider" | "settings">): string {
  const custom = payload.settings.vcs_auth?.base_url?.trim();
  if (custom) return custom.replace(/\/+$/, "");
  if (payload.vcsProvider === "gitlab") return "https://gitlab.com";
  if (payload.vcsProvider === "bitbucket") return "https://bitbucket.org";
  return "https://github.com";
}
