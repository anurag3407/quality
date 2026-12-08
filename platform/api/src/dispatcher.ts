// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import {
  FeedbackSyncJobPayload,
  IndexJobPayload,
  ReviewJobPayload,
  ThreadReplyJobPayload,
} from "@quality/shared";

export interface JobDispatcher {
  enqueueReview(payload: ReviewJobPayload, supersededJobIds: string[]): Promise<void>;
  enqueueThreadReply(payload: ThreadReplyJobPayload): Promise<void>;
  enqueueIndex(payload: IndexJobPayload, opts?: { manual?: boolean }): Promise<void>;
  enqueueFeedbackSync?(payload: FeedbackSyncJobPayload): Promise<void>;
  close(): Promise<void>;
}
