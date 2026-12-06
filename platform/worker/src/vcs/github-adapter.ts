// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import fs from "fs";
import { Octokit } from "@octokit/rest";
import { completeCheckRun, ReviewCommentSummary, startCheckRun } from "../check-run";
import { postReviewCommentsPoster, resolvePRCheckpoint } from "../checkpoint";
import { createOctokitAdapter, mintInstallationToken, PosterGitHubClient } from "../github-auth";
import {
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

export interface GitHubAdapterDeps {
  appId: string;
  privateKey: string;
  appSlug: string;
  installationId: number;
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => PosterGitHubClient;
}

export class GitHubVCSAdapter implements VCSAdapter {
  readonly provider = "github" as const;
  private cachedToken?: string;
  private cachedPosterClient?: PosterGitHubClient;
  private cachedOctokit?: Octokit;

  constructor(private readonly deps: GitHubAdapterDeps) {}

  private async ensureClient(): Promise<{ token: string; github: PosterGitHubClient; octokit?: Octokit }> {
    if (this.cachedToken && this.cachedPosterClient) {
      return { token: this.cachedToken, github: this.cachedPosterClient, octokit: this.cachedOctokit };
    }
    const token = this.deps.mintToken
      ? await this.deps.mintToken(this.deps.installationId)
      : await mintInstallationToken(
          { appId: this.deps.appId, privateKey: this.deps.privateKey, appSlug: this.deps.appSlug },
          this.deps.installationId
        );
    if (this.deps.createGitHubClient) {
      this.cachedPosterClient = this.deps.createGitHubClient(token);
    } else {
      const adapter = createOctokitAdapter(token, this.deps.appSlug);
      this.cachedPosterClient = adapter.github;
      this.cachedOctokit = adapter.octokit;
    }
    this.cachedToken = token;
    return { token, github: this.cachedPosterClient, octokit: this.cachedOctokit };
  }

  async resolveCloneSpec(fullName: string, prNumber?: number): Promise<VCSCloneSpec> {
    const { token } = await this.ensureClient();
    return {
      cloneUrl: `https://github.com/${fullName}.git`,
      token,
      authUsername: "x-access-token",
      prRef: prNumber ? `refs/pull/${prNumber}/head` : undefined,
    };
  }

  async getPosterClient(): Promise<PosterGitHubClient> {
    const { github } = await this.ensureClient();
    return github;
  }

  async startCheck(input: VCSStatusInput): Promise<string | undefined> {
    const { github } = await this.ensureClient();
    const [owner, repo] = input.fullName.split("/");
    const id = await startCheckRun(github, { owner, repo, headSha: input.headSha });
    return id ? String(id) : undefined;
  }

  async completeCheck(checkId: string | undefined, input: VCSStatusInput): Promise<void> {
    const { github } = await this.ensureClient();
    const [owner, repo] = input.fullName.split("/");
    await completeCheckRun(github, {
      owner,
      repo,
      checkRunId: checkId ? Number(checkId) : null,
      comments: [],
      sastFindings: [],
      summaryUrl: input.url,
      failed: input.state === "failure",
    });
  }

  async readCheckpoint(
    fullName: string,
    prNumber: number,
    headSha: string,
    fingerprintInput: string
  ): Promise<VCSCheckpointState> {
    const { github } = await this.ensureClient();
    const [owner, repo] = fullName.split("/");
    const res = await resolvePRCheckpoint({
      github,
      owner,
      repo,
      repoDir: process.cwd(),
      prNumber,
      baseRef: "main",
      mergeBase: "",
      headSha,
      appSlug: this.deps.appSlug,
      fingerprintInput,
      enabled: true,
    });
    return {
      lastReviewedSha: res.from,
      fingerprint: res.fingerprint,
      noop: res.noop,
    };
  }

  async publishReview(input: VCSPublishReviewInput): Promise<VCSPublishResult> {
    const { github } = await this.ensureClient();
    const outputs: Record<string, string> = {};
    const core = {
      info: () => undefined,
      warning: () => undefined,
      setOutput: (name: string, val: string) => {
        outputs[name] = val;
      },
    };
    const context = {
      repo: { owner: input.owner, repo: input.repo },
      issue: { number: input.prNumber },
      eventName: "pull_request",
      runId: `gh-${input.prNumber}`,
      runAttempt: "1",
      payload: { pull_request: { head: { sha: input.headSha } } },
    };
    await postReviewCommentsPoster({
      github,
      context,
      core,
      fs,
      prNumber: input.prNumber,
      stickySummary: true,
      appSlug: this.deps.appSlug,
      includeWalkthrough: true,
    });
    return {
      summaryUrl: outputs.summary_url || `https://github.com/${input.fullName}/pull/${input.prNumber}`,
      commentsPosted: Number(outputs.comments_posted || 0),
      resolvedThreads: Number(outputs.resolved_threads || 0),
    };
  }

  async listPullRequestFiles(fullName: string, prNumber: number): Promise<Array<{ path: string; patch: string }>> {
    const { github } = await this.ensureClient();
    const [owner, repo] = fullName.split("/");
    const res = await github.rest.pulls.listFiles({ owner, repo, pull_number: prNumber, per_page: 100 });
    return (res.data || []).map((f) => ({ path: f.filename, patch: f.patch || "" }));
  }

  async getFileContent(fullName: string, filePath: string, ref?: string): Promise<string> {
    const { octokit } = await this.ensureClient();
    if (!octokit) return "";
    const [owner, repo] = fullName.split("/");
    const res = await octokit.rest.repos
      .getContent({ owner, repo, path: filePath, ...(ref ? { ref } : {}) })
      .catch(() => null);
    const data = res?.data as { content?: string; encoding?: string } | undefined;
    if (!data?.content) return "";
    return Buffer.from(data.content, (data.encoding as BufferEncoding) || "base64").toString("utf8");
  }

  async listDiscussionComments(fullName: string, prNumber: number): Promise<VCSDiscussionComment[]> {
    const { github } = await this.ensureClient();
    const [owner, repo] = fullName.split("/");
    const res = await github.rest.pulls.listReviewComments({ owner, repo, pull_number: prNumber, per_page: 100 });
    return (res.data || []).map((c) => ({
      id: c.id,
      authorLogin: c.user?.login || "unknown",
      body: c.body || "",
      path: c.path,
      line: c.line || undefined,
    }));
  }

  async replyToThread(input: {
    fullName: string;
    prNumber: number;
    commentId: number;
    body: string;
  }): Promise<void> {
    const { github } = await this.ensureClient();
    const [owner, repo] = input.fullName.split("/");
    await github.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: input.prNumber,
      comment_id: input.commentId,
      body: input.body,
    });
  }

  /**
   * Creates a single atomic multi-file commit via GitHub Git Data API (trees + commit + ref update).
   */
  async commitFiles(input: {
    fullName: string;
    branch: string;
    message: string;
    files: VCSCommitFile[];
  }): Promise<{ commitSha: string }> {
    const { octokit } = await this.ensureClient();
    if (!octokit) {
      throw new Error("Octokit client unavailable for atomic commitFiles");
    }
    const [owner, repo] = input.fullName.split("/");
    const refData = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${input.branch}` });
    const headCommitSha = refData.data.object.sha;
    const commitData = await octokit.rest.git.getCommit({ owner, repo, commit_sha: headCommitSha });

    const treeItems: Array<{
      path: string;
      mode: "100644";
      type: "blob";
      sha?: string | null;
      content?: string;
    }> = input.files.map((f) =>
      f.delete
        ? { path: f.path, mode: "100644", type: "blob", sha: null }
        : { path: f.path, mode: "100644", type: "blob", content: f.content }
    );

    const newTree = await octokit.rest.git.createTree({
      owner,
      repo,
      base_tree: commitData.data.tree.sha,
      tree: treeItems,
    });

    const createdCommit = await octokit.rest.git.createCommit({
      owner,
      repo,
      message: input.message,
      tree: newTree.data.sha,
      parents: [headCommitSha],
    });

    await octokit.rest.git.updateRef({
      owner,
      repo,
      ref: `heads/${input.branch}`,
      sha: createdCommit.data.sha,
    });

    return { commitSha: createdCommit.data.sha };
  }

  async collectFeedbackSignals(): Promise<VCSFeedbackItem[]> {
    return [];
  }
}
