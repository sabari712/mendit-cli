// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/** Small text helpers shared across layers. Keep dependency-free. */

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 59.5) return `${s.toFixed(s < 9.95 ? 1 : 0)}s`;
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Keep the head and tail of a long text, dropping the middle. Tails usually
 * carry the error summary of a failing command, so they get the larger share.
 */
export function truncateMiddle(text: string, maxChars: number, headShare = 0.35): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * headShare);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n… [${omitted} characters omitted] …\n\n${text.slice(text.length - tail)}`;
}

export function truncateEnd(text: string, maxChars: number, note = "truncated"): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… [${note}: ${text.length - maxChars} more characters]`;
}

export function truncateLine(line: string, max = 400): string {
  return line.length > max ? `${line.slice(0, max)}… [+${line.length - max} chars]` : line;
}

/** The lines of a text; a newline at the end doesn't start another one. */
export function toLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Longer lines are cut off when a file is shown. */
export const MAX_LINE_CHARS = 2000;

/** Render lines with right-aligned 1-based line numbers (ACI-friendly). */
export function numberLines(lines: string[], startLine: number): string {
  const width = String(startLine + lines.length - 1).length;
  return lines
    .map((l, i) => `${String(startLine + i).padStart(width, " ")}\t${truncateLine(l, MAX_LINE_CHARS)}`)
    .join("\n");
}

export function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((l) => (l.length ? prefix + l : l))
    .join("\n");
}

/** Very rough token estimate; good enough for budgeting when no usage data exists. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6);
}

export function oneLine(text: string, max = 120): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Levenshtein distance, used for "did you mean" suggestions. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function closestMatches(target: string, candidates: string[], limit = 3): string[] {
  const t = target.toLowerCase();
  return candidates
    .map((c) => ({ c, d: editDistance(t, c.toLowerCase()) }))
    .filter(({ c, d }) => d <= Math.max(2, Math.floor(c.length * 0.4)))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map(({ c }) => c);
}

/** Normalize tool failure output: pull out the lines that explain the failure. */
export function extractErrorLines(output: string, max = 20): string[] {
  const lines = output.split(/\r?\n/);
  const picked: string[] = [];
  const re =
    /(error|Error|ERROR|FAIL|FAILED|Failed|failed|Traceback|Exception|panic:|fatal:|✗|✖|AssertionError|expected|Expected|Cannot find|not found|undefined reference|SyntaxError|TypeError|ReferenceError|TS\d{4}|E\d{3,4}\b|warning: unused)/;
  const loc = /([\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|py|go|rs|java|kt|cs|c|cc|cpp|h|rb|php|swift|vue|svelte)):(\d+)/;
  for (let i = 0; i < lines.length && picked.length < max; i++) {
    const l = lines[i];
    if (re.test(l) || loc.test(l)) {
      const t = l.trim();
      if (t && !picked.includes(t)) picked.push(t.length > 300 ? `${t.slice(0, 300)}…` : t);
    }
  }
  return picked;
}
