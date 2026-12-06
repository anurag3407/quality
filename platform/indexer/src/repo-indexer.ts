// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import {
  acquireMirrorAndClone,
  buildSafeGitAuthArgs,
  decryptSecret,
  defaultMetrics,
  generateEmbeddingsBatch,
  IndexJobPayload,
} from "@quality/shared";
import {
  detectLanguage,
  isMinifiedOrGenerated,
  loadProjectPathResolver,
  parseSourceFile,
  ProjectPathResolver,
} from "./ast-parser";
import { GraphStore, IndexedChunkInput } from "./graph-store";
import { runAutoSCIP } from "./scip-executor";
import { loadOptionalSCIPIndex } from "./scip-runner";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".next", "__pycache__", "target"]);
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;

export interface IndexerDeps {
  store: GraphStore;
  mintToken?: (installationId: number) => Promise<string>;
  cloneUrlForRepo?: (fullName: string) => string;
  workRoot?: string;
  mirrorRoot?: string;
  masterKey?: string;
  autoScip?: boolean;
}

function resolveVCSCloneSpecForIndex(
  payload: IndexJobPayload,
  deps: IndexerDeps
): { cloneUrl: string; username: string; token?: string } {
  if (deps.cloneUrlForRepo) {
    return { cloneUrl: deps.cloneUrlForRepo(payload.fullName), username: "x-access-token" };
  }
  const provider = payload.vcsProvider || "github";
  const masterKey = deps.masterKey || process.env.QUALITY_MASTER_KEY || "";
  const enc = payload.settings?.vcs_auth?.encrypted_token;
  const customBase = payload.settings?.vcs_auth?.base_url?.replace(/\/+$/, "");

  if (provider === "gitlab") {
    const token = enc && masterKey ? decryptSecret(enc, masterKey, `tenant:${payload.tenantId}`) : process.env.GITLAB_DEFAULT_TOKEN;
    return {
      cloneUrl: `${customBase || "https://gitlab.com"}/${payload.fullName}.git`,
      username: "oauth2",
      token,
    };
  }
  if (provider === "bitbucket") {
    const token = enc && masterKey ? decryptSecret(enc, masterKey, `tenant:${payload.tenantId}`) : process.env.BITBUCKET_DEFAULT_TOKEN;
    return {
      cloneUrl: `${customBase || "https://bitbucket.org"}/${payload.fullName}.git`,
      username: "x-token-auth",
      token,
    };
  }
  return {
    cloneUrl: `https://github.com/${payload.fullName}.git`,
    username: "x-access-token",
  };
}

async function walkSourceFiles(dir: string, relBase = ""): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const sub = await walkSourceFiles(path.join(dir, entry.name), path.posix.join(relBase, entry.name));
      results.push(...sub);
    } else if (entry.isFile()) {
      const rel = path.posix.join(relBase, entry.name);
      if (detectLanguage(rel)) {
        results.push(rel);
      }
    }
  }
  return results;
}

async function indexSingleFile(
  store: GraphStore,
  repoId: string,
  orgId: string,
  repoDir: string,
  relPath: string,
  scipOverlay: Map<string, { nodes: import("./ast-parser").ExtractedNode[]; edges: import("./ast-parser").ExtractedEdge[] }> | null,
  resolver?: ProjectPathResolver
): Promise<{ indexed: boolean; reusedEmbeddings: number; generatedEmbeddings: number }> {
  const fullPath = path.join(repoDir, relPath);
  const stat = await fs.stat(fullPath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size > MAX_SOURCE_FILE_BYTES) {
    return { indexed: false, reusedEmbeddings: 0, generatedEmbeddings: 0 };
  }
  const source = await fs.readFile(fullPath, "utf8");
  if (isMinifiedOrGenerated(relPath, source)) {
    return { indexed: false, reusedEmbeddings: 0, generatedEmbeddings: 0 };
  }
  const parsed = await parseSourceFile(relPath, source, resolver);
  if (!parsed) {
    return { indexed: false, reusedEmbeddings: 0, generatedEmbeddings: 0 };
  }

  const scipFile = scipOverlay?.get(relPath);
  const nodes = scipFile && scipFile.nodes.length > 0 ? [...scipFile.nodes, ...parsed.nodes] : parsed.nodes;
  const edges = scipFile && scipFile.edges.length > 0 ? [...scipFile.edges, ...parsed.edges] : parsed.edges;

  const existingByHash = store.getExistingChunkEmbeddings
    ? await store.getExistingChunkEmbeddings(repoId, relPath)
    : new Map<string, number[]>();

  const toEmbedIdx: number[] = [];
  const toEmbedTexts: string[] = [];
  const chunks: IndexedChunkInput[] = new Array<IndexedChunkInput>(parsed.chunks.length);
  let reusedEmbeddings = 0;

  parsed.chunks.forEach((c, idx) => {
    const cached = c.contentSha256 ? existingByHash.get(c.contentSha256) : undefined;
    if (cached) {
      reusedEmbeddings++;
      chunks[idx] = { ...c, embedding: cached };
    } else {
      toEmbedIdx.push(idx);
      toEmbedTexts.push(`${relPath} ${c.symbolName}\n${c.content}`);
    }
  });

  if (toEmbedTexts.length > 0) {
    const embedded = await generateEmbeddingsBatch(toEmbedTexts);
    for (let i = 0; i < toEmbedIdx.length; i++) {
      const idx = toEmbedIdx[i];
      chunks[idx] = { ...parsed.chunks[idx], embedding: embedded[i] };
    }
  }

  await store.replaceFileIndex(repoId, relPath, nodes, edges, chunks, orgId);
  return { indexed: true, reusedEmbeddings, generatedEmbeddings: toEmbedTexts.length };
}

