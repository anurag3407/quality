// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import path from "path";
import { Octokit } from "@octokit/rest";
import { Pool } from "pg";
import {
  BYOKCredentials,
  decryptSecret,
  defaultMetrics,
  FeedbackSyncJobPayload,
  generateEmbedding,
  toPgVectorLiteral,
} from "@quality/shared";
import { mintInstallationToken } from "./github-auth";
import { createBYOKChatClient, SimpleLLMClient } from "./llm-helper";
import { createVCSAdapter } from "./vcs/factory";

export interface CommentFeedbackRecord {
  id: string;
  repoId: string;
  orgId: string;
  prNumber: number;
  githubCommentId: number;
  path: string;
  category?: string;
  severity?: string;
  commentExcerpt: string;
  reactionsPlus: number;
  reactionsMinus: number;
  resolvedByHuman: boolean;
  mergedWithoutFix: boolean;
  fixedInPr: boolean;
  signalScore: number;
}

export interface FeedbackMemoryCandidate {
  id: string;
  repoId: string;
  orgId: string;
  pathGlob: string;
  ruleText: string;
  polarity: "negative";
  sourcePr: number;
  sourceCommentId: number;
  confidence: number;
  active: boolean;
}

export interface FeedbackStore {
  upsertFeedback(rec: CommentFeedbackRecord): Promise<void>;
  countNegativeByPathGlob(repoId: string, pathPrefix: string): Promise<number>;
  saveCandidateMemory(mem: FeedbackMemoryCandidate): Promise<void>;
}

export class PostgresFeedbackStore implements FeedbackStore {
  constructor(private readonly pool: Pool) {}

  async upsertFeedback(rec: CommentFeedbackRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO comment_feedback
       (id, repo_id, org_id, pr_number, github_comment_id, path, category, severity, comment_excerpt,
        reactions_plus, reactions_minus, resolved_by_human, merged_without_fix, fixed_in_pr, signal_score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (repo_id, github_comment_id) DO UPDATE SET
         reactions_plus = EXCLUDED.reactions_plus,
         reactions_minus = EXCLUDED.reactions_minus,
         resolved_by_human = EXCLUDED.resolved_by_human,
         merged_without_fix = EXCLUDED.merged_without_fix,
         fixed_in_pr = EXCLUDED.fixed_in_pr,
         signal_score = EXCLUDED.signal_score`,
      [
        rec.id,
        rec.repoId,
        rec.orgId,
        rec.prNumber,
        rec.githubCommentId,
        rec.path,
        rec.category || null,
        rec.severity || null,
        rec.commentExcerpt,
        rec.reactionsPlus,
        rec.reactionsMinus,
        rec.resolvedByHuman,
        rec.mergedWithoutFix,
        rec.fixedInPr,
        rec.signalScore,
      ]
    );
  }

  async countNegativeByPathGlob(repoId: string, pathPrefix: string): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM comment_feedback
       WHERE repo_id = $1 AND path LIKE $2 AND signal_score < 0`,
      [repoId, `${pathPrefix}%`]
    );
    return Number(res.rows[0]?.cnt || 0);
  }

  async saveCandidateMemory(mem: FeedbackMemoryCandidate): Promise<void> {
    const vec = await generateEmbedding(mem.ruleText);
    await this.pool.query(
      `INSERT INTO team_memories
       (id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, embedding, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::vector,$11)`,
      [
        mem.id,
        mem.repoId,
        mem.orgId,
        mem.pathGlob,
        mem.ruleText,
        mem.polarity,
        mem.sourcePr,
        mem.sourceCommentId,
        mem.confidence,
        toPgVectorLiteral(vec),
        mem.active,
      ]
    );
  }
}

export type FeedbackGitHubClient = {
  rest: {
    pulls: Pick<Octokit["rest"]["pulls"], "listReviewComments">;
    reactions: Pick<Octokit["rest"]["reactions"], "listForPullRequestReviewComment">;
  };
  graphql: Octokit["graphql"];
};

export interface FeedbackWorkerDeps {
  pool?: Pool;
  feedbackStore?: FeedbackStore;
  masterKey: string;
  appId: string;
  privateKey: string;
  appSlug: string;
  defaultLLM?: BYOKCredentials;
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => FeedbackGitHubClient;
  createLLMClient?: (creds: BYOKCredentials) => SimpleLLMClient;
  fetchImpl?: typeof fetch;
}

const OCR_MARKER_RE = /<!--\s*ocr-\d+-\d+-[a-f0-9]+\s*-->/;
const BADGE_RE = /\*\*\[([a-z_]+)\s*·\s*([a-z_]+)\]\*\*/i;

