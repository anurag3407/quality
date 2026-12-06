// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import path from "path";
import { defaultMetrics, SASTFinding } from "@quality/shared";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export type CommandRunner = (
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number
) => Promise<{ stdout: string; stderr: string }>;

export type SASTSandboxMode = "direct" | "nsjail" | "docker" | "docker_gvisor";

export interface SASTRunOptions {
  sandboxMode?: SASTSandboxMode;
  sandboxImage?: string;
  enabledLinters?: string[];
  execCommand?: CommandRunner;
}

const defaultExec: CommandRunner = async (cmd, args, cwd, timeoutMs) => {
  const res = await execFileAsync(cmd, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
};

export function buildNsjailArgs(repoDir: string, toolCmd: string, toolArgs: string[]): string[] {
  return [
    "--quiet",
    "--mode",
    "o",
    "--chroot",
    "/",
    "--disable_clone_newnet=false",
    "--rlimit_as",
    "1024",
    "--time_limit",
    "60",
    "--bindmount_ro",
    `${repoDir}:/workspace`,
    "--tmpfsmount",
    "/tmp",
    "--cwd",
    "/workspace",
    "--",
    toolCmd,
    ...toolArgs,
  ];
}

export function buildSandboxDockerArgs(
  repoDir: string,
  image: string,
  toolCmd: string,
  toolArgs: string[],
  gvisor = false
): string[] {
  return [
    "run",
    "--rm",
    ...(gvisor ? ["--runtime=runsc"] : []),
    "--network=none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--pids-limit=256",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=1g",
    "--cpus=1",
    "-v",
    `${repoDir}:/workspace:ro`,
    "-w",
    "/workspace",
    image,
    toolCmd,
    ...toolArgs,
  ];
}

export const SUPPORTED_LINTERS = [
  "semgrep",
  "gitleaks",
  "trivy",
  "ruff",
  "golangci-lint",
  "biome",
  "actionlint",
  "shellcheck",
] as const;

export async function probeAvailableLinters(
  runner: CommandRunner = defaultExec
): Promise<{ available: string[]; missing: string[] }> {
  const available: string[] = [];
  const missing: string[] = [];
  for (const linter of SUPPORTED_LINTERS) {
    try {
      await runner(linter, ["--version"], process.cwd(), 5000);
      available.push(linter);
      defaultMetrics.setGauge("quality_linter_available", "Whether deterministic SAST linter is installed", { linter }, 1);
    } catch {
      missing.push(linter);
      defaultMetrics.setGauge("quality_linter_available", "Whether deterministic SAST linter is installed", { linter }, 0);
    }
  }
  return { available, missing };
}

async function runToolCommand(
  repoDir: string,
  toolCmd: string,
  toolArgs: string[],
  timeoutMs: number,
  opts?: SASTRunOptions
): Promise<string> {
  const runner = opts?.execCommand || defaultExec;
  const sandboxMode = (opts?.sandboxMode || (process.env.SAST_SANDBOX_MODE as SASTSandboxMode | undefined) || "direct");
  const sandboxImage = opts?.sandboxImage || process.env.SANDBOX_LINTER_IMAGE;

  if (sandboxMode === "nsjail") {
    const { stdout } = await runner("nsjail", buildNsjailArgs(repoDir, toolCmd, toolArgs), repoDir, timeoutMs);
    return stdout;
  }
  if (sandboxImage || sandboxMode === "docker" || sandboxMode === "docker_gvisor") {
    const image = sandboxImage || "quality-linters:latest";
    const dockerArgs = buildSandboxDockerArgs(repoDir, image, toolCmd, toolArgs, sandboxMode === "docker_gvisor");
    const { stdout } = await runner("docker", dockerArgs, repoDir, timeoutMs);
    return stdout;
  }
  const { stdout } = await runner(toolCmd, toolArgs, repoDir, timeoutMs);
  return stdout;
}

function isEnabled(name: string, opts?: SASTRunOptions): boolean {
  if (!opts?.enabledLinters || opts.enabledLinters.length === 0) return true;
  return opts.enabledLinters.includes(name);
}

export async function runDeterministicSAST(
  repoDir: string,
  changedFiles: string[],
  opts?: SASTRunOptions
): Promise<SASTFinding[]> {
  if (changedFiles.length === 0) return [];
  const findings: SASTFinding[] = [];
  const changedSet = new Set(changedFiles);

  const byExt = {
    py: changedFiles.filter((f) => f.endsWith(".py")),
    go: changedFiles.filter((f) => f.endsWith(".go")),
    jsTs: changedFiles.filter((f) => /\.(m?ts|tsx|m?js|jsx)$/i.test(f)),
    sh: changedFiles.filter((f) => f.endsWith(".sh") || f.endsWith(".bash")),
    workflows: changedFiles.filter((f) => f.startsWith(".github/workflows/") && /\.ya?ml$/i.test(f)),
    depsOrIac: changedFiles.filter((f) =>
      /(package-lock\.json|go\.mod|requirements\.txt|Cargo\.lock|Dockerfile|\.tf$)/i.test(path.basename(f))
    ),
  };

  if (isEnabled("semgrep", opts)) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "semgrep",
        ["--config", "auto", "--json", "--quiet", ...changedFiles.slice(0, 50)],
        45_000,
        opts
      );
      findings.push(...parseSemgrepJSON(stdout));
    } catch {
      // Tool not installed or exited non-zero without usable JSON.
    }
  }

  if (isEnabled("gitleaks", opts)) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "gitleaks",
        ["detect", "--source", ".", "--no-git", "--report-format", "json", "--report-path", "-", "--exit-code", "0"],
        20_000,
        opts
      );
      findings.push(...parseGitleaksJSON(stdout, changedSet));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("trivy", opts) && byExt.depsOrIac.length > 0) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "trivy",
        ["fs", "--scanners", "vuln,misconfig", "--format", "json", "--quiet", "."],
        45_000,
        opts
      );
      findings.push(...parseTrivyJSON(stdout, changedSet));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("ruff", opts) && byExt.py.length > 0) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "ruff",
        ["check", "--output-format", "json", "--exit-zero", ...byExt.py.slice(0, 50)],
        20_000,
        opts
      );
      findings.push(...parseRuffJSON(stdout));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("golangci-lint", opts) && byExt.go.length > 0) {
    try {
      const dirs = Array.from(new Set(byExt.go.map((f) => "./" + path.posix.dirname(f))));
      const stdout = await runToolCommand(
        repoDir,
        "golangci-lint",
        ["run", "--out-format", "json", "--issues-exit-code=0", ...dirs.slice(0, 15)],
        45_000,
        opts
      );
      findings.push(...parseGolangciLintJSON(stdout, changedSet));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("biome", opts) && byExt.jsTs.length > 0) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "biome",
        ["lint", "--reporter=json", ...byExt.jsTs.slice(0, 50)],
        20_000,
        opts
      );
      findings.push(...parseBiomeJSON(stdout));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("actionlint", opts) && byExt.workflows.length > 0) {
    try {
      const stdout = await runToolCommand(
        repoDir,
        "actionlint",
        ["-format", "{{json .}}", ...byExt.workflows],
        15_000,
        opts
      );
      findings.push(...parseActionlintJSON(stdout));
    } catch {
      // Optional tool unavailable.
    }
  }

  if (isEnabled("shellcheck", opts) && byExt.sh.length > 0) {
    try {
      const stdout = await runToolCommand(repoDir, "shellcheck", ["-f", "json", ...byExt.sh], 15_000, opts);
      findings.push(...parseShellcheckJSON(stdout));
    } catch {
      // Optional tool unavailable.
    }
  }

  return findings;
}

