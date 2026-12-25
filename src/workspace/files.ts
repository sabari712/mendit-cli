// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile, execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { toPosix } from "../util/fs.js";
import { plural } from "../util/text.js";

/** Directories that are almost never relevant to a coding task. */
export const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "coverage",
  ".gradle",
  ".idea",
  ".vscode",
  "vendor",
  "bin",
  "obj",
  ".terraform",
  ".dart_tool",
  "Pods",
  ".mendit",
]);

let rgPath: string | null | undefined;
export function ripgrep(): string | null {
  if (rgPath !== undefined) return rgPath;
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    rgPath = "rg";
  } catch {
    rgPath = null;
  }
  return rgPath;
}

function run(file: string, args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      // rg exits 1 when nothing matched; that is still a successful listing.
      const code = (err as { code?: unknown } | null)?.code;
      resolve({ ok: !err || code === 1, stdout: String(stdout ?? "") });
    });
  });
}

export interface ListOptions {
  max?: number;
  /** Include files ignored by .gitignore. */
  includeIgnored?: boolean;
}

/**
 * List project files as posix paths relative to `dir`. Uses ripgrep (fast,
 * honours .gitignore), then `git ls-files`, then a bounded directory walk.
 */
export async function listFiles(dir: string, opts: ListOptions = {}): Promise<{ files: string[]; truncated: boolean }> {
  const max = opts.max ?? 20_000;
  const rg = ripgrep();
  if (rg) {
    const args = ["--no-config", "--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules"];
    if (opts.includeIgnored) args.push("--no-ignore");
    const r = await run(rg, args, dir, 20_000);
    if (r.ok) return cap(r.stdout.split(/\r?\n/).filter(Boolean).map(toPosix), max);
  }
  const g = await run("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], dir, 20_000);
  if (g.ok && g.stdout.trim()) return cap(g.stdout.split("\0").filter(Boolean).map(toPosix), max);
  return walk(dir, max);
}

function cap(files: string[], max: number) {
  const sorted = files.sort();
  return { files: sorted.slice(0, max), truncated: sorted.length > max };
}

async function walk(root: string, max: number): Promise<{ files: string[]; truncated: boolean }> {
  const out: string[] = [];
  const queue = [root];
  while (queue.length && out.length < max) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!DEFAULT_IGNORE_DIRS.has(e.name)) queue.push(join(dir, e.name));
      } else if (e.isFile()) {
        out.push(toPosix(relative(root, join(dir, e.name))));
        if (out.length >= max) break;
      }
    }
  }
  return { files: out.sort(), truncated: out.length >= max };
}

/** Compact directory tree for orientation (dirs first, capped per level). */
export function renderTree(files: string[], opts: { maxDepth?: number; maxEntriesPerDir?: number } = {}): string {
  const maxDepth = opts.maxDepth ?? 2;
  const perDir = opts.maxEntriesPerDir ?? 25;
  interface Node {
    dirs: Map<string, Node>;
    files: string[];
    count: number;
  }
  const root: Node = { dirs: new Map(), files: [], count: 0 };
  for (const f of files) {
    const parts = f.split("/");
    let node = root;
    node.count++;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { dirs: new Map(), files: [], count: 0 };
        node.dirs.set(parts[i], child);
      }
      child.count++;
      node = child;
    }
    node.files.push(parts[parts.length - 1]);
  }
  const lines: string[] = [];
  const render = (node: Node, prefix: string, depth: number) => {
    const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
    const entries: string[] = [];
    for (const [name, child] of dirs) {
      entries.push(`${prefix}${name}/ (${plural(child.count, "file")})`);
      if (depth < maxDepth) {
        lines.push(...entries.splice(0));
        render(child, prefix + "  ", depth + 1);
      }
    }
    lines.push(...entries);
    const shownFiles = node.files.sort().slice(0, perDir);
    for (const f of shownFiles) lines.push(`${prefix}${f}`);
    if (node.files.length > perDir) lines.push(`${prefix}… ${node.files.length - perDir} more files`);
  };
  render(root, "", 1);
  return lines.join("\n");
}
