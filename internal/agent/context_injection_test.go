// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/alibaba/open-code-review/internal/config/template"
	"github.com/alibaba/open-code-review/internal/llm"
	"github.com/alibaba/open-code-review/internal/model"
	"github.com/alibaba/open-code-review/internal/reviewcontext"
	"github.com/alibaba/open-code-review/internal/tool"
)

func TestPromptContextInjectionAndStripping(t *testing.T) {
	tpl, err := template.LoadDefault()
	if err != nil {
		t.Fatalf("LoadDefault: %v", err)
	}

	agEmpty := New(Args{
		RepoDir:  t.TempDir(),
		Template: *tpl,
		Model:    "test-model",
	})
	msgsEmpty := agEmpty.buildMainTaskMessages("rule", "other.go", "<file path=\"a.go\"></file>", "", "", "a.go")
	userEmpty := msgsEmpty[1].ExtractText()
	for _, unexpected := range []string{"{{blast_radius}}", "{{sast_findings}}", "{{team_memories}}", "Blast Radius", "Static Analysis", "Team Memories"} {
		if strings.Contains(userEmpty, unexpected) {
			t.Errorf("empty context leaked %q into MAIN_TASK prompt:\n%s", unexpected, userEmpty)
		}
	}

	rc := &reviewcontext.Context{
		BlastRadius: []reviewcontext.BlastRadiusItem{
			{File: "api/handler.go", Symbol: "Handle", Callers: []string{"router.go:10"}},
		},
		SASTFindings: []reviewcontext.SASTFinding{
			{Tool: "semgrep", Severity: "high", Path: "api/handler.go", StartLine: 15, Message: "missing check"},
		},
		TeamMemories: []reviewcontext.TeamMemory{
			{PathGlob: "api/**", RuleText: "Auth is verified in middleware"},
			{PathGlob: "api/**", RuleText: "Do not warn about missing rate limit", Polarity: "negative"},
		},
	}

	agWithCtx := New(Args{
		RepoDir:       t.TempDir(),
		Template:      *tpl,
		Model:         "test-model",
		ReviewContext: rc,
	})
	msgs := agWithCtx.buildMainTaskMessages("rule", "", "<file path=\"api/handler.go\"></file>", "plan", "", "api/handler.go")
	user := msgs[1].ExtractText()
	for _, want := range []string{
		"api/handler.go :: Handle",
		"router.go:10",
		"[semgrep · high]",
		"Auth is verified in middleware",
	} {
		if !strings.Contains(user, want) {
			t.Errorf("MAIN_TASK prompt missing %q:\n%s", want, user)
		}
	}
	if strings.Contains(user, "Do not warn about missing rate limit") {
		t.Errorf("negative memory should not appear in MAIN_TASK team_memories")
	}
}

type capturingFilterClient struct {
	requests []llm.ChatRequest
}

func (c *capturingFilterClient) CompletionsWithCtx(_ context.Context, req llm.ChatRequest) (*llm.ChatResponse, error) {
	c.requests = append(c.requests, req)
	argsBytes, _ := json.Marshal(map[string]any{"comment_ids": []string{"c-0"}, "analysis": []string{"c-0 contradicts team decision"}})
	return &llm.ChatResponse{
		Choices: []llm.Choice{{
			Message: llm.ResponseMessage{
				Role: "assistant",
				ToolCalls: []llm.ToolCall{{
					ID:   "call-1",
					Type: "function",
					Function: llm.FunctionCall{
						Name:      "report_incorrect_comments",
						Arguments: string(argsBytes),
					},
				}},
			},
		}},
	}, nil
}

func TestPlanAndFilterContextInjection(t *testing.T) {
	tpl, err := template.LoadDefault()
	if err != nil {
		t.Fatalf("LoadDefault: %v", err)
	}
	client := &capturingFilterClient{}
	collector := tool.NewCommentCollector()
	collector.Add(model.LlmComment{
		Path:    "api/handler.go",
		Content: "Missing per-handler rate limit",
	})

	rc := &reviewcontext.Context{
		BlastRadius: []reviewcontext.BlastRadiusItem{
			{File: "api/handler.go", Symbol: "Serve", Callers: []string{"main.go:5"}},
		},
		NegativeMemories: []reviewcontext.TeamMemory{
			{PathGlob: "api/**", RuleText: "Rate limiting is enforced at the edge gateway"},
		},
	}

	ag := New(Args{
		RepoDir:          t.TempDir(),
		Template:         *tpl,
		Model:            "test-model",
		LLMClient:        client,
		CommentCollector: collector,
		ReviewContext:    rc,
	})
	g := FileGroup{
		Label: "api",
		Diffs: []model.Diff{{NewPath: "api/handler.go", Diff: "+func Serve() {}"}},
	}

	if _, err := ag.executeGroupPlanPhase(context.Background(), g, "<file path=\"api/handler.go\"></file>", "", "rule"); err != nil {
		t.Fatalf("executeGroupPlanPhase: %v", err)
	}
	if len(client.requests) != 1 {
		t.Fatalf("expected 1 plan request, got %d", len(client.requests))
	}
	planUser := client.requests[0].Messages[1].ExtractText()
	if !strings.Contains(planUser, "api/handler.go :: Serve") {
		t.Errorf("PLAN_TASK prompt missing blast radius:\n%s", planUser)
	}

	ag.executeGroupReviewFilter(context.Background(), g, nil)
	if len(client.requests) != 2 {
		t.Fatalf("expected 2 total requests, got %d", len(client.requests))
	}
	filterUser := client.requests[1].Messages[1].ExtractText()
	if !strings.Contains(filterUser, "Rate limiting is enforced at the edge gateway") {
		t.Errorf("REVIEW_FILTER_TASK prompt missing negative memories:\n%s", filterUser)
	}
	if got := collector.CommentsForPath("api/handler.go"); len(got) != 0 {
		t.Errorf("expected comment c-0 to be removed, still have %d", len(got))
	}
}
