// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import {
  defaultMetrics,
  FeedbackSyncJobPayload,
  IndexJobPayload,
  NormalizedWebhookEvent,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared";
import { JobDispatcher } from "./queue";
import { ControlPlaneStore } from "./store";

const ALLOWED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export interface PullRequestHeadInfo {
  baseRef: string;
  baseSha: string;
  headSha: string;
  defaultBranch: string;
  title?: string;
  body?: string;
  headRepoFullName?: string;
}

export interface WebhookDeps {
  store: ControlPlaneStore;
  dispatcher: JobDispatcher;
  webhookSecret: string;
  appSlug: string;
  fetchPullRequestDetails: (
    installationId: number,
    owner: string,
    repo: string,
    prNumber: number
  ) => Promise<PullRequestHeadInfo>;
  fetchReviewCommentParent?: (
    installationId: number,
    owner: string,
    repo: string,
    commentId: number
  ) => Promise<{ authorLogin: string; authorType: string; body: string } | null>;
}

export function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const digest = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const actual = Buffer.from(signatureHeader, "utf8");
  const expected = Buffer.from(digest, "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function isBotActor(user: { type?: string; login?: string } | undefined): boolean {
  if (!user) return false;
  if (user.type === "Bot") return true;
  return typeof user.login === "string" && /\[bot\]$/i.test(user.login);
}

