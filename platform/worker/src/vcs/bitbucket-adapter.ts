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

export interface BitbucketAdapterOptions {
  baseUrl?: string;
  apiBaseUrl?: string;
  token: string;
  fetchImpl?: typeof fetch;
}

function formatBitbucketInline(c: ReviewCommentSummary): string {
  const sev = (c.severity || "info").toLowerCase();
  const cat = (c.category || "review").toLowerCase();
  return `**[${sev} · ${cat}]** <!-- quality-inline:active -->\n\n${getCommentBody(c)}`.trim();
}

export class BitbucketVCSAdapter implements VCSAdapter {
  readonly provider = "bitbucket" as const;
  private readonly gitBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: BitbucketAdapterOptions) {
    this.gitBaseUrl = (opts.baseUrl || "https://bitbucket.org").replace(/\/+$/, "");
    this.apiBaseUrl = (opts.apiBaseUrl || "https://api.bitbucket.org/2.0").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
  }

  static fromSettings(
    tenantId: string,
    masterKey: string,
    vcsAuth?: { base_url?: string; encrypted_token?: string },
    fallbackToken = process.env.BITBUCKET_DEFAULT_TOKEN || "",
    fetchImpl?: typeof fetch
  ): BitbucketVCSAdapter {
    const token = vcsAuth?.encrypted_token
      ? decryptSecret(vcsAuth.encrypted_token, masterKey, `tenant:${tenantId}`)
      : fallbackToken;
    if (!token) {
      throw new Error("Bitbucket credentials missing for repository");
    }
    return new BitbucketVCSAdapter({
      apiBaseUrl: vcsAuth?.base_url,
      token,
      fetchImpl,
    });
  }

  private async request<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBaseUrl}${apiPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        "Content-Type": "application/json",
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Bitbucket API ${init?.method || "GET"} ${apiPath} failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    if (res.status === 204) return {} as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async resolveCloneSpec(fullName: string, prNumber?: number): Promise<VCSCloneSpec> {
    return {
      cloneUrl: `${this.gitBaseUrl}/${fullName}.git`,
      token: this.opts.token,
      authUsername: "x-token-auth",
      prRef: prNumber ? `refs/pull-requests/${prNumber}/from` : undefined,
    };
  }

  async startCheck(input: VCSStatusInput): Promise<string | undefined> {
    await this.request(`/repositories/${input.fullName}/commit/${input.headSha}/statuses/build`, {
      method: "POST",
      body: JSON.stringify({
        key: "quality-review",
        state: "INPROGRESS",
        name: "quality AI Review",
        description: input.summary.slice(0, 250),
      }),
    });
    return `bb-status:${input.headSha}`;
  }

  async completeCheck(_checkId: string | undefined, input: VCSStatusInput): Promise<void> {
    await this.request(`/repositories/${input.fullName}/commit/${input.headSha}/statuses/build`, {
      method: "POST",
      body: JSON.stringify({
        key: "quality-review",
        state: input.state === "failure" ? "FAILED" : "SUCCESSFUL",
        name: "quality AI Review",
        description: input.summary.slice(0, 250),
        ...(input.url ? { url: input.url } : {}),
      }),
    });
  }

  async readCheckpoint(
    fullName: string,
    prNumber: number,
    headSha: string,
    fingerprintInput: string
  ): Promise<VCSCheckpointState> {
    const data = await this.request<{ values?: Array<{ id: number; content?: { raw?: string } }> }>(
      `/repositories/${fullName}/pullrequests/${prNumber}/comments?pagelen=100`
    ).catch(() => ({ values: [] }));
    const sticky = (data.values || []).find((c) => (c.content?.raw || "").includes(STICKY_SUMMARY_MARKER));
    const parsed = sticky ? parseCheckpointMarker(sticky.content?.raw || "") : null;
    const fp = fingerprintConfig(fingerprintInput);
    return {
      lastReviewedSha: parsed?.sha || "",
      fingerprint: fp,
      noop: Boolean(parsed && parsed.sha === headSha && parsed.fingerprint === fp),
    };
  }

  async publishReview(input: VCSPublishReviewInput): Promise<VCSPublishResult> {
    const base = `/repositories/${input.fullName}/pullrequests/${input.prNumber}`;
    let commentsPosted = 0;
    const routed: ReviewCommentSummary[] = [];

    for (const c of input.comments) {
      const targetLine = getCommentLine(c);
      if (!c.path || !targetLine) {
        routed.push(c);
        continue;
      }
      try {
        await this.request(`${base}/comments`, {
          method: "POST",
          body: JSON.stringify({
            content: { raw: formatBitbucketInline(c) },
            inline: { path: c.path, to: targetLine },
          }),
        });
        commentsPosted += 1;
      } catch {
        routed.push(c);
      }
    }

    const summaryBody = formatStickySummaryMarkdown({
      headSha: input.headSha,
      fingerprint: input.fingerprint,
      summaryText: input.summaryText,
      walkthrough: input.walkthrough,
      routedComments: routed,
    });

    const existing = await this.request<{ values?: Array<{ id: number; content?: { raw?: string } }> }>(
      `${base}/comments?pagelen=100`
    ).catch(() => ({ values: [] }));
    const sticky = (existing.values || []).find((c) => (c.content?.raw || "").includes(STICKY_SUMMARY_MARKER));

    let summaryUrl = `${this.gitBaseUrl}/${input.fullName}/pull-requests/${input.prNumber}`;
    if (sticky) {
      await this.request(`${base}/comments/${sticky.id}`, {
        method: "PUT",
        body: JSON.stringify({ content: { raw: summaryBody } }),
      });
      summaryUrl = `${summaryUrl}#comment-${sticky.id}`;
    } else {
      const created = await this.request<{ id?: number }>(`${base}/comments`, {
        method: "POST",
        body: JSON.stringify({ content: { raw: summaryBody } }),
      });
      if (created.id) summaryUrl = `${summaryUrl}#comment-${created.id}`;
    }

    return { summaryUrl, commentsPosted, resolvedThreads: 0 };
  }

  async listPullRequestFiles(fullName: string, prNumber: number): Promise<Array<{ path: string; patch: string }>> {
    const data = await this.request<{ values?: Array<{ new?: { path?: string }; old?: { path?: string } }> }>(
      `/repositories/${fullName}/pullrequests/${prNumber}/diffstat`
    );
    return (data.values || []).map((v) => ({
      path: String(v.new?.path || v.old?.path || ""),
      patch: "",
    }));
  }

  async getFileContent(fullName: string, filePath: string, ref = "HEAD"): Promise<string> {
    const res = await this.fetchImpl(`${this.apiBaseUrl}/repositories/${fullName}/src/${ref}/${filePath}`, {
      headers: { Authorization: `Bearer ${this.opts.token}` },
    });
    if (!res.ok) return "";
    return await res.text();
  }

  async listDiscussionComments(fullName: string, prNumber: number): Promise<VCSDiscussionComment[]> {
    const data = await this.request<{
      values?: Array<{
        id: number;
        user?: { nickname?: string; username?: string };
        content?: { raw?: string };
        inline?: { path?: string; to?: number };
      }>;
    }>(`/repositories/${fullName}/pullrequests/${prNumber}/comments?pagelen=100`);
    return (data.values || []).map((c) => ({
      id: c.id,
      authorLogin: c.user?.nickname || c.user?.username || "unknown",
      body: c.content?.raw || "",
      path: c.inline?.path,
      line: c.inline?.to,
    }));
  }

  async replyToThread(input: {
    fullName: string;
    prNumber: number;
    commentId: number;
    body: string;
  }): Promise<void> {
    await this.request(`/repositories/${input.fullName}/pullrequests/${input.prNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({
        content: { raw: input.body },
        parent: { id: input.commentId },
      }),
    });
  }

  async commitFiles(input: {
    fullName: string;
    branch: string;
    message: string;
    files: VCSCommitFile[];
  }): Promise<{ commitSha: string }> {
    const form = new FormData();
    form.set("branch", input.branch);
    form.set("message", input.message);
    for (const f of input.files) {
      if (f.delete) {
        form.append("files", f.path);
      } else {
        form.set(f.path, new Blob([f.content], { type: "text/plain" }), f.path);
      }
    }
    const res = await this.fetchImpl(`${this.apiBaseUrl}/repositories/${input.fullName}/src`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
      },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Bitbucket commitFiles failed (${res.status}): ${txt.slice(0, 300)}`);
    }
    const json = (await res.json().catch(() => ({}))) as { hash?: string };
    return { commitSha: json.hash || "" };
  }

  async collectFeedbackSignals(fullName: string, prNumber: number): Promise<VCSFeedbackItem[]> {
    const comments = await this.listDiscussionComments(fullName, prNumber).catch(() => []);
    return comments
      .filter((c) => c.body.includes("quality-inline") || c.body.includes(STICKY_SUMMARY_MARKER))
      .map((c) => ({
        commentId: Number(c.id),
        path: c.path || "",
        body: c.body,
        reactionsPlus: 0,
        reactionsMinus: 0,
        resolvedByHuman: false,
      }));
  }
}
