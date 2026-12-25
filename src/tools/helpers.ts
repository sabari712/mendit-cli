// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { formatPatch, structuredPatch, type StructuredPatch } from "diff";
import { parseAllDocuments } from "yaml";
import type { ResolvedPath } from "../policy/paths.js";
import { redactKnownValues } from "../policy/secrets.js";
import { toPosix } from "../util/fs.js";
import { closestMatches, MAX_LINE_CHARS, numberLines, toLines } from "../util/text.js";
import { listFiles } from "../workspace/files.js";
import type { ToolServices } from "./types.js";

/** Say that a path doesn't exist, and which similar ones do. */
export async function notFoundMessage(p: ResolvedPath, services: ToolServices): Promise<string> {
  let suggestions: string[] = [];
  try {
    const entries = await readdir(dirname(p.abs));
    suggestions = closestMatches(basename(p.abs), entries).map((e) => toPosix(join(dirname(p.rel), e)).replace(/^\.\//, ""));
  } catch {
    try {
      const { files } = await listFiles(services.ws.root, { max: 20_000 });
      suggestions = files.filter((f) => f.toLowerCase().endsWith("/" + basename(p.abs).toLowerCase()) || f.toLowerCase() === basename(p.abs).toLowerCase()).slice(0, 5);
    } catch {
      /* no suggestions */
    }
  }
  return `File not found: ${p.rel}.${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : " Use glob or list_dir to locate it."}`;
}

/** What to put before file names that are relative to this directory. */
export const prefixOf = (dir: ResolvedPath) => (dir.rel === "." ? "" : `${dir.rel.replace(/\/\.$/, "")}/`);

/** Comparing texts that differ in more lines than this takes too long; they are shown as replaced from the first to the last difference. */
const MAX_DIFF_EDITS = 2000;

export function unifiedDiff(rel: string, before: string, after: string, context = 3): { diff: string; added: number; removed: number } {
  const names = [`a/${rel}`, `b/${rel}`] as const;
  const patch = structuredPatch(...names, before, after, "", "", { context, maxEditLength: MAX_DIFF_EDITS }) ?? wholesalePatch(names, before, after, context);
  const lines = patch.hunks.flatMap((h) => h.lines);
  const diff = formatPatch(patch)
    .split("\n")
    .filter((l) => !l.startsWith("===="))
    .join("\n")
    .trim();
  return { diff, added: lines.filter((l) => l[0] === "+").length, removed: lines.filter((l) => l[0] === "-").length };
}

function wholesalePatch(names: readonly [string, string], before: string, after: string, context: number): StructuredPatch {
  const [a, b] = [toLines(before), toLines(after)];
  let head = 0;
  while (head < a.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - context);
  const rest = Math.max(0, tail - context);
  const lines = [
    ...a.slice(from, head).map((l) => ` ${l}`),
    ...a.slice(head, a.length - tail).map((l) => `-${l}`),
    ...b.slice(head, b.length - tail).map((l) => `+${l}`),
    ...a.slice(a.length - tail, a.length - rest).map((l) => ` ${l}`),
  ];
  const hunk = { oldStart: from + 1, oldLines: a.length - rest - from, newStart: from + 1, newLines: b.length - rest - from, lines };
  return { oldFileName: names[0], newFileName: names[1], oldHeader: "", newHeader: "", hunks: [hunk], index: undefined };
}

let pythonCmd: string | null | undefined;
function python(): Promise<string | null> {
  if (pythonCmd !== undefined) return Promise.resolve(pythonCmd);
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  return new Promise((resolve) => {
    const tryNext = (i: number) => {
      if (i >= candidates.length) return resolve((pythonCmd = null));
      execFile(candidates[i], ["--version"], { timeout: 3000, windowsHide: true }, (err, stdout, stderr) => {
        if (!err && /Python 3/.test(String(stdout) + String(stderr))) resolve((pythonCmd = candidates[i]));
        else tryNext(i + 1);
      });
    };
    tryNext(0);
  });
}

/**
 * Cheap syntax check after an edit so broken files are caught immediately,
 * not several steps later. Returns an error message or undefined.
 */
export async function checkSyntax(path: string, content: string): Promise<string | undefined> {
  const ext = extname(path).toLowerCase();
  try {
    if (ext === ".json" && !/\/\/|\/\*/.test(content) && !/tsconfig|jsconfig|\.vscode/.test(path)) {
      JSON.parse(content);
    } else if (ext === ".yaml" || ext === ".yml") {
      const wrong = parseAllDocuments(content).flatMap((d) => d.errors)[0];
      if (wrong) return wrong.message.split("\n")[0];
    } else if (ext === ".py") {
      const py = await python();
      if (!py) return undefined;
      return await new Promise((resolve) => {
        const child = execFile(
          py,
          ["-c", "import ast,sys\ntry:\n ast.parse(sys.stdin.read())\nexcept SyntaxError as e:\n print(f'line {e.lineno}: {e.msg}'); sys.exit(1)"],
          { timeout: 5000, windowsHide: true },
          (err, stdout) => resolve(err ? String(stdout).trim() || undefined : undefined),
        );
        child.stdin?.end(content);
      });
    }
  } catch (err) {
    return (err as Error).message.split("\n")[0];
  }
  return undefined;
}

/**
 * Lines of a file as the model gets to see them, from line `start` until the
 * room is used up. Stops at a whole line instead of having the middle cut out.
 * `complete` lists the ranges shown in full, for the file tracker.
 */
export function showLines(lines: string[], start: number, limit: number, room: number, secrets: string[]): { shown: string[]; end: number; complete: Array<[from: number, to: number]> } {
  // Only the user's own known secret values are scrubbed here; pattern-based
  // redaction would make edit_file unable to match the text it just read.
  const wanted = redactKnownValues(numberLines(lines.slice(start - 1, start - 1 + limit), start), secrets).split("\n");
  const shown = wanted.filter((l, n) => (room -= l.length + 1) >= 0 || n === 0);
  const end = start + shown.length - 1;
  const complete: Array<[number, number]> = [];
  for (let from = start, n = start; n <= end + 1; n++) {
    if (n <= end && lines[n - 1].length <= MAX_LINE_CHARS) continue;
    if (n > from) complete.push([from, n - 1]);
    from = n + 1;
  }
  return { shown, end, complete };
}
