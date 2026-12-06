// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSourceFile } from "../src/ast-parser";
import { CallerReference, GraphStore, IndexedChunkInput, SearchHit } from "../src/graph-store";
import { indexRepository } from "../src/repo-indexer";
import { parseSCIPIndexJSON } from "../src/scip-runner";
import { buildIndexerApp } from "../src/server";
import { ExtractedEdge, ExtractedNode } from "../src/ast-parser";

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return dot;
}

class InMemoryGraphStore implements GraphStore {
  nodes = new Map<string, ExtractedNode[]>(); // key: `${repoId}:${filePath}`
  edges = new Map<string, ExtractedEdge[]>();
  chunks = new Map<string, IndexedChunkInput[]>();
  lastSha = new Map<string, string>();

  async replaceFileIndex(
    repoId: string,
    filePath: string,
    nodes: ExtractedNode[],
    edges: ExtractedEdge[],
    chunks: IndexedChunkInput[]
  ) {
    const k = `${repoId}:${filePath}`;
    this.nodes.set(k, nodes);
    this.edges.set(k, edges);
    this.chunks.set(k, chunks);
  }

  async deleteFileIndex(repoId: string, filePath: string) {
    const k = `${repoId}:${filePath}`;
    this.nodes.delete(k);
    this.edges.delete(k);
    this.chunks.delete(k);
  }

  async updateLastIndexedSha(repoId: string, sha: string) {
    this.lastSha.set(repoId, sha);
  }

  async queryBlastRadius(repoId: string, paths: string[], _orgId?: string) {
    const items = [];
    for (const p of paths) {
      const fileNodes = this.nodes.get(`${repoId}:${p}`) || [];
      for (const n of fileNodes) {
        const callers: string[] = [];
        const dependents = new Set<string>();
        for (const [key, edgeList] of this.edges.entries()) {
          if (!key.startsWith(`${repoId}:`)) continue;
          const srcFile = key.slice(repoId.length + 1);
          if (srcFile === p) continue;
          for (const e of edgeList) {
            const idMatch = e.targetSymbolId && n.symbolId && e.targetSymbolId === n.symbolId;
            const nameMatch = !e.targetSymbolId && e.targetSymbol === n.symbolName;
            if (idMatch || nameMatch) {
              callers.push(`${srcFile}:${e.lineNumber}`);
              dependents.add(srcFile);
            }
          }
        }
        if (callers.length > 0) {
          items.push({ file: p, symbol: n.symbolName, kind: n.symbolKind, callers, dependents: Array.from(dependents) });
        }
      }
    }
    return items;
  }

  async queryCallers(repoId: string, symbol: string, filePath?: string): Promise<CallerReference[]> {
    const out: CallerReference[] = [];
    for (const [key, edgeList] of this.edges.entries()) {
      if (!key.startsWith(`${repoId}:`)) continue;
      const srcFile = key.slice(repoId.length + 1);
      if (filePath && srcFile === filePath) continue;
      for (const e of edgeList) {
        if (e.targetSymbol === symbol) {
          out.push({
            source_file: srcFile,
            source_symbol: e.sourceSymbol,
            target_symbol: e.targetSymbol,
            edge_kind: e.edgeKind,
            line_number: e.lineNumber,
          });
        }
      }
    }
    return out;
  }

