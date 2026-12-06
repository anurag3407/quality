// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/alibaba/open-code-review/internal/llm"
	"github.com/alibaba/open-code-review/internal/llmloop"
	"github.com/alibaba/open-code-review/internal/model"
)

// Walkthrough contains a high-level PR summary, Mermaid impact diagram, and per-file summaries.
type Walkthrough struct {
	Summary string            `json:"summary"`
	Diagram string            `json:"diagram,omitempty"`
	Files   []WalkthroughFile `json:"files,omitempty"`
}

// WalkthroughFile summarizes the change in a single reviewed file.
type WalkthroughFile struct {
	Path       string `json:"path"`
	ChangeType string `json:"change_type"`
	Summary    string `json:"summary"`
}

type walkthroughProvider interface {
	Walkthrough() *Walkthrough
}

type walkthroughResult struct {
	ResultProvider
	walkthrough *Walkthrough
}

func (w *walkthroughResult) Walkthrough() *Walkthrough {
	return w.walkthrough
}

func generateWalkthrough(
	ctx context.Context,
	client llm.LLMClient,
	modelName string,
	maxTokens int,
	diffs []model.Diff,
	comments []model.LlmComment,
	background string,
) *Walkthrough {
	if len(diffs) == 0 {
		return nil
	}
	fallback := deterministicWalkthrough(diffs, comments)
	if client == nil || modelName == "" {
		return fallback
	}

	wtCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	var sb strings.Builder
	sb.WriteString("Changed files:\n")
	for _, d := range diffs {
		p := walkthroughPath(d)
		sb.WriteString(fmt.Sprintf("- %s (%s, +%d/-%d)\n", p, walkthroughChangeType(d), d.Insertions, d.Deletions))
		snippet := d.Diff
		if len(snippet) > 1500 {
			snippet = snippet[:1500] + "\n... (truncated)"
		}
		sb.WriteString(snippet)
		sb.WriteString("\n\n")
	}
	if strings.TrimSpace(background) != "" {
		sb.WriteString("Requirement background:\n")
		sb.WriteString(background)
		sb.WriteString("\n\n")
	}
	if len(comments) > 0 {
		sb.WriteString(fmt.Sprintf("Review findings count: %d\n", len(comments)))
	}

	if maxTokens <= 0 || maxTokens > 4096 {
		maxTokens = 4096
	}

	resp, err := client.CompletionsWithCtx(wtCtx, llm.ChatRequest{
		Model:     modelName,
		MaxTokens: maxTokens,
		Messages: []llm.Message{
			llm.NewTextMessage("system", "You summarize pull requests concisely. Respond with strict JSON matching {\"summary\": string, \"diagram\": string, \"files\": [{\"path\": string, \"change_type\": string, \"summary\": string}]}. For \"diagram\", output valid Mermaid flowchart TD syntax (without outer markdown fences) showing the changed modules and call/data flow. Keep file summaries to one sentence each."),
			llm.NewTextMessage("user", sb.String()),
		},
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[quality] warning: walkthrough LLM pass failed (%v); using deterministic summary\n", err)
		return fallback
	}

	parsed, err := parseWalkthroughJSON(resp.Content(), fallback)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[quality] warning: walkthrough parse failed (%v); using deterministic summary\n", err)
		return fallback
	}
	return parsed
}

func parseWalkthroughJSON(raw string, fallback *Walkthrough) (*Walkthrough, error) {
	cleaned := strings.TrimSpace(llmloop.StripMarkdownFences(raw))
	if cleaned == "" {
		return nil, fmt.Errorf("empty walkthrough response")
	}
	var wt Walkthrough
	if err := json.Unmarshal([]byte(cleaned), &wt); err != nil {
		return nil, err
	}
	if strings.TrimSpace(wt.Summary) == "" {
		wt.Summary = fallback.Summary
	}
	if strings.TrimSpace(wt.Diagram) == "" {
		wt.Diagram = fallback.Diagram
	} else {
		wt.Diagram = stripMermaidFence(wt.Diagram)
	}
	if len(wt.Files) == 0 {
		wt.Files = fallback.Files
	}
	return &wt, nil
}

func stripMermaidFence(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```mermaid") {
		s = strings.TrimPrefix(s, "```mermaid")
		s = strings.TrimSpace(s)
		s = strings.TrimSuffix(s, "```")
		return strings.TrimSpace(s)
	}
	if strings.HasPrefix(s, "```") {
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			s = s[nl+1:]
		}
		s = strings.TrimSuffix(strings.TrimSpace(s), "```")
		return strings.TrimSpace(s)
	}
	return s
}

func deterministicWalkthrough(diffs []model.Diff, comments []model.LlmComment) *Walkthrough {
	files := make([]WalkthroughFile, 0, len(diffs))
	var diagram strings.Builder
	diagram.WriteString("flowchart TD\n")
	diagram.WriteString("  PR[\"Pull Request Changes\"]\n")

	var totalIns, totalDel int64
	for i, d := range diffs {
		totalIns += d.Insertions
		totalDel += d.Deletions
		p := walkthroughPath(d)
		ct := walkthroughChangeType(d)
		files = append(files, WalkthroughFile{
			Path:       p,
			ChangeType: ct,
			Summary:    fmt.Sprintf("%s (+%d/-%d lines)", ct, d.Insertions, d.Deletions),
		})
		if i < 20 {
			nodeID := fmt.Sprintf("F%d", i)
			safeLabel := strings.ReplaceAll(p, "\"", "'")
			diagram.WriteString(fmt.Sprintf("  PR --> %s[\"%s\"]\n", nodeID, safeLabel))
		}
	}

	return &Walkthrough{
		Summary: fmt.Sprintf("Modified %d file(s) (+%d/-%d lines) with %d review finding(s).",
			len(diffs), totalIns, totalDel, len(comments)),
		Diagram: strings.TrimSpace(diagram.String()),
		Files:   files,
	}
}

func walkthroughPath(d model.Diff) string {
	if d.NewPath != "" && d.NewPath != "/dev/null" {
		return d.NewPath
	}
	return d.OldPath
}

func walkthroughChangeType(d model.Diff) string {
	switch {
	case d.IsNew:
		return "added"
	case d.IsDeleted:
		return "deleted"
	case d.IsRenamed:
		return "renamed"
	default:
		return "modified"
	}
}

func outputWalkthroughText(out io.Writer, wt *Walkthrough) {
	if wt == nil {
		return
	}
	fmt.Fprintln(out, "\n──────── PR Walkthrough ────────")
	if wt.Summary != "" {
		fmt.Fprintf(out, "%s\n", sanitizeTerminal(wt.Summary))
	}
	if len(wt.Files) > 0 {
		fmt.Fprintln(out, "\nFiles:")
		for _, f := range wt.Files {
			fmt.Fprintf(out, "- %s (%s): %s\n", sanitizeTerminal(f.Path), sanitizeTerminal(f.ChangeType), sanitizeTerminal(f.Summary))
		}
	}
	if wt.Diagram != "" {
		fmt.Fprintf(out, "\n```mermaid\n%s\n```\n", sanitizeTerminal(wt.Diagram))
	}
}
