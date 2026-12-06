// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;

export type SupportedLanguage = "typescript" | "tsx" | "javascript" | "go" | "python" | "java" | "rust";

export interface ExtractedNode {
  symbolId: string;
  symbolName: string;
  symbolKind: string;
  packageName?: string;
  signature: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface ExtractedEdge {
  sourceSymbol: string;
  sourceSymbolId?: string;
  targetSymbol: string;
  targetSymbolId?: string;
  edgeKind: "imports" | "calls" | "type_ref";
  lineNumber: number;
}

export interface ExtractedChunk {
  symbolName: string;
  startLine: number;
  endLine: number;
  content: string;
  contentSha256?: string;
}

export interface ProjectPathResolver {
  resolveImport(fromFile: string, specifier: string): string;
}

export interface ParsedFileGraph {
  language: SupportedLanguage;
  packageName: string;
  nodes: ExtractedNode[];
  edges: ExtractedEdge[];
  chunks: ExtractedChunk[];
}

const EXT_TO_LANG: Record<string, SupportedLanguage> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".go": "go",
  ".py": "python",
  ".java": "java",
  ".rs": "rust",
};

const LANG_WASM_NAME: Record<SupportedLanguage, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  go: "tree-sitter-go.wasm",
  python: "tree-sitter-python.wasm",
  java: "tree-sitter-java.wasm",
  rust: "tree-sitter-rust.wasm",
};

export function detectLanguage(filePath: string): SupportedLanguage | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_LANG[ext] || null;
}

let parserInitialized = false;
const loadedLanguages = new Map<SupportedLanguage, Parser.Language>();

async function ensureLanguage(lang: SupportedLanguage): Promise<Parser.Language> {
  if (!parserInitialized) {
    await Parser.init();
    parserInitialized = true;
  }
  const cached = loadedLanguages.get(lang);
  if (cached) return cached;

  const wasmDir = path.dirname(require.resolve("tree-sitter-wasms/package.json"));
  const wasmPath = path.join(wasmDir, "out", LANG_WASM_NAME[lang]);
  const loaded = await Parser.Language.load(wasmPath);
  loadedLanguages.set(lang, loaded);
  return loaded;
}

const SYMBOL_NODE_TYPES = new Set([
  "function_declaration",
  "method_definition",
  "class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "arrow_function",
  "method_declaration",
  "type_spec",
  "function_definition",
  "class_definition",
  "function_item",
  "struct_item",
  "enum_item",
  "trait_item",
  "impl_item",
]);

const CONTAINER_NODE_TYPES = new Set([
  "class_declaration",
  "class_definition",
  "interface_declaration",
  "trait_item",
  "impl_item",
  "struct_item",
]);

const IMPORT_NODE_TYPES = new Set([
  "import_statement",
  "import_declaration",
  "import_spec",
  "import_from_statement",
  "use_declaration",
]);

const CALL_NODE_TYPES = new Set(["call_expression", "call", "method_invocation"]);

