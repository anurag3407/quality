// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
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
import { createVCSAdapter } from "./vcs/factory";
import { VCSCommitFile } from "./vcs/types";

const execFileAsync = promisify(execFile);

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
  appSlug?: string;
  indexerUrl?: string;
  indexerToken?: string;
  defaultLLM?: BYOKCredentials;
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => ThreadGitHubClient;
  createLLMClient?: (creds: BYOKCredentials) => SimpleLLMClient;
  fetchImpl?: typeof fetch;
  runVerifyCommand?: (cmd: string, workDir: string) => Promise<{ ok: boolean; output: string }>;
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

async function defaultVerifyCommand(cmd: string, workDir: string): Promise<{ ok: boolean; output: string }> {
  // Split basic command arguments safely without spawning an unconstrained shell when possible,
  // or run under /bin/sh with scrubbed env (`env -i`) and strict timeout.
  try {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-lc", cmd], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: workDir,
        LC_ALL: "C",
      },
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, output: `${stdout}\n${stderr}`.trim().slice(0, 1200) };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${e.stdout || ""}\n${e.stderr || e.message || ""}`.trim().slice(0, 1200) };
  }
}

async function verifyPatchedFilesIfConfigured(
  verifyCmd: string | undefined,
  files: VCSCommitFile[],
  runVerify: (cmd: string, workDir: string) => Promise<{ ok: boolean; output: string }>
): Promise<{ ok: boolean; output: string }> {
  if (!verifyCmd || !verifyCmd.trim()) return { ok: true, output: "" };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "quality-verify-"));
  try {
    for (const f of files) {
      if (!isSafeRepoRelativePath(f.path)) continue;
      const dst = path.join(tmpDir, f.path);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      if (!f.delete) {
        await fs.writeFile(dst, f.content, "utf8");
      }
    }
    return await runVerify(verifyCmd.trim(), tmpDir);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function processThreadReplyJob(
  payload: ThreadReplyJobPayload,
  deps: ThreadWorkerDeps
): Promise<{ intent: string; replyBody: string; memoryId?: string; commitSha?: string }> {
  if (/\[bot\]$/i.test(payload.authorLogin)) {
    return { intent: "ignored_bot", replyBody: "" };
  }

  const provider = payload.vcsProvider || "github";
  const isGitHub = provider === "github";

  let gh: ThreadGitHubClient | undefined;
  const nonGhAdapter = !isGitHub
    ? createVCSAdapter({
        vcsProvider: provider,
        tenantId: payload.tenantId,
        installationId: payload.installationId,
        settings: payload.settings,
        masterKey: deps.masterKey,
        appId: deps.appId,
        privateKey: deps.privateKey,
        appSlug: deps.appSlug || "quality",
        fetchImpl: deps.fetchImpl,
      })
    : undefined;

  let commentsList: Array<{ id: number | string; inReplyToId?: number; discussionId?: string; authorLogin: string; body: string }> = [];
  let prFiles: Array<{ path: string; patch: string }> = [];
  let fileContent = "";
  let fileSha: string | undefined;

  if (isGitHub) {
    const token = deps.mintToken
      ? await deps.mintToken(payload.installationId)
      : await mintInstallationToken({ appId: deps.appId, privateKey: deps.privateKey }, payload.installationId);

    gh = deps.createGitHubClient
      ? deps.createGitHubClient(token)
      : new Octokit({ auth: token });

    const [commentsRes, filesRes, fileObj] = await Promise.all([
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
    ]);
    commentsList = (commentsRes.data || []).map((c) => ({
      id: c.id,
      inReplyToId: c.in_reply_to_id,
      authorLogin: c.user?.login || "unknown",
      body: c.body || "",
    }));
    prFiles = (filesRes.data || []).map((f) => ({ path: f.filename, patch: f.patch || "" }));
    fileContent = fileObj.content;
    fileSha = fileObj.sha;
  } else if (nonGhAdapter) {
    const [commentsData, filesData, content] = await Promise.all([
      nonGhAdapter.listDiscussionComments(payload.fullName, payload.prNumber),
      nonGhAdapter.listPullRequestFiles(payload.fullName, payload.prNumber),
      payload.path ? nonGhAdapter.getFileContent(payload.fullName, payload.path, payload.headSha) : Promise.resolve(""),
    ]);
    commentsList = commentsData.map((c) => ({
      id: c.id,
      discussionId: c.discussionId,
      authorLogin: c.authorLogin,
      body: c.body,
    }));
    prFiles = filesData;
    fileContent = content;
  }

  const blast = await fetchBlastRadius(deps.indexerUrl, deps.indexerToken, payload.repoId, payload.path ? [payload.path] : []);
  const snippet = formatSnippet(fileContent, payload.line);
  const rootId = payload.threadRootId || payload.inReplyToId || payload.commentId;
  const threadComments = commentsList.filter(
    (c) =>
      c.id === rootId ||
      c.inReplyToId === rootId ||
      (payload.discussionId && c.discussionId === payload.discussionId)
  );
  const threadHistory = threadComments.map((c) => `@${c.authorLogin || "unknown"}: ${c.body || ""}`);
  const filePatch = prFiles.find((f) => f.path === payload.path)?.patch || payload.diffHunk || "";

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
      if (!headRef && gh) {
        const prData = await gh.rest.pulls.get({
          owner: payload.owner,
          repo: payload.repo,
          pull_number: payload.prNumber,
        });
        headRef = prData.data.head.ref;
      }
      if (!headRef) {
        replyBody = "Could not determine target branch for automated commit.";
      } else {
        const prompt = [
          `Target file: ${payload.path}`,
          `Thread:\n${threadHistory.join("\n---\n")}`,
          `Current file content:\n${fileContent}`,
          `Developer request:\n${payload.body}`,
        ].join("\n\n");
        const raw = await llm.complete(
          'Generate complete updated file(s) fixing the issue in this review thread across all impacted files if needed. Respond with strict JSON: {"commit_message": string, "files": [{"path": string, "content": string}]}. Preserve existing style and unrelated code.',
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
          const verify = await verifyPatchedFilesIfConfigured(
            payload.settings.verify_command,
            filesToCommit,
            deps.runVerifyCommand || defaultVerifyCommand
          );
          if (!verify.ok) {
            replyBody = `Aborted \`@quality commit fix\` because verification failed:\n\`\`\`\n${verify.output}\n\`\`\``;
          } else if (nonGhAdapter) {
            const committed = await nonGhAdapter.commitFiles({
              fullName: payload.fullName,
              branch: headRef,
              message: parsed.commit_message || `fix: address review feedback`,
              files: filesToCommit,
            });
            commitSha = committed.commitSha;
            const committedPaths = filesToCommit.map((f) => `\`${f.path}\``);
            replyBody = `Committed fix to branch \`${headRef}\`${commitSha ? ` (${commitSha.slice(0, 7)})` : ""} updating ${committedPaths.join(", ")}.`;
          } else if (gh) {
            const committedPaths: string[] = [];
            for (const f of filesToCommit) {
              const existing =
                f.path === payload.path
                  ? { content: fileContent, sha: fileSha }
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
    if (nonGhAdapter) {
      await nonGhAdapter.replyToThread({
        fullName: payload.fullName,
        prNumber: payload.prNumber,
        commentId: typeof rootId === "number" ? rootId : payload.commentId,
        discussionId: payload.discussionId,
        body: replyBody,
      });
    } else if (gh) {
      await gh.rest.pulls.createReplyForReviewComment({
        owner: payload.owner,
        repo: payload.repo,
        pull_number: payload.prNumber,
        comment_id: rootId,
        body: replyBody,
      });
    }
  }

  return { intent, replyBody, memoryId, commitSha };
}
