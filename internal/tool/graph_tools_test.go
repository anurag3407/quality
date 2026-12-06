// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package tool

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHTTPGraphClientAndProviders(t *testing.T) {
	var seenAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/internal/graph/callers":
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			if req["symbol"] != "Verify" || req["repo_id"] != "org/repo" {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"callers":["handler.go:15"]}`))
		case "/internal/graph/blast-radius":
			_, _ = w.Write([]byte(`{"dependents":["service.go"]}`))
		case "/internal/graph/search":
			_, _ = w.Write([]byte(`{"chunks":[{"path":"auth.go","snippet":"func Verify()"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := NewHTTPGraphClient(srv.URL, "secret-token", "org/repo")
	reg := NewRegistry()
	RegisterGraphTools(reg, client)
	reg.Freeze()

	ctx := context.Background()

	p1, ok := reg.Get("graph_find_callers")
	if !ok {
		t.Fatal("graph_find_callers missing")
	}
	out, err := p1.Execute(ctx, map[string]any{"symbol": "Verify", "path": "auth.go"})
	if err != nil || !strings.Contains(out, "handler.go:15") {
		t.Fatalf("graph_find_callers = (%q, %v)", out, err)
	}
	if seenAuth != "Bearer secret-token" {
		t.Fatalf("Authorization = %q, want Bearer secret-token", seenAuth)
	}

	p2, ok := reg.Get("graph_impact_radius")
	if !ok {
		t.Fatal("graph_impact_radius missing")
	}
	out, err = p2.Execute(ctx, map[string]any{"path": "auth.go"})
	if err != nil || !strings.Contains(out, "service.go") {
		t.Fatalf("graph_impact_radius = (%q, %v)", out, err)
	}

	p3, ok := reg.Get("semantic_code_search")
	if !ok {
		t.Fatal("semantic_code_search missing")
	}
	out, err = p3.Execute(ctx, map[string]any{"query": "jwt token verification"})
	if err != nil || !strings.Contains(out, "func Verify()") {
		t.Fatalf("semantic_code_search = (%q, %v)", out, err)
	}
}

func TestGraphToolsGracefulFallbackAndValidation(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	client := NewHTTPGraphClient(srv.URL, "", "org/repo")
	ctx := context.Background()

	p1 := &GraphFindCallersProvider{Client: client}
	if _, err := p1.Execute(ctx, map[string]any{}); err == nil {
		t.Fatal("expected error for missing symbol")
	}
	out, err := p1.Execute(ctx, map[string]any{"symbol": "Foo"})
	if err != nil || !strings.Contains(out, "Fall back to built-in") {
		t.Fatalf("expected graceful fallback on HTTP 503, got (%q, %v)", out, err)
	}

	p2 := &GraphImpactRadiusProvider{Client: nil}
	if _, err := p2.Execute(ctx, map[string]any{}); err == nil {
		t.Fatal("expected error for missing path")
	}
	out, err = p2.Execute(ctx, map[string]any{"path": "a.go"})
	if err != nil || !strings.Contains(out, "Fall back to built-in") {
		t.Fatalf("expected graceful fallback on nil client, got (%q, %v)", out, err)
	}

	p3 := &SemanticCodeSearchProvider{Client: client}
	if _, err := p3.Execute(ctx, map[string]any{}); err == nil {
		t.Fatal("expected error for missing query")
	}
	out, err = p3.Execute(ctx, map[string]any{"query": "auth"})
	if err != nil || !strings.Contains(out, "Fall back to built-in") {
		t.Fatalf("expected graceful fallback on HTTP 503, got (%q, %v)", out, err)
	}
}
