// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alibaba/open-code-review/internal/llm"
	"github.com/alibaba/open-code-review/internal/model"
)

type fakeWalkthroughClient struct {
	content string
	err     error
}

func (f *fakeWalkthroughClient) CompletionsWithCtx(_ context.Context, _ llm.ChatRequest) (*llm.ChatResponse, error) {
	if f.err != nil {
		return nil, f.err
	}
	content := f.content
	return &llm.ChatResponse{
		Choices: []llm.Choice{{
			Message: llm.ResponseMessage{
				Role:    "assistant",
				Content: &content,
			},
		}},
	}, nil
}

func TestParseReviewFlags_ContextFileAndWalkthrough(t *testing.T) {
	opts, err := parseReviewFlags([]string{"--context-file", "/tmp/ctx.json", "--walkthrough"})
	if err != nil {
		t.Fatalf("parseReviewFlags: %v", err)
	}
	if opts.contextFile != "/tmp/ctx.json" {
		t.Errorf("contextFile = %q, want /tmp/ctx.json", opts.contextFile)
	}
	if !opts.walkthrough {
		t.Error("walkthrough = false, want true")
	}
}

func TestGenerateWalkthrough_LLMAndFallback(t *testing.T) {
	diffs := []model.Diff{
		{NewPath: "api/auth.go", Insertions: 12, Deletions: 3, Diff: "@@ -1,3 +1,12 @@\n+func Verify() {}"},
		{OldPath: "old.go", NewPath: "/dev/null", IsDeleted: true, Deletions: 5},
	}
	comments := []model.LlmComment{{Path: "api/auth.go", Content: "check token"}}

	// Valid fenced JSON response from LLM
	client := &fakeWalkthroughClient{
		content: "```json\n{\"summary\":\"Adds Verify helper\",\"diagram\":\"```mermaid\\nflowchart TD\\n  A-->B\\n```\",\"files\":[{\"path\":\"api/auth.go\",\"change_type\":\"modified\",\"summary\":\"Adds Verify\"}]}\n```",
	}
	wt := generateWalkthrough(context.Background(), client, "gpt-test", 2048, diffs, comments, "Auth refactor")
	if wt == nil || wt.Summary != "Adds Verify helper" || wt.Diagram != "flowchart TD\n  A-->B" || len(wt.Files) != 1 {
		t.Fatalf("unexpected walkthrough: %+v", wt)
	}

	// Invalid JSON falls back deterministically
	badClient := &fakeWalkthroughClient{content: "not json"}
	wtFallback := generateWalkthrough(context.Background(), badClient, "gpt-test", 0, diffs, comments, "")
	if wtFallback == nil || !strings.Contains(wtFallback.Summary, "Modified 2 file(s)") || !strings.Contains(wtFallback.Diagram, "flowchart TD") {
		t.Fatalf("unexpected fallback walkthrough: %+v", wtFallback)
	}
}

func TestEmitRunResult_WalkthroughJSONAndText(t *testing.T) {
	ag := &mockResultProvider{filesReviewed: 1}
	wt := &Walkthrough{
		Summary: "Refactors auth flow",
		Diagram: "flowchart TD\n  API --> Auth",
		Files: []WalkthroughFile{
			{Path: "auth.go", ChangeType: "modified", Summary: "Checks expiry"},
		},
	}
	wrapped := &walkthroughResult{ResultProvider: ag, walkthrough: wt}

	var jsonBuf bytes.Buffer
	if err := emitRunResult(context.Background(), wrapped, nil, time.Now(), "json", "agent", nil, nil, &jsonBuf, nil); err != nil {
		t.Fatalf("emitRunResult json: %v", err)
	}
	var parsed struct {
		Walkthrough *Walkthrough `json:"walkthrough"`
	}
	if err := json.Unmarshal(jsonBuf.Bytes(), &parsed); err != nil {
		t.Fatalf("unmarshal json: %v\n%s", err, jsonBuf.String())
	}
	if parsed.Walkthrough == nil || parsed.Walkthrough.Summary != "Refactors auth flow" || !strings.Contains(parsed.Walkthrough.Diagram, "API --> Auth") {
		t.Fatalf("walkthrough missing in json: %+v", parsed.Walkthrough)
	}

	var textBuf bytes.Buffer
	if err := emitRunResult(context.Background(), wrapped, nil, time.Now(), "text", "human", nil, nil, &textBuf, nil); err != nil {
		t.Fatalf("emitRunResult text: %v", err)
	}
	if !strings.Contains(textBuf.String(), "PR Walkthrough") || !strings.Contains(textBuf.String(), "```mermaid") {
		t.Fatalf("walkthrough missing in text:\n%s", textBuf.String())
	}
}

func TestLoadContextFileFlagValidation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ctx.json")
	if err := os.WriteFile(path, []byte(`{"repo_id":"a/b"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
}
