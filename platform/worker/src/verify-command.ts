// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import { VCSCommitFile } from "./vcs/types";

const execFileAsync = promisify(execFile);

export function isSafeRepoRelativePath(p: string): boolean {
  if (!p || path.isAbsolute(p)) return false;
  const norm = path.posix.normalize(p);
  return !norm.startsWith("..") && !norm.startsWith(".git/");
}

export async function defaultVerifyCommand(cmd: string, workDir: string): Promise<{ ok: boolean; output: string }> {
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

export async function verifyPatchedFilesIfConfigured(
  verifyCmd: string | undefined,
  files: VCSCommitFile[],
  runVerify: (cmd: string, workDir: string) => Promise<{ ok: boolean; output: string }> = defaultVerifyCommand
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
