// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { extname } from "node:path";

/**
 * Lightweight symbol extraction by regex. It is intentionally approximate:
 * fast, dependency-free, works on every OS, and good enough for orientation
 * (repo maps, "where is X defined"). See docs/architecture-decisions.md for
 * why this beats shipping Tree-sitter grammars in the MVP.
 */
export interface SymbolInfo {
  name: string;
  kind: "function" | "class" | "method" | "interface" | "type" | "enum" | "const" | "struct" | "trait" | "module" | "impl";
  line: number;
  indent: number;
  exported?: boolean;
}

type Rule = { re: RegExp; kind: SymbolInfo["kind"]; name: number; exported?: (m: RegExpMatchArray) => boolean };

const JS: Rule[] = [
  { re: /^(\s*)(export\s+)?(default\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: "function", name: 5, exported: (m) => !!m[2] },
  { re: /^(\s*)(export\s+)?(default\s+)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class", name: 5, exported: (m) => !!m[2] },
  { re: /^(\s*)(export\s+)?(declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface", name: 4, exported: (m) => !!m[2] },
  { re: /^(\s*)(export\s+)?(declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(<[^=]*>)?\s*=/, kind: "type", name: 4, exported: (m) => !!m[2] },
  { re: /^(\s*)(export\s+)?(declare\s+)?(const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "enum", name: 5, exported: (m) => !!m[2] },
  {
    re: /^(\s*)(export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(:[^=]+)?=\s*(async\s+)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*(:[^=]+)?=>/,
    kind: "function",
    name: 4,
    exported: (m) => !!m[2],
  },
  { re: /^(\s*)(export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(async\s+)?function/, kind: "function", name: 4, exported: (m) => !!m[2] },
  { re: /^(\s+)(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|function\b)([A-Za-z_$][\w$]*)\s*(<[^>]*>)?\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$/, kind: "method", name: 2 },
];
const PY: Rule[] = [
  { re: /^(\s*)(async\s+)?def\s+([A-Za-z_]\w*)/, kind: "function", name: 3 },
  { re: /^(\s*)class\s+([A-Za-z_]\w*)/, kind: "class", name: 2 },
];
const GO: Rule[] = [
  { re: /^()func\s+\([^)]*\)\s*([A-Za-z_]\w*)/, kind: "method", name: 2 },
  { re: /^()func\s+([A-Za-z_]\w*)/, kind: "function", name: 2 },
  { re: /^()type\s+([A-Za-z_]\w*)\s+struct/, kind: "struct", name: 2 },
  { re: /^()type\s+([A-Za-z_]\w*)\s+interface/, kind: "interface", name: 2 },
  { re: /^()type\s+([A-Za-z_]\w*)\s+/, kind: "type", name: 2 },
];
const RUST: Rule[] = [
  { re: /^(\s*)(pub(?:\([\w:]+\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function", name: 3, exported: (m) => !!m[2] },
  { re: /^(\s*)(pub(?:\([\w:]+\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: "struct", name: 3, exported: (m) => !!m[2] },
  { re: /^(\s*)(pub(?:\([\w:]+\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: "enum", name: 3, exported: (m) => !!m[2] },
  { re: /^(\s*)(pub(?:\([\w:]+\))?\s+)?trait\s+([A-Za-z_]\w*)/, kind: "trait", name: 3, exported: (m) => !!m[2] },
  { re: /^(\s*)()impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>, ]*)/, kind: "impl", name: 3 },
  { re: /^(\s*)(pub\s+)?mod\s+([A-Za-z_]\w*)/, kind: "module", name: 3 },
];
const JAVA_LIKE: Rule[] = [
  { re: /^(\s*)(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|partial)\s+)*(class|interface|enum|record|object)\s+([A-Za-z_]\w*)/, kind: "class", name: 3 },
  {
    re: /^(\s+)(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|suspend|open)\s+)+[\w<>[\],.?\s]*?\s*([A-Za-z_]\w*)\s*\([^;]*$/,
    kind: "method",
    name: 2,
  },
  { re: /^(\s*)(?:(?:private|public|internal|override|suspend)\s+)*fun\s+(?:<[^>]*>\s*)?([A-Za-z_][\w.]*)/, kind: "function", name: 2 },
];
const C_LIKE: Rule[] = [
  { re: /^()(?:class|struct|union|enum(?:\s+class)?)\s+([A-Za-z_]\w*)\s*(?::[^{]*)?\{?\s*$/, kind: "class", name: 2 },
  { re: /^()(?:[\w:*&<>,]+\s+)+\**([A-Za-z_][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{?\s*$/, kind: "function", name: 2 },
  { re: /^()namespace\s+([A-Za-z_]\w*)/, kind: "module", name: 2 },
];
const RUBY: Rule[] = [
  { re: /^(\s*)def\s+(self\.)?([A-Za-z_]\w*[?!=]?)/, kind: "function", name: 3 },
  { re: /^(\s*)(class|module)\s+([A-Z][\w:]*)/, kind: "class", name: 3 },
];
const PHP: Rule[] = [
  { re: /^(\s*)(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+([A-Za-z_]\w*)/, kind: "function", name: 2 },
  { re: /^(\s*)(?:abstract\s+|final\s+)?(class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: "class", name: 3 },
];

const BY_EXT: Record<string, Rule[]> = {
  ".ts": JS,
  ".tsx": JS,
  ".js": JS,
  ".jsx": JS,
  ".mjs": JS,
  ".cjs": JS,
  ".mts": JS,
  ".cts": JS,
  ".vue": JS,
  ".svelte": JS,
  ".py": PY,
  ".pyi": PY,
  ".go": GO,
  ".rs": RUST,
  ".java": JAVA_LIKE,
  ".kt": JAVA_LIKE,
  ".kts": JAVA_LIKE,
  ".cs": JAVA_LIKE,
  ".scala": JAVA_LIKE,
  ".swift": JAVA_LIKE,
  ".dart": JAVA_LIKE,
  ".c": C_LIKE,
  ".h": C_LIKE,
  ".cc": C_LIKE,
  ".cpp": C_LIKE,
  ".cxx": C_LIKE,
  ".hpp": C_LIKE,
  ".hh": C_LIKE,
  ".rb": RUBY,
  ".php": PHP,
};

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "else", "do", "try", "new", "throw", "sizeof", "constructor"]);

export function supportsOutline(path: string): boolean {
  return extname(path).toLowerCase() in BY_EXT;
}

export function extractSymbols(path: string, content: string, maxSymbols = 400): SymbolInfo[] {
  const rules = BY_EXT[extname(path).toLowerCase()];
  if (!rules) return [];
  const out: SymbolInfo[] = [];
  const lines = content.split("\n");
  let inBlockComment = false;
  for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
    const line = lines[i];
    if (line.length > 500) continue;
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    const t = line.trimStart();
    if (t.startsWith("/*") && !t.includes("*/")) {
      inBlockComment = true;
      continue;
    }
    if (t.startsWith("//") || t.startsWith("#") || t.startsWith("*")) continue;
    for (const r of rules) {
      const m = line.match(r.re);
      if (!m) continue;
      const name = m[r.name]?.trim();
      if (!name || KEYWORDS.has(name)) continue;
      out.push({ name, kind: r.kind, line: i + 1, indent: (m[1] ?? "").replace(/\t/g, "    ").length, exported: r.exported?.(m) });
      break;
    }
  }
  return out;
}

export function renderOutline(symbols: SymbolInfo[], opts: { maxIndent?: number } = {}): string {
  const maxIndent = opts.maxIndent ?? 8;
  return symbols
    .filter((s) => s.indent <= maxIndent)
    .map((s) => `${" ".repeat(Math.min(s.indent, 12))}${s.kind} ${s.name}  :${s.line}${s.exported ? "  (exported)" : ""}`)
    .join("\n");
}
