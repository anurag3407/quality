// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import { generateEmbedding, IndexJobPayload } from "@quality/shared";
import { detectLanguage, parseSourceFile } from "./ast-parser";
import { GraphStore, IndexedChunkInput } from "./graph-store";
import { loadOptionalSCIPIndex } from "./scip-runner";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".next", "__pycache__", "target"]);

export interface IndexerDeps {
  store: GraphStore;
  mintToken?: (installationId: number) => Promise<string>;
  cloneUrlForRepo?: (fullName: string) => string;
  workRoot?: string;
}

function buildGitAuthArgs(cloneUrl: string, token?: string): string[] {
  const baseArgs = ["-c", "core.hooksPath=/dev/null"];
  if (!token || !cloneUrl.startsWith("https://")) return baseArgs;
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const origin = new URL(cloneUrl).origin;
  return [...baseArgs, "-c", `http.${origin}/.extraheader=AUTHORIZATION: basic ${basic}`];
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
  scipOverlay: Map<string, { nodes: import("./ast-parser").ExtractedNode[]; edges: import("./ast-parser").ExtractedEdge[] }> | null
): Promise<boolean> {
  const fullPath = path.join(repoDir, relPath);
  const stat = await fs.stat(fullPath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size > 512 * 1024) return false;
  const source = await fs.readFile(fullPath, "utf8");
  const parsed = await parseSourceFile(relPath, source);
  if (!parsed) return false;

  const scipFile = scipOverlay?.get(relPath);
  const nodes = scipFile && scipFile.nodes.length > 0 ? [...scipFile.nodes, ...parsed.nodes] : parsed.nodes;
  const edges = scipFile && scipFile.edges.length > 0 ? [...scipFile.edges, ...parsed.edges] : parsed.edges;

  const chunks: IndexedChunkInput[] = await Promise.all(
    parsed.chunks.map(async (c) => ({
      ...c,
      embedding: await generateEmbedding(`${relPath} ${c.symbolName}\n${c.content}`),
    }))
  );
  await store.replaceFileIndex(repoId, relPath, nodes, edges, chunks, orgId);
  return true;
}

export async function indexRepository(
  payload: IndexJobPayload,
  deps: IndexerDeps
): Promise<{ mode: "full" | "incremental"; indexedFiles: number; deletedFiles: number; headSha: string }> {
  const root = deps.workRoot || path.join(os.tmpdir(), "quality-index-jobs");
  const jobDir = path.join(root, payload.jobId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  const repoDir = path.join(jobDir, "repo");
  await fs.mkdir(jobDir, { recursive: true });

  try {
    const token = deps.mintToken ? await deps.mintToken(payload.installationId) : undefined;
    const cloneUrl = deps.cloneUrlForRepo
      ? deps.cloneUrlForRepo(payload.fullName)
      : `https://github.com/${payload.fullName}.git`;
    const authArgs = buildGitAuthArgs(cloneUrl, token);

    const depthArgs = payload.mode === "incremental" && payload.beforeSha ? ["--depth=50"] : ["--depth=1"];
    await execFileAsync(
      "git",
      [...authArgs, "clone", ...depthArgs, "--branch", payload.defaultBranch, cloneUrl, repoDir],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
    );

    const headShaOut = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-C", repoDir, "rev-parse", "HEAD"],
      { timeout: 15_000 }
    );
    const headSha = headShaOut.stdout.trim();
    const scipOverlay = await loadOptionalSCIPIndex(repoDir);

    let indexedFiles = 0;
    let deletedFiles = 0;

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
            if (newP && (await indexSingleFile(deps.store, payload.repoId, payload.tenantId, repoDir, newP, scipOverlay))) {
              indexedFiles++;
            }
          } else {
            const p = parts[1];
            if (p && (await indexSingleFile(deps.store, payload.repoId, payload.tenantId, repoDir, p, scipOverlay))) {
              indexedFiles++;
            }
          }
        }
        await deps.store.updateLastIndexedSha(payload.repoId, headSha);
        return { mode: "incremental", indexedFiles, deletedFiles, headSha };
      }
    }

    const files = await walkSourceFiles(repoDir);
    for (const file of files) {
      if (await indexSingleFile(deps.store, payload.repoId, payload.tenantId, repoDir, file, scipOverlay)) {
        indexedFiles++;
      }
    }
    await deps.store.updateLastIndexedSha(payload.repoId, headSha);
    return { mode: "full", indexedFiles, deletedFiles, headSha };
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
