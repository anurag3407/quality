// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { Octokit } from "@octokit/rest";
import { BYOKCredentials, decryptSecret, ThreadReplyJobPayload } from "@quality/shared";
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
    pulls: Pick<Octokit["rest"]["pulls"], "listReviewComments" | "listFiles" | "createReplyForReviewComment">;
    repos: Pick<Octokit["rest"]["repos"], "getContent">;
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

async function fetchFileSnippet(
  gh: ThreadGitHubClient,
  owner: string,
  repo: string,
  filePath: string,
  ref: string | undefined,
  line: number | undefined
): Promise<string> {
  if (!filePath) return "";
  try {
    const res = await gh.rest.repos.getContent({
      owner,
      repo,
      path: filePath,
      ...(ref ? { ref } : {}),
    });
    const data = res.data as { content?: string; encoding?: string };
    if (!data.content) return "";
    const decoded = Buffer.from(data.content, (data.encoding as BufferEncoding) || "base64").toString("utf8");
    const lines = decoded.split(/\r?\n/);
    const center = line || 1;
    const start = Math.max(0, center - 25);
    const end = Math.min(lines.length, center + 25);
    return lines
      .slice(start, end)
      .map((l, idx) => `${start + idx + 1}: ${l}`)
      .join("\n");
  } catch {
    return "";
  }
}

export async function processThreadReplyJob(
  payload: ThreadReplyJobPayload,
  deps: ThreadWorkerDeps
): Promise<{ intent: string; replyBody: string; memoryId?: string }> {
  if (/\[bot\]$/i.test(payload.authorLogin)) {
    return { intent: "ignored_bot", replyBody: "" };
  }

  const token = deps.mintToken
    ? await deps.mintToken(payload.installationId)
    : await mintInstallationToken({ appId: deps.appId, privateKey: deps.privateKey }, payload.installationId);

  const gh: ThreadGitHubClient = deps.createGitHubClient
    ? deps.createGitHubClient(token)
    : new Octokit({ auth: token });

  const [commentsRes, filesRes, snippet, blast] = await Promise.all([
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
    fetchFileSnippet(gh, payload.owner, payload.repo, payload.path, payload.headSha, payload.line),
    fetchBlastRadius(deps.indexerUrl, deps.indexerToken, payload.repoId, payload.path ? [payload.path] : []),
  ]);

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
    await gh.rest.pulls.createReplyForReviewComment({
      owner: payload.owner,
      repo: payload.repo,
      pull_number: payload.prNumber,
      comment_id: rootId,
      body: replyBody,
    });
  }

  return { intent, replyBody, memoryId };
}
