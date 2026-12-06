// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { decryptSecret } from "@quality/shared";
import { ReviewCommentSummary } from "../check-run";
import {
  fingerprintConfig,
  formatStickySummaryMarkdown,
  getCommentBody,
  getCommentLine,
  parseCheckpointMarker,
  STICKY_SUMMARY_MARKER,
  VCSAdapter,
  VCSCheckpointState,
  VCSCloneSpec,
  VCSCommitFile,
  VCSDiscussionComment,
  VCSFeedbackItem,
  VCSPublishResult,
  VCSPublishReviewInput,
  VCSStatusInput,
} from "./types";

export interface GitLabAdapterOptions {
  baseUrl?: string;
  token: string;
  fetchImpl?: typeof fetch;
}

const QUALITY_INLINE_MARKER_RE = /<!--\s*quality-inline:([a-f0-9]+)\s*-->/;

function toGitLabSuggestion(body: string): string {
  return body.replace(/```suggestion\r?\n/g, "```suggestion:-0+0\n");
}

function formatGitLabInlineComment(c: ReviewCommentSummary): string {
  const sev = (c.severity || "info").toLowerCase();
  const cat = (c.category || "review").toLowerCase();
  const msg = toGitLabSuggestion(getCommentBody(c));
  return `<!-- quality-inline:active -->\n**[${sev} · ${cat}]**\n\n${msg}`.trim();
}

export class GitLabVCSAdapter implements VCSAdapter {
  readonly provider = "gitlab" as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GitLabAdapterOptions) {
    this.baseUrl = (opts.baseUrl || "https://gitlab.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
  }

  static fromSettings(
    tenantId: string,
    masterKey: string,
    vcsAuth?: { base_url?: string; encrypted_token?: string },
    fallbackToken = process.env.GITLAB_DEFAULT_TOKEN || "",
    fetchImpl?: typeof fetch
  ): GitLabVCSAdapter {
    const token = vcsAuth?.encrypted_token
      ? decryptSecret(vcsAuth.encrypted_token, masterKey, `tenant:${tenantId}`)
      : fallbackToken;
    if (!token) {
      throw new Error("GitLab credentials missing for repository");
    }
    return new GitLabVCSAdapter({ baseUrl: vcsAuth?.base_url, token, fetchImpl });
  }

  private async request<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v4${apiPath}`, {
      ...init,
      headers: {
        "PRIVATE-TOKEN": this.opts.token,
        "Content-Type": "application/json",
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`GitLab API ${init?.method || "GET"} ${apiPath} failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  async resolveCloneSpec(fullName: string, prNumber?: number): Promise<VCSCloneSpec> {
    return {
      cloneUrl: `${this.baseUrl}/${fullName}.git`,
      token: this.opts.token,
      authUsername: "oauth2",
      prRef: prNumber ? `refs/merge-requests/${prNumber}/head` : undefined,
    };
  }

  async startCheck(input: VCSStatusInput): Promise<string | undefined> {
    const project = encodeURIComponent(input.fullName);
    await this.request(`/projects/${project}/statuses/${input.headSha}`, {
      method: "POST",
      body: JSON.stringify({
        state: "running",
        name: "quality/review",
        description: input.summary.slice(0, 255),
      }),
    });
    return `gl-status:${input.headSha}`;
  }

  async completeCheck(_checkId: string | undefined, input: VCSStatusInput): Promise<void> {
    const project = encodeURIComponent(input.fullName);
    await this.request(`/projects/${project}/statuses/${input.headSha}`, {
      method: "POST",
      body: JSON.stringify({
        state: input.state === "failure" ? "failed" : input.state,
        name: "quality/review",
        description: input.summary.slice(0, 255),
        ...(input.url ? { target_url: input.url } : {}),
      }),
    });
  }

  async readCheckpoint(
    fullName: string,
    prNumber: number,
    headSha: string,
    fingerprintInput: string
  ): Promise<VCSCheckpointState> {
    const project = encodeURIComponent(fullName);
    const notes = await this.request<Array<{ id: number; body: string }>>(
      `/projects/${project}/merge_requests/${prNumber}/notes?per_page=100`
    ).catch(() => []);
    const sticky = notes.find((n) => (n.body || "").includes(STICKY_SUMMARY_MARKER));
    const parsed = sticky ? parseCheckpointMarker(sticky.body || "") : null;
    const fp = fingerprintConfig(fingerprintInput);
    const noop = Boolean(parsed && parsed.sha === headSha && parsed.fingerprint === fp);
    return {
      lastReviewedSha: parsed?.sha || "",
      fingerprint: fp,
      noop,
    };
  }

  async publishReview(input: VCSPublishReviewInput): Promise<VCSPublishResult> {
    const project = encodeURIComponent(input.fullName);
    const mrBase = `/projects/${project}/merge_requests/${input.prNumber}`;

    let commentsPosted = 0;
    const routed: ReviewCommentSummary[] = [];
    for (const c of input.comments) {
      const targetLine = getCommentLine(c);
      if (!c.path || !targetLine) {
        routed.push(c);
        continue;
      }
      try {
        await this.request(`${mrBase}/discussions`, {
          method: "POST",
          body: JSON.stringify({
            body: formatGitLabInlineComment(c),
            position: {
              position_type: "text",
              base_sha: input.baseSha,
              start_sha: input.baseSha,
              head_sha: input.headSha,
              new_path: c.path,
              new_line: targetLine,
            },
          }),
        });
        commentsPosted += 1;
      } catch {
        routed.push(c);
      }
    }

    let resolvedThreads = 0;
    if (input.resolveOutdated) {
      const discussions = await this.request<Array<{ id: string; notes?: Array<{ body?: string; resolvable?: boolean; resolved?: boolean }> }>>(
        `${mrBase}/discussions?per_page=100`
      ).catch(() => []);
      for (const d of discussions) {
        const first = d.notes?.[0];
        if (!first?.resolvable || first.resolved) continue;
        if (QUALITY_INLINE_MARKER_RE.test(first.body || "") || (first.body || "").includes("quality-inline:active")) {
          const stillActive = input.comments.some((c) => {
            const snippet = getCommentBody(c).slice(0, 60);
            return Boolean(snippet && first.body?.includes(snippet));
          });
          if (!stillActive) {
            await this.request(`${mrBase}/discussions/${encodeURIComponent(d.id)}?resolved=true`, { method: "PUT" }).catch(
              () => undefined
            );
            resolvedThreads += 1;
          }
        }
      }
    }

    const summaryBody = formatStickySummaryMarkdown({
      headSha: input.headSha,
      fingerprint: input.fingerprint,
      summaryText: input.summaryText,
      walkthrough: input.walkthrough,
      routedComments: routed,
    });

    const notes = await this.request<Array<{ id: number; body: string }>>(`${mrBase}/notes?per_page=100`).catch(() => []);
    const existingSticky = notes.find((n) => (n.body || "").includes(STICKY_SUMMARY_MARKER));
    let summaryUrl = `${this.baseUrl}/${input.fullName}/-/merge_requests/${input.prNumber}`;
    if (existingSticky) {
      await this.request(`${mrBase}/notes/${existingSticky.id}`, {
        method: "PUT",
        body: JSON.stringify({ body: summaryBody }),
      });
      summaryUrl = `${summaryUrl}#note_${existingSticky.id}`;
    } else {
      const created = await this.request<{ id: number }>(`${mrBase}/notes`, {
        method: "POST",
        body: JSON.stringify({ body: summaryBody }),
      });
      if (created.id) summaryUrl = `${summaryUrl}#note_${created.id}`;
    }

    return { summaryUrl, commentsPosted, resolvedThreads };
  }

  async listPullRequestFiles(fullName: string, prNumber: number): Promise<Array<{ path: string; patch: string }>> {
    const project = encodeURIComponent(fullName);
    const data = await this.request<{ changes?: Array<{ new_path?: string; diff?: string }> }>(
      `/projects/${project}/merge_requests/${prNumber}/changes`
    );
    return (data.changes || []).map((c) => ({
      path: String(c.new_path || ""),
      patch: String(c.diff || ""),
    }));
  }

  async getFileContent(fullName: string, filePath: string, ref = "HEAD"): Promise<string> {
    const project = encodeURIComponent(fullName);
    const encodedPath = encodeURIComponent(filePath);
    const data = await this.request<{ content?: string }>(
      `/projects/${project}/repository/files/${encodedPath}?ref=${encodeURIComponent(ref)}`
    ).catch(() => ({ content: undefined }));
    if (!data.content) return "";
    return Buffer.from(data.content, "base64").toString("utf8");
  }

  async listDiscussionComments(fullName: string, prNumber: number): Promise<VCSDiscussionComment[]> {
    const project = encodeURIComponent(fullName);
    const discussions = await this.request<
      Array<{
        id: string;
        notes?: Array<{
          id: number;
          body: string;
          author?: { username?: string };
          position?: { new_path?: string; new_line?: number };
        }>;
      }>
    >(`/projects/${project}/merge_requests/${prNumber}/discussions?per_page=100`);
    const out: VCSDiscussionComment[] = [];
    for (const d of discussions) {
      for (const n of d.notes || []) {
        out.push({
          id: n.id,
          discussionId: d.id,
          authorLogin: n.author?.username || "unknown",
          body: n.body || "",
          path: n.position?.new_path,
          line: n.position?.new_line,
        });
      }
    }
    return out;
  }

  async replyToThread(input: {
    fullName: string;
    prNumber: number;
    commentId: number;
    discussionId?: string;
    body: string;
  }): Promise<void> {
    const project = encodeURIComponent(input.fullName);
    if (input.discussionId) {
      await this.request(
        `/projects/${project}/merge_requests/${input.prNumber}/discussions/${encodeURIComponent(input.discussionId)}/notes`,
        {
          method: "POST",
          body: JSON.stringify({ body: input.body }),
        }
      );
      return;
    }
    await this.request(`/projects/${project}/merge_requests/${input.prNumber}/notes`, {
      method: "POST",
      body: JSON.stringify({ body: input.body }),
    });
  }

  async commitFiles(input: {
    fullName: string;
    branch: string;
    message: string;
    files: VCSCommitFile[];
  }): Promise<{ commitSha: string }> {
    const project = encodeURIComponent(input.fullName);
    const actions: Array<{ action: "create" | "update" | "delete"; file_path: string; content?: string }> = [];
    for (const f of input.files) {
      if (f.delete) {
        actions.push({ action: "delete", file_path: f.path });
        continue;
      }
      const existing = await this.getFileContent(input.fullName, f.path, input.branch);
      actions.push({
        action: existing ? "update" : "create",
        file_path: f.path,
        content: f.content,
      });
    }
    const res = await this.request<{ id: string }>(`/projects/${project}/repository/commits`, {
      method: "POST",
      body: JSON.stringify({
        branch: input.branch,
        commit_message: input.message,
        actions,
      }),
    });
    return { commitSha: res.id || "" };
  }

  async collectFeedbackSignals(fullName: string, prNumber: number): Promise<VCSFeedbackItem[]> {
    const project = encodeURIComponent(fullName);
    const mrBase = `/projects/${project}/merge_requests/${prNumber}`;
    const discussions = await this.request<
      Array<{
        id: string;
        notes?: Array<{
          id: number;
          body: string;
          resolved?: boolean;
          position?: { new_path?: string };
        }>;
      }>
    >(`${mrBase}/discussions?per_page=100`).catch(() => []);

    const items: VCSFeedbackItem[] = [];
    for (const d of discussions) {
      const root = d.notes?.[0];
      if (!root) continue;
      if (!root.body.includes("quality-inline") && !root.body.includes(STICKY_SUMMARY_MARKER)) continue;
      const emojis = await this.request<Array<{ name: string }>>(
        `${mrBase}/notes/${root.id}/award_emoji`
      ).catch(() => []);
      let plus = 0;
      let minus = 0;
      for (const e of emojis) {
        if (e.name === "thumbsup" || e.name === "heart") plus += 1;
        if (e.name === "thumbsdown" || e.name === "confused") minus += 1;
      }
      items.push({
        commentId: root.id,
        path: root.position?.new_path || "",
        body: root.body,
        reactionsPlus: plus,
        reactionsMinus: minus,
        resolvedByHuman: Boolean(root.resolved),
      });
    }
    return items;
  }
}