function isOurComment(c: { user?: { login?: string; type?: string } | null; body?: string | null }, appSlug: string): boolean {
  if (OCR_MARKER_RE.test(c.body || "")) return true;
  const login = c.user?.login || "";
  return Boolean(appSlug && login === `${appSlug}[bot]`);
}

function cleanCommentExcerpt(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```suggestion[\s\S]*?```/g, "")
    .trim()
    .slice(0, 400);
}

function defaultScopeGlob(filePath: string): string {
  const dir = path.posix.dirname(filePath);
  return !dir || dir === "." ? "*" : `${dir}/**`;
}

function resolveFeedbackLLM(payload: FeedbackSyncJobPayload, masterKey: string, fallback?: BYOKCredentials): BYOKCredentials | null {
  const byok = payload.settings.byok;
  if (byok?.encrypted_api_key) {
    const apiKey = decryptSecret(byok.encrypted_api_key, masterKey, `tenant:${payload.tenantId}`);
    return {
      provider: byok.provider,
      protocol: byok.protocol,
      url: byok.url,
      model: byok.model,
      authHeader: byok.auth_header,
      apiKey,
    };
  }
  return fallback && fallback.apiKey ? fallback : null;
}

export async function processFeedbackSyncJob(
  payload: FeedbackSyncJobPayload,
  deps: FeedbackWorkerDeps
): Promise<{ processed: number; candidatesCreated: number }> {
  const store = deps.feedbackStore || (deps.pool ? new PostgresFeedbackStore(deps.pool) : undefined);
  if (!store) {
    return { processed: 0, candidatesCreated: 0 };
  }

  const provider = payload.vcsProvider || "github";
  if (provider !== "github") {
    const adapter = createVCSAdapter({
      vcsProvider: provider,
      tenantId: payload.tenantId,
      installationId: payload.installationId,
      settings: payload.settings,
      masterKey: deps.masterKey,
      appId: deps.appId,
      privateKey: deps.privateKey,
      appSlug: deps.appSlug,
      fetchImpl: deps.fetchImpl,
    });
    const vcsItems = await adapter.collectFeedbackSignals(payload.fullName, payload.prNumber, deps.appSlug);
    for (const item of vcsItems) {
      const mergedWithoutFix = Boolean(payload.merged && !item.resolvedByHuman);
      const signalScore =
        item.reactionsPlus * 1.0 -
        item.reactionsMinus * 2.0 -
        (mergedWithoutFix && item.resolvedByHuman ? 1.5 : 0);
      await store.upsertFeedback({
        id: `fb-${payload.repoId}-${item.commentId}`,
        repoId: payload.repoId,
        orgId: payload.tenantId,
        prNumber: payload.prNumber,
        githubCommentId: item.commentId,
        path: item.path,
        commentExcerpt: cleanCommentExcerpt(item.body),
        reactionsPlus: item.reactionsPlus,
        reactionsMinus: item.reactionsMinus,
        resolvedByHuman: item.resolvedByHuman,
        mergedWithoutFix,
        fixedInPr: false,
        signalScore,
      });
    }
    return { processed: vcsItems.length, candidatesCreated: 0 };
  }

  const token = deps.mintToken
    ? await deps.mintToken(payload.installationId)
    : await mintInstallationToken({ appId: deps.appId, privateKey: deps.privateKey }, payload.installationId);

  const gh: FeedbackGitHubClient = deps.createGitHubClient
    ? deps.createGitHubClient(token)
    : (new Octokit({ auth: token }) as unknown as FeedbackGitHubClient);

  const commentsRes = await gh.rest.pulls.listReviewComments({
    owner: payload.owner,
    repo: payload.repo,
    pull_number: payload.prNumber,
    per_page: 100,
  });
  const ourComments = (commentsRes.data || []).filter((c) => isOurComment(c, deps.appSlug));
  if (ourComments.length === 0) {
    return { processed: 0, candidatesCreated: 0 };
  }

  // Query GraphQL thread resolution/outdated state keyed by comment databaseId.
  const threadByCommentId = new Map<number, { isResolved: boolean; isOutdated: boolean }>();
  try {
    const gqlRes = (await gh.graphql(
      `query($owner: String!, $repo: String!, $prNumber: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $prNumber) {
            reviewThreads(first: 100) {
              nodes {
                isResolved
                isOutdated
                comments(first: 1) {
                  nodes { databaseId }
                }
              }
            }
          }
        }
      }`,
      { owner: payload.owner, repo: payload.repo, prNumber: payload.prNumber }
    )) as {
      repository?: {
        pullRequest?: {
          reviewThreads?: {
            nodes?: Array<{
              isResolved?: boolean;
              isOutdated?: boolean;
              comments?: { nodes?: Array<{ databaseId?: number }> };
            }>;
          };
        };
      };
    };
    for (const t of gqlRes?.repository?.pullRequest?.reviewThreads?.nodes || []) {
      const dbId = t.comments?.nodes?.[0]?.databaseId;
      if (dbId) {
        threadByCommentId.set(dbId, { isResolved: Boolean(t.isResolved), isOutdated: Boolean(t.isOutdated) });
      }
    }
  } catch {
    // Degrade gracefully when GraphQL is unavailable.
  }

  const creds = resolveFeedbackLLM(payload, deps.masterKey, deps.defaultLLM);
  const llm = creds ? (deps.createLLMClient ? deps.createLLMClient(creds) : createBYOKChatClient(creds)) : undefined;

  let candidatesCreated = 0;
  for (const c of ourComments) {
    let reactionsPlus = 0;
    let reactionsMinus = 0;
    try {
      const rxRes = await gh.rest.reactions.listForPullRequestReviewComment({
        owner: payload.owner,
        repo: payload.repo,
        comment_id: c.id,
        per_page: 100,
      });
      for (const r of rxRes.data || []) {
        if (r.content === "+1" || r.content === "heart" || r.content === "rocket" || r.content === "hooray") {
          reactionsPlus++;
        } else if (r.content === "-1" || r.content === "confused") {
          reactionsMinus++;
        }
      }
    } catch {
      // Ignore reaction fetch failure.
    }

    const thread = threadByCommentId.get(c.id);
    const resolvedByHuman = Boolean(thread?.isResolved && !thread?.isOutdated);
    const fixedInPr = Boolean(thread?.isOutdated);
    const mergedWithoutFix = Boolean(payload.merged && !fixedInPr);

    const signalScore =
      reactionsPlus * 1.0 +
      (fixedInPr ? 2.0 : 0) -
      reactionsMinus * 2.0 -
      (mergedWithoutFix && resolvedByHuman ? 1.5 : 0);

    const badgeMatch = (c.body || "").match(BADGE_RE);
    const excerpt = cleanCommentExcerpt(c.body || "");

    await store.upsertFeedback({
      id: `fb-${payload.repoId}-${c.id}`,
      repoId: payload.repoId,
      orgId: payload.tenantId,
      prNumber: payload.prNumber,
      githubCommentId: c.id,
      path: c.path,
      category: badgeMatch?.[1]?.toLowerCase(),
      severity: badgeMatch?.[2]?.toLowerCase(),
      commentExcerpt: excerpt,
      reactionsPlus,
      reactionsMinus,
      resolvedByHuman,
      mergedWithoutFix,
      fixedInPr,
      signalScore,
    });

    defaultMetrics.inc("quality_feedback_events_total", "Implicit feedback signals collected", {
      polarity: signalScore < 0 ? "negative" : "positive",
    });

    if (signalScore <= -1.5 && excerpt) {
      const dir = path.posix.dirname(c.path || "");
      const prefix = !dir || dir === "." ? "" : `${dir}/`;
      const negCount = await store.countNegativeByPathGlob(payload.repoId, prefix);
      const autoActivate = negCount >= 3;

      let ruleText = `Avoid flagging pattern dismissed by team on ${c.path}: ${excerpt.slice(0, 180)}`;
      let pathGlob = defaultScopeGlob(c.path);
      if (llm) {
        try {
          const raw = await llm.complete(
            'Summarize this dismissed code-review comment into a concise negative suppression rule for future PR reviews. Return strict JSON: {"path_glob": string, "rule_text": string}.',
            `File: ${c.path}\nComment: ${excerpt}`
          );
          const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()) as {
            path_glob?: string;
            rule_text?: string;
          };
          if (parsed.rule_text?.trim()) ruleText = parsed.rule_text.trim();
          if (parsed.path_glob?.trim()) pathGlob = parsed.path_glob.trim();
        } catch {
          // Keep deterministic fallback rule text.
        }
      }

      await store.saveCandidateMemory({
        id: `mem-${crypto.randomUUID()}`,
        repoId: payload.repoId,
        orgId: payload.tenantId,
        pathGlob,
        ruleText,
        polarity: "negative",
        sourcePr: payload.prNumber,
        sourceCommentId: c.id,
        confidence: autoActivate ? 0.9 : 0.72,
        active: autoActivate,
      });
      candidatesCreated++;
    }
  }

  return { processed: ourComments.length, candidatesCreated };
}
