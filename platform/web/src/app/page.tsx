// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

"use client";

import React, { useEffect, useState } from "react";

interface RepoItem {
  repo_id: string;
  full_name: string;
  default_branch: string;
  enabled: boolean;
  last_indexed_sha?: string | null;
  settings: {
    effort?: string;
    language?: string;
    route_severity_below?: string;
    resolve_outdated?: string;
    checkpoint_range?: boolean;
    custom_rules?: unknown;
    byok?: {
      provider?: string;
      model?: string;
      url?: string;
      has_api_key?: boolean;
    };
  };
}

interface ReviewJob {
  id: string;
  pr_number: number;
  head_sha: string;
  status: string;
  tokens_used: number;
  comments_posted: number;
  summary_url?: string | null;
  created_at: string;
}

interface TeamMemory {
  id: string;
  path_glob: string;
  rule_text: string;
  polarity: "positive" | "negative";
  confidence: number;
  active: boolean;
  source_pr?: number | null;
}

interface AuthState {
  authenticated: boolean;
  installUrl: string;
  tenant?: {
    id: string;
    login: string;
    plan: string;
    monthly_token_limit: number;
    tokens_used_this_month: number;
  } | null;
}

export default function DashboardPage() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [tab, setTab] = useState<"settings" | "reviews" | "memories">("settings");
  const [reviews, setReviews] = useState<ReviewJob[]>([]);
  const [memories, setMemories] = useState<TeamMemory[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>("");

  // Form states for selected repository
  const [effort, setEffort] = useState("medium");
  const [language, setLanguage] = useState("");
  const [routeBelow, setRouteBelow] = useState("");
  const [resolveOutdated, setResolveOutdated] = useState("true");
  const [checkpointRange, setCheckpointRange] = useState(true);
  const [customRulesText, setCustomRulesText] = useState("");
  const [byokProvider, setByokProvider] = useState("openai");
  const [byokModel, setByokModel] = useState("");
  const [byokUrl, setByokUrl] = useState("");
  const [byokApiKey, setByokApiKey] = useState("");

  // New team memory form
  const [newMemGlob, setNewMemGlob] = useState("*");
  const [newMemRule, setNewMemRule] = useState("");
  const [newMemPolarity, setNewMemPolarity] = useState<"positive" | "negative">("positive");

  async function refreshAll() {
    const meRes = await fetch("/api/auth/me", { credentials: "include" });
    const me = (await meRes.json()) as AuthState;
    setAuth(me);
    if (me.authenticated) {
      const rRes = await fetch("/api/repos", { credentials: "include" });
      if (rRes.ok) {
        const data = (await rRes.json()) as { repositories: RepoItem[] };
        setRepos(data.repositories);
        if (!selectedId && data.repositories.length > 0) {
          setSelectedId(data.repositories[0].repo_id);
        }
      }
    }
  }

  useEffect(() => {
    void refreshAll();
  }, []);

  const selectedRepo = repos.find((r) => r.repo_id === selectedId) || null;

  useEffect(() => {
    if (!selectedRepo) return;
    setEffort(selectedRepo.settings?.effort || "medium");
    setLanguage(selectedRepo.settings?.language || "");
    setRouteBelow(selectedRepo.settings?.route_severity_below || "");
    setResolveOutdated(selectedRepo.settings?.resolve_outdated || "true");
    setCheckpointRange(selectedRepo.settings?.checkpoint_range !== false);
    setCustomRulesText(
      selectedRepo.settings?.custom_rules ? JSON.stringify(selectedRepo.settings.custom_rules, null, 2) : ""
    );
    setByokProvider(selectedRepo.settings?.byok?.provider || "openai");
    setByokModel(selectedRepo.settings?.byok?.model || "");
    setByokUrl(selectedRepo.settings?.byok?.url || "");
    setByokApiKey("");

    void (async () => {
      const [revRes, memRes] = await Promise.all([
        fetch(`/api/repos/${selectedRepo.repo_id}/reviews`, { credentials: "include" }),
        fetch(`/api/repos/${selectedRepo.repo_id}/memories`, { credentials: "include" }),
      ]);
      if (revRes.ok) setReviews(((await revRes.json()) as { reviews: ReviewJob[] }).reviews);
      if (memRes.ok) setMemories(((await memRes.json()) as { memories: TeamMemory[] }).memories);
    })();
  }, [selectedId, repos]);

  async function toggleRepoEnabled(repo: RepoItem) {
    const res = await fetch(`/api/repos/${repo.repo_id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !repo.enabled }),
    });
    if (res.ok) {
      setStatusMsg(`${repo.full_name} ${!repo.enabled ? "enabled" : "disabled"}`);
      await refreshAll();
    }
  }

  async function saveRepoSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedRepo) return;
    let parsedRules: unknown = undefined;
    if (customRulesText.trim()) {
      try {
        parsedRules = JSON.parse(customRulesText);
      } catch {
        setStatusMsg("Error: Custom rules must be valid JSON");
        return;
      }
    }
    const res = await fetch(`/api/repos/${selectedRepo.repo_id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: {
          effort,
          language: language.trim() || undefined,
          route_severity_below: routeBelow || undefined,
          resolve_outdated: resolveOutdated,
          checkpoint_range: checkpointRange,
          custom_rules: parsedRules,
          byok: {
            provider: byokProvider,
            model: byokModel.trim() || undefined,
            url: byokUrl.trim() || undefined,
            ...(byokApiKey.trim() ? { apiKey: byokApiKey.trim() } : {}),
          },
        },
      }),
    });
    if (res.ok) {
      setStatusMsg("Settings saved.");
      setByokApiKey("");
      await refreshAll();
    } else {
      setStatusMsg("Failed to save settings.");
    }
  }

  async function addMemory(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedRepo || !newMemRule.trim()) return;
    const res = await fetch(`/api/repos/${selectedRepo.repo_id}/memories`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path_glob: newMemGlob || "*", rule_text: newMemRule, polarity: newMemPolarity }),
    });
    if (res.ok) {
      setNewMemRule("");
      await refreshAll();
    }
  }

  async function toggleMemoryActive(mem: TeamMemory) {
    await fetch(`/api/memories/${mem.id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: !mem.active }),
    });
    await refreshAll();
  }

  async function deleteMemory(id: string) {
    await fetch(`/api/memories/${id}`, { method: "DELETE", credentials: "include" });
    await refreshAll();
  }

  async function triggerReindex() {
    if (!selectedRepo) return;
    const res = await fetch(`/api/repos/${selectedRepo.repo_id}/reindex`, { method: "POST", credentials: "include" });
    if (res.ok) setStatusMsg(`Queued full graph re-index for ${selectedRepo.full_name}`);
  }

  const quotaPct = auth?.tenant
    ? Math.min(100, Math.round((auth.tenant.tokens_used_this_month / Math.max(1, auth.tenant.monthly_token_limit)) * 100))
    : 0;

  return (
    <main className="container">
      <header className="header">
        <div className="brand">
          <h1>quality</h1>
          <span className="badge">AI Code Review Control Plane</span>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          <a className="btn" href={auth?.installUrl || "#"} target="_blank" rel="noreferrer">
            Install GitHub App
          </a>
          {auth?.authenticated ? (
            <>
              <span style={{ fontSize: 13, color: "var(--muted)" }}>@{auth.tenant?.login}</span>
              <button
                className="btn"
                onClick={async () => {
                  await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
                  await refreshAll();
                }}
              >
                Sign out
              </button>
            </>
          ) : (
            <a className="btn btn-primary" href="/api/auth/github">
              Sign in with GitHub
            </a>
          )}
        </div>
      </header>

      {statusMsg && (
        <div className="panel" style={{ marginBottom: 16, borderColor: "#2b4a7a" }}>
          {statusMsg}
        </div>
      )}

      {!auth?.authenticated ? (
        <section className="panel" style={{ maxWidth: 640, margin: "40px auto", textAlign: "center" }}>
          <h2>Zero-config PR Reviews with Graph Blast Radius & Team Memory</h2>
          <p style={{ color: "var(--muted)" }}>
            Install the GitHub App on your repositories and sign in to manage review rules, BYOK LLM keys, and learned team memories.
          </p>
          <div style={{ display: "flex", justifyContent: "center", gap: 12, marginTop: 20 }}>
            <a className="btn btn-primary" href="/api/auth/github">
              Sign in with GitHub
            </a>
            <a className="btn" href={auth?.installUrl || "#"} target="_blank" rel="noreferrer">
              Install GitHub App
            </a>
          </div>
        </section>
      ) : (
        <>
          {auth.tenant && (
            <div className="panel" style={{ marginBottom: 20, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <strong>Monthly Token Usage</strong> ({auth.tenant.plan} plan)
              </div>
              <div style={{ fontSize: 13, color: "var(--muted)" }}>
                {auth.tenant.tokens_used_this_month.toLocaleString()} / {auth.tenant.monthly_token_limit.toLocaleString()} ({quotaPct}%)
              </div>
            </div>
          )}

          <div className="grid">
            <aside className="panel">
              <h3 style={{ marginTop: 0 }}>Repositories ({repos.length})</h3>
              {repos.length === 0 ? (
                <p style={{ fontSize: 13, color: "var(--muted)" }}>
                  No repositories synced yet. Click &ldquo;Install GitHub App&rdquo; to authorize repositories.
                </p>
              ) : (
                repos.map((r) => (
                  <div
                    key={r.repo_id}
                    className={`repo-item ${selectedId === r.repo_id ? "active" : ""}`}
                    onClick={() => setSelectedId(r.repo_id)}
                  >
                    <div>
                      <div style={{ fontWeight: 500, fontSize: 14 }}>{r.full_name}</div>
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>branch: {r.default_branch}</div>
                    </div>
                    <button
                      className="btn"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleRepoEnabled(r);
                      }}
                    >
                      {r.enabled ? "Enabled" : "Disabled"}
                    </button>
                  </div>
                ))
              )}
            </aside>

            <section className="panel">
              {!selectedRepo ? (
                <p style={{ color: "var(--muted)" }}>Select a repository to configure settings, view reviews, or manage team memories.</p>
              ) : (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
                    <h2 style={{ margin: 0, fontSize: 18 }}>{selectedRepo.full_name}</h2>
                    <button className="btn" onClick={() => void triggerReindex()}>
                      Re-index Graph
                    </button>
                  </div>

                  <div className="tabs">
                    <button className={`tab ${tab === "settings" ? "active" : ""}`} onClick={() => setTab("settings")}>
                      Settings & BYOK
                    </button>
                    <button className={`tab ${tab === "reviews" ? "active" : ""}`} onClick={() => setTab("reviews")}>
                      Review History ({reviews.length})
                    </button>
                    <button className={`tab ${tab === "memories" ? "active" : ""}`} onClick={() => setTab("memories")}>
                      Team Memories ({memories.length})
                    </button>
                  </div>

                  {tab === "settings" && (
                    <form onSubmit={saveRepoSettings}>
                      <div className="field">
                        <label>Review Effort</label>
                        <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                          <option value="low">low</option>
                          <option value="medium">medium</option>
                          <option value="high">high</option>
                        </select>
                      </div>
                      <div className="field">
                        <label>Output Language (optional)</label>
                        <input value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="English" />
                      </div>
                      <div className="field">
                        <label>Route Findings Below Severity to Summary</label>
                        <select value={routeBelow} onChange={(e) => setRouteBelow(e.target.value)}>
                          <option value="">None (post all inline)</option>
                          <option value="medium">medium</option>
                          <option value="high">high</option>
                        </select>
                      </div>
                      <div className="field">
                        <label>Resolve Outdated Threads</label>
                        <select value={resolveOutdated} onChange={(e) => setResolveOutdated(e.target.value)}>
                          <option value="true">true</option>
                          <option value="report">report (dry-run)</option>
                          <option value="false">false</option>
                        </select>
                      </div>
                      <div className="field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <input
                          type="checkbox"
                          checked={checkpointRange}
                          onChange={(e) => setCheckpointRange(e.target.checked)}
                        />
                        <label style={{ margin: 0 }}>Enable cross-push incremental checkpoints</label>
                      </div>

                      <h4>BYOK LLM Provider (AES-256-GCM Encrypted)</h4>
                      <div className="field">
                        <label>Provider</label>
                        <input value={byokProvider} onChange={(e) => setByokProvider(e.target.value)} placeholder="openai / anthropic" />
                      </div>
                      <div className="field">
                        <label>Model</label>
                        <input value={byokModel} onChange={(e) => setByokModel(e.target.value)} placeholder="gpt-4o / claude-sonnet-4-5" />
                      </div>
                      <div className="field">
                        <label>Custom Endpoint URL (optional)</label>
                        <input value={byokUrl} onChange={(e) => setByokUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
                      </div>
                      <div className="field">
                        <label>
                          API Key {selectedRepo.settings?.byok?.has_api_key ? "(stored encrypted — enter new key to rotate)" : ""}
                        </label>
                        <input
                          type="password"
                          value={byokApiKey}
                          onChange={(e) => setByokApiKey(e.target.value)}
                          placeholder="sk-..."
                        />
                      </div>

                      <div className="field">
                        <label>Custom Rules (.opencodereview/rule.json)</label>
                        <textarea
                          rows={5}
                          value={customRulesText}
                          onChange={(e) => setCustomRulesText(e.target.value)}
                          placeholder='{"rules": []}'
                        />
                      </div>

                      <button className="btn btn-primary" type="submit">
                        Save Configuration
                      </button>
                    </form>
                  )}

                  {tab === "reviews" && (
                    <table className="table">
                      <thead>
                        <tr>
                          <th>PR</th>
                          <th>Head SHA</th>
                          <th>Status</th>
                          <th>Comments</th>
                          <th>Tokens</th>
                        </tr>
                      </thead>
                      <tbody>
                        {reviews.map((j) => (
                          <tr key={j.id}>
                            <td>
                              {j.summary_url ? (
                                <a href={j.summary_url} target="_blank" rel="noreferrer" style={{ color: "#93c5fd" }}>
                                  #{j.pr_number}
                                </a>
                              ) : (
                                `#${j.pr_number}`
                              )}
                            </td>
                            <td><code>{j.head_sha.slice(0, 7)}</code></td>
                            <td>{j.status}</td>
                            <td>{j.comments_posted}</td>
                            <td>{j.tokens_used.toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  {tab === "memories" && (
                    <div>
                      <form onSubmit={addMemory} style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
                        <input
                          style={{ width: 120, background: "#0d1117", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px" }}
                          value={newMemGlob}
                          onChange={(e) => setNewMemGlob(e.target.value)}
                          placeholder="api/**"
                        />
                        <select
                          style={{ background: "#0d1117", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px" }}
                          value={newMemPolarity}
                          onChange={(e) => setNewMemPolarity(e.target.value as "positive" | "negative")}
                        >
                          <option value="positive">Convention (positive)</option>
                          <option value="negative">Suppress (negative)</option>
                        </select>
                        <input
                          style={{ flex: 1, minWidth: 220, background: "#0d1117", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px" }}
                          value={newMemRule}
                          onChange={(e) => setNewMemRule(e.target.value)}
                          placeholder="Learned rule or architecture decision..."
                        />
                        <button className="btn btn-primary" type="submit">Add Memory</button>
                      </form>

                      <table className="table">
                        <thead>
                          <tr>
                            <th>Scope</th>
                            <th>Type</th>
                            <th>Rule</th>
                            <th>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {memories.map((m) => (
                            <tr key={m.id} style={{ opacity: m.active ? 1 : 0.5 }}>
                              <td><code>{m.path_glob}</code></td>
                              <td>{m.polarity}</td>
                              <td>{m.rule_text}</td>
                              <td style={{ display: "flex", gap: 6 }}>
                                <button className="btn" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void toggleMemoryActive(m)}>
                                  {m.active ? "Disable" : "Approve"}
                                </button>
                                <button className="btn btn-danger" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void deleteMemory(m.id)}>
                                  Delete
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </main>
  );
}
