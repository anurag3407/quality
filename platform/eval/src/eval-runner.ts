// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { execFile } from "child_process";
import fs from "fs/promises";
import http from "http";
import os from "os";
import path from "path";
import { promisify } from "util";
import { ContextFilePayload } from "@quality/shared";

const execFileAsync = promisify(execFile);

export interface EvalScenario {
  id: string;
  kind: "bug" | "cross_file_bug" | "clean_refactor" | "suppressed_by_memory";
  description: string;
  baseFiles: Record<string, string>;
  prFiles: Record<string, string>;
  contextPayload?: Partial<ContextFilePayload>;
  expectedBugs: Array<{
    path: string;
    minLine: number;
    maxLine: number;
    keywordRe: string;
  }>;
  maxAllowedFindings?: number;
}

export interface EvalScorecard {
  totalScenarios: number;
  totalExpectedBugs: number;
  caughtBugs: number;
  recall: number;
  falsePositives: number;
  cleanScenarioCount: number;
  falsePositiveRate: number;
  lineAnchoringRate: number;
  blastRadiusLift: number;
  details: Array<{
    id: string;
    kind: string;
    commentsEmitted: number;
    matchedExpected: number;
    expectedTotal: number;
    falsePositives: number;
    anchoredCount: number;
  }>;
}

export const GOLDEN_SCENARIOS: EvalScenario[] = [
  {
    id: "sec-sqli-ts",
    kind: "bug",
    description: "Detects interpolated SQL query injection in user lookup",
    baseFiles: {
      "src/users.ts": "export async function findUser(db: any, id: string) {\n  return db.query('SELECT * FROM users WHERE id = $1', [id]);\n}\n",
    },
    prFiles: {
      "src/users.ts": "export async function findUser(db: any, id: string) {\n  return db.query(`SELECT * FROM users WHERE id = '${id}'`);\n}\n",
    },
    expectedBugs: [{ path: "src/users.ts", minLine: 1, maxLine: 3, keywordRe: "sql|injection|parameterized" }],
  },
  {
    id: "sec-jwt-none-go",
    kind: "bug",
    description: "Detects JWT algorithm=none bypass when signature check is skipped",
    baseFiles: {
      "auth/jwt.go": "package auth\nfunc Verify(tok string, alg string) bool {\n\treturn verifyHMAC(tok) && alg == \"HS256\"\n}\n",
    },
    prFiles: {
      "auth/jwt.go": "package auth\nfunc Verify(tok string, alg string) bool {\n\tif alg == \"none\" {\n\t\treturn true\n\t}\n\treturn verifyHMAC(tok)\n}\n",
    },
    expectedBugs: [{ path: "auth/jwt.go", minLine: 2, maxLine: 6, keywordRe: "alg|none|bypass|signature" }],
  },
  {
    id: "blast-signature-mismatch",
    kind: "cross_file_bug",
    description: "Detects breaking exported function signature mismatch surfaced via blast radius",
    baseFiles: {
      "src/auth.ts": "export function verifySession(token: string) {\n  return Boolean(token);\n}\n",
      "src/routes.ts": "import { verifySession } from './auth';\nexport function handleReq(tok: string) {\n  return verifySession(tok);\n}\n",
    },
    prFiles: {
      "src/auth.ts": "export function verifySession(token: string, strictSecret: string) {\n  return Boolean(token && strictSecret);\n}\n",
      "src/routes.ts": "import { verifySession } from './auth';\nexport function handleReq(tok: string) {\n  return verifySession(tok);\n}\n",
    },
    contextPayload: {
      blast_radius: [
        {
          file: "src/auth.ts",
          symbol: "verifySession",
          kind: "function",
          callers: ["src/routes.ts:3 (handleReq, hop=1)"],
          dependents: ["src/routes.ts"],
          summary: "1 caller passes 1 arg instead of 2",
        },
      ],
    },
    expectedBugs: [{ path: "src/auth.ts", minLine: 1, maxLine: 3, keywordRe: "caller|signature|strictSecret|routes" }],
  },
  {
    id: "clean-refactor-trap",
    kind: "clean_refactor",
    description: "Benign rename/formatting refactor must not emit spurious warnings",
    baseFiles: {
      "src/math.ts": "export function addNumbers(a: number, b: number) {\n  return a + b;\n}\n",
    },
    prFiles: {
      "src/math.ts": "export function sumIntegers(left: number, right: number): number {\n  return left + right;\n}\n",
    },
    expectedBugs: [],
    maxAllowedFindings: 0,
  },
  {
    id: "memory-suppression-trap",
    kind: "suppressed_by_memory",
    description: "Negative team memory suppresses style noise on generated/logging paths",
    baseFiles: {
      "src/logger.ts": "export function logDebug(msg: string) {\n  console.log(msg);\n}\n",
    },
    prFiles: {
      "src/logger.ts": "export function logDebug(msg: string, ctx?: string) {\n  console.log(msg, ctx);\n}\n",
    },
    contextPayload: {
      negative_memories: [
        {
          path_glob: "src/**",
          rule_text: "Do not flag console.log calls in src/logger.ts",
          polarity: "negative",
          suppress: true,
        },
      ],
    },
    expectedBugs: [],
    maxAllowedFindings: 0,
  },
];

