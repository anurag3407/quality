// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import path from "path";
import { Pool } from "pg";
import { generateEmbedding, toPgVectorLiteral } from "@quality/shared";
import { SimpleLLMClient } from "./llm-helper";

export type ThreadIntent = "learn" | "commit_fix" | "generate_tests" | "fix" | "feedback_memory" | "question";

export interface ExtractedTeamMemory {
  id: string;
  repoId: string;
  orgId: string;
  pathGlob: string;
  ruleText: string;
  polarity: "positive" | "negative";
  confidence: number;
  sourcePr: number;
  sourceCommentId: number;
}

export interface MemoryStore {
  saveTeamMemory(mem: ExtractedTeamMemory): Promise<void>;
}

export class PostgresMemoryStore implements MemoryStore {
  constructor(private readonly pool: Pool) {}

  async saveTeamMemory(mem: ExtractedTeamMemory): Promise<void> {
    const vec = await generateEmbedding(mem.ruleText);
    await this.pool.query(
      `INSERT INTO team_memories (id, repo_id, org_id, path_glob, rule_text, polarity, source_pr, source_comment_id, confidence, embedding, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::vector, TRUE)`,
      [
        mem.id,
        mem.repoId,
        mem.orgId,
        mem.pathGlob,
        mem.ruleText,
        mem.polarity,
        mem.sourcePr,
        mem.sourceCommentId,
        mem.confidence,
        toPgVectorLiteral(vec),
      ]
    );
  }
}

export function classifyThreadIntent(body: string): ThreadIntent {
  const trimmed = body.trim();
  if (/@quality\s+learn\s*:/i.test(trimmed)) return "learn";
  if (/@quality\s+commit\s+fix\b/i.test(trimmed)) return "commit_fix";
  if (/@quality\s+generate\s+tests?\b/i.test(trimmed)) return "generate_tests";
  if (/@quality\s+fix\b/i.test(trimmed)) return "fix";
  if (
    /\b(false\s+positive|not\s+an\s+issue|we\s+handle\s+this|handled\s+(?:at|by|in)|ignore\s+this|intentional|by\s+design|won['’]?t\s+fix|suppress\s+this)\b/i.test(
      trimmed
    )
  ) {
    return "feedback_memory";
  }
  return "question";
}

function defaultGlobForPath(filePath: string): string {
  const dir = path.posix.dirname(filePath || "");
  if (!dir || dir === ".") return "*";
  return `${dir}/**`;
}

export async function extractAndSaveMemory(opts: {
  intent: "learn" | "feedback_memory";
  body: string;
  threadHistory: string[];
  filePath: string;
  repoId: string;
  orgId: string;
  prNumber: number;
  commentId: number;
  llm?: SimpleLLMClient;
  memoryStore?: MemoryStore;
}): Promise<ExtractedTeamMemory> {
  let pathGlob = defaultGlobForPath(opts.filePath);
  let ruleText = "";
  let polarity: "positive" | "negative" = opts.intent === "feedback_memory" ? "negative" : "positive";

  if (opts.intent === "learn") {
    const match = opts.body.match(/@quality\s+learn\s*:\s*(.+)/is);
    ruleText = (match ? match[1] : opts.body).trim();
    if (/\b(do\s+not|don't|never|ignore|suppress|skip)\b/i.test(ruleText)) {
      polarity = "negative";
    }
  } else {
    ruleText = `Do not flag on ${opts.filePath}: ${opts.body.replace(/@quality/gi, "").trim()}`;
  }

  if (opts.llm) {
    try {
      const prompt = [
        `File path: ${opts.filePath}`,
        `Thread context:\n${opts.threadHistory.join("\n---\n")}`,
        `Latest developer message:\n${opts.body}`,
      ].join("\n\n");
      const raw = await opts.llm.complete(
        'Extract a concise, reusable team code-review memory from this PR thread. Return strict JSON: {"path_glob": string, "rule_text": string, "polarity": "positive" | "negative"}. Use "negative" when the team is explaining a false positive or pattern not to flag.',
        prompt
      );
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      const parsed = JSON.parse(cleaned) as { path_glob?: string; rule_text?: string; polarity?: string };
      if (parsed.rule_text && parsed.rule_text.trim()) {
        ruleText = parsed.rule_text.trim();
      }
      if (parsed.path_glob && parsed.path_glob.trim()) {
        pathGlob = parsed.path_glob.trim();
      }
      if (parsed.polarity === "positive" || parsed.polarity === "negative") {
        polarity = parsed.polarity;
      }
    } catch {
      // Fall back to deterministic extraction above.
    }
  }

  const record: ExtractedTeamMemory = {
    id: `mem-${crypto.randomUUID()}`,
    repoId: opts.repoId,
    orgId: opts.orgId,
    pathGlob,
    ruleText,
    polarity,
    confidence: opts.intent === "learn" ? 0.95 : 0.88,
    sourcePr: opts.prNumber,
    sourceCommentId: opts.commentId,
  };

  if (opts.memoryStore) {
    await opts.memoryStore.saveTeamMemory(record);
  }
  return record;
}