function extractSymbolName(node: SyntaxNode): string {
  const nameNode =
    node.childForFieldName("name") ||
    node.childForFieldName("declarator") ||
    node.childForFieldName("type");
  if (nameNode) {
    if (nameNode.type === "type_identifier" || nameNode.type === "identifier") {
      return nameNode.text;
    }
    const idChild = nameNode.descendantsOfType?.("identifier")?.[0];
    if (idChild) return idChild.text;
    return nameNode.text.split(/[\s(<{]/)[0] || "";
  }
  if (node.type === "arrow_function" && node.parent?.type === "variable_declarator") {
    return node.parent.childForFieldName("name")?.text || "";
  }
  return "";
}

function classifySymbolKind(node: SyntaxNode): string {
  switch (node.type) {
    case "function_declaration":
    case "function_definition":
    case "function_item":
    case "arrow_function":
      return "function";
    case "method_definition":
    case "method_declaration":
      return "method";
    case "class_declaration":
    case "class_definition":
      return "class";
    case "interface_declaration":
    case "trait_item":
      return "interface";
    case "struct_item":
    case "type_spec":
    case "type_alias_declaration":
    case "enum_item":
    case "impl_item":
      return "type";
    default:
      return "symbol";
  }
}

function isNodeExported(node: SyntaxNode, symbolName: string, lang: SupportedLanguage): boolean {
  if (lang === "go") return /^[A-Z]/.test(symbolName);
  if (lang === "python") return !symbolName.startsWith("_");
  let cur: SyntaxNode | null = node;
  while (cur) {
    if (cur.type === "export_statement" || cur.type === "visibility_modifier") return true;
    if (cur.text && /^(export|pub|public)\b/.test(cur.text)) return true;
    cur = cur.parent;
  }
  return false;
}

function stripScriptExt(p: string): string {
  return p.replace(/\.(m?ts|tsx|m?js|jsx|cts|cjs)$/i, "");
}

export function isMinifiedOrGenerated(filePath: string, source: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".min.js") || lower.endsWith(".min.css") || lower.includes("generated.")) {
    return true;
  }
  const head = source.slice(0, 600);
  if (/Code generated by|DO NOT EDIT|@generated\b/i.test(head)) {
    return true;
  }
  const sampleLines = source.slice(0, 8192).split(/\r?\n/);
  if (sampleLines.length > 0) {
    const avgLen = sampleLines.reduce((acc, l) => acc + l.length, 0) / sampleLines.length;
    if (avgLen > 500) return true;
  }
  return false;
}

