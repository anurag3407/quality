// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from "path";
import { Octokit } from "@octokit/rest";
import { BYOKCredentials, decryptSecret, defaultMetrics, ThreadReplyJobPayload } from "@quality/shared";
import { fetchBlastRadius } from "./context-builder";
import { mintInstallationToken } from "./github-auth";
import { createBYOKChatClient, SimpleLLMClient } from "./llm-helper";
import {
  classifyThreadIntent,
  extractAndSaveMemory,
  MemoryStore,
  PostgresMemoryStore,
} from "./memory-extractor";
import { Pool } from "pg";

const ALLOWED_MEMORY_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export type ThreadGitHubClient = {
  rest: {
    pulls: Pick<Octokit["rest"]["pulls"], "get" | "listReviewComments" | "listFiles" | "createReplyForReviewComment">;
    repos: Pick<Octokit["rest"]["repos"], "getContent" | "createOrUpdateFileContents">;
  };
};

export interface ThreadWorkerDeps {
  pool?: Pool;
  memoryStore?: MemoryStore;
  masterKey: string;
  appId: string;
  privateKey: string;
  indexerUrl?: string;
  indexerToken?: string;
  defaultLLM?: BYOKCredentials;
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => ThreadGitHubClient;
  createLLMClient?: (creds: BYOKCredentials) => SimpleLLMClient;
}

