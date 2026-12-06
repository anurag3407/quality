// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Queue } from "bullmq";
import IORedis from "ioredis";
import {
  FeedbackSyncJobPayload,
  IndexJobPayload,
  QUEUE_NAMES,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared";

export interface JobDispatcher {
  enqueueReview(payload: ReviewJobPayload, supersededJobIds: string[]): Promise<void>;
  enqueueThreadReply(payload: ThreadReplyJobPayload): Promise<void>;
  enqueueIndex(payload: IndexJobPayload): Promise<void>;
  enqueueFeedbackSync?(payload: FeedbackSyncJobPayload): Promise<void>;
  close(): Promise<void>;
}

export class BullMQDispatcher implements JobDispatcher {
  private readonly reviewQueue: Queue<ReviewJobPayload>;
  private readonly threadQueue: Queue<ThreadReplyJobPayload>;
  private readonly indexQueue: Queue<IndexJobPayload>;
  private readonly feedbackQueue: Queue<FeedbackSyncJobPayload>;

  constructor(connection: IORedis) {
    this.reviewQueue = new Queue<ReviewJobPayload>(QUEUE_NAMES.REVIEW, { connection });
    this.threadQueue = new Queue<ThreadReplyJobPayload>(QUEUE_NAMES.THREAD_REPLY, { connection });
    this.indexQueue = new Queue<IndexJobPayload>(QUEUE_NAMES.INDEX, { connection });
    this.feedbackQueue = new Queue<FeedbackSyncJobPayload>(QUEUE_NAMES.FEEDBACK_SYNC, { connection });
  }

  async enqueueReview(payload: ReviewJobPayload, supersededJobIds: string[]): Promise<void> {
    for (const oldId of supersededJobIds) {
      const oldJob = await this.reviewQueue.getJob(oldId);
      if (oldJob) {
        const state = await oldJob.getState();
        if (state === "waiting" || state === "delayed" || state === "prioritized") {
          await oldJob.remove().catch(() => undefined);
        }
      }
    }
    await this.reviewQueue.add("review", payload, {
      jobId: payload.jobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
  }

  async enqueueThreadReply(payload: ThreadReplyJobPayload): Promise<void> {
    await this.threadQueue.add("thread-reply", payload, {
      jobId: payload.jobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 3000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
  }

  async enqueueIndex(payload: IndexJobPayload): Promise<void> {
    await this.indexQueue.add("index", payload, {
      jobId: payload.jobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 50,
      removeOnFail: 100,
    });
  }

  async enqueueFeedbackSync(payload: FeedbackSyncJobPayload): Promise<void> {
    await this.feedbackQueue.add("feedback-sync", payload, {
      jobId: payload.jobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
  }

  async close(): Promise<void> {
    await Promise.all([
      this.reviewQueue.close(),
      this.threadQueue.close(),
      this.indexQueue.close(),
      this.feedbackQueue.close(),
    ]);
  }
}