  async semanticSearch(repoId: string, query: string, topK = 10): Promise<SearchHit[]> {
    const { localHashEmbedding } = await import("@quality/shared");
    const qVec = localHashEmbedding(query);
    const hits: SearchHit[] = [];
    for (const [key, chunkList] of this.chunks.entries()) {
      if (!key.startsWith(`${repoId}:`)) continue;
      const filePath = key.slice(repoId.length + 1);
      for (const c of chunkList) {
        hits.push({
          file_path: filePath,
          symbol_name: c.symbolName,
          start_line: c.startLine,
          end_line: c.endLine,
          content: c.content,
          score: cosineSim(qVec, c.embedding),
        });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

test("Tree-sitter AST parser extracts symbols and call edges across TS, Go, Python, Java, Rust", async () => {
  const ts = await parseSourceFile(
    "src/auth.ts",
    `import { decode } from "./jwt";\nexport function verifyToken(raw: string) { return decode(raw); }\n`
  );
  assert.ok(ts);
  assert.ok(ts.nodes.some((n) => n.symbolName === "verifyToken" && n.exported));
  assert.ok(ts.edges.some((e) => e.edgeKind === "calls" && e.targetSymbol === "decode"));
  assert.ok(ts.edges.some((e) => e.edgeKind === "imports"));

  const go = await parseSourceFile(
    "pkg/server.go",
    `package pkg\nimport "fmt"\nfunc HandleRequest() { fmt.Println("ok") }\n`
  );
  assert.ok(go);
  assert.ok(go.nodes.some((n) => n.symbolName === "HandleRequest" && n.exported));
  assert.ok(go.edges.some((e) => e.edgeKind === "calls" && e.targetSymbol === "Println"));

  const py = await parseSourceFile(
    "app/service.py",
    `from db import query\ndef load_user(uid):\n    return query(uid)\n`
  );
  assert.ok(py);
  assert.ok(py.nodes.some((n) => n.symbolName === "load_user"));
  assert.ok(py.edges.some((e) => e.edgeKind === "calls" && e.targetSymbol === "query"));

  const java = await parseSourceFile(
    "src/Main.java",
    `public class Main { public void run() { helper(); } }\n`
  );
  assert.ok(java);
  assert.ok(java.nodes.some((n) => n.symbolName === "Main" && n.symbolKind === "class"));
  assert.ok(java.nodes.some((n) => n.symbolName === "run" && n.symbolKind === "method"));
  assert.ok(java.edges.some((e) => e.edgeKind === "calls" && e.targetSymbol === "helper"));

  const rust = await parseSourceFile(
    "src/lib.rs",
    `pub struct Engine { port: u16 }\npub fn start_engine() { boot(); }\n`
  );
  assert.ok(rust);
  assert.ok(rust.nodes.some((n) => n.symbolName === "Engine"));
  assert.ok(rust.nodes.some((n) => n.symbolName === "start_engine"));

  // Receiver-type qualified symbol resolution avoids method-name collision
  const typedCaller = await parseSourceFile(
    "src/controller.ts",
    `import { AuthService } from "./auth";\nexport function run(req: any) {\n  const svc: AuthService = new AuthService();\n  return svc.handle(req);\n}\n`
  );
  assert.ok(typedCaller);
  const handleCall = typedCaller.edges.find((e) => e.targetSymbol === "handle");
  assert.ok(handleCall);
  assert.equal(handleCall.targetSymbolId, "src/auth#AuthService.handle");
});

test("parseSCIPIndexJSON resolves cross-file typed symbols and occurrences", () => {
  const parsed = parseSCIPIndexJSON({
    documents: [
      {
        relative_path: "pkg/auth.go",
        symbols: [{ symbol: "scip-go gomod app/pkg/auth Verify().", display_name: "Verify" }],
        occurrences: [{ range: [4, 5, 11], symbol: "scip-go gomod app/pkg/auth Verify().", symbol_roles: 1 }],
      },
      {
        relative_path: "cmd/main.go",
        occurrences: [{ range: [10, 2, 8], symbol: "scip-go gomod app/pkg/auth Verify().", symbol_roles: 0 }],
      },
    ],
  });
  assert.equal(parsed.get("pkg/auth.go")?.nodes[0].symbolId, "scip-go gomod app/pkg/auth Verify().");
  assert.equal(parsed.get("cmd/main.go")?.edges[0].targetSymbolId, "scip-go gomod app/pkg/auth Verify().");
});

test("indexRepository performs full + incremental indexing and internal HTTP API serves blast radius & callers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-indexer-test-"));
  const bareRepo = path.join(tmpDir, "remote.git");
  const seedRepo = path.join(tmpDir, "seed");
  execFileSync("git", ["init", "--bare", bareRepo]);
  execFileSync("git", ["clone", bareRepo, seedRepo]);
  execFileSync("git", ["-C", seedRepo, "config", "user.email", "idx@example.com"]);
  execFileSync("git", ["-C", seedRepo, "config", "user.name", "Idx"]);
  execFileSync("git", ["-C", seedRepo, "checkout", "-b", "main"]);

  fs.mkdirSync(path.join(seedRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(seedRepo, "src/auth.ts"), "export function verifyJwt(t: string) { return t.length > 0; }\n");
  fs.writeFileSync(path.join(seedRepo, "src/legacy.ts"), "export function oldFn() { return 1; }\n");
  execFileSync("git", ["-C", seedRepo, "add", "."]);
  execFileSync("git", ["-C", seedRepo, "commit", "-m", "init"]);
  const sha1 = execFileSync("git", ["-C", seedRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", seedRepo, "push", "origin", "main"]);

  const store = new InMemoryGraphStore();

  try {
    const fullRes = await indexRepository(
      {
        jobId: "idx-full",
        tenantId: "t1",
        installationId: 1,
        repoId: "repo-1",
        owner: "acme",
        repo: "app",
        fullName: "acme/app",
        defaultBranch: "main",
        afterSha: sha1,
        mode: "full",
      },
      { store, cloneUrlForRepo: () => bareRepo, workRoot: path.join(tmpDir, "work") }
    );
    assert.equal(fullRes.mode, "full");
    assert.equal(fullRes.indexedFiles, 2);

    // Push a second commit: add routes.ts calling verifyJwt, delete legacy.ts
    fs.writeFileSync(
      path.join(seedRepo, "src/routes.ts"),
      "import { verifyJwt } from './auth';\nexport function handle(t: string) { return verifyJwt(t); }\n"
    );
    fs.unlinkSync(path.join(seedRepo, "src/legacy.ts"));
    execFileSync("git", ["-C", seedRepo, "add", "-A"]);
    execFileSync("git", ["-C", seedRepo, "commit", "-m", "add routes, remove legacy"]);
    const sha2 = execFileSync("git", ["-C", seedRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", seedRepo, "push", "origin", "main"]);

    const incRes = await indexRepository(
      {
        jobId: "idx-inc",
        tenantId: "t1",
        installationId: 1,
        repoId: "repo-1",
        owner: "acme",
        repo: "app",
        fullName: "acme/app",
        defaultBranch: "main",
        beforeSha: sha1,
        afterSha: sha2,
        mode: "incremental",
      },
      { store, cloneUrlForRepo: () => bareRepo, workRoot: path.join(tmpDir, "work") }
    );
    assert.equal(incRes.mode, "incremental");
    assert.equal(incRes.indexedFiles, 1);
    assert.equal(incRes.deletedFiles, 1);
    assert.equal(store.nodes.has("repo-1:src/legacy.ts"), false);

    // Verify internal HTTP API
    const app = buildIndexerApp({ store, internalToken: "svc-secret" });
    const unauth = await app.inject({
      method: "POST",
      url: "/internal/graph/blast-radius",
      payload: { repo_id: "repo-1", paths: ["src/auth.ts"] },
    });
    assert.equal(unauth.statusCode, 401);

    const blast = await app.inject({
      method: "POST",
      url: "/internal/graph/blast-radius",
      headers: { authorization: "Bearer svc-secret" },
      payload: { repo_id: "repo-1", paths: ["src/auth.ts"] },
    });
    assert.equal(blast.statusCode, 200);
    assert.equal(blast.json().items[0].symbol, "verifyJwt");
    assert.ok(blast.json().items[0].dependents.includes("src/routes.ts"));

    const callers = await app.inject({
      method: "POST",
      url: "/internal/graph/callers",
      headers: { authorization: "Bearer svc-secret" },
      payload: { repo_id: "repo-1", symbol: "verifyJwt", path: "src/auth.ts" },
    });
    assert.equal(callers.statusCode, 200);
    assert.equal(callers.json().callers[0].source_file, "src/routes.ts");

    const search = await app.inject({
      method: "POST",
      url: "/internal/graph/search",
      headers: { authorization: "Bearer svc-secret" },
      payload: { repo_id: "repo-1", query: "verifyJwt token", top_k: 5 },
    });
    assert.equal(search.statusCode, 200);
    assert.ok(search.json().chunks.length >= 1);

    const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
    assert.equal(metricsRes.statusCode, 200);
    assert.ok(metricsRes.body.includes("quality_graph_queries_total"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
