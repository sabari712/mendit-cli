// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createContext, Script } from "node:vm";
import picomatch from "picomatch";
import { decodeText, isProbablyBinary, toPosix } from "../util/fs.js";
import { listFiles, ripgrep } from "./files.js";

/**
 * Search file contents: with ripgrep, or with a slower built-in search where
 * it isn't installed. Both give the same results in the same form, and say
 * which files they had to leave out.
 */
export interface GrepQuery {
  pattern: string;
  /** Directory to search; results are relative to it. */
  dir: string;
  /** Search only this file in `dir`. */
  file?: string;
  glob?: string;
  ignoreCase?: boolean;
  fixed?: boolean;
  context?: number;
  /** Stop after this many matching lines. */
  max: number;
  /** Count the matching lines of every file instead of returning them. */
  count?: boolean;
  /** Files whose content must not be shown. */
  hidden: (file: string) => boolean;
}

export interface GrepHit {
  file: string;
  line: number;
  text: string;
  isContext?: boolean;
}

export interface GrepResult {
  hits: GrepHit[];
  /** Matching lines per file; complete only for `count`. */
  counts: Map<string, number>;
  /** There are more matches than `max`. */
  truncated: boolean;
  /** What was not searched, and why. */
  skipped: string[];
}

/** The pattern or the filter is not valid. */
export class GrepError extends Error {}

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 50_000;

export async function grep(q: GrepQuery, signal: AbortSignal): Promise<GrepResult> {
  return (ripgrep() ? await withRipgrep(q, signal) : undefined) ?? builtIn(q, signal);
}

/** Undefined if ripgrep can't be started. */
async function withRipgrep(q: GrepQuery, signal: AbortSignal): Promise<GrepResult | undefined> {
  const args = ["--no-config", "--no-heading", "--with-filename", "--null", "--color", "never", "--hidden", "--crlf"];
  if (q.count) args.push("--count");
  else args.push("--line-number", "--max-columns", "400", "--max-columns-preview", "--max-count", String(q.max + 1));
  if (q.ignoreCase) args.push("--ignore-case");
  if (q.fixed) args.push("--fixed-strings");
  if (q.context && !q.count) args.push("--context", String(q.context));
  if (q.glob) args.push("--glob", q.glob.replace(/^\.\//, ""));
  args.push("--glob", "!.git", "--", q.pattern, q.file ? `./${q.file}` : ".");
  const r = await runRipgrep(args, q.dir, signal);
  if (!r) return undefined;

  const result: GrepResult = { hits: [], counts: new Map(), truncated: r.cut, skipped: r.skipped };
  const hidden = new Map<string, boolean>();
  let matches = 0;
  for (const raw of r.stdout.split(/\r?\n/)) {
    const at = raw.indexOf("\0");
    if (at < 0) continue; // "--" between groups
    const file = toPosix(raw.slice(0, at)).replace(/^\.\//, "");
    if (!hidden.has(file)) hidden.set(file, q.hidden(file));
    if (hidden.get(file)) continue;
    const rest = raw.slice(at + 1);
    if (q.count) {
      result.counts.set(file, Number(rest));
      continue;
    }
    const m = rest.match(/^(\d+)([:-])(.*)$/s);
    if (!m) continue;
    const isContext = m[2] === "-";
    if (!isContext && ++matches > q.max) {
      result.truncated = true;
      break;
    }
    result.hits.push({ file, line: Number(m[1]), text: m[3], isContext });
    if (!isContext) result.counts.set(file, (result.counts.get(file) ?? 0) + 1);
  }
  return result;
}

function runRipgrep(args: string[], cwd: string, signal: AbortSignal): Promise<{ stdout: string; cut: boolean; skipped: string[] } | undefined> {
  return new Promise((resolve, reject) => {
    execFile("rg", args, { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true, signal }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      const cut = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      if (typeof code === "string" && !cut && !signal.aborted) return resolve(undefined);
      const skipped: string[] = [];
      if (err?.killed && !cut) skipped.push("the files that were left after 30 seconds");
      if (code === 2) {
        const problems = stderr.split(/\r?\n/).filter((l) => l.trim());
        const unreadable = problems.flatMap((l) => l.match(/^(?:rg: )?(?:\.[\\/])?(.+?): .*\(os error \d+\)$/)?.[1] ?? []);
        if (!unreadable.length) return reject(new GrepError(problems.slice(0, 6).join("\n").replace(/^rg: /, "") || "ripgrep failed"));
        skipped.push(...unreadable.map((f) => `${toPosix(f)} (can't be read)`));
      }
      resolve({ stdout, cut, skipped });
    });
  });
}

/** Run apart from the rest, because only a script can be stopped when a pattern takes forever on some line. */
const MATCH = new Script("lines.flatMap((line, i) => (re.test(line) ? [i] : []))");
const MATCH_MS = 2000;
const MAX_SLOW_FILES = 3;

async function builtIn(q: GrepQuery, signal: AbortSignal): Promise<GrepResult> {
  let re: RegExp;
  try {
    re = new RegExp(q.fixed ? q.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : q.pattern, q.ignoreCase ? "i" : "");
  } catch (err) {
    throw new GrepError((err as Error).message);
  }
  const glob = q.glob?.replace(/^\.\//, "");
  const pattern = glob?.replace(/^!/, "");
  const inGlob = pattern ? picomatch(pattern.includes("/") ? pattern : `**/${pattern}`, { dot: true }) : () => true;
  const wanted = (f: string) => inGlob(f) !== !!glob?.startsWith("!");

  const listing = q.file ? { files: [q.file], truncated: false } : await listFiles(q.dir, { max: MAX_FILES });
  const result: GrepResult = { hits: [], counts: new Map(), truncated: false, skipped: listing.truncated ? [`everything after the first ${MAX_FILES} files`] : [] };
  const box = createContext({ re, lines: [] as string[] });
  let matches = 0;
  let slow = 0;
  for (const file of listing.files) {
    if (signal.aborted) break;
    if (!wanted(file) || q.hidden(file)) continue;
    let bytes: Buffer;
    try {
      if ((await stat(join(q.dir, file))).size > MAX_FILE_BYTES) {
        result.skipped.push(`${file} (too large)`);
        continue;
      }
      bytes = await readFile(join(q.dir, file));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") result.skipped.push(`${file} (can't be read)`);
      continue;
    }
    if (isProbablyBinary(bytes)) continue;
    const { text } = decodeText(bytes);
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    box.lines = lines;
    let found: number[];
    try {
      found = MATCH.runInContext(box, { timeout: MATCH_MS }) as number[];
    } catch {
      result.skipped.push(`${file} (the pattern takes too long on it; use a simpler one)`);
      if (++slow < MAX_SLOW_FILES) continue;
      result.skipped.push("all files after that");
      break;
    }
    if (!found.length) continue;
    result.counts.set(file, found.length);
    if (q.count) continue;
    const shown = found.slice(0, q.max - matches);
    matches += found.length;
    const context = q.context ?? 0;
    const near = new Set(shown.flatMap((i) => Array.from({ length: 2 * context + 1 }, (_, k) => i - context + k)));
    const matching = new Set(shown);
    for (const i of [...near].sort((a, b) => a - b)) {
      if (i >= 0 && i < lines.length) result.hits.push({ file, line: i + 1, text: lines[i], isContext: !matching.has(i) });
    }
    if (matches > q.max) {
      result.truncated = true;
      break;
    }
  }
  return result;
}
