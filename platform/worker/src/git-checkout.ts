// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";
import { acquireMirrorAndClone, buildSafeGitAuthArgs } from "@quality/shared";

const execFileAsync = promisify(execFile);

export interface EphemeralWorkspace {
  jobDir: string;
  repoDir: string;
  ocrHome: string;
  contextFilePath: string;
  resultPath: string;
  stderrPath: string;
  baseSha: string;
  headSha: string;
  mergeBase: string;
  changedFiles: string[];
  cleanup: () => Promise<void>;
}

export interface CheckoutOptions {
  jobId: string;
  repoId?: string;
  workRoot?: string;
  mirrorRoot?: string;
  cloneUrl: string;
  token?: string;
  authUsername?: string;
  prRef?: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  prNumber?: number;
}

async function runGit(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: {
      ...process.env,
      ...env,
      GIT_TERMINAL_PROMPT: "0",
    },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  });
  return stdout.trim();
}

export async function prepareEphemeralWorkspace(opts: CheckoutOptions): Promise<EphemeralWorkspace> {
  const root = opts.workRoot || "/tmp/quality-jobs";
  const safeJobId = opts.jobId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const jobDir = path.join(root, safeJobId);
  const repoDir = path.join(jobDir, "repo");
  const ocrHome = path.join(jobDir, "ocr_home");
  const contextFilePath = path.join(jobDir, "context.json");
  const resultPath = path.join(jobDir, "ocr-result.json");
  const stderrPath = path.join(jobDir, "ocr-stderr.log");

  await fs.mkdir(ocrHome, { recursive: true, mode: 0o700 });

  const cleanup = async (): Promise<void> => {
    await fs.rm(jobDir, { recursive: true, force: true });
  };

  try {
    const authArgs = buildSafeGitAuthArgs(opts.cloneUrl, opts.token, opts.authUsername || "x-access-token");
    const effectiveMirrorRoot = opts.mirrorRoot || process.env.GIT_MIRROR_ROOT;
    if (effectiveMirrorRoot && opts.repoId) {
      await acquireMirrorAndClone({
        repoId: opts.repoId,
        cloneUrl: opts.cloneUrl,
        token: opts.token,
        authUsername: opts.authUsername,
        mirrorRoot: effectiveMirrorRoot,
        workDir: repoDir,
        defaultBranch: opts.baseRef,
        prNumber: opts.prNumber,
        prRef: opts.prRef,
      });
    } else {
      // Partial blobless clone without checking out any files or hooks yet.
      await execFileAsync(
        "git",
        [...authArgs, "clone", "--filter=blob:none", "--no-checkout", opts.cloneUrl, repoDir],
        {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          maxBuffer: 16 * 1024 * 1024,
          timeout: 120_000,
        }
      );
    }

    const fetchTargets = [opts.baseSha, opts.headSha].filter(Boolean);
    if (fetchTargets.length > 0) {
      await execFileAsync(
        "git",
        [...authArgs, "-C", repoDir, "fetch", "--depth=50", "origin", ...fetchTargets],
        {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          maxBuffer: 16 * 1024 * 1024,
          timeout: 120_000,
        }
      ).catch(async () => {
        // Some servers disallow fetching raw SHAs; fall back to PR/MR ref + baseRef.
        const refs = [opts.baseRef];
        if (opts.prRef) {
          refs.push(opts.prRef);
        } else if (opts.prNumber) {
          refs.push(`refs/pull/${opts.prNumber}/head`);
        }
        await execFileAsync(
          "git",
          [...authArgs, "-C", repoDir, "fetch", "--depth=50", "origin", ...refs],
          {
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            maxBuffer: 16 * 1024 * 1024,
            timeout: 120_000,
          }
        );
      });
    }

    const headSha = await runGit(["rev-parse", "--verify", opts.headSha || "FETCH_HEAD"], repoDir);
    const baseSha = await runGit(["rev-parse", "--verify", opts.baseSha || `origin/${opts.baseRef}`], repoDir);

    await runGit(["checkout", "--detach", headSha], repoDir);

    let mergeBase = baseSha;
    try {
      mergeBase = await runGit(["merge-base", baseSha, headSha], repoDir);
    } catch {
      // Shallow clone may lack full common ancestor; deepen once if remote allows.
      try {
        await execFileAsync("git", [...authArgs, "-C", repoDir, "fetch", "--deepen=200", "origin"], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          timeout: 60_000,
        });
        mergeBase = await runGit(["merge-base", baseSha, headSha], repoDir);
      } catch {
        mergeBase = baseSha;
      }
    }

    const diffFilesOut = await runGit(["diff", "--name-only", `${mergeBase}..${headSha}`], repoDir);
    const changedFiles = diffFilesOut
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      jobDir,
      repoDir,
      ocrHome,
      contextFilePath,
      resultPath,
      stderrPath,
      baseSha,
      headSha,
      mergeBase,
      changedFiles,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function isGitAncestor(repoDir: string, ancestorSha: string, descendantSha: string): Promise<number> {
  try {
    await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-C", repoDir, "merge-base", "--is-ancestor", ancestorSha, descendantSha],
      { timeout: 15_000 }
    );
    return 0;
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    return typeof code === "number" ? code : 128;
  }
}
