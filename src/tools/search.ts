// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { z } from "zod";
import { resolvePath } from "../policy/paths.js";
import { redactKnownValues } from "../policy/secrets.js";
import { readTextFile, statOrNull } from "../util/fs.js";
import { plural, toLines, truncateLine } from "../util/text.js";
import { listFiles } from "../workspace/files.js";
import { grep, GrepError, type GrepHit, type GrepResult } from "../workspace/grep.js";
import { extractSymbols, renderOutline, supportsOutline } from "../workspace/outline.js";
import { notFoundMessage, prefixOf } from "./helpers.js";
import { defineTool, fail, ok, type ToolContext, type ToolServices } from "./types.js";

/**
 * Whether the content of a file must not turn up in search results: secret
 * files never do, and files that are only read after asking have to be named.
 */
const hiddenIn = (dir: string, services: ToolServices, named = false) => (file: string) => {
  const p = resolvePath(join(dir, file), services.ws);
  return services.matcher.isSecret(p) || (!named && services.matcher.isAskRead(p));
};

const skippedNote = (skipped: string[]) =>
  skipped.length ? `\n\n[Some files were not searched: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? `, and ${skipped.length - 5} more` : ""}]` : "";

function formatHits(hits: GrepHit[], prefix: string): string {
  const out: string[] = [];
  let lastFile = "";
  let lastLine = -1;
  for (const h of hits) {
    if (h.file !== lastFile) {
      if (out.length) out.push("");
      out.push(`${prefix}${h.file}`);
      lastFile = h.file;
    } else if (h.line > lastLine + 1) out.push("  …");
    out.push(`  ${h.line}${h.isContext ? "-" : ":"} ${truncateLine(h.text, 300)}`);
    lastLine = h.line;
  }
  return out.join("\n");
}

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents with a regular expression (ripgrep syntax). Returns file:line matches grouped by file. " +
    "Use output_mode 'files' to list matching files only. Honors .gitignore; secret files are never searched.",
  schema: z.object({
    pattern: z.string().describe("Regular expression (or literal text with fixed_strings)."),
    path: z.string().optional().describe("Directory or file to search (default: project root)."),
    glob: z.string().optional().describe('Filter files, e.g. "*.ts" or "src/**/*.py".'),
    ignore_case: z.boolean().optional(),
    fixed_strings: z.boolean().optional().describe("Treat the pattern as literal text."),
    context: z.number().int().min(0).max(8).optional().describe("Lines of context around each match."),
    output_mode: z.enum(["content", "files", "count"]).optional(),
    max_results: z.number().int().min(1).max(1000).optional().describe("Default 100."),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => `"${i.pattern}"${i.path ? ` in ${i.path}` : ""}${i.glob ? ` (${i.glob})` : ""}`,
  permission: (i, ctx) => ({ tool: "grep", kind: "read", paths: [resolvePath(i.path ?? ".", ctx.services.ws)], summary: `Search for ${i.pattern}` }),
  async run(i, ctx) {
    const { services, signal } = ctx;
    const base = resolvePath(i.path ?? ".", services.ws);
    const st = await stat(base.abs).catch(() => null);
    if (!st) return fail(await notFoundMessage(base, services));
    const file = st.isFile() ? basename(base.abs) : undefined;
    const dir = file ? dirname(base.abs) : base.abs;
    const prefix = file ? base.rel.slice(0, -file.length) : prefixOf(base);
    const max = i.max_results ?? 100;
    const mode = i.output_mode ?? "content";
    let r: GrepResult;
    try {
      r = await grep({ pattern: i.pattern, dir, file, glob: file ? undefined : i.glob, ignoreCase: i.ignore_case, fixed: i.fixed_strings, context: i.context, max, count: mode !== "content", hidden: hiddenIn(dir, services, !!file) }, signal);
    } catch (err) {
      if (!(err instanceof GrepError)) throw err;
      return fail(`grep failed: ${err.message}\nFix the pattern, or set fixed_strings: true to search for it as literal text.`);
    }
    const notes = skippedNote(r.skipped);
    const total = [...r.counts.values()].reduce((a, b) => a + b, 0);
    if (!total) return ok(`No matches for ${JSON.stringify(i.pattern)}${i.path ? ` in ${i.path}` : ""}${i.glob ? ` (${i.glob})` : ""}.${notes}`, { summary: "0 matches" });
    const summary = `${plural(total, "match", "matches")} in ${plural(r.counts.size, "file")}`;
    if (mode !== "content") {
      const rows = [...r.counts].map(([f, n]) => `${prefix}${f}${mode === "count" ? `: ${n}` : ""}`);
      const more = rows.length > max ? `\n\n[${rows.length - max} more files; narrow the pattern or path.]` : "";
      return ok(rows.slice(0, max).join("\n") + more + notes, { summary });
    }
    const body = redactKnownValues(formatHits(r.hits, prefix), services.secretValues());
    const more = r.truncated ? `\n\n[Stopped at ${max} matches; narrow the pattern or path.]` : "";
    return ok(body + more + notes, { summary: `${summary}${r.truncated ? "+" : ""}` });
  },
});

