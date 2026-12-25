// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { checksOther, narrows, type CheckKind } from "./checks.js";

export interface FileChange {
  rel: string;
  added: number;
  removed: number;
  kind: "created" | "modified" | "deleted" | "moved" | "command";
}

export interface CommandRecord {
  command: string;
  exitCode: number | null;
  durationMs: number;
  ok: boolean;
  timedOut?: boolean;
}

export type CheckOutcome = "pass" | "fail" | "inconclusive";

/** The result of a test, type check, lint, or build, tied to the code it ran against. */
export interface CheckRecord {
  kind: CheckKind;
  command: string;
  outcome: CheckOutcome;
  exitCode: number | null;
  timedOut?: boolean;
  /** The test runner succeeded without running a single test. */
  ranNothing?: boolean;
  /** It failed before it could look at the code, so any later check of its kind replaces it. */
  notRun?: boolean;
  /** Folder it ran in, relative to the project, when that isn't the usual one. */
  cwd?: string;
  /** Ledger version when the check ran. */
  version: number;
  /** Project snapshot (git tree id) when the check ran, if snapshots are available. */
  tree?: string;
  /** From an earlier turn; only usable if the project is provably unchanged since. */
  carried?: boolean;
}

/**
 * What actually happened during a turn, independent of what the model says.
 * Written only by tools, never by the model.
 */
export class ChangeLedger {
  files = new Map<string, FileChange>();
  commands: CommandRecord[] = [];
  checks: CheckRecord[] = [];
  deniedActions = 0;
  /** The user or the policy refused to run a check in this turn, so there is no point in asking for one. */
  checkDeclined = false;
  /** Files changed in an earlier turn of this session. */
  earlierChanges = false;
  /** Increases whenever the project may have changed; answers "did anything change since…?". */
  version = 0;
  /** A command may have changed files, and nobody has compared the project yet to find out. */
  maybeChanged = false;
  private lastEdit = new Map<string, number>();

  /** Start a new turn. The checks that count are kept, because the code may still be the same. */
  reset(): void {
    this.earlierChanges ||= this.files.size > 0;
    this.files.clear();
    this.commands = [];
    this.deniedActions = 0;
    this.checkDeclined = false;
    this.maybeChanged = false;
    this.lastEdit.clear();
    this.checks = this.latestChecks()
      .filter((c) => c.tree)
      .map((c) => ({ ...c, carried: true }));
  }

  recordFile(change: FileChange): void {
    // Changes made by commands are discovered later, so they don't mark a point in time.
    if (change.kind !== "command") this.lastEdit.set(change.rel, ++this.version);
    const prev = this.files.get(change.rel);
    if (prev) {
      prev.added += change.added;
      prev.removed += change.removed;
      if (change.kind === "deleted") prev.kind = "deleted";
      else if (prev.kind === "command" || prev.kind === "deleted") prev.kind = change.kind;
    } else this.files.set(change.rel, { ...change });
  }

  recordCommand(rec: CommandRecord): void {
    this.commands.push(rec);
  }

  recordCheck(rec: Omit<CheckRecord, "version">): void {
    this.checks.push({ ...rec, version: this.version });
  }

  /** A command other than a check succeeded and may have changed files in ways the file tools don't see. */
  touch(): void {
    this.version++;
    this.maybeChanged = true;
  }

  /** Every path that differs from the start of the turn, as found by comparing snapshots. */
  settle(paths: string[]): void {
    const known = new Set([...this.files.keys()].flatMap((rel) => rel.split(" → ")));
    for (const rel of paths) if (!known.has(rel)) this.recordFile({ rel, added: 0, removed: 0, kind: "command" });
    this.maybeChanged = false;
  }

  get changedFiles(): FileChange[] {
    return [...this.files.values()];
  }

  /**
   * The checks that count, oldest first: the most recent of each kind, and
   * before it failed runs that it doesn't settle: the same command on more of
   * the project, or on another part of it. A passing `pytest tests/test_a.py`
   * says nothing about a failing `pytest` or `pytest tests/test_b.py`.
   */
  latestChecks(): CheckRecord[] {
    let out: CheckRecord[] = [];
    for (const c of this.checks) {
      out = out.filter((p) => p.kind !== c.kind || (p.outcome === "fail" && !p.timedOut && !p.notRun && (narrows(c.command, p.command) || checksOther(inFolder(c), inFolder(p)))));
      out.push(c);
    }
    return out;
  }

  /** Files changed through the file tools after the given version. */
  editedSince(version: number): string[] {
    return [...this.lastEdit].filter(([, v]) => v > version).map(([rel]) => rel);
  }
}

const inFolder = (c: CheckRecord) => (c.cwd ? `cd "${c.cwd}" && ${c.command}` : c.command);
