// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

package tool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// GraphToolNames lists the read-only graph/index tools exposed when a graph endpoint is configured.
var GraphToolNames = []string{
	GraphFindCallers.Name(),
	GraphImpactRadius.Name(),
	SemanticCodeSearch.Name(),
}

// GraphClient queries the persistent repository AST/call-graph and semantic index service.
type GraphClient interface {
	FindCallers(ctx context.Context, symbol, path string) (string, error)
	ImpactRadius(ctx context.Context, path string) (string, error)
	SemanticSearch(ctx context.Context, query string) (string, error)
}

// HTTPGraphClient calls the internal indexer HTTP endpoints over JSON.
type HTTPGraphClient struct {
	Endpoint   string
	Token      string
	RepoID     string
	HTTPClient *http.Client
}

// NewHTTPGraphClient constructs a GraphClient targeting endpoint with an optional bearer token.
func NewHTTPGraphClient(endpoint, token, repoID string) *HTTPGraphClient {
	return &HTTPGraphClient{
		Endpoint: strings.TrimRight(strings.TrimSpace(endpoint), "/"),
		Token:    strings.TrimSpace(token),
		RepoID:   strings.TrimSpace(repoID),
		HTTPClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

func (c *HTTPGraphClient) postJSON(ctx context.Context, route string, payload any) (string, error) {
	if c == nil || c.Endpoint == "" {
		return "", fmt.Errorf("graph endpoint not configured")
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.Endpoint+route, bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	client := c.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("request %s: %w", route, err)
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", fmt.Errorf("read response %s: %w", route, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("graph service %s returned HTTP %d: %s", route, resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	return strings.TrimSpace(string(respBytes)), nil
}

func (c *HTTPGraphClient) FindCallers(ctx context.Context, symbol, path string) (string, error) {
	return c.postJSON(ctx, "/internal/graph/callers", map[string]any{
		"repo_id": c.RepoID,
		"symbol":  symbol,
		"path":    path,
	})
}

func (c *HTTPGraphClient) ImpactRadius(ctx context.Context, path string) (string, error) {
	return c.postJSON(ctx, "/internal/graph/blast-radius", map[string]any{
		"repo_id": c.RepoID,
		"paths":   []string{path},
	})
}

func (c *HTTPGraphClient) SemanticSearch(ctx context.Context, query string) (string, error) {
	return c.postJSON(ctx, "/internal/graph/search", map[string]any{
		"repo_id": c.RepoID,
		"query":   query,
		"top_k":   10,
	})
}

func graphFallbackWarning(toolName string, err error) string {
	// Return a non-error fallback string so tool-failure streak logic does not
	// abort the review when the optional graph indexer is down.
	fmt.Fprintf(os.Stderr, "[quality] WARNING: %s unavailable (%v); continuing with built-in tools\n", toolName, err)
	return fmt.Sprintf("Graph index service unavailable (%v). Fall back to built-in `code_search`, `file_find`, and `file_read`.", err)
}

// GraphFindCallersProvider implements graph_find_callers.
type GraphFindCallersProvider struct {
	Client GraphClient
}

func (p *GraphFindCallersProvider) Tool() Tool { return GraphFindCallers }

func (p *GraphFindCallersProvider) Execute(ctx context.Context, args map[string]any) (string, error) {
	symbol, _ := args["symbol"].(string)
	symbol = strings.TrimSpace(symbol)
	if symbol == "" {
		return "", fmt.Errorf("symbol is required")
	}
	path, _ := args["path"].(string)
	if p.Client == nil {
		return graphFallbackWarning(GraphFindCallers.Name(), fmt.Errorf("graph client not configured")), nil
	}
	res, err := p.Client.FindCallers(ctx, symbol, strings.TrimSpace(path))
	if err != nil {
		return graphFallbackWarning(GraphFindCallers.Name(), err), nil
	}
	if res == "" {
		return "No callers found in repository graph.", nil
	}
	return res, nil
}

// GraphImpactRadiusProvider implements graph_impact_radius.
type GraphImpactRadiusProvider struct {
	Client GraphClient
}

func (p *GraphImpactRadiusProvider) Tool() Tool { return GraphImpactRadius }

func (p *GraphImpactRadiusProvider) Execute(ctx context.Context, args map[string]any) (string, error) {
	path, _ := args["path"].(string)
	path = strings.TrimSpace(path)
	if path == "" {
		return "", fmt.Errorf("path is required")
	}
	if p.Client == nil {
		return graphFallbackWarning(GraphImpactRadius.Name(), fmt.Errorf("graph client not configured")), nil
	}
	res, err := p.Client.ImpactRadius(ctx, path)
	if err != nil {
		return graphFallbackWarning(GraphImpactRadius.Name(), err), nil
	}
	if res == "" {
		return "No downstream dependents found in repository graph.", nil
	}
	return res, nil
}

// SemanticCodeSearchProvider implements semantic_code_search.
type SemanticCodeSearchProvider struct {
	Client GraphClient
}

func (p *SemanticCodeSearchProvider) Tool() Tool { return SemanticCodeSearch }

func (p *SemanticCodeSearchProvider) Execute(ctx context.Context, args map[string]any) (string, error) {
	query, _ := args["query"].(string)
	query = strings.TrimSpace(query)
	if query == "" {
		return "", fmt.Errorf("query is required")
	}
	if p.Client == nil {
		return graphFallbackWarning(SemanticCodeSearch.Name(), fmt.Errorf("graph client not configured")), nil
	}
	res, err := p.Client.SemanticSearch(ctx, query)
	if err != nil {
		return graphFallbackWarning(SemanticCodeSearch.Name(), err), nil
	}
	if res == "" {
		return "No semantic matches found in repository index.", nil
	}
	return res, nil
}

// RegisterGraphTools registers all three read-only graph tools using client.
func RegisterGraphTools(reg *Registry, client GraphClient) {
	if reg == nil {
		return
	}
	reg.Register(&GraphFindCallersProvider{Client: client})
	reg.Register(&GraphImpactRadiusProvider{Client: client})
	reg.Register(&SemanticCodeSearchProvider{Client: client})
}
