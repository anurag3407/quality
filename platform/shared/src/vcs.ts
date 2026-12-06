// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { VCSProviderKind } from "./types";

export interface NormalizedWebhookEvent {
  provider: VCSProviderKind;
  eventType: "installation" | "pull_request" | "issue_comment" | "review_comment" | "push" | "ignored";
  action?: string;
  repoFullName?: string;
  repoExternalId?: string;
  defaultBranch?: string;
  prNumber?: number;
  prTitle?: string;
  prBody?: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  headRepoFullName?: string;
  merged?: boolean;
  ref?: string;
  beforeSha?: string;
  afterSha?: string;
  actorLogin?: string;
  actorIsBot?: boolean;
  commentId?: number;
  discussionId?: string;
  commentBody?: string;
  inReplyToId?: number;
  filePath?: string;
  lineNumber?: number;
}

export function verifyGitLabWebhookToken(headerToken: string | undefined, secret: string): boolean {
  if (!secret || !headerToken) return false;
  const a = Buffer.from(headerToken, "utf8");
  const b = Buffer.from(secret, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyBitbucketSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function normalizeGitLabWebhook(
  eventHeader: string | undefined,
  payload: Record<string, any>
): NormalizedWebhookEvent {
  const kind = String(payload.object_kind || eventHeader || "").toLowerCase();
  const project = payload.project || {};
  const repoFullName = String(project.path_with_namespace || "");
  const repoExternalId = project.id != null ? `gl-${project.id}` : undefined;
  const defaultBranch = String(project.default_branch || "main");
  const actorLogin = String(payload.user?.username || payload.user_username || "");
  const actorIsBot = /_bot$/i.test(actorLogin) || payload.user?.bot === true;

  if (kind === "merge_request") {
    const attrs = payload.object_attributes || {};
    const actionMap: Record<string, string> = {
      open: "opened",
      reopen: "reopened",
      update: "synchronize",
      merge: "closed",
      close: "closed",
    };
    const action = actionMap[String(attrs.action || "")] || String(attrs.action || "");
    return {
      provider: "gitlab",
      eventType: "pull_request",
      action,
      repoFullName,
      repoExternalId,
      defaultBranch,
      prNumber: Number(attrs.iid || 0),
      prTitle: String(attrs.title || ""),
      prBody: String(attrs.description || ""),
      baseRef: String(attrs.target_branch || defaultBranch),
      baseSha: String(attrs.diff_refs?.base_sha || ""),
      headRef: String(attrs.source_branch || ""),
      headSha: String(attrs.last_commit?.id || attrs.diff_refs?.head_sha || ""),
      headRepoFullName: String(attrs.source?.path_with_namespace || repoFullName),
      merged: attrs.state === "merged" || attrs.action === "merge",
      actorLogin,
      actorIsBot,
    };
  }

  if (kind === "note") {
    const attrs = payload.object_attributes || {};
    const mr = payload.merge_request;
    if (!mr) return { provider: "gitlab", eventType: "ignored" };
    const isDiffNote = attrs.noteable_type === "MergeRequest" && Boolean(attrs.position?.new_path);
    return {
      provider: "gitlab",
      eventType: isDiffNote ? "review_comment" : "issue_comment",
      action: "created",
      repoFullName,
      repoExternalId,
      defaultBranch,
      prNumber: Number(mr.iid || 0),
      prTitle: String(mr.title || ""),
      prBody: String(mr.description || ""),
      baseRef: String(mr.target_branch || defaultBranch),
      headRef: String(mr.source_branch || ""),
      headSha: String(mr.last_commit?.id || ""),
      commentId: Number(attrs.id || 0),
      discussionId: attrs.discussion_id ? String(attrs.discussion_id) : undefined,
      commentBody: String(attrs.note || ""),
      filePath: attrs.position?.new_path ? String(attrs.position.new_path) : undefined,
      lineNumber: attrs.position?.new_line ? Number(attrs.position.new_line) : undefined,
      actorLogin,
      actorIsBot,
    };
  }

  if (kind === "push") {
    return {
      provider: "gitlab",
      eventType: "push",
      repoFullName,
      repoExternalId,
      defaultBranch,
      ref: String(payload.ref || ""),
      beforeSha: String(payload.before || ""),
      afterSha: String(payload.after || ""),
      actorLogin,
      actorIsBot,
    };
  }

  return { provider: "gitlab", eventType: "ignored" };
}

export function normalizeBitbucketWebhook(
  eventHeader: string | undefined,
  payload: Record<string, any>
): NormalizedWebhookEvent {
  const ev = String(eventHeader || "").toLowerCase();
  const repo = payload.repository || {};
  const repoFullName = String(repo.full_name || "");
  const repoExternalId = repo.uuid ? `bb-${String(repo.uuid).replace(/[{}]/g, "")}` : undefined;
  const defaultBranch = String(repo.mainbranch?.name || "main");
  const actorLogin = String(payload.actor?.nickname || payload.actor?.username || "");

  if (ev.startsWith("pullrequest:")) {
    const pr = payload.pullrequest || {};
    const actionMap: Record<string, string> = {
      "pullrequest:created": "opened",
      "pullrequest:updated": "synchronize",
      "pullrequest:fulfilled": "closed",
      "pullrequest:rejected": "closed",
    };
    const isComment = ev === "pullrequest:comment_created";
    if (isComment) {
      const comment = payload.comment || {};
      const inline = comment.inline;
      return {
        provider: "bitbucket",
        eventType: inline?.path ? "review_comment" : "issue_comment",
        action: "created",
        repoFullName,
        repoExternalId,
        defaultBranch,
        prNumber: Number(pr.id || 0),
        prTitle: String(pr.title || ""),
        prBody: String(pr.description || ""),
        baseRef: String(pr.destination?.branch?.name || defaultBranch),
        headRef: String(pr.source?.branch?.name || ""),
        headSha: String(pr.source?.commit?.hash || ""),
        commentId: Number(comment.id || 0),
        inReplyToId: comment.parent?.id ? Number(comment.parent.id) : undefined,
        commentBody: String(comment.content?.raw || ""),
        filePath: inline?.path ? String(inline.path) : undefined,
        lineNumber: inline?.to ? Number(inline.to) : undefined,
        actorLogin,
        actorIsBot: false,
      };
    }

    const action = actionMap[ev];
    if (!action) return { provider: "bitbucket", eventType: "ignored" };
    return {
      provider: "bitbucket",
      eventType: "pull_request",
      action,
      repoFullName,
      repoExternalId,
      defaultBranch,
      prNumber: Number(pr.id || 0),
      prTitle: String(pr.title || ""),
      prBody: String(pr.description || ""),
      baseRef: String(pr.destination?.branch?.name || defaultBranch),
      baseSha: String(pr.destination?.commit?.hash || ""),
      headRef: String(pr.source?.branch?.name || ""),
      headSha: String(pr.source?.commit?.hash || ""),
      headRepoFullName: String(pr.source?.repository?.full_name || repoFullName),
      merged: ev === "pullrequest:fulfilled",
      actorLogin,
      actorIsBot: false,
    };
  }

  if (ev === "repo:push") {
    const change = payload.push?.changes?.[0];
    return {
      provider: "bitbucket",
      eventType: "push",
      repoFullName,
      repoExternalId,
      defaultBranch,
      ref: change?.new?.name ? `refs/heads/${change.new.name}` : "",
      beforeSha: String(change?.old?.target?.hash || ""),
      afterSha: String(change?.new?.target?.hash || ""),
      actorLogin,
      actorIsBot: false,
    };
  }

  return { provider: "bitbucket", eventType: "ignored" };
}