function resolveThreadLLM(payload: ThreadReplyJobPayload, masterKey: string, fallback?: BYOKCredentials): BYOKCredentials | null {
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

async function fetchFileContentAndSha(
  gh: ThreadGitHubClient,
  owner: string,
  repo: string,
  filePath: string,
  ref: string | undefined
): Promise<{ content: string; sha?: string }> {
  if (!filePath) return { content: "" };
  try {
    const res = await gh.rest.repos.getContent({
      owner,
      repo,
      path: filePath,
      ...(ref ? { ref } : {}),
    });
    const data = res.data as { content?: string; encoding?: string; sha?: string };
    if (!data.content) return { content: "" };
    const decoded = Buffer.from(data.content, (data.encoding as BufferEncoding) || "base64").toString("utf8");
    return { content: decoded, sha: data.sha };
  } catch {
    return { content: "" };
  }
}

function formatSnippet(fullText: string, line: number | undefined): string {
  if (!fullText) return "";
  const lines = fullText.split(/\r?\n/);
  const center = line || 1;
  const start = Math.max(0, center - 25);
  const end = Math.min(lines.length, center + 25);
  return lines
    .slice(start, end)
    .map((l, idx) => `${start + idx + 1}: ${l}`)
    .join("\n");
}

function isSafeRepoRelativePath(p: string): boolean {
  if (!p || path.isAbsolute(p)) return false;
  const norm = path.posix.normalize(p);
  return !norm.startsWith("..") && !norm.startsWith(".git/");
}

function suggestTestFilePath(sourcePath: string): string {
  const ext = path.posix.extname(sourcePath);
  const base = sourcePath.slice(0, sourcePath.length - ext.length);
  if (ext === ".go") return `${base}_test.go`;
  if (ext === ".py") {
    const dir = path.posix.dirname(sourcePath);
    const name = path.posix.basename(sourcePath);
    return dir === "." ? `test_${name}` : `${dir}/test_${name}`;
  }
  return `${base}.test${ext || ".ts"}`;
}

export async function processThreadReplyJob(
  payload: ThreadReplyJobPayload,
  deps: ThreadWorkerDeps
): Promise<{ intent: string; replyBody: string; memoryId?: string; commitSha?: string }> {
  if (/\[bot\]$/i.test(payload.authorLogin)) {
    return { intent: "ignored_bot", replyBody: "" };
  }

  const token = deps.mintToken
    ? await deps.mintToken(payload.installationId)
    : await mintInstallationToken({ appId: deps.appId, privateKey: deps.privateKey }, payload.installationId);

  const gh: ThreadGitHubClient = deps.createGitHubClient
    ? deps.createGitHubClient(token)
    : new Octokit({ auth: token });

  const [commentsRes, filesRes, fileObj, blast] = await Promise.all([
    gh.rest.pulls.listReviewComments({
      owner: payload.owner,
      repo: payload.repo,
      pull_number: payload.prNumber,
      per_page: 100,
    }),
    gh.rest.pulls.listFiles({
      owner: payload.owner,
      repo: payload.repo,
      pull_number: payload.prNumber,
      per_page: 100,
    }),
    fetchFileContentAndSha(gh, payload.owner, payload.repo, payload.path, payload.headSha),
    fetchBlastRadius(deps.indexerUrl, deps.indexerToken, payload.repoId, payload.path ? [payload.path] : []),
  ]);

  const snippet = formatSnippet(fileObj.content, payload.line);
  const rootId = payload.threadRootId || payload.inReplyToId || payload.commentId;
  const threadComments = (commentsRes.data || []).filter(
    (c) => c.id === rootId || c.in_reply_to_id === rootId
  );
  const threadHistory = threadComments.map((c) => `@${c.user?.login || "unknown"}: ${c.body || ""}`);
  const filePatch = (filesRes.data || []).find((f) => f.filename === payload.path)?.patch || payload.diffHunk || "";

  const creds = resolveThreadLLM(payload, deps.masterKey, deps.defaultLLM);
  const llm = creds ? (deps.createLLMClient ? deps.createLLMClient(creds) : createBYOKChatClient(creds)) : undefined;
  const memoryStore = deps.memoryStore || (deps.pool ? new PostgresMemoryStore(deps.pool) : undefined);

  const intent = classifyThreadIntent(payload.body);
  let replyBody = "";
  let memoryId: string | undefined;
  let commitSha: string | undefined;

  if (intent === "learn" || intent === "feedback_memory") {
    if (!ALLOWED_MEMORY_ASSOCIATIONS.has(payload.authorAssociation.toUpperCase())) {
      replyBody = "Only repository collaborators (`OWNER`, `MEMBER`, or `COLLABORATOR`) can update team review memories.";
    } else {
      const mem = await extractAndSaveMemory({
        intent,
        body: payload.body,
        threadHistory,
        filePath: payload.path,
        repoId: payload.repoId,
        orgId: payload.tenantId,
        prNumber: payload.prNumber,
        commentId: payload.commentId,
        llm,
        memoryStore,
      });
      memoryId = mem.id;
      replyBody = `Saved team memory (${mem.polarity}) scoped to \`${mem.pathGlob}\`:\n> ${mem.ruleText}\n\nFuture reviews will apply this rule automatically.`;
    }
  } else if (intent === "commit_fix") {
    if (!ALLOWED_MEMORY_ASSOCIATIONS.has(payload.authorAssociation.toUpperCase())) {
      replyBody = "Only repository collaborators (`OWNER`, `MEMBER`, or `COLLABORATOR`) can trigger `@quality commit fix`.";
    } else if (payload.headRepoFullName && payload.headRepoFullName !== payload.fullName) {
      replyBody = "Cannot push automated fix commits to external fork branches.";
    } else if (!llm) {
      replyBody = "Cannot generate a fix commit because no LLM credentials are configured for this repository.";
    } else {
      let headRef = payload.headRef;
      if (!headRef) {
        const prData = await gh.rest.pulls.get({
          owner: payload.owner,
          repo: payload.repo,
          pull_number: payload.prNumber,
        });
        headRef = prData.data.head.ref;
      }
      const prompt = [
        `Target file: ${payload.path}`,
        `Thread:\n${threadHistory.join("\n---\n")}`,
        `Current file content:\n${fileObj.content}`,
        `Developer request:\n${payload.body}`,
      ].join("\n\n");
      const raw = await llm.complete(
        'Generate the complete updated file(s) fixing the issue in this review thread. Respond with strict JSON: {"commit_message": string, "files": [{"path": string, "content": string}]}. Preserve existing style and unrelated code.',
        prompt
      );
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      const parsed = JSON.parse(cleaned) as {
        commit_message?: string;
        files?: Array<{ path?: string; content?: string }>;
      };
      const filesToCommit = (parsed.files || []).filter(
        (f): f is { path: string; content: string } =>
          Boolean(f.path && typeof f.content === "string" && isSafeRepoRelativePath(f.path))
      );
      if (filesToCommit.length === 0) {
        replyBody = "Could not produce a safe file patch for `@quality commit fix`.";
      } else {
        const committedPaths: string[] = [];
        for (const f of filesToCommit) {
          const existing =
            f.path === payload.path
              ? fileObj
              : await fetchFileContentAndSha(gh, payload.owner, payload.repo, f.path, headRef);
          const commitRes = await gh.rest.repos.createOrUpdateFileContents({
            owner: payload.owner,
            repo: payload.repo,
            path: f.path,
            message: parsed.commit_message || `fix: address review feedback on ${f.path}`,
            content: Buffer.from(f.content, "utf8").toString("base64"),
            branch: headRef,
            ...(existing.sha ? { sha: existing.sha } : {}),
          });
          commitSha = commitRes.data.commit?.sha || commitSha;
          committedPaths.push(`\`${f.path}\``);
        }
        replyBody = `Committed fix to branch \`${headRef}\`${commitSha ? ` (${commitSha.slice(0, 7)})` : ""} updating ${committedPaths.join(", ")}.`;
      }
    }
  } else if (intent === "generate_tests") {
    if (!llm) {
      replyBody = "Cannot generate unit tests because no LLM credentials are configured for this repository.";
    } else {
      const testPath = suggestTestFilePath(payload.path);
      const prompt = [
        `Source file: ${payload.path}`,
        `Suggested test file: ${testPath}`,
        `Thread:\n${threadHistory.join("\n---\n")}`,
        `Diff hunk:\n${filePatch}`,
        `Source snippet:\n${snippet}`,
        blast.length > 0 ? `Cross-file callers/dependents:\n${JSON.stringify(blast)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const testsOut = (
        await llm.complete(
          `Generate idiomatic unit tests for the changed code and edge cases discussed in this review thread (target file \`${testPath}\`). Return concise, ready-to-run test code in a single fenced code block.`,
          prompt
        )
      ).trim();
      replyBody = `Suggested unit tests for \`${testPath}\`:\n\n${testsOut}`;
    }
  } else if (intent === "fix") {
    if (!llm) {
      replyBody = "Cannot generate a code fix because no LLM credentials are configured for this repository.";
    } else {
      const prompt = [
        `File: ${payload.path} (lines ${payload.startLine || payload.line || 1}-${payload.line || 1})`,
        `Thread:\n${threadHistory.join("\n---\n")}`,
        `Diff hunk:\n${filePatch}`,
        `File context:\n${snippet}`,
        `Developer request:\n${payload.body}`,
      ].join("\n\n");
      const raw = await llm.complete(
        "Generate a minimal, exact code fix for the target lines in this PR review thread. Output ONLY a valid GitHub suggestion block (```suggestion\\n...\\n```) containing the exact replacement code for the target lines, followed by a one-sentence explanation.",
        prompt
      );
      replyBody = raw.includes("```suggestion") ? raw.trim() : `\`\`\`suggestion\n${raw.trim()}\n\`\`\``;
    }
  } else {
    if (!llm) {
      replyBody = "Received your question, but no LLM credentials are configured for this repository.";
    } else {
      const prompt = [
        `File: ${payload.path}:${payload.line || 1}`,
        `Thread:\n${threadHistory.join("\n---\n")}`,
        `Diff:\n${filePatch}`,
        `File snippet:\n${snippet}`,
        blast.length > 0 ? `Graph blast radius:\n${JSON.stringify(blast)}` : "",
        `Question:\n${payload.body}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      replyBody = (
        await llm.complete(
          "You are `quality`, an expert AI code reviewer. Answer the developer's question concisely and accurately using the provided file snippet, diff, and cross-file graph context.",
          prompt
        )
      ).trim();
    }
  }

  if (replyBody) {
    defaultMetrics.inc("quality_threads_replied_total", "Total conversational PR thread replies", { intent });
    await gh.rest.pulls.createReplyForReviewComment({
      owner: payload.owner,
      repo: payload.repo,
      pull_number: payload.prNumber,
      comment_id: rootId,
      body: replyBody,
    });
  }

  return { intent, replyBody, memoryId, commitSha };
}
