// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { menditHome } from "../config/paths.js";
import { hasGit } from "./git.js";

/**
 * Whole-project snapshots in a shadow git repository (~/.mendit/snapshots/…)
 * whose work tree is the project. Unlike per-file checkpoints, a snapshot
 * also captures changes made by shell commands (formatters, codegen, `rm`,
 * package managers), so /undo can revert everything a turn did. The user's
 * own .git is never touched, and it works in folders that aren't git repos.
 *
 * Respects the project's .gitignore; dependency folders, build output, and
 * credential files (the ones the read policy denies) are excluded.
 */
const EXCLUDES = [
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".mypy_cache/",
  ".pytest_cache/",
  ".ruff_cache/",
  ".tox/",
  "target/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".cache/",
  ".gradle/",
  "*.pyc",
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.dist",
  "!.env.defaults",
  "!.env.schema",
  "!.env.test.example",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "!*.pub",
  ".ssh/",
  "**/.aws/credentials",
  ".netrc",
  "_netrc",
  ".git-credentials",
  "**/.docker/config.json",
  "**/.kube/config",
  "**/.mendit/credentials.json",
];

/**
 * Bytes are stored and restored exactly. Without this, the project's own
 * .gitattributes would convert line endings, expand keywords, and run filters.
 */
const ATTRIBUTES = "* -text !eol !crlf !ident !filter !working-tree-encoding\n";

/** The user's git settings apply (such as a global ignore file), except those that change content or run programs. */
const CONFIG = [
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.longpaths=true",
  "core.quotepath=false",
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "advice.addEmbeddedRepo=false",
  // Snapshots are unreferenced objects, so a shorter setting would delete the undo history.
  "gc.pruneExpire=2.weeks.ago",
].flatMap((c) => ["-c", c]);

/** Longest a snapshot may take. No live git holds the index lock for longer than this. */
const TIMEOUT_MS = 120_000;
/** How long to wait for another session's snapshot of the same project. */
const LOCK_WAIT_MS = 10_000;

/**
 * Inside a git hook or `git rebase --exec`, GIT_* variables point at the user's
 * own index and objects; the shadow repository must not inherit them.
 */
