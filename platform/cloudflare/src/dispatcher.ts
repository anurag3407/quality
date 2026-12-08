// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Pool } from "pg";
import { JobDispatcher } from "@quality/api/core";
import {
  FeedbackSyncJobPayload,
  IndexJobPayload,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared/edge";
import { signJobToken } from "./job-token.js";

export interface CloudflareDispatcherConfig {
  pool: Pool;
  queue: Queue<QueueMessagePayload>;
  runnerRepo: string;
  runnerWorkflow: string;
  runnerRef: string;
  githubToken: string;
  callbackBaseUrl: string;
  jobSigningSecret: string;
  autoIndexEnabled?: boolean;
  fetchImpl?: typeof fetch;
}

export type QueueMessagePayload =
  | { kind: "thread_reply"; payload: ThreadReplyJobPayload }
  | { kind: "feedback_sync"; payload: FeedbackSyncJobPayload };

export class CloudflareJobDispatcher implements JobDispatcher {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: CloudflareDispatcherConfig) {
    this.fetchImpl = cfg.fetchImpl || globalThis.fetch;
  }

  private async dispatchRunnerWorkflow(
    kind: "review" | "index",
    jobId: string,
    tenantId: string,
    repoId: string,
    payload: ReviewJobPayload | IndexJobPayload
  ): Promise<void> {
    await this.cfg.pool.query(
      `INSERT INTO dispatched_jobs (id, kind, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, payload = EXCLUDED.payload`,
      [jobId, kind, JSON.stringify(payload)]
    );

    if (!this.cfg.runnerRepo || !this.cfg.githubToken) {
      throw new Error("GITHUB_RUNNER_REPO and GITHUB_RUNNER_TOKEN are required to dispatch review/index workflows");
    }

    const jobToken = signJobToken(
      {
        jobId,
        tenantId,
        repoId,
        kind,
        exp: Date.now() + 60 * 60 * 1000,
      },
      this.cfg.jobSigningSecret
    );

    const [runnerOwner, runnerName] = this.cfg.runnerRepo.split("/");
    const workflowId = this.cfg.runnerWorkflow || "cloudflare-runner.yml";
    const dispatchUrl = `https://api.github.com/repos/${encodeURIComponent(runnerOwner)}/${encodeURIComponent(
      runnerName
    )}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`;

    const res = await this.fetchImpl(dispatchUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.cfg.githubToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "open-code-review-cloudflare",
      },
      body: JSON.stringify({
        ref: this.cfg.runnerRef || "main",
        inputs: {
          job_id: jobId,
          kind,
          api_url: this.cfg.callbackBaseUrl.replace(/\/+$/, ""),
          job_token: jobToken,
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`GitHub workflow_dispatch failed (${res.status}): ${await res.text()}`);
    }
  }

  async enqueueReview(payload: ReviewJobPayload, supersededJobIds: string[]): Promise<void> {
    if (supersededJobIds.length > 0) {
      await this.cfg.pool.query(`DELETE FROM dispatched_jobs WHERE id = ANY($1::text[])`, [supersededJobIds]);
    }
    await this.dispatchRunnerWorkflow("review", payload.jobId, payload.tenantId, payload.repoId, payload);
  }

  async enqueueIndex(payload: IndexJobPayload, opts?: { manual?: boolean }): Promise<void> {
    if (!opts?.manual && !this.cfg.autoIndexEnabled) {
      return;
    }
    await this.dispatchRunnerWorkflow("index", payload.jobId, payload.tenantId, payload.repoId, payload);
  }

  async enqueueThreadReply(payload: ThreadReplyJobPayload): Promise<void> {
    await this.cfg.queue.send({ kind: "thread_reply", payload });
  }

  async enqueueFeedbackSync(payload: FeedbackSyncJobPayload): Promise<void> {
    await this.cfg.queue.send({ kind: "feedback_sync", payload });
  }

  async close(): Promise<void> {
    // Request-scoped bindings require no explicit close.
  }
}
