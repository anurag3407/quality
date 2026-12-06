// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

// Package reviewcontext loads and formats precomputed PR graph blast radius,
// SAST findings, and scoped team memories passed via --context-file.
package reviewcontext

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/bmatcuk/doublestar/v4"
)

// Context holds external enrichment data supplied to a review run.
type Context struct {
	RepoID           string            `json:"repo_id,omitempty"`
	PRNumber         int               `json:"pr_number,omitempty"`
	GraphEndpoint    string            `json:"graph_endpoint,omitempty"`
	GraphToken       string            `json:"graph_token,omitempty"`
	BlastRadius      []BlastRadiusItem `json:"blast_radius,omitempty"`
	SASTFindings     []SASTFinding     `json:"sast_findings,omitempty"`
	TeamMemories     []TeamMemory      `json:"team_memories,omitempty"`
	NegativeMemories []TeamMemory      `json:"negative_memories,omitempty"`
}

// BlastRadiusItem describes direct/transitive callers and dependents of a symbol or file.
type BlastRadiusItem struct {
	File       string   `json:"file"`
	Symbol     string   `json:"symbol,omitempty"`
	Kind       string   `json:"kind,omitempty"`
	Callers    []string `json:"callers,omitempty"`
	Dependents []string `json:"dependents,omitempty"`
	Summary    string   `json:"summary,omitempty"`
}

// SASTFinding represents a static-analysis finding (e.g., Semgrep or Gitleaks).
type SASTFinding struct {
	Tool      string `json:"tool,omitempty"`
	RuleID    string `json:"rule_id,omitempty"`
	Severity  string `json:"severity,omitempty"`
	Path      string `json:"path"`
	StartLine int    `json:"start_line,omitempty"`
	EndLine   int    `json:"end_line,omitempty"`
	Message   string `json:"message"`
}

// TeamMemory represents a scoped team rule or suppressed false-positive pattern.
type TeamMemory struct {
	ID         string  `json:"id,omitempty"`
	PathGlob   string  `json:"path_glob,omitempty"`
	RuleText   string  `json:"rule_text"`
	Polarity   string  `json:"polarity,omitempty"` // "positive" (default) or "negative"
	Suppress   bool    `json:"suppress,omitempty"`
	Confidence float64 `json:"confidence,omitempty"`
	SourcePR   int     `json:"source_pr,omitempty"`
}

// LoadFile reads and parses a JSON review context file.
func LoadFile(path string) (*Context, error) {
	cleaned := strings.TrimSpace(path)
	if cleaned == "" {
		return nil, nil
	}
	data, err := os.ReadFile(cleaned)
	if err != nil {
		return nil, fmt.Errorf("read context file %q: %w", cleaned, err)
	}
	var ctx Context
	if err := json.Unmarshal(data, &ctx); err != nil {
		return nil, fmt.Errorf("parse context file %q: %w", cleaned, err)
	}
	return &ctx, nil
}

// ResolveGraphConfig returns the graph service base URL and bearer token,
// preferring values from Context and falling back to environment variables.
func ResolveGraphConfig(c *Context) (endpoint, token, repoID string) {
	if c != nil {
		endpoint = strings.TrimSpace(c.GraphEndpoint)
		token = strings.TrimSpace(c.GraphToken)
		repoID = strings.TrimSpace(c.RepoID)
	}
	if endpoint == "" {
		endpoint = strings.TrimSpace(firstNonEmptyEnv("QUALITY_GRAPH_URL", "OCR_GRAPH_URL"))
	}
	if token == "" {
		token = strings.TrimSpace(firstNonEmptyEnv("QUALITY_GRAPH_TOKEN", "OCR_GRAPH_TOKEN"))
	}
	if repoID == "" {
		repoID = strings.TrimSpace(firstNonEmptyEnv("QUALITY_REPO_ID", "OCR_REPO_ID"))
	}
	return strings.TrimRight(endpoint, "/"), token, repoID
}

