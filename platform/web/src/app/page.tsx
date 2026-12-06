// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

"use client";

import React, { useEffect, useState } from "react";

interface RepoItem {
  repo_id: string;
  full_name: string;
  vcs_provider?: string;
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
    merge_gate?: {
      block_on_severity?: string;
      require_sast_pass?: boolean;
    };
    issue_tracker?: {
      provider?: string;
      base_url?: string;
      email?: string;
      has_token?: boolean;
    };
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

interface AuditEvent {
  id: string;
  actor_login: string;
  action: string;
  resource_type: string;
  resource_id: string;
  created_at: string;
}

interface CommentFeedback {
  id: string;
  pr_number: number;
  path: string;
  reactions_plus: number;
  reactions_minus: number;
  resolved_by_human: boolean;
  signal_score: number;
}

interface AuthState {
  authenticated: boolean;
  installUrl: string;
  role?: string;
  tenant?: {
    id: string;
    login: string;
    plan: string;
    monthly_token_limit: number;
    tokens_used_this_month: number;
  } | null;
}

interface OrgMember {
  user_id: string;
  login: string;
  role: string;
}

export default function DashboardPage() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [tab, setTab] = useState<"settings" | "reviews" | "memories" | "audit" | "org">("settings");
  const [reviews, setReviews] = useState<ReviewJob[]>([]);
  const [memories, setMemories] = useState<TeamMemory[]>([]);
  const [feedback, setFeedback] = useState<CommentFeedback[]>([]);
  const [audits, setAudits] = useState<AuditEvent[]>([]);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>("");

  const [vcsProviderInput, setVcsProviderInput] = useState<"gitlab" | "bitbucket">("gitlab");
  const [vcsFullName, setVcsFullName] = useState("");
  const [vcsToken, setVcsToken] = useState("");
  const [vcsBaseUrl, setVcsBaseUrl] = useState("");
  const [memberLogin, setMemberLogin] = useState("");
  const [memberRole, setMemberRole] = useState<"admin" | "member" | "viewer">("admin");

  const [effort, setEffort] = useState("medium");
  const [language, setLanguage] = useState("");
  const [routeBelow, setRouteBelow] = useState("");
  const [resolveOutdated, setResolveOutdated] = useState("true");
  const [checkpointRange, setCheckpointRange] = useState(true);
  const [blockSeverity, setBlockSeverity] = useState("none");
  const [requireSastPass, setRequireSastPass] = useState(false);
  const [trackerProvider, setTrackerProvider] = useState("");
  const [trackerBaseUrl, setTrackerBaseUrl] = useState("");
  const [trackerToken, setTrackerToken] = useState("");
  const [customRulesText, setCustomRulesText] = useState("");
  const [byokProvider, setByokProvider] = useState("openai");
  const [byokModel, setByokModel] = useState("");
  const [byokUrl, setByokUrl] = useState("");
  const [byokApiKey, setByokApiKey] = useState("");

  const [newMemGlob, setNewMemGlob] = useState("*");
  const [newMemRule, setNewMemRule] = useState("");
  const [newMemPolarity, setNewMemPolarity] = useState<"positive" | "negative">("positive");

