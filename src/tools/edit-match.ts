// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { diffArrays } from "diff";

/**
 * Locate `oldString` inside file content for an edit, tolerating the small
 * mistakes models make (trailing whitespace, indentation drift, smart quotes,
 * double-escaped newlines) — but never guessing between several candidates.
 * Every tier requires a unique match; ambiguity is reported with line
 * numbers so the model can add context. A tolerated mistake never reaches the
 * file: lines the edit doesn't change keep the file's own text.
 */

export type MatchStrategy = "exact" | "line-trimmed" | "indentation" | "whitespace" | "unicode" | "unescaped" | "fuzzy";

export interface MatchResult {
  start: number;
  end: number;
  strategy: MatchStrategy;
  /** Replacement re-indented to fit the file when the model's indentation was off. */
  replacement: string;
}

export class EditMatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditMatchError";
  }
}

const lineOf = (content: string, index: number) => content.slice(0, index).split("\n").length;

/** Every position of `needle`, including overlapping ones: two of those are still two places. */
function allIndexes(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

function lineStarts(lines: string[]): number[] {
  const starts: number[] = [];
  let pos = 0;
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
  }
  return starts;
}

/** Find windows of `n` consecutive lines where `eq(windowLines)` holds. */
function lineWindows(content: string, n: number, eq: (window: string[]) => boolean): Array<{ start: number; end: number; line: number }> {
  const lines = content.split("\n");
  const starts = lineStarts(lines);
  const hits: Array<{ start: number; end: number; line: number }> = [];
  for (let i = 0; i + n <= lines.length; i++) {
    const w = lines.slice(i, i + n);
    if (eq(w)) hits.push({ start: starts[i], end: starts[i] + w.join("\n").length, line: i + 1 });
  }
  return hits;
}

const indentOf = (l: string) => l.match(/^[ \t]*/)![0];

/**
 * Translate an indentation from the model's version of the snippet to the
 * file's, using the lines both have in common (nearest first).
 */
function translateIndent(indent: string, at: number, pairs: Array<{ model: string; file: string }>): string {
  const near = pairs.map((p, i) => ({ ...p, distance: Math.abs(i - at) })).sort((a, b) => a.distance - b.distance);
  const exact = near.find((p) => p.model === indent);
  if (exact) return exact.file;
  const parent = near.filter((p) => indent.startsWith(p.model)).sort((a, b) => b.model.length - a.model.length)[0];
  if (!parent) return indent;
  const rest = indent.slice(parent.model.length);
  const scale = parent.model && parent.file ? parent.file.length / parent.model.length : 1;
  return parent.file + (Number.isInteger(rest.length * scale) && scale !== 1 ? parent.file[0].repeat(rest.length * scale) : rest);
}

/**
 * The replacement for `fileLines`, which the model quoted as `oldLines` with
 * small mistakes. Lines the edit doesn't change stay as they are in the file;
 * new lines get the file's indentation. `sure(i)` says whether line i was
 * quoted well enough to be changed.
 */
function mergeLines(fileLines: string[], oldLines: string[], newLines: string[], sure: (i: number) => boolean = () => true): { lines: string[] } | { wrong: number } {
  const pairs = oldLines.map((l, i) => ({ model: indentOf(l), file: indentOf(fileLines[i]) })).filter((_, i) => oldLines[i].trim());
  const out: string[] = [];
  let i = 0;
  for (const part of diffArrays(oldLines, newLines)) {
    if (part.added) for (const l of part.value) out.push(l.trim() ? translateIndent(indentOf(l), i, pairs) + l.trimStart() : l);
    else {
      for (let k = 0; k < part.value.length; k++, i++) {
        if (!part.removed) out.push(fileLines[i]);
        else if (!sure(i)) return { wrong: i };
      }
    }
  }
  return { lines: out };
}

// Same-length substitutions only, so offsets stay valid in the original text.
const UNICODE_MAP: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  " ": " ",
  " ": " ",
};
const normalizeUnicode = (s: string) => s.replace(/[‘-‟‐-―  ]/g, (c) => UNICODE_MAP[c] ?? c);

/** Longer lines are compared by their beginning: this only ranks candidates, and minified files have huge lines. */
const COMPARE_CHARS = 200;

/** How alike two lines are, from 0 to 1. Returns 0 early when they can't reach `min`. */
function similarity(a: string, b: string, min: number): number {
  if (a === b) return 1;
  const max = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) / max > 1 - min) return 0;
  if (max > COMPARE_CHARS) return similarity(a.slice(0, COMPARE_CHARS), b.slice(0, COMPARE_CHARS), 0);
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / max;
}

