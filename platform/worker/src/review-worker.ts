// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { Pool } from "pg";
import {
  BYOKCredentials,
  decryptSecret,
  defaultMetrics,
  ReviewJobPayload,
  RepositorySettings,
  TeamMemoryContext,
} from "@quality/shared";
import { completeCheckRun, evaluateMergeGate, ReviewCommentSummary, startCheckRun } from "./check-run";
import { buildAndWriteContextFile } from "./context-builder";
import { prepareEphemeralWorkspace, EphemeralWorkspace } from "./git-checkout";
import { createOctokitAdapter, mintInstallationToken, PosterGitHubClient } from "./github-auth";
import { fetchIssueTrackerContext, writeBackgroundFileIfAny } from "./issue-tracker";
import { postReviewCommentsPoster, resolvePRCheckpoint } from "./checkpoint";
import { runQualityBinary, QualityRunResult } from "./quality-runner";
import { runDeterministicSAST } from "./sast";
import { createVCSAdapter } from "./vcs/factory";
import { VCSAdapter } from "./vcs/types";

export interface WorkerRuntimeDeps {
  pool?: Pool;
  masterKey: string;
  binaryPath: string;
  appId: string;
  privateKey: string;
  appSlug: string;
  indexerUrl?: string;
  indexerToken?: string;
  workRoot?: string;
  defaultLLM?: BYOKCredentials;
  preMintedToken?: string;
  memoriesOverride?: TeamMemoryContext[];
  llmOverride?: BYOKCredentials;
  // Injectable overrides for deterministic integration testing:
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => PosterGitHubClient;
  cloneUrlForRepo?: (fullName: string) => string;
  runQuality?: typeof runQualityBinary;
  runSAST?: typeof runDeterministicSAST;
  fetchImpl?: typeof fetch;
}

export interface ReviewJobOutcome {
  jobId: string;
  status: "completed" | "skipped_noop" | "failed";
  tokensUsed: number;
  commentsPosted: number;
  summaryUrl: string;
  checkpointAfter: string;
}

export function resolveLLMCredentials(
  payload: ReviewJobPayload,
  masterKey: string,
  fallback?: BYOKCredentials
): BYOKCredentials {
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
  if (fallback && fallback.apiKey) {
    return fallback;
  }
  throw new Error("No LLM credentials configured for tenant or platform default");
}

async function maybeWriteRuleFile(jobDir: string, settings: RepositorySettings): Promise<string | undefined> {
  if (!settings.custom_rules) return undefined;
  const rulePath = path.join(jobDir, "custom-rule.json");
  await fsp.writeFile(rulePath, JSON.stringify(settings.custom_rules, null, 2), { mode: 0o600 });
  return rulePath;
}