func firstNonEmptyEnv(keys ...string) string {
	for _, k := range keys {
		if v := os.Getenv(k); strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// FormatBlastRadiusForFiles renders blast-radius items matching any path in files
// (or all items if files is empty). Returns "" when nothing matches.
func (c *Context) FormatBlastRadiusForFiles(files []string) string {
	if c == nil || len(c.BlastRadius) == 0 {
		return ""
	}
	var matched []BlastRadiusItem
	for _, item := range c.BlastRadius {
		if len(files) == 0 || item.File == "" || pathInList(item.File, files) {
			matched = append(matched, item)
		}
	}
	if len(matched) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("Precomputed cross-file call graph and impact radius for changed files:\n")
	for _, item := range matched {
		header := item.File
		if item.Symbol != "" {
			if item.Kind != "" {
				header = fmt.Sprintf("%s :: %s (%s)", item.File, item.Symbol, item.Kind)
			} else {
				header = fmt.Sprintf("%s :: %s", item.File, item.Symbol)
			}
		}
		sb.WriteString("- **")
		sb.WriteString(header)
		sb.WriteString("**\n")
		if item.Summary != "" {
			sb.WriteString("  - Impact: ")
			sb.WriteString(strings.TrimSpace(item.Summary))
			sb.WriteString("\n")
		}
		if len(item.Callers) > 0 {
			sb.WriteString("  - Callers: ")
			sb.WriteString(strings.Join(limitStrings(item.Callers, 15), ", "))
			sb.WriteString("\n")
		}
		if len(item.Dependents) > 0 {
			sb.WriteString("  - Dependents: ")
			sb.WriteString(strings.Join(limitStrings(item.Dependents, 15), ", "))
			sb.WriteString("\n")
		}
	}
	return strings.TrimSpace(sb.String())
}

// FormatSASTFindingsForFiles renders SAST findings matching any path in files
// (or all findings if files is empty). Returns "" when nothing matches.
func (c *Context) FormatSASTFindingsForFiles(files []string) string {
	if c == nil || len(c.SASTFindings) == 0 {
		return ""
	}
	var matched []SASTFinding
	for _, f := range c.SASTFindings {
		if len(files) == 0 || f.Path == "" || pathInList(f.Path, files) {
			matched = append(matched, f)
		}
	}
	if len(matched) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("Static analysis findings to verify against the diff (confirm real bugs and avoid false positives):\n")
	for _, f := range matched {
		toolName := f.Tool
		if toolName == "" {
			toolName = "sast"
		}
		sev := f.Severity
		if sev == "" {
			sev = "info"
		}
		loc := f.Path
		if f.StartLine > 0 {
			if f.EndLine > f.StartLine {
				loc = fmt.Sprintf("%s:%d-%d", f.Path, f.StartLine, f.EndLine)
			} else {
				loc = fmt.Sprintf("%s:%d", f.Path, f.StartLine)
			}
		}
		rule := ""
		if f.RuleID != "" {
			rule = fmt.Sprintf(" (%s)", f.RuleID)
		}
		sb.WriteString(fmt.Sprintf("- [%s · %s]%s `%s`: %s\n", toolName, sev, rule, loc, strings.TrimSpace(f.Message)))
	}
	return strings.TrimSpace(sb.String())
}

// FormatTeamMemoriesForFiles renders active team conventions matching any path in files.
func (c *Context) FormatTeamMemoriesForFiles(files []string) string {
	if c == nil || len(c.TeamMemories) == 0 {
		return ""
	}
	var matched []TeamMemory
	for _, m := range c.TeamMemories {
		if m.isNegative() {
			continue
		}
		if strings.TrimSpace(m.RuleText) == "" {
			continue
		}
		if matchesAnyFile(m.PathGlob, files) {
			matched = append(matched, m)
		}
	}
	if len(matched) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("Learned team conventions and architectural context (treat as authoritative unless unsafe):\n")
	for _, m := range matched {
		scope := m.PathGlob
		if scope == "" {
			scope = "*"
		}
		sb.WriteString(fmt.Sprintf("- (`%s`) %s\n", scope, strings.TrimSpace(m.RuleText)))
	}
	return strings.TrimSpace(sb.String())
}

// FormatNegativeMemoriesForFiles renders negative/suppression memories for REVIEW_FILTER_TASK.
func (c *Context) FormatNegativeMemoriesForFiles(files []string) string {
	if c == nil {
		return ""
	}
	var matched []TeamMemory
	for _, m := range c.NegativeMemories {
		if strings.TrimSpace(m.RuleText) != "" && matchesAnyFile(m.PathGlob, files) {
			matched = append(matched, m)
		}
	}
	for _, m := range c.TeamMemories {
		if m.isNegative() && strings.TrimSpace(m.RuleText) != "" && matchesAnyFile(m.PathGlob, files) {
			matched = append(matched, m)
		}
	}
	if len(matched) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("Past team decisions and known false-positive patterns (remove comments that contradict these unless a protected-subject veto applies):\n")
	for _, m := range matched {
		scope := m.PathGlob
		if scope == "" {
			scope = "*"
		}
		sb.WriteString(fmt.Sprintf("- (`%s`) %s\n", scope, strings.TrimSpace(m.RuleText)))
	}
	return strings.TrimSpace(sb.String())
}

func (m TeamMemory) isNegative() bool {
	return m.Suppress || strings.EqualFold(strings.TrimSpace(m.Polarity), "negative")
}

func pathInList(target string, files []string) bool {
	normTarget := filepath.ToSlash(strings.TrimPrefix(target, "./"))
	for _, f := range files {
		if filepath.ToSlash(strings.TrimPrefix(f, "./")) == normTarget {
			return true
		}
	}
	return false
}

func matchesAnyFile(glob string, files []string) bool {
	g := strings.TrimSpace(glob)
	if g == "" || g == "*" || g == "**" || len(files) == 0 {
		return true
	}
	g = filepath.ToSlash(strings.TrimPrefix(g, "./"))
	for _, f := range files {
		norm := filepath.ToSlash(strings.TrimPrefix(f, "./"))
		if ok, err := doublestar.Match(g, norm); err == nil && ok {
			return true
		}
	}
	return false
}

func limitStrings(items []string, limit int) []string {
	if len(items) <= limit {
		return items
	}
	out := make([]string, 0, limit+1)
	out = append(out, items[:limit]...)
	out = append(out, fmt.Sprintf("... (+%d more)", len(items)-limit))
	return out
}
