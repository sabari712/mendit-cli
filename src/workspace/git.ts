// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const GIT_ENV = { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };

/**
 * A project's .git/config can name programs, and git runs them even for `git status`.
 * A cloned repository has none, but an unpacked archive may, and Mendit reads the git
 * state before the user trusts anything. So the ones set inside the project are off.
 */
const NO_FSMONITOR = ["-c", "core.fsmonitor=false"];
const filtersOff = new Map<string, Promise<NodeJS.ProcessEnv>>();

function envWithoutProjectFilters(cwd: string): Promise<NodeJS.ProcessEnv> {
  let env = filtersOff.get(cwd);
  if (!env) {
    env = run(["config", "--show-scope", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], cwd, 5000, GIT_ENV).then((r) => {
      const names = r.stdout.split("\n").flatMap((l) => /^(?:local|worktree)\t(.+)$/.exec(l)?.slice(1) ?? []);
      const out: NodeJS.ProcessEnv = { ...GIT_ENV, GIT_CONFIG_COUNT: String(names.length) };
      names.forEach((name, i) => {
        out[`GIT_CONFIG_KEY_${i}`] = name;
        out[`GIT_CONFIG_VALUE_${i}`] = name.endsWith(".required") ? "false" : "";
      });
      return names.length ? out : GIT_ENV;
    });
    filtersOff.set(cwd, env);
  }
  return env;
}

export async function git(args: string[], cwd: string, timeoutMs = 15_000, maxBuffer = 20 * 1024 * 1024): Promise<GitResult> {
  const [sub, ...rest] = args;
  const safe = sub === "diff" || sub === "show" ? [sub, "--no-ext-diff", "--no-textconv", ...rest] : args;
  return run([...NO_FSMONITOR, ...safe], cwd, timeoutMs, await envWithoutProjectFilters(cwd), maxBuffer);
}

function run(args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, maxBuffer = 1024 * 1024): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as unknown as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
    });
  });
}

/** Synchronous root lookup for startup (fast; no async plumbing needed). */
export function findGitRoot(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true });
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

let gitAvailable: boolean | undefined;
export function hasGit(): boolean {
  if (gitAvailable === undefined) {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore", timeout: 5000, windowsHide: true });
      gitAvailable = true;
    } catch {
      gitAvailable = false;
    }
  }
  return gitAvailable;
}

export async function currentBranch(cwd: string): Promise<string | undefined> {
  // Also has an answer before the first commit.
  const r = await git(["branch", "--show-current"], cwd, 5000);
  return r.code === 0 ? r.stdout.trim() || "HEAD" : undefined;
}

/**
 * True when the project's node_modules came with it instead of being installed by the user:
 * they are committed, or the folder isn't a git repository (a downloaded archive).
 */
export async function shipsNodeModules(root: string): Promise<boolean> {
  if (!existsSync(join(root, "node_modules"))) return false;
  const r = await git(["ls-files", "--", ":(icase)node_modules"], root);
  return r.code !== 0 || r.stdout.trim() !== "";
}

export interface StatusEntry {
  code: string;
  path: string;
}

export async function statusEntries(cwd: string): Promise<StatusEntry[] | undefined> {
  const r = await git(["status", "--porcelain=v1", "-z", "-uall", "--no-renames"], cwd, 10_000);
  if (r.code !== 0) return undefined;
  return r.stdout
    .split("\0")
    .filter((l) => l.length > 3)
    .map((l) => ({ code: l.slice(0, 2), path: l.slice(3) }));
}

export async function statusSummary(cwd: string): Promise<string> {
  const entries = await statusEntries(cwd);
  if (!entries) return "not a git repository";
  if (!entries.length) return "clean";
  const shown = entries.slice(0, 15).map((e) => `${e.code} ${e.path}`);
  return `${entries.length} changed:\n${shown.join("\n")}${entries.length > 15 ? `\n… and ${entries.length - 15} more` : ""}`;
}

export async function diff(cwd: string, opts: { staged?: boolean; base?: string; paths?: string[]; stat?: boolean; context?: number } = {}): Promise<GitResult> {
  const args = ["diff", "--no-color", "--no-ext-diff"];
  if (opts.stat) args.push("--stat");
  if (opts.context !== undefined) args.push(`-U${opts.context}`);
  if (opts.staged) args.push("--cached");
  if (opts.base) args.push(opts.base);
  if (opts.paths?.length) args.push("--", ...opts.paths);
  return git(args, cwd, 20_000);
}

/** Diff of all changes (staged + unstaged) against HEAD, plus untracked files listed. */
export async function workingTreeDiff(cwd: string, base = "HEAD"): Promise<{ diff: string; untracked: string[] }> {
  const d = await git(["diff", "--no-color", "--no-ext-diff", base], cwd, 20_000);
  const u = await git(["ls-files", "-z", "--others", "--exclude-standard"], cwd, 10_000);
  return { diff: d.code === 0 ? d.stdout : "", untracked: u.code === 0 ? u.stdout.split("\0").filter(Boolean) : [] };
}