export async function indexRepository(
  payload: IndexJobPayload,
  deps: IndexerDeps
): Promise<{
  mode: "full" | "incremental";
  indexedFiles: number;
  deletedFiles: number;
  headSha: string;
  cacheHit: boolean;
  reusedEmbeddings: number;
  generatedEmbeddings: number;
}> {
  const root = deps.workRoot || path.join(os.tmpdir(), "quality-index-jobs");
  const jobDir = path.join(root, payload.jobId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  const repoDir = path.join(jobDir, "repo");
  await fs.mkdir(jobDir, { recursive: true });
  const orgId = payload.orgId || payload.tenantId;

  try {
    const spec = resolveVCSCloneSpecForIndex(payload, deps);
    const token =
      spec.token || ((payload.vcsProvider || "github") === "github" && deps.mintToken ? await deps.mintToken(payload.installationId) : undefined);

    const mirrorRoot = deps.mirrorRoot || process.env.GIT_MIRROR_ROOT;
    let cacheHit = false;
    if (mirrorRoot) {
      const acquired = await acquireMirrorAndClone({
        repoId: payload.repoId,
        cloneUrl: spec.cloneUrl,
        token,
        authUsername: spec.username,
        mirrorRoot,
        workDir: repoDir,
        defaultBranch: payload.defaultBranch,
        depth: payload.mode === "incremental" && payload.beforeSha ? 50 : 1,
      });
      cacheHit = acquired.cacheHit;
      const targetRef =
        payload.afterSha && payload.afterSha !== "HEAD" ? payload.afterSha : `origin/${payload.defaultBranch}`;
      await execFileAsync(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-C", repoDir, "checkout", "--detach", "--force", targetRef],
        { timeout: 30_000 }
      );
    } else {
      const authArgs = buildSafeGitAuthArgs(spec.cloneUrl, token, spec.username);
      const depthArgs = payload.mode === "incremental" && payload.beforeSha ? ["--depth=50"] : ["--depth=1"];
      await execFileAsync(
        "git",
        [...authArgs, "clone", ...depthArgs, "--branch", payload.defaultBranch, spec.cloneUrl, repoDir],
        { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
      );
    }

    const headShaOut = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-C", repoDir, "rev-parse", "HEAD"],
      { timeout: 15_000 }
    );
    const headSha = headShaOut.stdout.trim();
    const resolver = await loadProjectPathResolver(repoDir);
    const autoScip = await runAutoSCIP(repoDir, { enabled: deps.autoScip });
    const scipOverlay = autoScip.overlay || (await loadOptionalSCIPIndex(repoDir));

    let indexedFiles = 0;
    let deletedFiles = 0;
    let reusedEmbeddings = 0;
    let generatedEmbeddings = 0;

    if (payload.mode === "incremental" && payload.beforeSha && !/^0+$/.test(payload.beforeSha)) {
      let diffOut = "";
      try {
        const res = await execFileAsync(
          "git",
          ["-c", "core.hooksPath=/dev/null", "-C", repoDir, "diff", "--name-status", `${payload.beforeSha}..${headSha}`],
          { timeout: 30_000 }
        );
        diffOut = res.stdout;
      } catch {
        // Fallback to full index if shallow history doesn't contain beforeSha.
        diffOut = "";
      }

      if (diffOut.trim()) {
        for (const line of diffOut.trim().split("\n")) {
          const parts = line.split("\t");
          const status = parts[0] || "";
          if (status.startsWith("D")) {
            const p = parts[1];
            if (p) {
              await deps.store.deleteFileIndex(payload.repoId, p);
              deletedFiles++;
            }
          } else if (status.startsWith("R")) {
            const oldP = parts[1];
            const newP = parts[2];
            if (oldP) {
              await deps.store.deleteFileIndex(payload.repoId, oldP);
              deletedFiles++;
            }
            if (newP) {
              const res = await indexSingleFile(deps.store, payload.repoId, orgId, repoDir, newP, scipOverlay, resolver);
              if (res.indexed) indexedFiles++;
              reusedEmbeddings += res.reusedEmbeddings;
              generatedEmbeddings += res.generatedEmbeddings;
            }
          } else {
            const p = parts[1];
            if (p) {
              const res = await indexSingleFile(deps.store, payload.repoId, orgId, repoDir, p, scipOverlay, resolver);
              if (res.indexed) indexedFiles++;
              reusedEmbeddings += res.reusedEmbeddings;
              generatedEmbeddings += res.generatedEmbeddings;
            }
          }
        }
        await deps.store.updateLastIndexedSha(payload.repoId, headSha);
        defaultMetrics.inc("quality_index_jobs_total", "Completed repository index jobs", { mode: "incremental", cacheHit: String(cacheHit) });
        return { mode: "incremental", indexedFiles, deletedFiles, headSha, cacheHit, reusedEmbeddings, generatedEmbeddings };
      }
    }

    const files = await walkSourceFiles(repoDir);
    for (const file of files) {
      const res = await indexSingleFile(deps.store, payload.repoId, orgId, repoDir, file, scipOverlay, resolver);
      if (res.indexed) indexedFiles++;
      reusedEmbeddings += res.reusedEmbeddings;
      generatedEmbeddings += res.generatedEmbeddings;
    }
    await deps.store.updateLastIndexedSha(payload.repoId, headSha);
    defaultMetrics.inc("quality_index_jobs_total", "Completed repository index jobs", { mode: "full", cacheHit: String(cacheHit) });
    return { mode: "full", indexedFiles, deletedFiles, headSha, cacheHit, reusedEmbeddings, generatedEmbeddings };
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
