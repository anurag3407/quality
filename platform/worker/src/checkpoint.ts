// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from "path";
import { isGitAncestor } from "./git-checkout";
import { PosterGitHubClient } from "./github-auth";

// Load the canonical zero-dependency GitHub Actions poster module lazily so edge bundles never evaluate __dirname at import time.
let cachedPoster: any;
function getPoster() {
  if (!cachedPoster) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    cachedPoster = require(path.resolve(__dirname, "../../../..", "scripts/github-actions/post-review-comments.js"));
  }
  return cachedPoster;
}

export interface CheckpointResolution {
  mode: string;
  reason: string;
  from: string;
  to: string;
  carry: string;
  fingerprint: string;
  noop: boolean;
}

export async function resolvePRCheckpoint(opts: {
  github: PosterGitHubClient;
  owner: string;
  repo: string;
  repoDir: string;
  prNumber: number;
  baseRef: string;
  mergeBase: string;
  headSha: string;
  appSlug: string;
  fingerprintInput: string;
  enabled: boolean;
}): Promise<CheckpointResolution> {
  if (!opts.enabled) {
    return {
      mode: "full",
      reason: "disabled",
      from: opts.mergeBase,
      to: opts.headSha,
      carry: "",
      fingerprint: "",
      noop: false,
    };
  }

  const crypto = await import("crypto");
  const fingerprint = crypto.createHash("sha256").update(opts.fingerprintInput).digest("hex");

  const poster = getPoster();
  const read = await poster.readCheckpointComment({
    github: opts.github,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    appSlug: opts.appSlug,
    log: () => undefined,
  });

  const resolved = await poster.resolveCheckpointRange({
    github: opts.github,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    baseRef: opts.baseRef,
    mergeBase: opts.mergeBase,
    headSha: opts.headSha,
    fingerprint,
    appSlug: opts.appSlug,
    read,
    isAncestor: (ancestor: string, descendant: string) => isGitAncestor(opts.repoDir, ancestor, descendant),
    log: () => undefined,
  });

  return {
    mode: resolved.mode,
    reason: resolved.reason,
    from: resolved.from || opts.mergeBase || opts.baseRef,
    to: resolved.to || opts.headSha,
    carry: read?.rawMarker || "",
    fingerprint,
    noop: resolved.mode === "checkpoint" && resolved.reason === "same_head_noop",
  };
}

export async function postReviewCommentsPoster(opts: Record<string, unknown>): Promise<void> {
  return getPoster().runPostReviewComments(opts);
}
