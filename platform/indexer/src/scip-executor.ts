// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";
import { defaultMetrics } from "@quality/shared";
import { ExtractedEdge, ExtractedNode } from "./ast-parser";
import { parseSCIPBinaryBuffer } from "./scip-runner";

const execFileAsync = promisify(execFile);

export type SCIPExecFn = (
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
) => Promise<{ stdout: string; stderr: string }>;

export interface AutoSCIPResult {
  overlay: Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }> | null;
  toolsExecuted: string[];
  errors: string[];
}

const defaultExec: SCIPExecFn = async (cmd, args, cwd, env, timeoutMs) => {
  const res = await execFileAsync(cmd, args, { cwd, env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
};

function scrubbedEnv(repoDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: repoDir,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_ignore_scripts: "true",
    GOPROXY: "off",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

async function exists(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then(() => true)
    .catch(() => false);
}

/**
 * Automatically runs Tier-1 offline SCIP indexers (`scip-typescript`, `scip-go`, `scip-python`)
 * with network/lifecycle scripts disabled when those binaries are available on the indexer image.
 * Never throws; logs failures and lets indexing fall back to AST + tsconfig/workspace resolution.
 */
export async function runAutoSCIP(
  repoDir: string,
  opts?: { execCommand?: SCIPExecFn; timeoutMs?: number; enabled?: boolean }
): Promise<AutoSCIPResult> {
  if (opts?.enabled === false || process.env.AUTO_SCIP_ENABLED === "false") {
    return { overlay: null, toolsExecuted: [], errors: [] };
  }

  const runner = opts?.execCommand || defaultExec;
  const timeoutMs = opts?.timeoutMs || 120_000;
  const env = scrubbedEnv(repoDir);
  const toolsExecuted: string[] = [];
  const errors: string[] = [];
  const merged = new Map<string, { nodes: ExtractedNode[]; edges: ExtractedEdge[] }>();

  const runTool = async (name: string, cmd: string, args: string[], outFile: string) => {
    try {
      await runner(cmd, args, repoDir, env, timeoutMs);
      toolsExecuted.push(name);
      defaultMetrics.inc("quality_scip_runs_total", "Auto-SCIP runs", { tool: name, status: "ok" });
      const buf = await fs.readFile(outFile).catch(() => null);
      if (buf && buf.length > 0) {
        const parsed = parseSCIPBinaryBuffer(buf);
        for (const [file, data] of parsed.entries()) {
          const cur = merged.get(file) || { nodes: [], edges: [] };
          cur.nodes.push(...data.nodes);
          cur.edges.push(...data.edges);
          merged.set(file, cur);
        }
      }
      await fs.rm(outFile, { force: true }).catch(() => undefined);
    } catch (err: unknown) {
      const code = (err as { code?: string | number }).code;
      if (code !== "ENOENT") {
        defaultMetrics.inc("quality_scip_runs_total", "Auto-SCIP runs", { tool: name, status: "error" });
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  if ((await exists(path.join(repoDir, "tsconfig.json"))) || (await exists(path.join(repoDir, "package.json")))) {
    const out = path.join(repoDir, ".quality-ts.scip");
    await runTool(
      "scip-typescript",
      "scip-typescript",
      ["index", "--no-progress-bar", "--infer-tsconfig", "--output", out],
      out
    );
  }
  if (await exists(path.join(repoDir, "go.mod"))) {
    const out = path.join(repoDir, ".quality-go.scip");
    await runTool("scip-go", "scip-go", ["--no-animation", "--output", out], out);
  }
  if ((await exists(path.join(repoDir, "pyproject.toml"))) || (await exists(path.join(repoDir, "requirements.txt")))) {
    const out = path.join(repoDir, ".quality-py.scip");
    await runTool("scip-python", "scip-python", ["index", ".", "--output", out], out);
  }

  return {
    overlay: merged.size > 0 ? merged : null,
    toolsExecuted,
    errors,
  };
}