export async function handleGitHubWebhook(
  eventName: string,
  payload: Record<string, any>,
  deps: WebhookDeps
): Promise<{ status: number; body: Record<string, unknown> }> {
  const installationId = Number(payload.installation?.id || 0);

  if (eventName === "installation") {
    const action = String(payload.action || "");
    const account = payload.installation?.account || {};
    if (action === "created") {
      const repos = (payload.repositories || []).map((r: any) => ({
        repoId: String(r.id),
        fullName: String(r.full_name),
        defaultBranch: String(r.default_branch || "main"),
      }));
      const { tenantId } = await deps.store.syncInstallation({
        installationId,
        accountId: Number(account.id),
        accountLogin: String(account.login || "unknown"),
        accountType: String(account.type || "Organization"),
        repositories: repos,
      });
      for (const r of repos) {
        const [owner, repo] = r.fullName.split("/");
        const job: IndexJobPayload = {
          jobId: `idx-${r.repoId}-${Date.now()}`,
          tenantId,
          orgId: tenantId,
          installationId,
          vcsProvider: "github",
          repoId: r.repoId,
          owner,
          repo,
          fullName: r.fullName,
          defaultBranch: r.defaultBranch,
          afterSha: "HEAD",
          mode: "full",
        };
        await deps.dispatcher.enqueueIndex(job);
      }
      return { status: 200, body: { ok: true, action: "installation_created", repos: repos.length } };
    }
    if (action === "deleted" || action === "suspend" || action === "unsuspend") {
      const statusMap: Record<string, "deleted" | "suspended" | "active"> = {
        deleted: "deleted",
        suspend: "suspended",
        unsuspend: "active",
      };
      await deps.store.setInstallationStatus(installationId, statusMap[action]);
      return { status: 200, body: { ok: true, action } };
    }
    return { status: 200, body: { ok: true, ignored: true } };
  }

  if (eventName === "installation_repositories") {
    const action = String(payload.action || "");
    if (action === "added") {
      const repos = (payload.repositories_added || []).map((r: any) => ({
        repoId: String(r.id),
        fullName: String(r.full_name),
        defaultBranch: String(r.default_branch || "main"),
      }));
      const res = await deps.store.addInstallationRepositories(installationId, repos);
      if (res) {
        for (const r of repos) {
          const [owner, repo] = r.fullName.split("/");
          await deps.dispatcher.enqueueIndex({
            jobId: `idx-${r.repoId}-${Date.now()}`,
            tenantId: res.tenantId,
            orgId: res.tenantId,
            installationId,
            vcsProvider: "github",
            repoId: r.repoId,
            owner,
            repo,
            fullName: r.fullName,
            defaultBranch: r.defaultBranch,
            afterSha: "HEAD",
            mode: "full",
          });
        }
      }
      return { status: 200, body: { ok: true, added: repos.length } };
    }
    if (action === "removed") {
      const ids = (payload.repositories_removed || []).map((r: any) => String(r.id));
      await deps.store.removeInstallationRepositories(ids);
      return { status: 200, body: { ok: true, removed: ids.length } };
    }
    return { status: 200, body: { ok: true, ignored: true } };
  }

  if (eventName === "pull_request") {
    const action = String(payload.action || "");
    const pr = payload.pull_request;
    const repoId = String(payload.repository?.id || "");
    const fullName = String(payload.repository?.full_name || "");

    if (action === "closed" && pr) {
      const repoRow = await deps.store.getRepositoryById(repoId);
      if (repoRow && repoRow.enabled && deps.dispatcher.enqueueFeedbackSync) {
        const [owner, repo] = fullName.split("/");
        const fbJob: FeedbackSyncJobPayload = {
          jobId: `fb-${repoRow.repo_id}-${pr.number}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          tenantId: repoRow.tenant_id,
          installationId: repoRow.installation_id,
          repoId: repoRow.repo_id,
          owner,
          repo,
          fullName,
          prNumber: Number(pr.number),
          merged: Boolean(pr.merged),
          headSha: String(pr.head?.sha || ""),
          settings: repoRow.settings || {},
        };
        await deps.dispatcher.enqueueFeedbackSync(fbJob);
        return { status: 202, body: { ok: true, action: "feedback_sync", jobId: fbJob.jobId } };
      }
      return { status: 200, body: { ok: true, ignored: "closed_pr" } };
    }

    if (!["opened", "synchronize", "reopened", "ready_for_review"].includes(action)) {
      return { status: 200, body: { ok: true, ignored: `action:${action}` } };
    }
    if (!pr || (pr.draft && action !== "ready_for_review")) {
      return { status: 200, body: { ok: true, ignored: "draft" } };
    }
    const repoRow = await deps.store.getRepositoryById(repoId);
    if (!repoRow || !repoRow.enabled) {
      return { status: 200, body: { ok: true, ignored: "repo_disabled" } };
    }
    const instStatus = await deps.store.getInstallationStatus(repoRow.installation_id);
    if (instStatus && instStatus !== "active") {
      return { status: 200, body: { ok: true, ignored: "installation_inactive" } };
    }
    const tenant = await deps.store.getTenant(repoRow.tenant_id);
    if (tenant && tenant.tokens_used_this_month >= tenant.monthly_token_limit) {
      return { status: 200, body: { ok: true, ignored: "quota_exceeded" } };
    }

    const [owner, repo] = fullName.split("/");
    const prNumber = Number(pr.number);
    const headSha = String(pr.head?.sha || "");
    const superseded = await deps.store.supersedeQueuedReviewJobs(repoRow.repo_id, prNumber);
    const jobId = `rev-${repoRow.repo_id}-${prNumber}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    await deps.store.createReviewJob({
      id: jobId,
      repoId: repoRow.repo_id,
      prNumber,
      headSha,
    });

    const jobPayload: ReviewJobPayload = {
      jobId,
      tenantId: repoRow.tenant_id,
      installationId: repoRow.installation_id,
      vcsProvider: "github",
      repoId: repoRow.repo_id,
      owner,
      repo,
      fullName,
      defaultBranch: repoRow.default_branch,
      prNumber,
      prTitle: typeof pr.title === "string" ? pr.title : undefined,
      prBody: typeof pr.body === "string" ? pr.body : undefined,
      headRepoFullName: typeof pr.head?.repo?.full_name === "string" ? pr.head.repo.full_name : undefined,
      baseRef: String(pr.base?.ref || repoRow.default_branch),
      baseSha: String(pr.base?.sha || ""),
      headSha,
      trigger: "pull_request",
      triggeredBy: String(payload.sender?.login || ""),
      settings: repoRow.settings || {},
    };
    await deps.dispatcher.enqueueReview(jobPayload, superseded);
    defaultMetrics.inc("quality_webhooks_accepted_total", "Accepted webhook events", { provider: "github", event: "pull_request" });
    return { status: 202, body: { ok: true, jobId, superseded } };
  }

  if (eventName === "issue_comment" && payload.action === "created") {
    const issue = payload.issue;
    const comment = payload.comment;
    if (!issue?.pull_request || !comment) {
      return { status: 200, body: { ok: true, ignored: "not_pr_comment" } };
    }
    if (isBotActor(comment.user) || isBotActor(payload.sender)) {
      return { status: 200, body: { ok: true, ignored: "bot_comment" } };
    }
    const assoc = String(comment.author_association || "").toUpperCase();
    if (!ALLOWED_ASSOCIATIONS.has(assoc)) {
      return { status: 200, body: { ok: true, ignored: "unauthorized_association" } };
    }
    const text = String(comment.body || "").trim();
    if (!/^\/(quality|review)\b/i.test(text)) {
      return { status: 200, body: { ok: true, ignored: "no_slash_command" } };
    }

    const repoId = String(payload.repository?.id || "");
    const fullName = String(payload.repository?.full_name || "");
    const repoRow = await deps.store.getRepositoryById(repoId);
    if (!repoRow || !repoRow.enabled) {
      return { status: 200, body: { ok: true, ignored: "repo_disabled" } };
    }
    const tenant = await deps.store.getTenant(repoRow.tenant_id);
    if (tenant && tenant.tokens_used_this_month >= tenant.monthly_token_limit) {
      return { status: 200, body: { ok: true, ignored: "quota_exceeded" } };
    }

    const [owner, repo] = fullName.split("/");
    const prNumber = Number(issue.number);
    const prDetails = await deps.fetchPullRequestDetails(repoRow.installation_id, owner, repo, prNumber);
    const superseded = await deps.store.supersedeQueuedReviewJobs(repoRow.repo_id, prNumber);
    const jobId = `rev-${repoRow.repo_id}-${prNumber}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    await deps.store.createReviewJob({
      id: jobId,
      repoId: repoRow.repo_id,
      prNumber,
      headSha: prDetails.headSha,
    });

    await deps.dispatcher.enqueueReview(
      {
        jobId,
        tenantId: repoRow.tenant_id,
        installationId: repoRow.installation_id,
        repoId: repoRow.repo_id,
        owner,
        repo,
        fullName,
        defaultBranch: repoRow.default_branch,
        prNumber,
        baseRef: prDetails.baseRef,
        baseSha: prDetails.baseSha,
        headSha: prDetails.headSha,
        trigger: "issue_comment",
        triggeredBy: String(comment.user?.login || ""),
        settings: repoRow.settings || {},
      },
      superseded
    );
    return { status: 202, body: { ok: true, jobId, superseded } };
  }

  if (eventName === "pull_request_review_comment" && payload.action === "created") {
    const comment = payload.comment;
    const pr = payload.pull_request;
    if (!comment || !pr) {
      return { status: 200, body: { ok: true, ignored: "missing_comment" } };
    }
    if (isBotActor(comment.user) || isBotActor(payload.sender)) {
      return { status: 200, body: { ok: true, ignored: "bot_comment" } };
    }
    const repoId = String(payload.repository?.id || "");
    const fullName = String(payload.repository?.full_name || "");
    const repoRow = await deps.store.getRepositoryById(repoId);
    if (!repoRow || !repoRow.enabled) {
      return { status: 200, body: { ok: true, ignored: "repo_disabled" } };
    }

    const [owner, repo] = fullName.split("/");
    const bodyText = String(comment.body || "");
    const mentionsQuality = /@quality\b/i.test(bodyText);
    const inReplyToId = comment.in_reply_to_id ? Number(comment.in_reply_to_id) : undefined;

    let isQualityThread = mentionsQuality;
    if (!isQualityThread && inReplyToId && deps.fetchReviewCommentParent) {
      const parent = await deps.fetchReviewCommentParent(repoRow.installation_id, owner, repo, inReplyToId);
      if (
        parent &&
        (parent.body.includes("<!-- ocr-") ||
          parent.authorType === "Bot" ||
          parent.authorLogin === `${deps.appSlug}[bot]`)
      ) {
        isQualityThread = true;
      }
    }
    if (!isQualityThread) {
      return { status: 200, body: { ok: true, ignored: "not_quality_thread" } };
    }

    const assoc = String(comment.author_association || "").toUpperCase();
    const jobPayload: ThreadReplyJobPayload = {
      jobId: `thr-${repoRow.repo_id}-${pr.number}-${comment.id}`,
      tenantId: repoRow.tenant_id,
      installationId: repoRow.installation_id,
      vcsProvider: "github",
      repoId: repoRow.repo_id,
      owner,
      repo,
      fullName,
      headRepoFullName: typeof pr.head?.repo?.full_name === "string" ? pr.head.repo.full_name : undefined,
      prNumber: Number(pr.number),
      commentId: Number(comment.id),
      inReplyToId,
      threadRootId: inReplyToId || Number(comment.id),
      path: String(comment.path || ""),
      line: comment.line ? Number(comment.line) : undefined,
      startLine: comment.start_line ? Number(comment.start_line) : undefined,
      diffHunk: typeof comment.diff_hunk === "string" ? comment.diff_hunk : undefined,
      authorLogin: String(comment.user?.login || ""),
      authorAssociation: assoc,
      body: bodyText,
      headRef: typeof pr.head?.ref === "string" ? pr.head.ref : undefined,
      headSha: String(pr.head?.sha || ""),
      settings: repoRow.settings || {},
    };
    await deps.dispatcher.enqueueThreadReply(jobPayload);
    return { status: 202, body: { ok: true, jobId: jobPayload.jobId } };
  }

  if (eventName === "push") {
    const repoId = String(payload.repository?.id || "");
    const fullName = String(payload.repository?.full_name || "");
    const repoRow = await deps.store.getRepositoryById(repoId);
    if (!repoRow || !repoRow.enabled) {
      return { status: 200, body: { ok: true, ignored: "repo_disabled" } };
    }
    const expectedRef = `refs/heads/${repoRow.default_branch}`;
    if (payload.ref !== expectedRef) {
      return { status: 200, body: { ok: true, ignored: "non_default_branch" } };
    }
    const [owner, repo] = fullName.split("/");
    const afterSha = String(payload.after || "");
    if (!afterSha || /^0+$/.test(afterSha)) {
      return { status: 200, body: { ok: true, ignored: "branch_deleted" } };
    }
    const jobId = `idx-${repoRow.repo_id}-${afterSha.slice(0, 12)}-${Date.now()}`;
    await deps.dispatcher.enqueueIndex({
      jobId,
      tenantId: repoRow.tenant_id,
      orgId: repoRow.tenant_id,
      installationId: repoRow.installation_id,
      vcsProvider: "github",
      repoId: repoRow.repo_id,
      owner,
      repo,
      fullName,
      defaultBranch: repoRow.default_branch,
      beforeSha: String(payload.before || ""),
      afterSha,
      mode: "incremental",
      settings: repoRow.settings || {},
    });
    return { status: 202, body: { ok: true, jobId } };
  }

  return { status: 200, body: { ok: true, ignored: `event:${eventName}` } };
}

/**
 * Shared webhook router for GitLab and Bitbucket normalized events.
 */
export async function handleNormalizedVCSWebhook(
  ev: NormalizedWebhookEvent,
  deps: Pick<WebhookDeps, "store" | "dispatcher">
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (ev.eventType === "ignored" || !ev.repoFullName) {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  if (ev.actorIsBot) {
    return { status: 200, body: { ok: true, ignored: "bot_actor" } };
  }
  const repoRow =
    (ev.repoExternalId ? await deps.store.getRepositoryById(ev.repoExternalId) : null) ||
    (await deps.store.getRepositoryByFullName(ev.repoFullName));
  if (!repoRow || !repoRow.enabled) {
    return { status: 200, body: { ok: true, ignored: "repo_disabled" } };
  }

  const [owner, repo] = repoRow.full_name.split("/");

  if (ev.eventType === "pull_request" && ev.prNumber) {
    if (ev.action === "closed") {
      const jobId = `fb-${repoRow.repo_id}-${ev.prNumber}-${Date.now()}`;
      await deps.dispatcher.enqueueFeedbackSync?.({
        jobId,
        tenantId: repoRow.tenant_id,
        installationId: repoRow.installation_id,
        vcsProvider: ev.provider,
        repoId: repoRow.repo_id,
        owner,
        repo,
        fullName: repoRow.full_name,
        prNumber: ev.prNumber,
        merged: Boolean(ev.merged),
        headSha: ev.headSha || "",
        settings: repoRow.settings || {},
      });
      return { status: 202, body: { ok: true, provider: ev.provider, action: "feedback_sync", jobId } };
    }
    if (!["opened", "synchronize", "reopened"].includes(ev.action || "")) {
      return { status: 200, body: { ok: true, ignored: `action:${ev.action}` } };
    }
    const tenant = await deps.store.getTenant(repoRow.tenant_id);
    if (tenant && tenant.tokens_used_this_month >= tenant.monthly_token_limit) {
      return { status: 200, body: { ok: true, ignored: "quota_exceeded" } };
    }
    const superseded = await deps.store.supersedeQueuedReviewJobs(repoRow.repo_id, ev.prNumber);
    const jobId = `rev-${repoRow.repo_id}-${ev.prNumber}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    await deps.store.createReviewJob({
      id: jobId,
      repoId: repoRow.repo_id,
      prNumber: ev.prNumber,
      headSha: ev.headSha || "",
    });
    await deps.dispatcher.enqueueReview(
      {
        jobId,
        tenantId: repoRow.tenant_id,
        installationId: repoRow.installation_id,
        vcsProvider: ev.provider,
        repoId: repoRow.repo_id,
        owner,
        repo,
        fullName: repoRow.full_name,
        defaultBranch: repoRow.default_branch,
        prNumber: ev.prNumber,
        prTitle: ev.prTitle,
        prBody: ev.prBody,
        headRepoFullName: ev.headRepoFullName,
        baseRef: ev.baseRef || repoRow.default_branch,
        baseSha: ev.baseSha || "",
        headSha: ev.headSha || "",
        trigger: "pull_request",
        triggeredBy: ev.actorLogin,
        settings: repoRow.settings || {},
      },
      superseded
    );
    defaultMetrics.inc("quality_webhooks_accepted_total", "Accepted webhook events", { provider: ev.provider, event: "pull_request" });
    return { status: 202, body: { ok: true, provider: ev.provider, jobId, superseded } };
  }

  if (ev.eventType === "issue_comment" && ev.prNumber) {
    const text = (ev.commentBody || "").trim();
    if (!/^\/(quality|review)\b/i.test(text)) {
      return { status: 200, body: { ok: true, ignored: "no_slash_command" } };
    }
    const superseded = await deps.store.supersedeQueuedReviewJobs(repoRow.repo_id, ev.prNumber);
    const jobId = `rev-${repoRow.repo_id}-${ev.prNumber}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    await deps.store.createReviewJob({ id: jobId, repoId: repoRow.repo_id, prNumber: ev.prNumber, headSha: ev.headSha || "" });
    await deps.dispatcher.enqueueReview(
      {
        jobId,
        tenantId: repoRow.tenant_id,
        installationId: repoRow.installation_id,
        vcsProvider: ev.provider,
        repoId: repoRow.repo_id,
        owner,
        repo,
        fullName: repoRow.full_name,
        defaultBranch: repoRow.default_branch,
        prNumber: ev.prNumber,
        prTitle: ev.prTitle,
        prBody: ev.prBody,
        headRepoFullName: ev.headRepoFullName,
        baseRef: ev.baseRef || repoRow.default_branch,
        baseSha: ev.baseSha || "",
        headSha: ev.headSha || "",
        trigger: "issue_comment",
        triggeredBy: ev.actorLogin,
        settings: repoRow.settings || {},
      },
      superseded
    );
    return { status: 202, body: { ok: true, provider: ev.provider, jobId, superseded } };
  }

  if (ev.eventType === "review_comment" && ev.prNumber && ev.commentId) {
    const bodyText = (ev.commentBody || "").trim();
    if (!/@quality\b/i.test(bodyText) && !ev.inReplyToId && !ev.discussionId) {
      return { status: 200, body: { ok: true, ignored: "unrelated_thread" } };
    }
    const jobId = `thr-${repoRow.repo_id}-${ev.prNumber}-${ev.commentId}-${Date.now()}`;
    await deps.dispatcher.enqueueThreadReply({
      jobId,
      tenantId: repoRow.tenant_id,
      installationId: repoRow.installation_id,
      vcsProvider: ev.provider,
      repoId: repoRow.repo_id,
      owner,
      repo,
      fullName: repoRow.full_name,
      headRepoFullName: ev.headRepoFullName,
      prNumber: ev.prNumber,
      commentId: ev.commentId,
      discussionId: ev.discussionId,
      inReplyToId: ev.inReplyToId,
      path: ev.filePath || "",
      line: ev.lineNumber,
      authorLogin: ev.actorLogin || "member",
      authorAssociation: "MEMBER",
      body: bodyText,
      headRef: ev.headRef,
      headSha: ev.headSha,
      settings: repoRow.settings || {},
    });
    return { status: 202, body: { ok: true, provider: ev.provider, jobId } };
  }

  if (ev.eventType === "push") {
    const expectedRef = `refs/heads/${repoRow.default_branch}`;
    if (ev.ref !== expectedRef || !ev.afterSha || /^0+$/.test(ev.afterSha)) {
      return { status: 200, body: { ok: true, ignored: "non_default_or_deleted" } };
    }
    const jobId = `idx-${repoRow.repo_id}-${ev.afterSha.slice(0, 12)}-${Date.now()}`;
    await deps.dispatcher.enqueueIndex({
      jobId,
      tenantId: repoRow.tenant_id,
      orgId: repoRow.tenant_id,
      installationId: repoRow.installation_id,
      vcsProvider: ev.provider,
      repoId: repoRow.repo_id,
      owner,
      repo,
      fullName: repoRow.full_name,
      defaultBranch: repoRow.default_branch,
      beforeSha: ev.beforeSha,
      afterSha: ev.afterSha,
      mode: "incremental",
      settings: repoRow.settings || {},
    });
    return { status: 202, body: { ok: true, provider: ev.provider, jobId } };
  }

  return { status: 200, body: { ok: true, ignored: ev.eventType } };
}