export function parseSemgrepJSON(raw: string): SASTFinding[] {
  const parsed = JSON.parse(raw || "{}") as {
    results?: Array<{
      check_id?: string;
      path?: string;
      start?: { line?: number };
      end?: { line?: number };
      extra?: { severity?: string; message?: string };
    }>;
  };
  const out: SASTFinding[] = [];
  for (const r of parsed.results || []) {
    if (!r.path || !r.extra?.message) continue;
    out.push({
      tool: "semgrep",
      rule_id: r.check_id,
      severity: normalizeSeverity(r.extra.severity),
      path: r.path,
      start_line: r.start?.line,
      end_line: r.end?.line,
      message: r.extra.message,
    });
  }
  return out;
}

export function parseGitleaksJSON(raw: string, changedSet: Set<string>): SASTFinding[] {
  const leaks = JSON.parse(raw || "[]") as Array<{
    RuleID?: string;
    File?: string;
    StartLine?: number;
    EndLine?: number;
    Description?: string;
  }>;
  const out: SASTFinding[] = [];
  for (const l of leaks) {
    if (!l.File || !changedSet.has(l.File)) continue;
    out.push({
      tool: "gitleaks",
      rule_id: l.RuleID,
      severity: "critical",
      path: l.File,
      start_line: l.StartLine,
      end_line: l.EndLine,
      message: l.Description || "Potential secret detected",
    });
  }
  return out;
}