export async function processReviewJob(
  payload: ReviewJobPayload,
  deps: WorkerRuntimeDeps
): Promise<ReviewJobOutcome> {
  if (deps.pool) {
    await deps.pool.query(
      `UPDATE review_jobs SET status = 'running', started_at = NOW() WHERE id = $1`,
      [payload.jobId]
    );
  }

  let workspace: EphemeralWorkspace | undefined;
  try {
    const provider = payload.vcsProvider || "github";
    const isGitHub = provider === "github";

    let token: string | undefined;
    let github: PosterGitHubClient | undefined;
    let vcsAdapter: VCSAdapter | undefined;
    let cloneUrl: string;
    let authUsername = "x-access-token";
    let prRef: string | undefined;

    if (isGitHub) {
      token = deps.preMintedToken
        ? deps.preMintedToken
        : deps.mintToken
        ? await deps.mintToken(payload.installationId)
        : await mintInstallationToken(
            { appId: deps.appId, privateKey: deps.privateKey, appSlug: deps.appSlug },
            payload.installationId
          );

      github = deps.createGitHubClient
        ? deps.createGitHubClient(token)
        : createOctokitAdapter(token, deps.appSlug).github;

      cloneUrl = deps.cloneUrlForRepo
        ? deps.cloneUrlForRepo(payload.fullName)
        : `https://github.com/${payload.fullName}.git`;
    } else {
      vcsAdapter = createVCSAdapter({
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
      const cloneSpec = await vcsAdapter.resolveCloneSpec(payload.fullName, payload.prNumber);
      cloneUrl = deps.cloneUrlForRepo ? deps.cloneUrlForRepo(payload.fullName) : cloneSpec.cloneUrl;
      token = cloneSpec.token;
      authUsername = cloneSpec.authUsername || authUsername;
      prRef = cloneSpec.prRef;
    }

    workspace = await prepareEphemeralWorkspace({
      jobId: payload.jobId,
      repoId: payload.repoId,
      workRoot: deps.workRoot,
      cloneUrl,
      token,
      authUsername,
      prRef,
      baseRef: payload.baseRef,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      prNumber: payload.prNumber,
    });

    const llm = deps.llmOverride || resolveLLMCredentials(payload, deps.masterKey, deps.defaultLLM);
    const checkpointEnabled = payload.settings.checkpoint_range !== false;
    const fingerprintInput = JSON.stringify({
      effort: payload.settings.effort || "medium",
      language: payload.settings.language || "",
      model: llm.model || "",
      rules: payload.settings.custom_rules || null,
    });

    const checkpoint = isGitHub && github
      ? await resolvePRCheckpoint({
          github,
          owner: payload.owner,
          repo: payload.repo,
          repoDir: workspace.repoDir,
          prNumber: payload.prNumber,
          baseRef: payload.baseRef,
          mergeBase: workspace.mergeBase,
          headSha: workspace.headSha,
          appSlug: deps.appSlug,
          fingerprintInput,
          enabled: checkpointEnabled,
        })
      : vcsAdapter && checkpointEnabled
      ? await (async () => {
          const st = await vcsAdapter.readCheckpoint(payload.fullName, payload.prNumber, workspace.headSha, fingerprintInput);
          return {
            mode: st.lastReviewedSha ? "checkpoint" : "full",
            reason: st.noop ? "same_head_noop" : st.lastReviewedSha ? "incremental_head" : "initial",
            from: st.lastReviewedSha && !st.noop ? st.lastReviewedSha : workspace.mergeBase,
            to: workspace.headSha,
            carry: "",
            fingerprint: st.fingerprint,
            noop: st.noop,
          };
        })()
      : {
          mode: "full",
          reason: "disabled",
          from: workspace.mergeBase,
          to: workspace.headSha,
          carry: "",
          fingerprint: "",
          noop: false,
        };

    const outputs: Record<string, string> = {};
    const core = {
      info: (msg: string) => console.log(`[worker:${payload.jobId}] ${msg}`),
      warning: (msg: string) => console.warn(`[worker:${payload.jobId}] WARN: ${msg}`),
      setOutput: (name: string, val: string) => {
        outputs[name] = val;
      },
    };
    const context = {
      repo: { owner: payload.owner, repo: payload.repo },
      issue: { number: payload.prNumber },
      eventName: "pull_request",
      runId: payload.jobId,
      runAttempt: "1",
      payload: { pull_request: { head: { sha: workspace.headSha } } },
    };

    if (checkpoint.noop) {
      if (isGitHub && github) {
        await postReviewCommentsPoster({
          github,
          context,
          core,
          fs,
          prNumber: payload.prNumber,
          checkpointEnabled,
          checkpointNoop: true,
          appSlug: deps.appSlug,
        });
      }
      if (deps.pool) {
        await deps.pool.query(
          `UPDATE review_jobs SET status = 'completed', finished_at = NOW() WHERE id = $1`,
          [payload.jobId]
        );
      }
      return {
        jobId: payload.jobId,
        status: "skipped_noop",
        tokensUsed: 0,
        commentsPosted: 0,
        summaryUrl: "",
        checkpointAfter: "",
      };
    }

    const sastFindings = payload.settings.sast_enabled !== false
      ? await (deps.runSAST || runDeterministicSAST)(workspace.repoDir, workspace.changedFiles, {
          enabledLinters: payload.settings.linters,
        })
      : [];

    const checkRunId =
      isGitHub && github
        ? await startCheckRun(github, {
            owner: payload.owner,
            repo: payload.repo,
            headSha: workspace.headSha,
          })
        : undefined;
    const vcsStatusId = !isGitHub && vcsAdapter
      ? await vcsAdapter
          .startCheck({
            fullName: payload.fullName,
            headSha: workspace.headSha,
            state: "running",
            summary: "quality AI review in progress",
          })
          .catch(() => undefined)
      : undefined;

    const ticketBg = await fetchIssueTrackerContext(payload, deps.masterKey).catch(() => "");
    const backgroundFilePath = await writeBackgroundFileIfAny(workspace.jobDir, ticketBg);

    await buildAndWriteContextFile({
      repoId: payload.repoId,
      tenantId: payload.tenantId,
      prNumber: payload.prNumber,
      changedFiles: workspace.changedFiles,
      contextFilePath: workspace.contextFilePath,
      indexerUrl: deps.indexerUrl,
      indexerToken: deps.indexerToken,
      pool: deps.pool,
      sastFindings,
      memoriesOverride: deps.memoriesOverride,
    });

    const ruleFilePath = await maybeWriteRuleFile(workspace.jobDir, payload.settings);
    const runResult: QualityRunResult = await (deps.runQuality || runQualityBinary)({
      binaryPath: deps.binaryPath,
      repoDir: workspace.repoDir,
      ocrHome: workspace.ocrHome,
      fromRef: checkpoint.from,
      toRef: checkpoint.to,
      contextFilePath: workspace.contextFilePath,
      resultPath: workspace.resultPath,
      stderrPath: workspace.stderrPath,
      settings: payload.settings,
      llm,
      graphUrl: deps.indexerUrl,
      graphToken: deps.indexerToken,
      repoId: payload.repoId,
      ruleFilePath,
      backgroundFilePath,
    });

    const parsedComments = (runResult.rawJson?.comments || []) as ReviewCommentSummary[];

    if (isGitHub && github) {
      await postReviewCommentsPoster({
        github,
        context,
        core,
        fs,
        prNumber: payload.prNumber,
        resultPath: workspace.resultPath,
        stderrPath: workspace.stderrPath,
        reviewExitCode: runResult.exitCode,
        stickySummary: true,
        incremental: payload.settings.incremental !== false,
        routeSeverityBelow: payload.settings.route_severity_below || "",
        routeCategories: payload.settings.route_categories || "",
        checkpointEnabled,
        checkpointCarry: checkpoint.carry,
        checkpointBaseRef: payload.baseRef,
        checkpointMergeBase: workspace.mergeBase,
        checkpointFingerprint: checkpoint.fingerprint,
        checkpointNoop: false,
        rangeMode: checkpoint.mode,
        rangeFrom: checkpoint.from,
        rangeTo: checkpoint.to,
        resolveOutdated: payload.settings.resolve_outdated || "true",
        appSlug: deps.appSlug,
        includeWalkthrough: true,
      });
    } else if (vcsAdapter) {
      const rawWt = runResult.rawJson?.walkthrough;
      const published = await vcsAdapter.publishReview({
        owner: payload.owner,
        repo: payload.repo,
        fullName: payload.fullName,
        prNumber: payload.prNumber,
        baseSha: workspace.mergeBase,
        headSha: workspace.headSha,
        fingerprint: checkpoint.fingerprint,
        summaryText: rawWt?.summary || "",
        walkthrough: rawWt ? { summary: rawWt.summary || "", diagram: rawWt.diagram, files: rawWt.files } : undefined,
        comments: parsedComments,
        resolveOutdated: payload.settings.resolve_outdated !== "false",
        appSlug: deps.appSlug,
      });
      outputs.comments_inline = String(published.commentsPosted);
      outputs.summary_comment_url = published.summaryUrl;
      outputs.checkpoint_after = workspace.headSha;
    }

    const tokensUsed = Number(runResult.rawJson?.summary?.total_tokens || 0);
    const commentsPosted = Number(outputs.comments_inline || 0);
    const summaryUrl = outputs.summary_comment_url || "";
    const checkpointAfter = outputs.checkpoint_after || "";

    if (isGitHub && github) {
      await completeCheckRun(github, {
        owner: payload.owner,
        repo: payload.repo,
        checkRunId: checkRunId ?? null,
        comments: parsedComments,
        sastFindings,
        mergeGate: payload.settings.merge_gate,
        summaryUrl,
        failed: runResult.exitCode !== 0,
      });
    } else if (vcsAdapter) {
      const gate = evaluateMergeGate(parsedComments, sastFindings, payload.settings.merge_gate);
      await vcsAdapter
        .completeCheck(vcsStatusId, {
          fullName: payload.fullName,
          headSha: workspace.headSha,
          state: runResult.exitCode !== 0 || gate.conclusion !== "success" ? "failure" : "success",
          summary: gate.reason,
          url: summaryUrl,
          blockedCount: gate.counts.critical + gate.counts.high,
        })
        .catch(() => undefined);
    }

    defaultMetrics.inc("quality_reviews_total", "Total PR reviews processed", {
      status: runResult.exitCode === 0 ? "completed" : "failed",
      provider,
    });
    if (tokensUsed > 0) {
      defaultMetrics.inc("quality_review_tokens_total", "Total LLM tokens consumed by PR reviews", {}, tokensUsed);
    }

    if (deps.pool) {
      await deps.pool.query(
        `UPDATE review_jobs
         SET status = $2, tokens_used = $3, comments_posted = $4, summary_url = $5, check_run_id = $6, finished_at = NOW()
         WHERE id = $1`,
        [payload.jobId, runResult.exitCode === 0 ? "completed" : "failed", tokensUsed, commentsPosted, summaryUrl, checkRunId]
      );
      if (tokensUsed > 0) {
        await deps.pool.query(
          `UPDATE tenants SET tokens_used_this_month = tokens_used_this_month + $2, updated_at = NOW() WHERE id = $1`,
          [payload.tenantId, tokensUsed]
        );
        await deps.pool.query(
          `INSERT INTO usage_ledger (id, tenant_id, repo_id, job_id, tokens_used, cost_micros)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [`usg-${payload.jobId}`, payload.tenantId, payload.repoId, payload.jobId, tokensUsed, Math.round(tokensUsed * 2)]
        );
      }
    }

    return {
      jobId: payload.jobId,
      status: runResult.exitCode === 0 ? "completed" : "failed",
      tokensUsed,
      commentsPosted,
      summaryUrl,
      checkpointAfter,
    };
  } catch (err) {
    if (deps.pool) {
      await deps.pool
        .query(
          `UPDATE review_jobs SET status = 'failed', error_message = $2, finished_at = NOW() WHERE id = $1`,
          [payload.jobId, err instanceof Error ? err.message : String(err)]
        )
        .catch(() => undefined);
    }
    throw err;
  } finally {
    if (workspace) {
      await workspace.cleanup().catch(() => undefined);
    }
  }
}
