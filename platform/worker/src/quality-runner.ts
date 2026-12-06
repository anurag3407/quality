// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { BYOKCredentials, RepositorySettings } from "@quality/shared";
import { promisify } from "util";
import { CredentialProxyHandle, startEphemeralLLMProxy } from "./sandbox/llm-proxy";

const execFileAsync = promisify(execFile);

export interface QualityRunOptions {
  binaryPath: string;
  repoDir: string;
  ocrHome: string;
  fromRef: string;
  toRef: string;
  contextFilePath: string;
  resultPath: string;
  stderrPath: string;
  settings: RepositorySettings;
  llm: BYOKCredentials;
  graphUrl?: string;
  graphToken?: string;
  repoId?: string;
  ruleFilePath?: string;
  backgroundFilePath?: string;
  processTimeoutMs?: number;
  useCredentialProxy?: boolean;
}

export interface QualityRunResult {
  exitCode: number;
  stderr: string;
  rawJson?: {
    status?: string;
    summary?: {
      total_tokens?: number;
      comments?: number;
    };
    walkthrough?: {
      summary?: string;
      diagram?: string;
      files?: Array<{ path: string; change_type: string; summary: string }>;
    };
    comments?: unknown[];
    manifest?: {
      terminal_state?: string;
      input?: {
        resolved_base?: string;
        resolved_head?: string;
      };
    };
  };
}

export async function runQualityBinary(opts: QualityRunOptions): Promise<QualityRunResult> {
  const args = [
    "review",
    "--repo",
    opts.repoDir,
    "--from",
    opts.fromRef,
    "--to",
    opts.toRef,
    "--format",
    "json",
    "--audience",
    "agent",
    "--output",
    opts.resultPath,
    "--context-file",
    opts.contextFilePath,
    "--walkthrough",
  ];

  if (opts.settings.effort) {
    args.push("--effort", opts.settings.effort);
  }
  if (opts.settings.max_tokens_budget && opts.settings.max_tokens_budget > 0) {
    args.push("--max-tokens-budget", String(opts.settings.max_tokens_budget));
  }
  if (opts.settings.timeout_minutes && opts.settings.timeout_minutes > 0) {
    args.push("--timeout", String(opts.settings.timeout_minutes));
  }
  if (opts.ruleFilePath) {
    args.push("--rule", opts.ruleFilePath);
  }
  if (opts.backgroundFilePath) {
    args.push("--background-file", opts.backgroundFilePath);
  }

  const useProxy = opts.useCredentialProxy !== false && process.env.WORKER_LLM_PROXY !== "0";
  const proxy: CredentialProxyHandle | null = useProxy
    ? await startEphemeralLLMProxy(opts.llm).catch(() => null)
    : null;

  try {
    const effectiveLlmUrl = proxy ? proxy.proxyBaseUrl : opts.llm.url;
    const effectiveLlmToken = proxy ? proxy.ephemeralToken : opts.llm.apiKey;

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: path.dirname(opts.ocrHome),
      LC_ALL: "C",
      OCR_HOME: opts.ocrHome,
      OCR_NO_UPDATE: "1",
      OCR_ENABLE_TELEMETRY: "0",
      OCR_LLM_TOKEN: effectiveLlmToken,
      ...(effectiveLlmUrl ? { OCR_LLM_URL: effectiveLlmUrl } : {}),
      ...(opts.llm.model ? { OCR_LLM_MODEL: opts.llm.model } : {}),
      ...(opts.llm.protocol ? { OCR_LLM_PROTOCOL: opts.llm.protocol } : {}),
      ...(opts.llm.authHeader ? { OCR_LLM_AUTH_HEADER: opts.llm.authHeader } : {}),
      ...(opts.graphUrl ? { QUALITY_GRAPH_URL: opts.graphUrl } : {}),
      ...(opts.graphToken ? { QUALITY_GRAPH_TOKEN: opts.graphToken } : {}),
      ...(opts.repoId ? { QUALITY_REPO_ID: opts.repoId } : {}),
    };

    let exitCode = 0;
    let stderr = "";
    try {
      const res = await execFileAsync(opts.binaryPath, args, {
        cwd: opts.repoDir,
        env,
        timeout: opts.processTimeoutMs || 15 * 60_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      stderr = res.stderr || "";
    } catch (err: unknown) {
      const execErr = err as { code?: number; stderr?: string; message?: string };
      exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      stderr = execErr.stderr || execErr.message || String(err);
    }

    await fs.writeFile(opts.stderrPath, stderr, { mode: 0o600 }).catch(() => undefined);

    let rawJson: QualityRunResult["rawJson"];
    try {
      const raw = await fs.readFile(opts.resultPath, "utf8");
      rawJson = JSON.parse(raw);
    } catch {
      rawJson = undefined;
    }

    return { exitCode, stderr, rawJson };
  } finally {
    if (proxy) {
      await proxy.close().catch(() => undefined);
    }
  }
}