export function parseTrivyJSON(raw: string, changedSet: Set<string>): SASTFinding[] {
  const data = JSON.parse(raw || "{}") as {
    Results?: Array<{
      Target?: string;
      Vulnerabilities?: Array<{ VulnerabilityID?: string; Severity?: string; Title?: string; PkgName?: string }>;
      Misconfigurations?: Array<{ ID?: string; Severity?: string; Title?: string; CauseMetadata?: { StartLine?: number; EndLine?: number } }>;
    }>;
  };
  const out: SASTFinding[] = [];
  for (const r of data.Results || []) {
    if (!r.Target || !changedSet.has(r.Target)) continue;
    for (const v of r.Vulnerabilities || []) {
      out.push({
        tool: "trivy",
        rule_id: v.VulnerabilityID,
        severity: normalizeSeverity(v.Severity),
        path: r.Target,
        message: `${v.PkgName || "package"}: ${v.Title || v.VulnerabilityID || "vulnerability"}`,
      });
    }
    for (const m of r.Misconfigurations || []) {
      out.push({
        tool: "trivy",
        rule_id: m.ID,
        severity: normalizeSeverity(m.Severity),
        path: r.Target,
        start_line: m.CauseMetadata?.StartLine,
        end_line: m.CauseMetadata?.EndLine,
        message: m.Title || m.ID || "misconfiguration",
      });
    }
  }
  return out;
}

export function parseRuffJSON(raw: string): SASTFinding[] {
  const items = JSON.parse(raw || "[]") as Array<{
    code?: string;
    filename?: string;
    message?: string;
    location?: { row?: number };
    end_location?: { row?: number };
  }>;
  return items
    .filter((i) => i.filename && i.message)
    .map((i) => ({
      tool: "ruff",
      rule_id: i.code,
      severity: "medium",
      path: i.filename!,
      start_line: i.location?.row,
      end_line: i.end_location?.row,
      message: i.message!,
    }));
}

export function parseGolangciLintJSON(raw: string, changedSet: Set<string>): SASTFinding[] {
  const data = JSON.parse(raw || "{}") as {
    Issues?: Array<{
      FromLinter?: string;
      Text?: string;
      Severity?: string;
      Pos?: { Filename?: string; Line?: number };
    }>;
  };
  return (data.Issues || [])
    .filter((i) => i.Pos?.Filename && changedSet.has(i.Pos.Filename) && i.Text)
    .map((i) => ({
      tool: "golangci-lint",
      rule_id: i.FromLinter,
      severity: normalizeSeverity(i.Severity || "medium"),
      path: i.Pos!.Filename!,
      start_line: i.Pos!.Line,
      message: i.Text!,
    }));
}

export function parseBiomeJSON(raw: string): SASTFinding[] {
  const data = JSON.parse(raw || "{}") as {
    diagnostics?: Array<{
      category?: string;
      severity?: string;
      description?: string;
      location?: { path?: { file?: string } };
    }>;
  };
  return (data.diagnostics || [])
    .filter((d) => d.location?.path?.file && d.description)
    .map((d) => ({
      tool: "biome",
      rule_id: d.category,
      severity: normalizeSeverity(d.severity),
      path: d.location!.path!.file!,
      message: d.description!,
    }));
}

export function parseActionlintJSON(raw: string): SASTFinding[] {
  const items = JSON.parse(raw || "[]") as Array<{
    filepath?: string;
    line?: number;
    kind?: string;
    message?: string;
  }>;
  return items
    .filter((i) => i.filepath && i.message)
    .map((i) => ({
      tool: "actionlint",
      rule_id: i.kind,
      severity: "medium",
      path: i.filepath!,
      start_line: i.line,
      message: i.message!,
    }));
}

export function parseShellcheckJSON(raw: string): SASTFinding[] {
  const items = JSON.parse(raw || "[]") as Array<{
    file?: string;
    line?: number;
    endLine?: number;
    level?: string;
    code?: number;
    message?: string;
  }>;
  return items
    .filter((i) => i.file && i.message)
    .map((i) => ({
      tool: "shellcheck",
      rule_id: i.code ? `SC${i.code}` : undefined,
      severity: normalizeSeverity(i.level),
      path: i.file!,
      start_line: i.line,
      end_line: i.endLine,
      message: i.message!,
    }));
}

function normalizeSeverity(raw?: string): string {
  const s = (raw || "").toLowerCase();
  if (s === "critical") return "critical";
  if (s === "error" || s === "high") return "high";
  if (s === "warning" || s === "medium") return "medium";
  if (s === "info" || s === "note" || s === "style" || s === "low") return "low";
  return s || "medium";
}