export async function loadProjectPathResolver(repoDir: string): Promise<ProjectPathResolver> {
  const aliasRules: Array<{ prefix: string; wildcard: boolean; targetBase: string }> = [];
  let baseUrl = "";

  // 1. Read tsconfig.json compilerOptions.baseUrl and paths.
  try {
    const rawTs = await fs.readFile(path.join(repoDir, "tsconfig.json"), "utf8");
    const stripped = rawTs.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(stripped) as {
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
    };
    baseUrl = (parsed.compilerOptions?.baseUrl || ".").replace(/^\.\//, "");
    const pathsCfg = parsed.compilerOptions?.paths || {};
    for (const [alias, targets] of Object.entries(pathsCfg)) {
      const firstTarget = targets?.[0];
      if (!firstTarget) continue;
      const wildcard = alias.endsWith("/*");
      const prefix = wildcard ? alias.slice(0, -1) : alias;
      const cleanTarget = firstTarget.replace(/\*$/, "").replace(/^\.\//, "");
      const joined = baseUrl && baseUrl !== "." ? path.posix.join(baseUrl, cleanTarget) : cleanTarget;
      aliasRules.push({ prefix, wildcard, targetBase: stripScriptExt(joined) });
    }
  } catch {
    // Missing or non-JSON tsconfig is fine.
  }

  // 2. Discover monorepo workspace packages (`packages/*/package.json` or root workspaces globs).
  try {
    const pkgRaw = await fs.readFile(path.join(repoDir, "package.json"), "utf8");
    const rootPkg = JSON.parse(pkgRaw) as { workspaces?: string[] | { packages?: string[] } };
    const wsGlobs = Array.isArray(rootPkg.workspaces)
      ? rootPkg.workspaces
      : Array.isArray(rootPkg.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];
    for (const g of wsGlobs) {
      const baseDir = g.replace(/\/\*+$/, "").replace(/^\.\//, "");
      const absBase = path.join(repoDir, baseDir);
      const entries = await fs.readdir(absBase, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const subPkgPath = path.join(absBase, e.name, "package.json");
        const subRaw = await fs.readFile(subPkgPath, "utf8").catch(() => "");
        if (!subRaw) continue;
        try {
          const subPkg = JSON.parse(subRaw) as { name?: string; main?: string; module?: string };
          if (!subPkg.name) continue;
          const entryFile = (subPkg.module || subPkg.main || "src/index").replace(/^\.\//, "");
          const pkgRelDir = path.posix.join(baseDir, e.name);
          aliasRules.push({
            prefix: `${subPkg.name}/`,
            wildcard: true,
            targetBase: `${pkgRelDir}/`,
          });
          aliasRules.push({
            prefix: subPkg.name,
            wildcard: false,
            targetBase: stripScriptExt(path.posix.join(pkgRelDir, entryFile)),
          });
        } catch {
          // Ignore malformed sub-package JSON.
        }
      }
    }
  } catch {
    // Root package.json absent or invalid.
  }

  return {
    resolveImport(fromFile: string, specifier: string): string {
      if (specifier.startsWith(".")) {
        const dir = path.posix.dirname(fromFile);
        return stripScriptExt(path.posix.normalize(path.posix.join(dir, specifier)));
      }
      for (const rule of aliasRules) {
        if (rule.wildcard && specifier.startsWith(rule.prefix)) {
          const rest = specifier.slice(rule.prefix.length);
          return stripScriptExt(path.posix.normalize(path.posix.join(rule.targetBase, rest)));
        }
        if (!rule.wildcard && specifier === rule.prefix) {
          return rule.targetBase;
        }
      }
      if (baseUrl && baseUrl !== "." && !specifier.startsWith("@") && specifier.includes("/")) {
        return stripScriptExt(path.posix.normalize(path.posix.join(baseUrl, specifier)));
      }
      return specifier;
    },
  };
}

function resolveImportSpecifier(fromFile: string, specifier: string, resolver?: ProjectPathResolver): string {
  if (resolver) return resolver.resolveImport(fromFile, specifier);
  if (!specifier.startsWith(".")) return specifier;
  const dir = path.posix.dirname(fromFile);
  const resolved = path.posix.normalize(path.posix.join(dir, specifier));
  return stripScriptExt(resolved);
}

function parseImportBindings(
  text: string,
  fromFile: string,
  importMap: Map<string, { targetModule: string; targetSymbol: string }>,
  resolver?: ProjectPathResolver
): void {
  // ES / TS: import { a, b as c } from './mod' OR export { a, b as c } from './mod'
  const namedMatch = text.match(/(?:import|export)\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/);
  if (namedMatch) {
    const mod = resolveImportSpecifier(fromFile, namedMatch[2], resolver);
    for (const part of namedMatch[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig) {
        importMap.set((alias || orig).trim(), { targetModule: mod, targetSymbol: orig.trim() });
      }
    }
    return;
  }
  // ES / TS barrel re-export: export * from './mod'
  const barrelMatch = text.match(/export\s+\*\s+from\s+['"]([^'"]+)['"]/);
  if (barrelMatch) {
    const mod = resolveImportSpecifier(fromFile, barrelMatch[1], resolver);
    importMap.set(`*:${mod}`, { targetModule: mod, targetSymbol: "*" });
    return;
  }
  // ES / TS default or namespace: import Foo from './mod' / import * as ns from './mod'
  const defMatch = text.match(/import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/);
  if (defMatch) {
    const mod = resolveImportSpecifier(fromFile, defMatch[2], resolver);
    importMap.set(defMatch[1], { targetModule: mod, targetSymbol: "*" });
    return;
  }
  // Python: from pkg.mod import fn1, fn2
  const pyMatch = text.match(/from\s+([\w.]+)\s+import\s+(.+)/);
  if (pyMatch) {
    const mod = pyMatch[1].replace(/\./g, "/");
    for (const part of pyMatch[2].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig) {
        importMap.set((alias || orig).trim(), { targetModule: mod, targetSymbol: orig.trim() });
      }
    }
  }
}

function collectLocalVarTypes(source: string, varTypes: Map<string, string>): void {
  // Lightweight receiver type bindings: `const svc: AuthService = ...`, `svc := NewAuthService()`, `svc = AuthService()`
  for (const m of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)/g)) {
    varTypes.set(m[1], m[2]);
  }
  for (const m of source.matchAll(/\b([A-Za-z_]\w*)\s*(?::=|=)\s*(?:new\s+)?([A-Z][A-Za-z0-9_]*)\s*[({]/g)) {
    varTypes.set(m[1], m[2]);
  }
}

function extractCallDetails(node: SyntaxNode): { receiver: string; target: string } {
  const fnNode = node.childForFieldName("function") || node.childForFieldName("name") || node.firstChild;
  if (!fnNode) return { receiver: "", target: "" };
  if (fnNode.type === "identifier" || fnNode.type === "field_identifier" || fnNode.type === "property_identifier") {
    return { receiver: "", target: fnNode.text };
  }
  if (
    fnNode.type === "member_expression" ||
    fnNode.type === "selector_expression" ||
    fnNode.type === "attribute" ||
    fnNode.type === "scoped_identifier"
  ) {
    const obj =
      fnNode.childForFieldName("object") ||
      fnNode.childForFieldName("operand") ||
      fnNode.firstChild;
    const prop =
      fnNode.childForFieldName("property") ||
      fnNode.childForFieldName("field") ||
      fnNode.childForFieldName("attribute") ||
      fnNode.childForFieldName("name") ||
      fnNode.lastChild;
    return {
      receiver: obj ? obj.text : "",
      target: prop ? prop.text : fnNode.text,
    };
  }
  return { receiver: "", target: fnNode.text.split("(")[0].trim() };
}

function inferPackageName(filePath: string, source: string, lang: SupportedLanguage): string {
  if (lang === "go") {
    const m = source.match(/^\s*package\s+([A-Za-z_]\w*)/m);
    if (m) return `${path.posix.dirname(filePath)}#${m[1]}`;
  }
  const dir = path.posix.dirname(filePath);
  return dir === "." ? "root" : dir;
}

function hashChunkContent(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function appendBoundedSymbolChunks(
  chunks: ExtractedChunk[],
  lines: string[],
  symbolName: string,
  startLine: number,
  endLine: number
): void {
  const maxLines = 120;
  const overlap = 15;
  const totalLines = Math.min(lines.length, Math.max(startLine, endLine));
  let curStart = startLine;
  while (curStart <= totalLines) {
    const curEnd = Math.min(totalLines, curStart + maxLines - 1);
    const content = lines.slice(curStart - 1, curEnd).join("\n");
    if (content.trim()) {
      chunks.push({
        symbolName,
        startLine: curStart,
        endLine: curEnd,
        content,
        contentSha256: hashChunkContent(content),
      });
    }
    if (curEnd >= totalLines) break;
    curStart = curEnd - overlap + 1;
  }
}

export async function parseSourceFile(
  filePath: string,
  source: string,
  resolver?: ProjectPathResolver
): Promise<ParsedFileGraph | null> {
  const language = detectLanguage(filePath);
  if (!language) return null;

  const langObj = await ensureLanguage(language);
  const parser = new Parser();
  parser.setLanguage(langObj);
  const tree = parser.parse(source);
  if (!tree) return null;

  const packageName = inferPackageName(filePath, source, language);
  const moduleId =
    language === "typescript" || language === "tsx" || language === "javascript"
      ? stripScriptExt(filePath)
      : filePath;
  const importMap = new Map<string, { targetModule: string; targetSymbol: string }>();
  const varTypes = new Map<string, string>();
  collectLocalVarTypes(source, varTypes);

  const nodes: ExtractedNode[] = [];
  const edges: ExtractedEdge[] = [];
  const chunks: ExtractedChunk[] = [];
  const lines = source.split(/\r?\n/);

  const seenNodes = new Set<string>();
  const seenEdges = new Set<string>();
  const localSymbols = new Map<string, string>();

  function buildTargetSymbolId(receiver: string, target: string, container: string): string | undefined {
    if (receiver === "this" || receiver === "self") {
      return container ? `${moduleId}#${container}.${target}` : undefined;
    }
    const recvType = receiver ? varTypes.get(receiver) : undefined;
    if (recvType) {
      const imp = importMap.get(recvType);
      if (imp) {
        return `${imp.targetModule}#${recvType}.${target}`;
      }
      return `${moduleId}#${recvType}.${target}`;
    }
    if (receiver && importMap.has(receiver)) {
      const imp = importMap.get(receiver)!;
      return imp.targetSymbol === "*" ? `${imp.targetModule}#${target}` : `${imp.targetModule}#${imp.targetSymbol}.${target}`;
    }
    if (!receiver && importMap.has(target)) {
      const imp = importMap.get(target)!;
      return `${imp.targetModule}#${imp.targetSymbol}`;
    }
    if (!receiver && localSymbols.has(target)) {
      return localSymbols.get(target);
    }
    return undefined;
  }

  function walk(node: SyntaxNode, enclosingSymbol: string, containerClass: string): void {
    let nextEnclosing = enclosingSymbol;
    let nextContainer = containerClass;

    if (SYMBOL_NODE_TYPES.has(node.type)) {
      const symbolName = extractSymbolName(node);
      if (symbolName) {
        const symbolKind = classifySymbolKind(node);
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const qualifiedName =
          containerClass && (symbolKind === "method" || symbolKind === "function")
            ? `${containerClass}.${symbolName}`
            : symbolName;
        const symbolId = `${moduleId}#${qualifiedName}`;
        const key = `${symbolName}:${symbolKind}:${startLine}`;
        if (!seenNodes.has(key)) {
          seenNodes.add(key);
          localSymbols.set(symbolName, symbolId);
          const sigLine = (lines[startLine - 1] || "").trim().slice(0, 200);
          nodes.push({
            symbolId,
            symbolName,
            symbolKind,
            packageName,
            signature: sigLine,
            startLine,
            endLine,
            exported: isNodeExported(node, symbolName, language!),
          });
          const chunkEnd = Math.max(startLine, endLine);
          appendBoundedSymbolChunks(chunks, lines, qualifiedName, startLine, chunkEnd);
        }
        nextEnclosing = qualifiedName;
        if (CONTAINER_NODE_TYPES.has(node.type)) {
          nextContainer = symbolName;
        }
      }
    } else if (IMPORT_NODE_TYPES.has(node.type) || (node.type === "export_statement" && node.text.includes(" from "))) {
      const target = node.text.trim().replace(/\s+/g, " ").slice(0, 200);
      parseImportBindings(target, filePath, importMap, resolver);
      const lineNumber = node.startPosition.row + 1;
      const key = `imports:${target}:${lineNumber}`;
      if (target && !seenEdges.has(key)) {
        seenEdges.add(key);
        edges.push({
          sourceSymbol: enclosingSymbol || "<module>",
          sourceSymbolId: enclosingSymbol ? `${moduleId}#${enclosingSymbol}` : `${moduleId}#<module>`,
          targetSymbol: target,
          edgeKind: "imports",
          lineNumber,
        });
      }
    } else if (CALL_NODE_TYPES.has(node.type)) {
      const { receiver, target } = extractCallDetails(node);
      const lineNumber = node.startPosition.row + 1;
      if (target && target.length <= 100 && !/^(if|for|while|switch|return|require)$/.test(target)) {
        const targetSymbolId = buildTargetSymbolId(receiver, target, containerClass);
        const key = `calls:${enclosingSymbol}:${targetSymbolId || target}:${lineNumber}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          edges.push({
            sourceSymbol: enclosingSymbol || "<module>",
            sourceSymbolId: enclosingSymbol ? `${filePath}#${enclosingSymbol}` : `${filePath}#<module>`,
            targetSymbol: target,
            targetSymbolId,
            edgeKind: "calls",
            lineNumber,
          });
        }
      }
    } else if (
      node.type === "type_identifier" &&
      node.parent?.type !== "type_spec" &&
      node.parent?.type !== "interface_declaration"
    ) {
      const target = node.text.trim();
      const lineNumber = node.startPosition.row + 1;
      if (target && !/^(string|number|boolean|void|any|int|int64|error|bool)$/.test(target)) {
        const imp = importMap.get(target);
        const targetSymbolId = imp ? `${imp.targetModule}#${imp.targetSymbol}` : localSymbols.get(target);
        const key = `type_ref:${enclosingSymbol}:${target}:${lineNumber}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          edges.push({
            sourceSymbol: enclosingSymbol || "<module>",
            sourceSymbolId: enclosingSymbol ? `${filePath}#${enclosingSymbol}` : `${filePath}#<module>`,
            targetSymbol: target,
            targetSymbolId,
            edgeKind: "type_ref",
            lineNumber,
          });
        }
      }
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) walk(child, nextEnclosing, nextContainer);
    }
  }

  walk(tree.rootNode, "", "");

  if (chunks.length === 0 && source.trim().length > 0) {
    appendBoundedSymbolChunks(chunks, lines, path.basename(filePath), 1, lines.length);
  }

  tree.delete();
  parser.delete();

  return { language, packageName, nodes, edges, chunks };
}