function shadowEnv(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k) || /^GIT_(EXEC_PATH|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM)$/i.test(k));
  return { ...Object.fromEntries(own), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

export interface Snapshot {
  tree: string;
  /** Files and folders that could not be read, so their state is unknown. */
  unread: string[];
}

export interface SnapshotChange {
  path: string;
  status: "added" | "modified" | "deleted";
  /** A nested git repository: only its commit id is known, not its files. */
  repo?: true;
}

interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const reason = (r: GitRun) => (r.timedOut ? "git took too long" : (r.stderr.match(/^(?:fatal|error): (.+)$/m)?.[1] ?? `git exited with code ${r.code}`));

/** What git says about files it had to skip: in use or no permission, or a repository without commits. */
const SKIPPED = [/^error: unable to index file '(.+)'$/gm, /^warning: could not open directory '(.+)': /gm, /^error: '(.+)' does not have a commit checked out$/gm];

export class SnapshotStore {
  private readonly gitDir: string;
  private ready?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private tidied = false;
  /** Set when the project is too large to snapshot, so that no later turn waits for it again. */
  private tooSlow = false;

  constructor(
    readonly root: string,
    dir?: string,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {
    const abs = resolve(root);
    const key = createHash("sha1").update(process.platform === "win32" ? abs.toLowerCase() : abs).digest("hex").slice(0, 16);
    this.gitDir = dir ?? join(menditHome(), "snapshots", key);
  }

  private argv(args: string[], workTree = this.root): string[] {
    return ["--git-dir", this.gitDir, "--work-tree", workTree, ...CONFIG, ...args];
  }

  private git(args: string[], opts: { input?: string; timeoutMs?: number; workTree?: string; index?: string } = {}): Promise<GitRun> {
    return new Promise((res) => {
      const child = execFile(
        "git",
        this.argv(args, opts.workTree),
        {
          cwd: opts.workTree ?? this.root,
          timeout: opts.timeoutMs ?? 60_000,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          env: { ...shadowEnv(), ...(opts.index && { GIT_INDEX_FILE: opts.index }) },
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
          res({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: !!(err as { killed?: boolean } | null)?.killed });
        },
      );
      child.stdin?.on("error", () => undefined); // git may exit before reading its input
      if (opts.input !== undefined) child.stdin?.end(opts.input);
    });
  }

  /** Run a git command that writes the index, waiting while another session's git holds the lock. */
  private async locked(args: string[], opts: { input?: string } = {}): Promise<GitRun> {
    const lock = join(this.gitDir, "index.lock");
    const giveUp = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      const r = await this.git(args, { ...opts, timeoutMs: this.timeoutMs });
      if (r.timedOut) {
        await rm(lock, { force: true }).catch(() => undefined); // left behind by the git that was just stopped
        return r;
      }
      if (r.code === 0 || !/index\.lock': File exists/.test(r.stderr) || Date.now() > giveUp) return r;
      const held = await stat(lock).catch(() => undefined);
      // Older than any running git can be: its owner was killed.
      if (held && Date.now() - held.mtimeMs > TIMEOUT_MS) await rm(lock, { force: true }).catch(() => undefined);
      else await sleep(50);
    }
  }

  /** Create the shadow repository on first use. */
  private init(): Promise<void> {
    this.ready ??= this.create().catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  private async create(): Promise<void> {
    if (!hasGit()) throw new Error("git is not installed");
    mkdirSync(join(this.gitDir, "info"), { recursive: true });
    for (let tries = 1; !existsSync(join(this.gitDir, "HEAD")); tries++) {
      const r = await this.git(["init", "-q", "--template="]);
      if (r.code === 0) break;
      if (tries === 10) throw new Error(reason(r));
      await sleep(50); // another session may be creating it right now
    }
    writeFileSync(join(this.gitDir, "info", "exclude"), EXCLUDES.join("\n") + "\n");
    writeFileSync(join(this.gitDir, "info", "attributes"), ATTRIBUTES);
  }

  /** Record the current state of the project. Throws, with the reason, when that isn't possible. */
  capture(): Promise<Snapshot> {
    // One at a time: git allows a single writer and fails instead of waiting.
    const next = this.queue.then(() => this.captureNow());
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async captureNow(): Promise<Snapshot> {
    if (this.tooSlow) throw new Error("the project is too large to snapshot in time");
    await this.init();
    // One file that can't be read must not cost the whole snapshot.
    const add = await this.locked(["add", "-A", "--ignore-errors", "--", "."]);
    this.tooSlow = add.timedOut;
    const unread = SKIPPED.flatMap((re) => [...add.stderr.matchAll(re)].map((m) => m[1].replace(/\/$/, "")));
    if (add.code !== 0 && (!unread.length || /^fatal:|failed to insert into database/m.test(add.stderr))) throw new Error(reason(add));
    const tree = await this.locked(["write-tree"]);
    if (tree.code !== 0) throw new Error(reason(tree));
    this.tidy();
    return { tree: tree.stdout.trim(), unread };
  }

  /** Like capture(), but best-effort: the tree id, or undefined. */
  async track(): Promise<string | undefined> {
    try {
      return (await this.capture()).tree;
    } catch {
      return undefined;
    }
  }

  /** Files that differ between two snapshots. */
  async changes(from: string, to: string): Promise<SnapshotChange[]> {
    if (from === to) return [];
    const r = await this.git(["diff-tree", "-r", "--no-renames", "--raw", "-z", from, to]);
    if (r.code !== 0) throw new Error(`Could not compare snapshots: ${reason(r)}`);
    const out: SnapshotChange[] = [];
    // Pairs of ":<old mode> <new mode> <old id> <new id> <status>" and the path.
    const parts = r.stdout.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [oldMode, newMode, , , s] = parts[i].slice(1).split(" ");
      const change: SnapshotChange = { path: parts[i + 1], status: s === "A" ? "added" : s === "D" ? "deleted" : "modified" };
      if (oldMode === "160000" || newMode === "160000") change.repo = true;
      out.push(change);
    }
    return out;
  }

  /** Unified diff between two snapshots (or a snapshot and the current state). */
  async diff(from: string, to?: string): Promise<string> {
    const target = to ?? (await this.track());
    if (!target) return "";
    const r = await this.git(["diff", "--no-color", "--no-ext-diff", from, target]);
    return r.code === 0 ? r.stdout : "";
  }

  /** Which of these objects exist: a snapshot (`tree`) or a file in one (`tree:path`). */
  async existing(names: string[]): Promise<Set<string>> {
    if (!names.length) return new Set();
    const r = await this.git(["cat-file", "--batch-check"], { input: names.join("\n") + "\n" });
    const lines = r.stdout.split("\n");
    return new Set(r.code === 0 ? names.filter((_, i) => lines[i] && !/ missing$/.test(lines[i])) : []);
  }

  /** Which of these paths a snapshot left out because of the .gitignore files it contains. */
  async ignoredIn(tree: string, paths: string[]): Promise<Set<string>> {
    if (!paths.length) return new Set();
    // The project's rules may be different by now, so apply the old ones in an empty folder.
    const dir = await mkdtemp(join(tmpdir(), "mendit-rules-"));
    try {
      await this.git(["checkout", tree, "--", ":(glob)**/.gitignore"], { workTree: dir, index: join(dir, "index") });
      const r = await this.git(["check-ignore", "--no-index", "--stdin", "-z"], { workTree: dir, input: paths.join("\0") + "\0" });
      if (r.code > 1) throw new Error(`Could not check the ignore rules: ${reason(r)}`);
      return new Set(r.stdout.split("\0").filter(Boolean));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Write these files as they were in a snapshot. Files that are in use are skipped: compare afterwards. */
  async checkout(tree: string, paths: string[]): Promise<void> {
    if (!paths.length) return;
    const r = await this.locked(["--literal-pathspecs", "checkout", tree, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths.join("\0") + "\0" });
    if (/^fatal:/m.test(r.stderr)) throw new Error(`Restore failed: ${reason(r)}`);
  }

  /**
   * Snapshots pile up as loose objects, so let git pack them and drop what is
   * older than two weeks. Once per session, without waiting for it.
   */
  private tidy(): void {
    if (this.tidied) return;
    this.tidied = true;
    spawn("git", this.argv(["gc", "--auto", "--quiet"]), { cwd: this.root, env: shadowEnv(), stdio: "ignore", detached: true, windowsHide: true })
      .on("error", () => undefined)
      .unref();
  }
}
