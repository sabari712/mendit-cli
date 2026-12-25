// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { userInstructionsPath } from "../config/paths.js";
import { toPosix } from "../util/fs.js";

/**
 * Project instruction files. Precedence is deterministic: per directory,
 * only the first file found in INSTRUCTION_FILES is used (so a repo with
 * both AGENTS.md and CLAUDE.md doesn't get conflicting duplicates). More
 * specific directories come later and therefore take priority.
 */
export const INSTRUCTION_FILES = ["MENDIT.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"];

export interface InstructionFile {
  path: string;
  scope: "user" | "project" | "directory";
  content: string;
  truncated: boolean;
}

function firstExisting(dir: string): string | undefined {
  for (const name of INSTRUCTION_FILES) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function loadInstructions(root: string, cwd: string, maxChars: number): InstructionFile[] {
  const found: Array<{ path: string; scope: InstructionFile["scope"] }> = [];
  const user = userInstructionsPath();
  if (existsSync(user)) found.push({ path: user, scope: "user" });

  const rootAbs = resolve(root);
  const dirs = [rootAbs];
  const rel = relative(rootAbs, resolve(cwd));
  if (rel && !rel.startsWith("..")) {
    let cur = rootAbs;
    for (const part of rel.split(sep)) {
      cur = join(cur, part);
      dirs.push(cur);
    }
  }
  dirs.forEach((d, i) => {
    const p = firstExisting(d);
    if (p) found.push({ path: p, scope: i === 0 ? "project" : "directory" });
  });

  const out: InstructionFile[] = [];
  let budget = maxChars;
  for (const f of found) {
    let content: string;
    try {
      content = readFileSync(f.path, "utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;
    const share = Math.max(2000, Math.floor(budget / Math.max(1, found.length - out.length)));
    const truncated = content.length > share;
    if (truncated) content = `${content.slice(0, share)}\n… [truncated: instruction file exceeds ${share} characters]`;
    budget -= content.length;
    out.push({ path: f.scope === "user" ? "~/.mendit/MENDIT.md" : toPosix(relative(rootAbs, f.path)) || f.path, scope: f.scope, content, truncated });
  }
  return out;
}

/** Instruction file that applies to a subdirectory, discovered lazily when the agent reads files there. */
export function directoryInstructionFor(root: string, fileAbs: string, alreadyLoaded: Set<string>): { path: string; content: string } | undefined {
  const rootAbs = resolve(root);
  let dir = resolve(fileAbs, "..");
  while (dir.length > rootAbs.length && dir.startsWith(rootAbs)) {
    const p = firstExisting(dir);
    if (p) {
      const rel = toPosix(relative(rootAbs, p));
      if (alreadyLoaded.has(rel)) return undefined;
      alreadyLoaded.add(rel);
      try {
        return { path: rel, content: readFileSync(p, "utf8").trim().slice(0, 8000) };
      } catch {
        return undefined;
      }
    }
    dir = resolve(dir, "..");
  }
  return undefined;
}
