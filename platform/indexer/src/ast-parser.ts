// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import path from "path";
import Parser from "web-tree-sitter";

type SyntaxNode = Parser.SyntaxNode;
type Language = Parser.Language;

export type SupportedLanguage = "typescript" | "tsx" | "javascript" | "go" | "python" | "java" | "rust";

export interface ExtractedNode {
  symbolName: string;
  symbolKind: string;
  signature: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface ExtractedEdge {
  sourceSymbol: string;
  targetSymbol: string;
  edgeKind: "imports" | "calls" | "type_ref";
  lineNumber: number;
}

export interface ExtractedChunk {
  symbolName: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface ParsedFileGraph {
  language: SupportedLanguage;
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
const loadedLanguages = new Map<SupportedLanguage, Language>();

async function ensureLanguage(lang: SupportedLanguage): Promise<Language> {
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
  // TS / JS
  "function_declaration",
  "method_definition",
  "class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "arrow_function",
  // Go
  "function_declaration",
  "method_declaration",
  "type_spec",
  // Python
  "function_definition",
  "class_definition",
  // Java
  "class_declaration",
  "interface_declaration",
  "method_declaration",
  // Rust
  "function_item",
  "struct_item",
  "enum_item",
  "trait_item",
  "impl_item",
]);

const IMPORT_NODE_TYPES = new Set([
  "import_statement",
  "import_declaration",
  "import_spec",
  "import_from_statement",
  "use_declaration",
]);

const CALL_NODE_TYPES = new Set([
  "call_expression",
  "call",
  "method_invocation",
]);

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
  // Exported const arrow function: variable_declarator > arrow_function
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
  if (lang === "go") {
    return /^[A-Z]/.test(symbolName);
  }
  if (lang === "python") {
    return !symbolName.startsWith("_");
  }
  let cur: SyntaxNode | null = node;
  while (cur) {
    if (cur.type === "export_statement" || cur.type === "visibility_modifier") {
      return true;
    }
    if (cur.text && /^(export|pub|public)\b/.test(cur.text)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function extractCallTarget(node: SyntaxNode): string {
  const fnNode = node.childForFieldName("function") || node.childForFieldName("name") || node.firstChild;
  if (!fnNode) return "";
  if (fnNode.type === "identifier" || fnNode.type === "field_identifier" || fnNode.type === "property_identifier") {
    return fnNode.text;
  }
  if (
    fnNode.type === "member_expression" ||
    fnNode.type === "selector_expression" ||
    fnNode.type === "attribute" ||
    fnNode.type === "scoped_identifier"
  ) {
    const prop =
      fnNode.childForFieldName("property") ||
      fnNode.childForFieldName("field") ||
      fnNode.childForFieldName("attribute") ||
      fnNode.childForFieldName("name") ||
      fnNode.lastChild;
    return prop ? prop.text : fnNode.text;
  }
  return fnNode.text.split("(")[0].trim();
}

export async function parseSourceFile(filePath: string, source: string): Promise<ParsedFileGraph | null> {
  const language = detectLanguage(filePath);
  if (!language) return null;

  const langObj = await ensureLanguage(language);
  const parser = new Parser();
  parser.setLanguage(langObj);
  const tree = parser.parse(source);
  if (!tree) return null;

  const nodes: ExtractedNode[] = [];
  const edges: ExtractedEdge[] = [];
  const chunks: ExtractedChunk[] = [];
  const lines = source.split(/\r?\n/);

  const seenNodes = new Set<string>();
  const seenEdges = new Set<string>();

  function walk(node: SyntaxNode, enclosingSymbol: string): void {
    let nextEnclosing = enclosingSymbol;

    if (SYMBOL_NODE_TYPES.has(node.type)) {
      const symbolName = extractSymbolName(node);
      if (symbolName) {
        const symbolKind = classifySymbolKind(node);
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const key = `${symbolName}:${symbolKind}:${startLine}`;
        if (!seenNodes.has(key)) {
          seenNodes.add(key);
          const sigLine = (lines[startLine - 1] || "").trim().slice(0, 200);
          nodes.push({
            symbolName,
            symbolKind,
            signature: sigLine,
            startLine,
            endLine,
            exported: isNodeExported(node, symbolName, language!),
          });
          const chunkText = lines.slice(startLine - 1, Math.min(endLine, startLine + 80)).join("\n");
          if (chunkText.trim()) {
            chunks.push({ symbolName, startLine, endLine, content: chunkText });
          }
        }
        nextEnclosing = symbolName;
      }
    } else if (IMPORT_NODE_TYPES.has(node.type)) {
      const target = node.text.trim().replace(/\s+/g, " ").slice(0, 160);
      const lineNumber = node.startPosition.row + 1;
      const key = `imports:${target}:${lineNumber}`;
      if (target && !seenEdges.has(key)) {
        seenEdges.add(key);
        edges.push({
          sourceSymbol: enclosingSymbol || "<module>",
          targetSymbol: target,
          edgeKind: "imports",
          lineNumber,
        });
      }
    } else if (CALL_NODE_TYPES.has(node.type)) {
      const target = extractCallTarget(node);
      const lineNumber = node.startPosition.row + 1;
      if (target && target.length <= 100 && !/^(if|for|while|switch|return|require)$/.test(target)) {
        const key = `calls:${enclosingSymbol}:${target}:${lineNumber}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          edges.push({
            sourceSymbol: enclosingSymbol || "<module>",
            targetSymbol: target,
            edgeKind: "calls",
            lineNumber,
          });
        }
      }
    } else if (node.type === "type_identifier" && node.parent?.type !== "type_spec" && node.parent?.type !== "interface_declaration") {
      const target = node.text.trim();
      const lineNumber = node.startPosition.row + 1;
      if (target && !/^(string|number|boolean|void|any|int|int64|error|bool)$/.test(target)) {
        const key = `type_ref:${enclosingSymbol}:${target}:${lineNumber}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          edges.push({
            sourceSymbol: enclosingSymbol || "<module>",
            targetSymbol: target,
            edgeKind: "type_ref",
            lineNumber,
          });
        }
      }
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) walk(child, nextEnclosing);
    }
  }

  walk(tree.rootNode, "");

  // Ensure files with no top-level symbol nodes still get indexed as a module chunk.
  if (chunks.length === 0 && source.trim().length > 0) {
    chunks.push({
      symbolName: path.basename(filePath),
      startLine: 1,
      endLine: Math.min(lines.length, 120),
      content: lines.slice(0, 120).join("\n"),
    });
  }

  tree.delete();
  parser.delete();

  return { language, nodes, edges, chunks };
}
