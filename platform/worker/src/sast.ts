// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import { SASTFinding } from "@quality/shared";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export async function runDeterministicSAST(repoDir: string, changedFiles: string[]): Promise<SASTFinding[]> {
  if (changedFiles.length === 0) return [];
  const findings: SASTFinding[] = [];

  try {
    const { stdout } = await execFileAsync(
      "semgrep",
      ["--config", "auto", "--json", "--quiet", ...changedFiles.slice(0, 50)],
      { cwd: repoDir, timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout) as {
      results?: Array<{
        check_id?: string;
        path?: string;
        start?: { line?: number };
        end?: { line?: number };
        extra?: { severity?: string; message?: string };
      }>;
    };
    for (const r of parsed.results || []) {
      if (!r.path || !r.extra?.message) continue;
      findings.push({
        tool: "semgrep",
        rule_id: r.check_id,
        severity: normalizeSeverity(r.extra.severity),
        path: r.path,
        start_line: r.start?.line,
        end_line: r.end?.line,
        message: r.extra.message,
      });
    }
  } catch {
    // Semgrep not installed or timed out; continue gracefully.
  }

  try {
    const { stdout } = await execFileAsync(
      "gitleaks",
      ["detect", "--source", repoDir, "--no-git", "--report-format", "json", "--report-path", "-", "--exit-code", "0"],
      { cwd: repoDir, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }
    );
    const leaks = JSON.parse(stdout || "[]") as Array<{
      RuleID?: string;
      File?: string;
      StartLine?: number;
      EndLine?: number;
      Description?: string;
    }>;
    const changedSet = new Set(changedFiles);
    for (const l of leaks) {
      if (!l.File || !changedSet.has(l.File)) continue;
      findings.push({
        tool: "gitleaks",
        rule_id: l.RuleID,
        severity: "critical",
        path: l.File,
        start_line: l.StartLine,
        end_line: l.EndLine,
        message: l.Description || "Potential secret detected",
      });
    }
  } catch {
    // Gitleaks not installed; continue gracefully.
  }

  return findings;
}

function normalizeSeverity(raw?: string): string {
  const s = (raw || "").toLowerCase();
  if (s === "error") return "high";
  if (s === "warning") return "medium";
  if (s === "info") return "low";
  return s || "medium";
}
