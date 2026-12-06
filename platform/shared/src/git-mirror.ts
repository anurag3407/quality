// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface MirrorAcquireOptions {
  repoId: string;
  cloneUrl: string;
  token?: string;
  authUsername?: string;
  mirrorRoot?: string;
  workDir: string;
  defaultBranch?: string;
  fetchRefs?: string[];
  prNumber?: number;
  prRef?: string;
  depth?: number;
}

export interface MirrorAcquireResult {
  mirrorDir: string;
  cacheHit: boolean;
}

export function buildSafeGitAuthArgs(cloneUrl: string, token?: string, username = "x-access-token"): string[] {
  const baseArgs = ["-c", "core.hooksPath=/dev/null"];
  if (!token || !cloneUrl.startsWith("https://")) {
    return baseArgs;
  }
  const basic = Buffer.from(`${username}:${token}`, "utf8").toString("base64");
  const origin = new URL(cloneUrl).origin;
  return [...baseArgs, "-c", `http.${origin}/.extraheader=AUTHORIZATION: basic ${basic}`];
}

async function withMirrorLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      await fs.mkdir(lockPath);
      break;
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code !== "EEXIST") throw err;
      const stat = await fs.stat(lockPath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 10 * 60_000) {
        await fs.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for git mirror lock: ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Maintains a persistent bare git mirror per repository and creates an isolated
 * `--shared --no-checkout` working clone so frequent indexing/review jobs reuse
 * objects locally instead of re-cloning over the network.
 */
export async function acquireMirrorAndClone(opts: MirrorAcquireOptions): Promise<MirrorAcquireResult> {
  const mirrorRoot = opts.mirrorRoot || process.env.GIT_MIRROR_ROOT || path.join(os.tmpdir(), "quality-mirrors");
  await fs.mkdir(mirrorRoot, { recursive: true });
  const key = crypto.createHash("sha256").update(opts.repoId).digest("hex").slice(0, 24);
  const mirrorDir = path.join(mirrorRoot, `${key}.git`);
  const lockDir = path.join(mirrorRoot, `${key}.lock`);
  const authArgs = buildSafeGitAuthArgs(opts.cloneUrl, opts.token, opts.authUsername || "x-access-token");

  const cacheHit = await withMirrorLock(lockDir, async () => {
    const headExists = await fs
      .stat(path.join(mirrorDir, "HEAD"))
      .then((s) => s.isFile())
      .catch(() => false);

    if (headExists) {
      await execFileAsync(
        "git",
        [
          ...authArgs,
          "-C",
          mirrorDir,
          "fetch",
          "--prune",
          "origin",
          "+refs/heads/*:refs/heads/*",
        ],
        { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
      );
      if (opts.prRef) {
        await execFileAsync(
          "git",
          [...authArgs, "-C", mirrorDir, "fetch", "origin", `+${opts.prRef}:${opts.prRef}`],
          { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 }
        ).catch(() => undefined);
      }
      const now = new Date();
      await fs.utimes(mirrorDir, now, now).catch(() => undefined);
      return true;
    }

    await fs.rm(mirrorDir, { recursive: true, force: true }).catch(() => undefined);
    await execFileAsync(
      "git",
      [...authArgs, "clone", "--bare", ...(opts.depth ? [`--depth=${opts.depth}`] : []), opts.cloneUrl, mirrorDir],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 }
    );
    if (opts.prRef) {
      await execFileAsync(
        "git",
        [...authArgs, "-C", mirrorDir, "fetch", "origin", `+${opts.prRef}:${opts.prRef}`],
        { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 }
      ).catch(() => undefined);
    }
    return false;
  });

  await execFileAsync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "clone", "--shared", "--no-checkout", mirrorDir, opts.workDir],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }
  );

  // Set remote origin URL to the real remote in case the caller needs fallback fetches for PR SHAs.
  await execFileAsync("git", ["-C", opts.workDir, "remote", "set-url", "origin", opts.cloneUrl], {
    timeout: 10_000,
  }).catch(() => undefined);

  return { mirrorDir, cacheHit };
}

export async function pruneStaleMirrors(mirrorRoot: string, maxMirrors = 100): Promise<number> {
  const entries = await fs.readdir(mirrorRoot, { withFileTypes: true }).catch(() => []);
  const mirrors: Array<{ fullPath: string; mtimeMs: number }> = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.endsWith(".git")) continue;
    const fullPath = path.join(mirrorRoot, e.name);
    const st = await fs.stat(fullPath).catch(() => null);
    if (st) mirrors.push({ fullPath, mtimeMs: st.mtimeMs });
  }
  if (mirrors.length <= maxMirrors) return 0;
  mirrors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const toDelete = mirrors.slice(0, mirrors.length - maxMirrors);
  for (const m of toDelete) {
    await fs.rm(m.fullPath, { recursive: true, force: true }).catch(() => undefined);
  }
  return toDelete.length;
}
