// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import fs from "fs/promises";
import path from "path";
import { decryptSecret, ReviewJobPayload } from "@quality/shared";

const TICKET_RE = /\b([A-Z]{2,10}-\d+)\b/g;

export function extractTicketIds(title?: string, branch?: string, body?: string): string[] {
  const combined = [title || "", branch || "", body || ""].join("\n");
  const seen = new Set<string>();
  for (const m of combined.matchAll(TICKET_RE)) {
    seen.add(m[1]);
    if (seen.size >= 5) break;
  }
  return Array.from(seen);
}

export async function fetchIssueTrackerContext(
  payload: ReviewJobPayload,
  masterKey: string,
  fetchFn: typeof fetch = fetch
): Promise<string> {
  const tracker = payload.settings.issue_tracker;
  if (!tracker?.provider || !tracker.encrypted_token) return "";

  const ids = extractTicketIds(payload.prTitle, payload.baseRef, payload.prBody);
  if (ids.length === 0) return "";

  const token = decryptSecret(tracker.encrypted_token, masterKey, `tenant:${payload.tenantId}`);
  const sections: string[] = [];

  for (const id of ids) {
    try {
      if (tracker.provider === "linear") {
        const res = await fetchFn("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: token,
          },
          body: JSON.stringify({
            query: `query($id: String!) { issue(id: $id) { identifier title description state { name } } }`,
            variables: { id },
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as {
          data?: { issue?: { identifier?: string; title?: string; description?: string; state?: { name?: string } } };
        };
        const issue = json.data?.issue;
        if (issue?.title) {
          sections.push(
            `### Linked Linear Issue ${issue.identifier || id} (${issue.state?.name || "open"})\n**${issue.title}**\n${(issue.description || "").slice(0, 2000)}`
          );
        }
      } else if (tracker.provider === "jira" && tracker.base_url) {
        const baseUrl = tracker.base_url.replace(/\/+$/, "");
        const authHeader = tracker.email
          ? `Basic ${Buffer.from(`${tracker.email}:${token}`, "utf8").toString("base64")}`
          : `Bearer ${token}`;
        const res = await fetchFn(`${baseUrl}/rest/api/3/issue/${encodeURIComponent(id)}`, {
          headers: { Accept: "application/json", Authorization: authHeader },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as {
          key?: string;
          fields?: { summary?: string; description?: unknown; status?: { name?: string } };
        };
        if (json.fields?.summary) {
          const desc =
            typeof json.fields.description === "string"
              ? json.fields.description
              : JSON.stringify(json.fields.description || "");
          sections.push(
            `### Linked Jira Issue ${json.key || id} (${json.fields.status?.name || "open"})\n**${json.fields.summary}**\n${desc.slice(0, 2000)}`
          );
        }
      }
    } catch {
      // Fail-open if ticket lookup fails.
    }
  }

  return sections.join("\n\n");
}

export async function writeBackgroundFileIfAny(jobDir: string, content: string): Promise<string | undefined> {
  if (!content.trim()) return undefined;
  const filePath = path.join(jobDir, "background.md");
  await fs.writeFile(filePath, content, { mode: 0o600 });
  return filePath;
}