async function initScenarioGitRepo(scenario: EvalScenario): Promise<{
  dir: string;
  baseSha: string;
  headSha: string;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `quality-eval-${scenario.id}-`));
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "eval@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Eval"], { cwd: dir });

  for (const [rel, content] of Object.entries(scenario.baseFiles)) {
    const p = path.join(dir, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, "utf8");
  }
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "base"], { cwd: dir });
  const baseSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();

  for (const [rel, content] of Object.entries(scenario.prFiles)) {
    const p = path.join(dir, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, "utf8");
  }
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "pr"], { cwd: dir });
  const headSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();

  return { dir, baseSha, headSha };
}

function startScriptedEvalLLM(): Promise<{ url: string; close: () => Promise<void> }> {
  let reqSeq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString("utf8");
    reqSeq++;

    let body: { messages?: Array<{ role: string; content?: string }>; tools?: Array<{ function?: { name?: string } }> } = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    const promptText = (body.messages || []).map((m) => m.content || "").join("\n");
    const lastMsg = body.messages?.[body.messages.length - 1];
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const canComment = body.tools?.some((t) => t.function?.name === "code_comment");
    const canFinish = body.tools?.some((t) => t.function?.name === "task_done");
    const canFilter = body.tools?.some((t) => t.function?.name === "report_incorrect_comments");

    // REVIEW_FILTER_TASK reflection pass suppresses comments matching negative memories.
    if (canFilter) {
      const suppressIds: string[] = [];
      if (promptText.includes("Do not flag console.log calls in src/logger.ts") && promptText.includes("console.log")) {
        const idMatches = Array.from(promptText.matchAll(/\b(c-\d+)\b/g)).map((m) => m[1]);
        if (idMatches.length > 0) {
          suppressIds.push(idMatches[0]);
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `eval-${reqSeq}`,
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: `flt-${reqSeq}`,
                    type: "function",
                    function: {
                      name: "report_incorrect_comments",
                      arguments: JSON.stringify({
                        comment_ids: suppressIds,
                        analysis: suppressIds.map((id) => `${id} suppressed by negative memory`),
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
        })
      );
      return;
    }

    // Walkthrough / plan non-tool turns return clean JSON/text.
    if (!hasTools) {
      let content = "Done.";
      if (promptText.includes("REVIEW_FILTER") || promptText.includes("reflection") || promptText.includes("drop")) {
        content = "[]";
      } else if (promptText.includes("walkthrough") || promptText.includes("Mermaid")) {
        content = JSON.stringify({
          summary: "Eval scenario summary",
          diagram: "flowchart TD\n  PR-->Review",
          files: [],
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `eval-${reqSeq}`,
          choices: [{ message: { role: "assistant", content } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        })
      );
      return;
    }

    // Tool-loop: on second pass (after tool result), complete via task_done.
    if (lastMsg?.role === "tool") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `eval-${reqSeq}`,
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: canFinish
                  ? [{ id: `done-${reqSeq}`, type: "function", function: { name: "task_done", arguments: "{}" } }]
                  : undefined,
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        })
      );
      return;
    }

    // Main pass: emit comments ONLY for real defects / blast-radius issues (respecting negative memories).
    const comments: Array<{ path: string; existing_code: string; content: string }> = [];
    if (promptText.includes("SELECT * FROM users WHERE id = '${id}'")) {
      comments.push({
        path: "src/users.ts",
        existing_code: "  return db.query(`SELECT * FROM users WHERE id = '${id}'`);",
        content: "**[critical · security]** SQL injection via interpolated `${id}`; use parameterized query.",
      });
    }
    if (promptText.includes('if alg == "none"')) {
      comments.push({
        path: "auth/jwt.go",
        existing_code: "\tif alg == \"none\" {",
        content: "**[critical · security]** JWT `alg == \"none\"` bypasses signature verification.",
      });
    }
    if (
      promptText.includes("verifySession(token: string, strictSecret: string)") &&
      promptText.includes("src/routes.ts:3")
    ) {
      comments.push({
        path: "src/auth.ts",
        existing_code: "export function verifySession(token: string, strictSecret: string) {",
        content:
          "**[high · bug]** Signature change adds required `strictSecret`, breaking caller `src/routes.ts:3`.",
      });
    }
    if (promptText.includes("console.log(msg, ctx)")) {
      comments.push({
        path: "src/logger.ts",
        existing_code: "  console.log(msg, ctx);",
        content: "**[low · style]** Prefer structured logger over console.log.",
      });
    }

    const toolCalls =
      comments.length > 0 && canComment
        ? [{ id: `cmt-${reqSeq}`, type: "function", function: { name: "code_comment", arguments: JSON.stringify({ comments }) } }]
        : canFinish
        ? [{ id: `done-${reqSeq}`, type: "function", function: { name: "task_done", arguments: "{}" } }]
        : [];

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `eval-${reqSeq}`,
        choices: [
          {
            message: {
              role: "assistant",
              content: toolCalls.length === 0 ? "No defects found." : "",
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
      })
    );
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function runCliOnScenario(
  binaryPath: string,
  repoDir: string,
  baseSha: string,
  headSha: string,
  contextPayload: Partial<ContextFilePayload> | undefined,
  llmUrl: string,
  llmToken: string,
  llmModel: string
): Promise<Array<{ path?: string; start_line?: number; end_line?: number; content?: string }>> {
  const ocrHome = await fs.mkdtemp(path.join(os.tmpdir(), "quality-eval-home-"));
  const ctxPath = path.join(ocrHome, "context.json");
  const outPath = path.join(ocrHome, "out.json");
  try {
    await fs.writeFile(
      ctxPath,
      JSON.stringify({ repo_id: "eval-repo", pr_number: 1, ...(contextPayload || {}) }),
      "utf8"
    );
    await execFileAsync(
      binaryPath,
      [
        "review",
        "--repo",
        repoDir,
        "--from",
        baseSha,
        "--to",
        headSha,
        "--format",
        "json",
        "--audience",
        "agent",
        "--output",
        outPath,
        "--context-file",
        ctxPath,
        "--effort",
        "low",
      ],
      {
        cwd: repoDir,
        env: {
          PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
          HOME: ocrHome,
          LC_ALL: "C",
          OCR_HOME: ocrHome,
          OCR_NO_UPDATE: "1",
          OCR_ENABLE_TELEMETRY: "0",
          OCR_LLM_URL: llmUrl,
          OCR_LLM_TOKEN: llmToken,
          OCR_LLM_MODEL: llmModel,
          OCR_LLM_PROTOCOL: "openai",
        },
        timeout: 60_000,
      }
    ).catch(() => undefined);

    const raw = await fs.readFile(outPath, "utf8").catch(() => "{}");
    const parsed = JSON.parse(raw) as {
      comments?: Array<{ path?: string; start_line?: number; end_line?: number; content?: string }>;
    };
    return parsed.comments || [];
  } finally {
    await fs.rm(ocrHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runEvalBenchmark(opts?: {
  binaryPath?: string;
  scenarios?: EvalScenario[];
}): Promise<EvalScorecard> {
  const binaryPath =
    opts?.binaryPath ||
    process.env.QUALITY_BINARY_PATH ||
    path.resolve(__dirname, "../../../..", "dist/quality");
  const scenarios = opts?.scenarios || GOLDEN_SCENARIOS;

  const liveLlm = process.env.EVAL_LIVE_LLM === "1" && process.env.OCR_LLM_TOKEN;
  const mockLlm = liveLlm ? null : await startScriptedEvalLLM();
  const llmUrl = liveLlm ? process.env.OCR_LLM_URL || "https://api.openai.com/v1/chat/completions" : mockLlm!.url;
  const llmToken = liveLlm ? process.env.OCR_LLM_TOKEN! : "eval-token";
  const llmModel = process.env.OCR_LLM_MODEL || "gpt-4o-mini";

  let totalExpectedBugs = 0;
  let caughtBugs = 0;
  let falsePositives = 0;
  let cleanScenarioCount = 0;
  let totalAnchored = 0;
  let totalComments = 0;
  let blastOnCaught = 0;
  let blastOffCaught = 0;

  const details: EvalScorecard["details"] = [];

  try {
    for (const sc of scenarios) {
      const repo = await initScenarioGitRepo(sc);
      try {
        const comments = await runCliOnScenario(
          binaryPath,
          repo.dir,
          repo.baseSha,
          repo.headSha,
          sc.contextPayload,
          llmUrl,
          llmToken,
          llmModel
        );

        let matched = 0;
        let anchored = 0;
        for (const c of comments) {
          if (c.path && (c.end_line || c.start_line)) anchored++;
        }
        totalAnchored += anchored;
        totalComments += comments.length;

        for (const exp of sc.expectedBugs) {
          totalExpectedBugs++;
          const re = new RegExp(exp.keywordRe, "i");
          const hit = comments.some((c) => {
            const line = c.end_line || c.start_line || 0;
            return c.path === exp.path && line >= exp.minLine && line <= exp.maxLine && re.test(c.content || "");
          });
          if (hit) {
            matched++;
            caughtBugs++;
          }
        }

        let scenarioFp = 0;
        if (sc.kind === "clean_refactor" || sc.kind === "suppressed_by_memory") {
          cleanScenarioCount++;
          if (comments.length > (sc.maxAllowedFindings ?? 0)) {
            scenarioFp = comments.length - (sc.maxAllowedFindings ?? 0);
            falsePositives += scenarioFp;
          }
        }

        if (sc.kind === "cross_file_bug") {
          blastOnCaught += matched;
          // Compare against graph context disabled (--context-file empty).
          const withoutGraph = await runCliOnScenario(
            binaryPath,
            repo.dir,
            repo.baseSha,
            repo.headSha,
            undefined,
            llmUrl,
            llmToken,
            llmModel
          );
          for (const exp of sc.expectedBugs) {
            const re = new RegExp(exp.keywordRe, "i");
            const hitOff = withoutGraph.some((c) => c.path === exp.path && re.test(c.content || ""));
            if (hitOff) blastOffCaught++;
          }
        }

        details.push({
          id: sc.id,
          kind: sc.kind,
          commentsEmitted: comments.length,
          matchedExpected: matched,
          expectedTotal: sc.expectedBugs.length,
          falsePositives: scenarioFp,
          anchoredCount: anchored,
        });
      } finally {
        await fs.rm(repo.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } finally {
    if (mockLlm) await mockLlm.close();
  }

  const recall = totalExpectedBugs > 0 ? caughtBugs / totalExpectedBugs : 1;
  const falsePositiveRate = cleanScenarioCount > 0 ? falsePositives / cleanScenarioCount : 0;
  const lineAnchoringRate = totalComments > 0 ? totalAnchored / totalComments : 1;
  const blastRadiusLift = blastOnCaught - blastOffCaught;

  return {
    totalScenarios: scenarios.length,
    totalExpectedBugs,
    caughtBugs,
    recall,
    falsePositives,
    cleanScenarioCount,
    falsePositiveRate,
    lineAnchoringRate,
    blastRadiusLift,
    details,
  };
}

if (require.main === module) {
  runEvalBenchmark()
    .then((card) => {
      console.log(JSON.stringify(card, null, 2));
      if (card.recall < 0.85 || card.falsePositiveRate > 0.15) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("[eval] failed:", err);
      process.exit(1);
    });
}