// ---------------------------------------------------------------------------
// Code intelligence
// ---------------------------------------------------------------------------

export const outlineTool = defineTool({
  name: "outline",
  description: "Show the symbols (classes, functions, methods, types) defined in a source file, with line numbers. Cheaper than reading the whole file.",
  schema: z.object({ path: z.string() }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => i.path,
  permission: (i, ctx) => ({ tool: "outline", kind: "read", paths: [resolvePath(i.path, ctx.services.ws)], summary: `Outline ${i.path}` }),
  async run(i, ctx) {
    const p = resolvePath(i.path, ctx.services.ws);
    if (!supportsOutline(p.abs)) return fail(`Outlines are not supported for ${extname(p.abs) || "this file type"}; use read_file or grep.`);
    if (!(await statOrNull(p.abs))) return fail(await notFoundMessage(p, ctx.services));
    const { text } = await readTextFile(p.abs);
    const symbols = extractSymbols(p.abs, text);
    const lines = plural(toLines(text).length, "line");
    if (!symbols.length) return ok(`${p.rel}: no symbols found (${lines}).`, { summary: "0 symbols" });
    return ok(`${p.rel} (${lines})\n${renderOutline(symbols, { maxIndent: 12 })}`, { summary: plural(symbols.length, "symbol") });
  },
});

const DEF_KEYWORDS =
  "function|class|interface|type|enum|def|fn|func|fun|struct|trait|impl|module|namespace|record|object|const|let|var|val|public|private|protected|static|export";
/** Words that can stand before a call, which makes it look like a C-style definition. */
const CALL_WORDS = /^\s*(?:return|await|yield|new|throw|raise|else|case|delete|assert|if|while|for|in|and|or|not|print|echo|exec)\b/;

/** Regular expressions for both engines: no lookaround, which ripgrep doesn't have. */
function symbolPattern(name: string, kind: "definition" | "references"): string {
  const id = name.replace(/\$/g, "\\$");
  const end = "(?:$|[^\\w$])"; // \b doesn't work next to a "$"
  if (kind === "references") return `(?:^|[^\\w$])${id}${end}`;
  const type = "[\\w:<>,.?\\[\\]*&]+";
  return [
    `\\b(?:${DEF_KEYWORDS})\\s+(?:${type}\\s+)*[*&]?(?:\\w+\\.)*${id}${end}`, // def name, public List<T> name, def self.name
    `\\bfunc\\s+\\([^)]*\\)\\s*${id}${end}`, // Go: func (s *Server) name
    `(?:^|[^\\w$])${id}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\w+\\s*=>|\\([^)]*\\)\\s*(?::[^=]+)?=>)`, // name = () =>
    `^\\s*(?:(?:async|get|set)\\s+)*[#*]?${id}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{`, // methods
    `^\\s*${type}(?:\\s+${type})*[\\s*&]+${id}\\s*\\([^;=]*$`, // C, C++, Java, C#: int name(
  ].join("|");
}

export const findSymbolTool = defineTool({
  name: "find_symbol",
  description:
    "Find where a symbol is defined (kind: definition) or used (kind: references) across the project, using language-aware patterns. " +
    "Faster and more precise than a plain grep for identifiers.",
  schema: z.object({
    name: z.string().regex(/^[A-Za-z_$][\w$.:]*$/, "must be an identifier"),
    kind: z.enum(["definition", "references"]).optional(),
    glob: z.string().optional(),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.name} (${i.kind ?? "definition"})`,
  permission: (i, ctx) => ({ tool: "find_symbol", kind: "read", paths: [resolvePath(".", ctx.services.ws)], summary: `Find ${i.name}` }),
  async run(i, ctx) {
    const { services, signal } = ctx;
    const kind = i.kind ?? "definition";
    const dir = services.ws.root;
    const r = await grep({ pattern: symbolPattern(i.name.split(/[.:]+/).pop()!, kind), dir, glob: i.glob, max: kind === "definition" ? 30 : 150, hidden: hiddenIn(dir, services) }, signal);
    const hits = kind === "definition" ? r.hits.filter((h) => !CALL_WORDS.test(h.text)) : r.hits;
    if (!hits.length) return ok(`No ${kind === "definition" ? "definition" : "references"} found for ${i.name}. Try grep for other spellings.${skippedNote(r.skipped)}`, { summary: "0 found" });
    const body = redactKnownValues(formatHits(hits, ""), services.secretValues());
    return ok(body + (r.truncated ? "\n[truncated]" : "") + skippedNote(r.skipped), { summary: plural(hits.length, "location") });
  },
});

const outlineCache = new Map<string, { mtimeMs: number; text: string }>();

async function buildRepoMap(dir: string, opts: { prefix: string; maxChars: number; signal: AbortSignal; hidden: (file: string) => boolean }): Promise<{ map: string; files: number; truncated: boolean }> {
  const { files } = await listFiles(dir, { max: 50_000 });
  const source = files.filter((f) => supportsOutline(f) && !opts.hidden(f) && !/(^|\/)(test|tests|__tests__|spec|fixtures?|vendor|third_party|generated|migrations)\//i.test(f) && !/\.(min|d)\.[cm]?[jt]s$/.test(f));
  // Shallow files first: entry points and top-level modules orient best.
  source.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const out: string[] = [];
  let used = 0;
  let count = 0;
  for (const f of source) {
    if (opts.signal.aborted) break;
    const abs = join(dir, f);
    let entry: string;
    try {
      const st = await stat(abs);
      if (st.size > 300_000) continue;
      const cached = outlineCache.get(abs);
      if (cached && cached.mtimeMs === st.mtimeMs) entry = cached.text;
      else {
        const symbols = extractSymbols(abs, await readFile(abs, "utf8"), 60).filter((s) => s.indent <= 4 && s.kind !== "method");
        entry = symbols.map((s) => `  ${s.kind} ${s.name}:${s.line}`).join("\n");
        outlineCache.set(abs, { mtimeMs: st.mtimeMs, text: entry });
      }
    } catch {
      continue;
    }
    const block = `${opts.prefix}${f}${entry ? `\n${entry}` : ""}`;
    if (used + block.length > opts.maxChars) {
      const part = block.slice(0, opts.maxChars);
      return count ? { map: out.join("\n"), files: count, truncated: true } : { map: part.slice(0, part.lastIndexOf("\n")), files: 1, truncated: true };
    }
    out.push(block);
    used += block.length + 1;
    count++;
  }
  return { map: out.join("\n"), files: count, truncated: false };
}

export const repoMapTool = defineTool({
  name: "repo_map",
  description:
    "Compact map of the codebase: source files with their top-level classes/functions and line numbers. " +
    "Use early to orient yourself in an unfamiliar repository or directory.",
  schema: z.object({
    path: z.string().optional().describe("Subdirectory to map (default: whole project)."),
    max_chars: z.number().int().min(1000).max(40_000).optional(),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => i.path ?? ".",
  permission: (i, ctx: ToolContext) => ({ tool: "repo_map", kind: "read", paths: [resolvePath(i.path ?? ".", ctx.services.ws)], summary: "Map repository" }),
  async run(i, ctx) {
    const p = resolvePath(i.path ?? ".", ctx.services.ws);
    if (!(await statOrNull(p.abs))?.isDirectory()) return fail(`${p.rel} is not a directory. repo_map needs a folder; use outline for a single file.`);
    const r = await buildRepoMap(p.abs, { prefix: prefixOf(p), maxChars: i.max_chars ?? 12_000, signal: ctx.signal, hidden: hiddenIn(p.abs, ctx.services) });
    if (!r.map) return ok("No source files with recognizable symbols found.", { summary: "empty" });
    return ok(r.map + (r.truncated ? `\n… map truncated after ${plural(r.files, "file")}; call repo_map with a subdirectory path for more.` : ""), {
      summary: plural(r.files, "file"),
    });
  },
});

export const searchTools = [grepTool, outlineTool, findSymbolTool, repoMapTool];