  async function refreshAll() {
    const meRes = await fetch("/api/auth/me", { credentials: "include" });
    const me = (await meRes.json()) as AuthState;
    setAuth(me);
    if (me.authenticated) {
      const [rRes, aRes, mRes] = await Promise.all([
        fetch("/api/repos", { credentials: "include" }),
        fetch("/api/audit", { credentials: "include" }),
        fetch("/api/org/members", { credentials: "include" }),
      ]);
      if (rRes.ok) {
        const data = (await rRes.json()) as { repositories: RepoItem[] };
        setRepos(data.repositories);
        if (!selectedId && data.repositories.length > 0) {
          setSelectedId(data.repositories[0].repo_id);
        }
      }
      if (aRes.ok) {
        setAudits(((await aRes.json()) as { events: AuditEvent[] }).events);
      }
      if (mRes.ok) {
        setMembers(((await mRes.json()) as { members: OrgMember[] }).members);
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
    setBlockSeverity(selectedRepo.settings?.merge_gate?.block_on_severity || "none");
    setRequireSastPass(Boolean(selectedRepo.settings?.merge_gate?.require_sast_pass));
    setTrackerProvider(selectedRepo.settings?.issue_tracker?.provider || "");
    setTrackerBaseUrl(selectedRepo.settings?.issue_tracker?.base_url || "");
    setTrackerToken("");
    setCustomRulesText(
      selectedRepo.settings?.custom_rules ? JSON.stringify(selectedRepo.settings.custom_rules, null, 2) : ""
    );
    setByokProvider(selectedRepo.settings?.byok?.provider || "openai");
    setByokModel(selectedRepo.settings?.byok?.model || "");
    setByokUrl(selectedRepo.settings?.byok?.url || "");
    setByokApiKey("");

    void (async () => {
      const [revRes, memRes, fbRes] = await Promise.all([
        fetch(`/api/repos/${selectedRepo.repo_id}/reviews`, { credentials: "include" }),
        fetch(`/api/repos/${selectedRepo.repo_id}/memories`, { credentials: "include" }),
        fetch(`/api/repos/${selectedRepo.repo_id}/feedback`, { credentials: "include" }),
      ]);
      if (revRes.ok) setReviews(((await revRes.json()) as { reviews: ReviewJob[] }).reviews);
      if (memRes.ok) setMemories(((await memRes.json()) as { memories: TeamMemory[] }).memories);
      if (fbRes.ok) setFeedback(((await fbRes.json()) as { feedback: CommentFeedback[] }).feedback);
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
          merge_gate: {
            block_on_severity: blockSeverity,
            require_sast_pass: requireSastPass,
          },
          ...(trackerProvider
            ? {
                issue_tracker: {
                  provider: trackerProvider,
                  base_url: trackerBaseUrl.trim() || undefined,
                  ...(trackerToken.trim() ? { token: trackerToken.trim() } : {}),
                },
              }
            : {}),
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
      setTrackerToken("");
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

  const pendingMemories = memories.filter((m) => !m.active);
  const activeMemories = memories.filter((m) => m.active);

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
            Install the GitHub App on your repositories and sign in to manage review rules, BYOK LLM keys, merge gates, and learned team memories.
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
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>
                        {r.vcs_provider || "github"} · {r.default_branch}
                      </div>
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
                    <button className={`tab ${tab === "audit" ? "active" : ""}`} onClick={() => setTab("audit")}>
                      Audit Log ({audits.length})
                    </button>
                    <button className={`tab ${tab === "org" ? "active" : ""}`} onClick={() => setTab("org")}>
                      Org, Billing & VCS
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

                      <h4>GitHub Check Run & Merge Gate</h4>
                      <div className="field">
                        <label>Block PR Check Run on Severity</label>
                        <select value={blockSeverity} onChange={(e) => setBlockSeverity(e.target.value)}>
                          <option value="none">None (advisory only)</option>
                          <option value="critical">Critical findings</option>
                          <option value="high">High & Critical findings</option>
                        </select>
                      </div>
                      <div className="field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <input
                          type="checkbox"
                          checked={requireSastPass}
                          onChange={(e) => setRequireSastPass(e.target.checked)}
                        />
                        <label style={{ margin: 0 }}>Require zero High/Critical SAST findings</label>
                      </div>

                      <h4>Issue Tracker Context (Linear / Jira)</h4>
                      <div className="field">
                        <label>Tracker Provider</label>
                        <select value={trackerProvider} onChange={(e) => setTrackerProvider(e.target.value)}>
                          <option value="">Disabled</option>
                          <option value="linear">Linear</option>
                          <option value="jira">Jira</option>
                        </select>
                      </div>
                      {trackerProvider === "jira" && (
                        <div className="field">
                          <label>Jira Base URL</label>
                          <input value={trackerBaseUrl} onChange={(e) => setTrackerBaseUrl(e.target.value)} placeholder="https://org.atlassian.net" />
                        </div>
                      )}
                      {trackerProvider && (
                        <div className="field">
                          <label>
                            API Token {selectedRepo.settings?.issue_tracker?.has_token ? "(stored encrypted)" : ""}
                          </label>
                          <input
                            type="password"
                            value={trackerToken}
                            onChange={(e) => setTrackerToken(e.target.value)}
                            placeholder="lin_api_... or Jira token"
                          />
                        </div>
                      )}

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
                          rows={4}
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
                      {pendingMemories.length > 0 && (
                        <div className="panel" style={{ marginBottom: 16, borderColor: "var(--amber)" }}>
                          <h4 style={{ marginTop: 0 }}>Suggested Memories from PR Feedback ({pendingMemories.length})</h4>
                          <table className="table">
                            <tbody>
                              {pendingMemories.map((m) => (
                                <tr key={m.id}>
                                  <td><code>{m.path_glob}</code></td>
                                  <td>{m.rule_text}</td>
                                  <td style={{ display: "flex", gap: 6 }}>
                                    <button className="btn btn-primary" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void toggleMemoryActive(m)}>
                                      Approve
                                    </button>
                                    <button className="btn btn-danger" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void deleteMemory(m.id)}>
                                      Dismiss
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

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
                          {activeMemories.map((m) => (
                            <tr key={m.id}>
                              <td><code>{m.path_glob}</code></td>
                              <td>{m.polarity}</td>
                              <td>{m.rule_text}</td>
                              <td style={{ display: "flex", gap: 6 }}>
                                <button className="btn" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void toggleMemoryActive(m)}>
                                  Disable
                                </button>
                                <button className="btn btn-danger" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => void deleteMemory(m.id)}>
                                  Delete
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>

                      {feedback.length > 0 && (
                        <>
                          <h4>Recent Implicit Feedback Signals ({feedback.length})</h4>
                          <table className="table">
                            <thead>
                              <tr>
                                <th>PR</th>
                                <th>File</th>
                                <th>+1 / -1</th>
                                <th>Score</th>
                              </tr>
                            </thead>
                            <tbody>
                              {feedback.map((f) => (
                                <tr key={f.id}>
                                  <td>#{f.pr_number}</td>
                                  <td><code>{f.path}</code></td>
                                  <td>+{f.reactions_plus} / -{f.reactions_minus}</td>
                                  <td>{f.signal_score}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </>
                      )}
                    </div>
                  )}

                  {tab === "audit" && (
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Actor</th>
                          <th>Action</th>
                          <th>Resource</th>
                          <th>Timestamp</th>
                        </tr>
                      </thead>
                      <tbody>
                        {audits.map((a) => (
                          <tr key={a.id}>
                            <td>@{a.actor_login}</td>
                            <td><code>{a.action}</code></td>
                            <td>{a.resource_type}:{a.resource_id}</td>
                            <td>{new Date(a.created_at).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  {tab === "org" && (
                    <div style={{ display: "grid", gap: 18 }}>
                      <div>
                        <h4 style={{ marginTop: 0 }}>Connect GitLab or Bitbucket Repository</h4>
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const res = await fetch("/api/repos/connect-vcs", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              credentials: "include",
                              body: JSON.stringify({
                                vcs_provider: vcsProviderInput,
                                full_name: vcsFullName,
                                token: vcsToken,
                                base_url: vcsBaseUrl || undefined,
                              }),
                            });
                            if (res.ok) {
                              setVcsFullName("");
                              setVcsToken("");
                              setStatusMsg("Connected external repository and queued initial graph index.");
                              await refreshAll();
                            } else {
                              setStatusMsg("Failed to connect repository.");
                            }
                          }}
                          style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
                        >
                          <select
                            value={vcsProviderInput}
                            onChange={(e) => setVcsProviderInput(e.target.value as "gitlab" | "bitbucket")}
                          >
                            <option value="gitlab">GitLab</option>
                            <option value="bitbucket">Bitbucket</option>
                          </select>
                          <input
                            value={vcsFullName}
                            onChange={(e) => setVcsFullName(e.target.value)}
                            placeholder="org/repo"
                            style={{ flex: 1, minWidth: 160 }}
                          />
                          <input
                            value={vcsBaseUrl}
                            onChange={(e) => setVcsBaseUrl(e.target.value)}
                            placeholder="https://gitlab.com (optional)"
                            style={{ flex: 1, minWidth: 160 }}
                          />
                          <input
                            type="password"
                            value={vcsToken}
                            onChange={(e) => setVcsToken(e.target.value)}
                            placeholder="Access Token"
                            style={{ flex: 1, minWidth: 140 }}
                          />
                          <button className="btn btn-primary" type="submit">Connect VCS</button>
                        </form>
                      </div>

                      <div>
                        <h4>Organization RBAC Members ({members.length})</h4>
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const res = await fetch("/api/org/members", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              credentials: "include",
                              body: JSON.stringify({ login: memberLogin, role: memberRole }),
                            });
                            if (res.ok) {
                              setMemberLogin("");
                              await refreshAll();
                            }
                          }}
                          style={{ display: "flex", gap: 8, marginBottom: 10 }}
                        >
                          <input
                            value={memberLogin}
                            onChange={(e) => setMemberLogin(e.target.value)}
                            placeholder="github username"
                          />
                          <select
                            value={memberRole}
                            onChange={(e) => setMemberRole(e.target.value as "admin" | "member" | "viewer")}
                          >
                            <option value="admin">admin</option>
                            <option value="member">member</option>
                            <option value="viewer">viewer</option>
                          </select>
                          <button className="btn" type="submit">Save Role</button>
                        </form>
                        <table className="table">
                          <tbody>
                            {members.map((m) => (
                              <tr key={m.user_id}>
                                <td>@{m.login}</td>
                                <td><code>{m.role}</code></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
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
