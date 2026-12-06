// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { RepositorySettings, SASTFinding } from "@quality/shared";
import { PosterGitHubClient } from "./github-auth";

export interface ReviewCommentSummary {
  path?: string;
  start_line?: number;
  end_line?: number;
  severity?: string;
  category?: string;
  content?: string;
}

export async function startCheckRun(
  github: PosterGitHubClient,
  opts: { owner: string; repo: string; headSha: string }
): Promise<number | null> {
  if (!github.rest.checks?.create) return null;
  try {
    const res = await github.rest.checks.create({
      owner: opts.owner,
      repo: opts.repo,
      name: "quality / code-review",
      head_sha: opts.headSha,
      status: "in_progress",
      started_at: new Date().toISOString(),
    });
    return res.data.id;
  } catch {
    // Fail-open when installation lacks checks:write permission.
    return null;
  }
}

export function evaluateMergeGate(
  comments: ReviewCommentSummary[],
  sastFindings: SASTFinding[],
  mergeGate?: RepositorySettings["merge_gate"]
): {
  conclusion: "success" | "action_required";
  counts: { critical: number; high: number; medium: number; low: number };
  reason: string;
} {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const c of comments) {
    const sev = (c.severity || "").toLowerCase();
    if (sev === "critical") counts.critical++;
    else if (sev === "high") counts.high++;
    else if (sev === "medium") counts.medium++;
    else if (sev === "low") counts.low++;
  }

  const highSast = sastFindings.filter((f) => {
    const s = (f.severity || "").toLowerCase();
    return s === "critical" || s === "high";
  }).length;

  const blockOn = mergeGate?.block_on_severity || "none";
  if (mergeGate?.require_sast_pass && highSast > 0) {
    return {
      conclusion: "action_required",
      counts,
      reason: `Blocked by merge gate: ${highSast} high/critical SAST finding(s).`,
    };
  }
  if (blockOn === "critical" && counts.critical > 0) {
    return {
      conclusion: "action_required",
      counts,
      reason: `Blocked by merge gate: ${counts.critical} critical finding(s).`,
    };
  }
  if (blockOn === "high" && counts.critical + counts.high > 0) {
    return {
      conclusion: "action_required",
      counts,
      reason: `Blocked by merge gate: ${counts.critical} critical, ${counts.high} high finding(s).`,
    };
  }
  return {
    conclusion: "success",
    counts,
    reason: `Review completed: ${comments.length} finding(s) (${counts.critical} critical, ${counts.high} high).`,
  };
}

export async function completeCheckRun(
  github: PosterGitHubClient,
  opts: {
    owner: string;
    repo: string;
    checkRunId: number | null;
    comments: ReviewCommentSummary[];
    sastFindings: SASTFinding[];
    mergeGate?: RepositorySettings["merge_gate"];
    summaryUrl?: string;
    failed?: boolean;
  }
): Promise<"success" | "action_required" | "failure" | null> {
  if (!opts.checkRunId || !github.rest.checks?.update) return null;

  const gate = evaluateMergeGate(opts.comments, opts.sastFindings, opts.mergeGate);
  const conclusion = opts.failed ? "failure" : gate.conclusion;

  const annotations = opts.comments
    .filter((c) => c.path && (c.end_line || c.start_line))
    .slice(0, 50)
    .map((c) => {
      const start = Math.max(1, c.start_line || c.end_line || 1);
      const end = Math.max(start, c.end_line || start);
      const sev = (c.severity || "").toLowerCase();
      const level: "failure" | "warning" | "notice" =
        sev === "critical" || sev === "high" ? "failure" : sev === "medium" ? "warning" : "notice";
      return {
        path: c.path!,
        start_line: start,
        end_line: end,
        annotation_level: level,
        message: `[${c.category || "review"} · ${c.severity || "info"}] ${c.content || ""}`.slice(0, 1000),
      };
    });

  try {
    await github.rest.checks.update({
      owner: opts.owner,
      repo: opts.repo,
      check_run_id: opts.checkRunId,
      status: "completed",
      conclusion,
      completed_at: new Date().toISOString(),
      ...(opts.summaryUrl ? { details_url: opts.summaryUrl } : {}),
      output: {
        title: `quality: ${opts.comments.length} finding(s)`,
        summary: gate.reason,
        annotations,
      },
    });
    return conclusion;
  } catch {
    return null;
  }
}
