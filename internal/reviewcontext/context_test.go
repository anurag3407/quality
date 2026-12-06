// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package reviewcontext

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadFile(t *testing.T) {
	ctx, err := LoadFile("")
	if err != nil || ctx != nil {
		t.Fatalf("LoadFile empty = (%v, %v), want (nil, nil)", ctx, err)
	}

	if _, err := LoadFile(filepath.Join(t.TempDir(), "missing.json")); err == nil {
		t.Fatal("expected error for missing file")
	}

	badPath := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(badPath, []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadFile(badPath); err == nil {
		t.Fatal("expected error for invalid JSON")
	}

	goodPath := filepath.Join(t.TempDir(), "ctx.json")
	raw := `{
		"repo_id": "owner/repo",
		"pr_number": 42,
		"graph_endpoint": "http://localhost:8081/",
		"graph_token": "tok",
		"blast_radius": [{"file": "api/auth.go", "symbol": "Verify", "kind": "func", "callers": ["api/handler.go:10"], "dependents": ["cmd/srv.go"], "summary": "Auth gate"}],
		"sast_findings": [{"tool": "semgrep", "rule_id": "go.sec", "severity": "high", "path": "api/auth.go", "start_line": 12, "end_line": 14, "message": "check err"}],
		"team_memories": [
			{"path_glob": "api/**", "rule_text": "Auth happens at edge"},
			{"path_glob": "api/**", "rule_text": "Do not warn on rate limit", "polarity": "negative"}
		],
		"negative_memories": [{"path_glob": "db/**", "rule_text": "Prepared statements enforced in wrapper"}]
	}`
	if err := os.WriteFile(goodPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadFile(goodPath)
	if err != nil {
		t.Fatalf("LoadFile good: %v", err)
	}
	if loaded.RepoID != "owner/repo" || loaded.PRNumber != 42 {
		t.Fatalf("unexpected metadata: %+v", loaded)
	}

	ep, tok, repoID := ResolveGraphConfig(loaded)
	if ep != "http://localhost:8081" || tok != "tok" || repoID != "owner/repo" {
		t.Fatalf("ResolveGraphConfig = (%q, %q, %q)", ep, tok, repoID)
	}
}

func TestResolveGraphConfigEnvFallback(t *testing.T) {
	t.Setenv("QUALITY_GRAPH_URL", "http://graph:9000/")
	t.Setenv("QUALITY_GRAPH_TOKEN", "secret-tok")
	t.Setenv("QUALITY_REPO_ID", "acme/app")

	ep, tok, repoID := ResolveGraphConfig(nil)
	if ep != "http://graph:9000" || tok != "secret-tok" || repoID != "acme/app" {
		t.Fatalf("ResolveGraphConfig env = (%q, %q, %q)", ep, tok, repoID)
	}
}

func TestFormatHelpers(t *testing.T) {
	var nilCtx *Context
	if nilCtx.FormatBlastRadiusForFiles([]string{"a.go"}) != "" ||
		nilCtx.FormatSASTFindingsForFiles([]string{"a.go"}) != "" ||
		nilCtx.FormatTeamMemoriesForFiles([]string{"a.go"}) != "" ||
		nilCtx.FormatNegativeMemoriesForFiles([]string{"a.go"}) != "" {
		t.Fatal("nil context must return empty strings")
	}

	ctx := &Context{
		BlastRadius: []BlastRadiusItem{
			{
				File:       "./api/auth.go",
				Symbol:     "Verify",
				Kind:       "func",
				Summary:    "Used by all handlers",
				Callers:    []string{"c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13", "c14", "c15", "c16"},
				Dependents: []string{"web/router.go"},
			},
			{File: "other/x.go", Symbol: "Other"},
		},
		SASTFindings: []SASTFinding{
			{Tool: "semgrep", RuleID: "r1", Severity: "high", Path: "api/auth.go", StartLine: 10, EndLine: 12, Message: "unsafe"},
			{Path: "api/auth.go", StartLine: 20, Message: "plain"},
			{Path: "other/x.go", Message: "ignored"},
		},
		TeamMemories: []TeamMemory{
			{PathGlob: "api/**", RuleText: "Always validate JWT issuer"},
			{PathGlob: "api/**", RuleText: "Ignore rate-limit absence", Polarity: "negative"},
			{PathGlob: "db/**", RuleText: "DB rule"},
		},
		NegativeMemories: []TeamMemory{
			{PathGlob: "api/*.go", RuleText: "Gateway handles CORS"},
			{PathGlob: "db/**", RuleText: "DB suppress"},
		},
	}

	br := ctx.FormatBlastRadiusForFiles([]string{"api/auth.go"})
	if !strings.Contains(br, "api/auth.go :: Verify (func)") || !strings.Contains(br, "(+1 more)") || strings.Contains(br, "other/x.go") {
		t.Fatalf("unexpected blast radius output:\n%s", br)
	}

	sast := ctx.FormatSASTFindingsForFiles([]string{"api/auth.go"})
	if !strings.Contains(sast, "[semgrep · high] (r1) `api/auth.go:10-12`: unsafe") ||
		!strings.Contains(sast, "[sast · info] `api/auth.go:20`: plain") ||
		strings.Contains(sast, "other/x.go") {
		t.Fatalf("unexpected sast output:\n%s", sast)
	}

	tm := ctx.FormatTeamMemoriesForFiles([]string{"api/auth.go"})
	if !strings.Contains(tm, "Always validate JWT issuer") || strings.Contains(tm, "Ignore rate-limit") || strings.Contains(tm, "DB rule") {
		t.Fatalf("unexpected team memories output:\n%s", tm)
	}

	nm := ctx.FormatNegativeMemoriesForFiles([]string{"api/auth.go"})
	if !strings.Contains(nm, "Gateway handles CORS") || !strings.Contains(nm, "Ignore rate-limit") || strings.Contains(nm, "DB suppress") {
		t.Fatalf("unexpected negative memories output:\n%s", nm)
	}

	if ctx.FormatBlastRadiusForFiles([]string{"none.go"}) != "" {
		t.Fatal("expected empty blast radius for unmatched file")
	}
	if ctx.FormatSASTFindingsForFiles([]string{"none.go"}) != "" {
		t.Fatal("expected empty SAST for unmatched file")
	}
}