/**
 * What is being located: the old_string of edit_file, which can be any part
 * of the text, or the lines of a patch hunk, which only match whole lines.
 */
export type Quote = "old_string" | "hunk";
const NAME: Record<Quote, string> = { old_string: "old_string", hunk: "the text of the hunk (unchanged and removed lines)" };
const NARROW: Record<Quote, string> = {
  old_string: "Include more surrounding lines so it identifies exactly one location, or set replace_all: true to change every occurrence.",
  hunk: 'Include more unchanged context lines, or put a unique line above it after "@@ " (e.g. "@@ def name():"), so it identifies exactly one location.',
};

const OPENS_BLOCK = /[:({[]\s*(?:(?:#|\/\/).*)?$/;
const CLOSES_BLOCK = /^\s*(?:[)\]}]|(?:else|elif|except|finally|catch|case|default|end|rescue|ensure)\b)/;

/**
 * Whether code indented like this could be right: a block is deeper than the
 * line that opens it, and a dedent returns to a level that exists. `levels`
 * are the enclosing indentations, ending with that of the first line; `after`
 * are the lines that follow in the file.
 */
function indentationFits(levels: number[], lines: string[], after: string[]): boolean {
  const stack = [...levels];
  let prev = lines[0];
  let blank = false;
  for (const [i, line] of [...lines.slice(1), ...after].entries()) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const depth = indentOf(line).length;
    const top = stack.at(-1)!;
    const closes = CLOSES_BLOCK.test(line);
    if (OPENS_BLOCK.test(prev) && (depth < top || (depth === top && !closes))) return false;
    if (depth > top) stack.push(depth);
    while (stack.length && stack.at(-1)! > depth) stack.pop();
    if (stack.at(-1) !== depth) return false;
    // New text that drops to column 0 right after an indented line was written relative to the snippet.
    if (i < lines.length - 1 && depth === 0 && levels.at(-1)! > 0 && !blank && !closes) return false;
    prev = line;
    blank = false;
  }
  return true;
}

/**
 * A single-line old_string that starts after the line's indentation (e.g.
 * "return x" inside "    return x") with a multi-line new_string: most models
 * indent the extra lines as they should be in the file, but some write them
 * in a frame of their own. Text that fits the file is used as written.
 * Otherwise shift the extra lines — anchored on the original line if it
 * reappears, or relative to column 0 — if that makes them fit.
 */
function reindentInlineReplacement(content: string, start: number, end: number, replacement: string): string {
  if (content.slice(start, end).includes("\n") || !replacement.includes("\n")) return replacement;
  const lineStart = content.lastIndexOf("\n", start - 1) + 1;
  const prefix = content.slice(lineStart, start);
  if (!prefix || !/^[ \t]+$/.test(prefix)) return replacement;

  const own = prefix.length;
  const levels = [own];
  for (const l of content.slice(0, lineStart).split("\n").reverse()) {
    if (levels[0] === 0) break;
    if (l.trim() && indentOf(l).length < levels[0]) levels.unshift(indentOf(l).length);
  }
  const lines = replacement.split("\n");
  const following = content.slice(end).split("\n");
  const next = following.findIndex((l, i) => i > 0 && l.trim());
  const after = next < 0 ? [] : following.slice(1, next + 1);
  const fits = (extra: string[]) => indentationFits(levels, [prefix + lines[0], ...extra], after);

  const extra = lines.slice(1);
  if (fits(extra)) return replacement;
  const anchor = extra.findLast((l) => l.trim() === content.slice(start, end).trim());
  for (const base of new Set([anchor ? indentOf(anchor).length : 0, 0])) {
    const shifted = extra.map((l) => (!l.trim() ? l : own >= base ? prefix[0].repeat(own - base) + l : l.slice(Math.min(base - own, indentOf(l).length))));
    if (fits(shifted)) return [lines[0], ...shifted].join("\n");
  }
  return replacement;
}

/** `pick` may choose between several places (given as line numbers) when there is more to go by than the text itself. */
export function findEditTarget(content: string, oldString: string, newString: string, quote: Quote = "old_string", pick?: (lines: number[]) => number | undefined): MatchResult {
  const what = NAME[quote];
  /** The one place in `hits`, or undefined if there is none. */
  const only = <T>(hits: T[], line: (hit: T) => number, strategy: string): T | undefined => {
    if (hits.length <= 1) return hits[0];
    const lines = hits.map(line);
    const picked = pick?.(lines);
    if (picked !== undefined) return hits[lines.indexOf(picked)];
    throw new EditMatchError(`${what} matches ${hits.length} places (${strategy} match, lines ${lines.slice(0, 8).join(", ")}${hits.length > 8 ? ", …" : ""}). ${NARROW[quote]}`);
  };
  /** Where `needle` is in `hay`; a hunk has to start and end where lines do. */
  const occurrences = (hay: string, needle: string) =>
    allIndexes(hay, needle).filter((i) => quote === "old_string" || ((i === 0 || hay[i - 1] === "\n") && (i + needle.length === hay.length || hay[i + needle.length] === "\n")));
  const lineAt = (index: number) => lineOf(content, index);

  if (!oldString) throw new EditMatchError("old_string is empty. To create or fully replace a file, use write_file.");
  if (oldString === newString) {
    const at = content.indexOf(oldString.replace(/\r\n/g, "\n"));
    // Small models get stuck here: they repeat a fix that is already in place, while the failure comes from another line.
    if (at >= 0) {
      throw new EditMatchError(
        `nothing to change: line ${lineAt(at)} already has exactly this text. If a check still fails, the cause is in a different line. ` +
          "Read the failure output again, compare it with the other lines of the code, and edit the line that causes it.",
      );
    }
    throw new EditMatchError(
      "old_string and new_string are identical, so nothing would change. If you are trying to fix whitespace or indentation: " +
        "read_file shows each line as <line number><TAB><content>, so copy exactly what follows the tab. For larger fixes, rewrite the function or file with write_file.",
    );
  }
  const search = oldString.replace(/\r\n/g, "\n");
  const replacement = newString.replace(/\r\n/g, "\n");

  const inline = (start: number, end: number, strategy: MatchStrategy): MatchResult => {
    const adjusted = reindentInlineReplacement(content, start, end, replacement);
    return { start, end, strategy: adjusted === replacement ? strategy : "indentation", replacement: adjusted };
  };

  // 1. exact
  const exact = only(occurrences(content, search), lineAt, "exact");
  if (exact !== undefined) return inline(exact, exact + search.length, "exact");

  // The remaining tiers match whole lines, so newlines at the end of the snippet are handled apart.
  const sLines = search.replace(/\n+$/, "").split("\n");
  const n = sLines.length;
  const trimmed = sLines.map((l) => l.trim());
  const trailing = search.length - search.replace(/\n+$/, "").length;

  /** The edit for a block of lines that the snippet quotes, one for one but not exactly. */
  const lineEdit = (h: { start: number; end: number; line: number }, strategy: MatchStrategy, sure?: (file: string, quoted: string) => boolean): MatchResult => {
    const fileLines = content.slice(h.start, h.end).split("\n");
    if (n === 1 && !trailing && !indentOf(sLines[0])) {
      const start = h.start + indentOf(fileLines[0]).length;
      return inline(start, start + fileLines[0].trim().length, strategy);
    }
    let dropped = 0;
    while (dropped < trailing && replacement[replacement.length - 1 - dropped] === "\n") dropped++;
    const merged = mergeLines(fileLines, sLines, replacement.slice(0, replacement.length - dropped).split("\n"), sure && ((i) => sure(fileLines[i], sLines[i])));
    if ("wrong" in merged) {
      const i = merged.wrong;
      throw new EditMatchError(
        `${what} is close to lines ${h.line}-${h.line + n - 1}, but line ${h.line + i} is "${fileLines[i].trim().slice(0, 120)}", not "${sLines[i].trim().slice(0, 120)}". ` +
          "Nothing was changed. Copy the current text exactly and check that the change is still what you want.",
      );
    }
    let end = h.end;
    while (end - h.end < trailing && content[end] === "\n") end++;
    const newlines = Math.max(0, dropped - (trailing - (end - h.end)));
    return { start: h.start, end, strategy, replacement: merged.lines.join("\n") + "\n".repeat(newlines) };
  };

  // 2. trailing/leading whitespace per line
  const block = only(lineWindows(content, n, (w) => w.every((l, i) => l.trim() === trimmed[i])), (h) => h.line, "whitespace-insensitive");
  if (block) {
    const fileLines = content.slice(block.start, block.end).split("\n");
    return lineEdit(block, fileLines.some((l, i) => l.trim() && indentOf(l) !== indentOf(sLines[i])) ? "indentation" : "line-trimmed");
  }

  // 3. collapsed whitespace across a small window of lines
  const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
  const target = collapse(search);
  if (target) {
    const lines = content.split("\n");
    const starts = lineStarts(lines);
    const hits: Array<{ start: number; end: number; line: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const first = collapse(lines[i]);
      if (!first || !target.startsWith(first.slice(0, 12))) continue;
      for (let span = 1; span <= n + 4 && i + span <= lines.length; span++) {
        const text = lines.slice(i, i + span).join("\n");
        const c = collapse(text);
        if (c === target) {
          hits.push({ start: starts[i], end: starts[i] + text.length, line: i + 1 });
          break;
        }
        if (c.length > target.length) break;
      }
    }
    const hit = only(hits, (h) => h.line, "whitespace-collapsed");
    if (hit) {
      const fileLines = content.slice(hit.start, hit.end).split("\n");
      if (fileLines.length === n && fileLines.every((l, i) => collapse(l) === collapse(sLines[i]))) return lineEdit(hit, "whitespace");
      // The lines are broken differently, so replace the block as a whole.
      const pairs = [{ model: indentOf(sLines.find((l) => l.trim())!), file: indentOf(fileLines[0]) }];
      const moved = replacement.replace(/^\n+|\n+$/g, "").split("\n").map((l) => (l.trim() ? translateIndent(indentOf(l), 0, pairs) + l.trimStart() : l));
      return { start: hit.start, end: hit.end, strategy: "whitespace", replacement: moved.join("\n") };
    }
  }

  // 4. smart quotes / dashes / nbsp (length-preserving)
  const uSearch = normalizeUnicode(search);
  const start = only(occurrences(normalizeUnicode(content), uSearch), lineAt, "unicode-normalized");
  if (start !== undefined) {
    const end = start + uSearch.length;
    if (n === 1) return inline(start, end, "unicode");
    const merged = mergeLines(content.slice(start, end).split("\n"), search.split("\n"), replacement.split("\n"));
    return { start, end, strategy: "unicode", replacement: (merged as { lines: string[] }).lines.join("\n") };
  }

  // 5. model double-escaped the string (\\n instead of newlines)
  if (/\\[nt"']/.test(search)) {
    const unesc = (s: string) => s.replace(/\\([\\nt"'])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
    const es = unesc(search);
    const at = only(occurrences(content, es), lineAt, "unescaped");
    if (at !== undefined) return { start: at, end: at + es.length, strategy: "unescaped", replacement: unesc(replacement) };
  }

  // 6. fuzzy: only for multi-line blocks, high similarity, and a clear winner
  if (n >= 3) {
    const lines = content.split("\n");
    const starts = lineStarts(lines);
    const scored: Array<{ score: number; line: number; start: number; end: number }> = [];
    for (let i = 0; i + n <= lines.length; i++) {
      const w = lines.slice(i, i + n);
      if (similarity(w[0].trim(), trimmed[0], 0.8) < 0.8) continue;
      let total = 0;
      for (let k = 0; k < n; k++) total += similarity(w[k].trim(), trimmed[k], 0);
      const score = total / n;
      if (score >= 0.9) scored.push({ score, line: i + 1, start: starts[i], end: starts[i] + w.join("\n").length });
    }
    scored.sort((a, b) => b.score - a.score);
    // Misquoted context is fine, but the lines to change must be what the model thinks they are.
    const same = (file: string, quoted: string) => collapse(normalizeUnicode(file)) === collapse(normalizeUnicode(quoted));
    const winner = scored.length > 1 && scored[0].score - scored[1].score >= 0.05 ? scored[0] : only(scored, (s) => s.line, "approximate");
    if (winner) return lineEdit(winner, "fuzzy", same);
  }

  throw new EditMatchError(notFoundHint(content, sLines, what));
}

/** Point the model at the closest lines so it can re-read instead of guessing. */
function notFoundHint(content: string, sLines: string[], what: string): string {
  const first = sLines.find((l) => l.trim())?.trim() ?? "";
  const lines = content.split("\n");
  let best = { score: 0, line: 0 };
  if (first) {
    lines.forEach((l, i) => {
      const s = similarity(l.trim(), first, Math.max(best.score, 0.5));
      if (s > best.score) best = { score: s, line: i + 1 };
    });
  }
  const near = best.score > 0.5 ? ` The closest line is ${best.line}: "${lines[best.line - 1].trim().slice(0, 120)}".` : "";
  return `${what} was not found in the file.${near} Re-read the file (read_file) and copy the exact current text, including whitespace.`;
}

/** How many times a replace_all would replace `search` (matches don't overlap). */
export function countOccurrences(content: string, search: string): number {
  return search ? content.split(search.replace(/\r\n/g, "\n")).length - 1 : 0;
}
