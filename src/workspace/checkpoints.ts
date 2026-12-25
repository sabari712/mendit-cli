// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, fileHash, sha256 } from "../util/fs.js";
import { applyRestore, planRestore, type Checkpoint, type FileSnapshot, type RestoreResult } from "./restore.js";
import type { SnapshotChange, SnapshotStore } from "./snapshots.js";

export type { Checkpoint, FileSnapshot, RestoreResult } from "./restore.js";

/**
 * Turn-level checkpoints. Two mechanisms:
 *
 * 1. Project snapshots (preferred, needs git): the whole project is
 *    recorded before and after each turn in a shadow repository, so undo
 *    also reverts what shell commands changed.
 * 2. File snapshots (always): the original bytes of every file Mendit's file
 *    tools modify. Used for files the project snapshots leave out (ignored
 *    files, other directories), and for everything when git is unavailable.
 *
 * Undo only ever touches files the undone turns changed; edits the user made
 * to other files are left alone, even if they were made during the turn, and
 * edits to the same files are reported as conflicts before anything is
 * overwritten.
 */

/** A change this long before a command started still counts as its own: some file systems store whole seconds. */
const EARLY_MS = 1000;
const LATE_MS = 50;
const MAX_MARK_MS = 3000;

export class CheckpointStore {
  private checkpoints: Checkpoint[] = [];
  private current?: Checkpoint;
  /** When commands (or other tools that don't record their own changes) were running in this turn. */
  private spans: Array<{ from: number; to: number }> = [];
  /** Set when a snapshot took too long to repeat after every check. */
  private slow = false;

  constructor(
    private readonly dir: string,
    readonly snapshots?: SnapshotStore,
  ) {
    this.load();
  }

  private load() {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      const m = name.match(/^cp-(\d+)$/);
      if (!m) continue;
      try {
        const cp = JSON.parse(readFileSync(join(this.dir, name, "manifest.json"), "utf8")) as Checkpoint;
        this.checkpoints.push(cp);
      } catch {
        /* skip corrupt checkpoint */
      }
    }
    this.checkpoints.sort((a, b) => a.id - b.id);
  }

  /** Start a checkpoint for a new turn, recording the project state first. */
  async begin(label: string): Promise<void> {
    const id = Math.max(this.checkpoints.at(-1)?.id ?? 0, this.current?.id ?? 0) + 1;
    const cp: Checkpoint = { id, label, createdAt: Date.now(), files: [] };
    this.current = cp;
    this.spans = [];
    try {
      const s = await this.snapshots?.capture();
      cp.before = s?.tree;
      if (s?.unread.length) cp.unread = s.unread;
      if (!s) cp.untracked = "project snapshots are turned off";
    } catch (err) {
      cp.untracked = (err as Error).message;
    }
  }

  /**
   * Run something that may change files without recording them itself (a
   * command, an MCP tool, a hook), so that those changes are recognized as
   * Mendit's. Changes at any other time are the user's.
   */
  async during<T>(run: () => Promise<T>): Promise<T> {
    const span = { from: Date.now(), to: Infinity };
    this.spans.push(span);
    try {
      return await run();
    } finally {
      span.to = Date.now();
    }
  }

  /**
   * Close the current turn: record the project state after it and return
   * every path that Mendit changed (including through shell commands).
   */
  async finish(): Promise<SnapshotChange[]> {
    const cp = this.current;
    if (!cp) return [];
    cp.changed = [];
    if (this.snapshots && cp.before) {
      try {
        cp.after = (await this.snapshots.capture()).tree;
        const { ours, others } = await this.attribute(cp, await this.snapshots.changes(cp.before, cp.after));
        cp.changed = ours;
        if (others.length) cp.others = others;
      } catch (err) {
        cp.untracked = (err as Error).message;
      }
    }
    if (!this.spans.length) delete cp.untracked; // the file tools' own records are complete
    if ((cp.changed.length || cp.files.length) && !this.checkpoints.includes(cp)) this.checkpoints.push(cp);
    if (this.checkpoints.includes(cp)) await this.save(cp);
    return cp.changed;
  }

  /**
   * Split what changed since the turn began into Mendit's changes and
   * everyone else's. File tools record their files; for the rest, the time of
   * a file's last change shows whether a command was running.
   */
  private async attribute(cp: Checkpoint, changes: SnapshotChange[]): Promise<{ ours: SnapshotChange[]; others: string[] }> {
    const ours: SnapshotChange[] = [];
    const others: string[] = [];
    const files = new Map(cp.files.map((f) => [f.rel, f]));
    for (const c of changes) {
      const abs = join(this.snapshots!.root, c.path);
      const file = files.get(c.path);
      if (file && file.hashAfter === (await fileHash(abs))) {
        ours.push(c);
        continue;
      }
      const st = await lstat(abs).catch(() => undefined);
      // Moving or unpacking a file keeps its modification time, but not its change time.
      const at = st && (st.mtimeMs >= cp.createdAt ? st.mtimeMs : st.ctimeMs);
      // Untouched since before the turn, so it isn't new: the turn only stopped ignoring it.
      if (c.status === "added" && at !== undefined && at < cp.createdAt - 2 * EARLY_MS) continue;
      const byCommand = at === undefined || at < cp.createdAt ? this.spans.length > 0 : this.spans.some((s) => at >= s.from - EARLY_MS && at <= s.to + LATE_MS);
      if (byCommand || file) ours.push(c);
      if (!byCommand) others.push(c.path);
    }
    return { ours, others };
  }

  /**
   * Id of the project's current state, used to tie a check result to the code
   * it ran against. Undefined when snapshots are off or too slow mid-turn.
   */
  async mark(): Promise<string | undefined> {
    if (!this.snapshots || this.slow) return undefined;
    const started = Date.now();
    const tree = await this.snapshots.track();
    this.slow = Date.now() - started > MAX_MARK_MS;
    return tree;
  }

  /** Whether this turn's changes are being tracked with project snapshots. */
  get tracking(): boolean {
    return !!(this.snapshots && this.current?.before);
  }

  /** Every path Mendit changed since the turn began, or undefined when that isn't tracked. */
  async changesSoFar(): Promise<string[] | undefined> {
    const cp = this.current;
    const now = cp?.before ? await this.mark() : undefined;
    if (!cp?.before || !now) return undefined;
    try {
      return (await this.attribute(cp, await this.snapshots!.changes(cp.before, now))).ours.map((c) => c.path);
    } catch {
      return undefined;
    }
  }

  /** Paths that differ between two marks. */
  async changedBetween(from: string, to: string): Promise<string[]> {
    try {
      return this.snapshots ? (await this.snapshots.changes(from, to)).map((c) => c.path) : [];
    } catch {
      return [];
    }
  }

  private cpDir(id: number) {
    return join(this.dir, `cp-${id}`);
  }

  private async save(cp: Checkpoint) {
    await mkdir(this.cpDir(cp.id), { recursive: true });
    await atomicWrite(join(this.cpDir(cp.id), "manifest.json"), JSON.stringify(cp, null, 2));
  }

  /** Save a file's original content before its first modification in this turn. */
  async snapshot(abs: string, rel: string): Promise<void> {
    if (!this.current) await this.begin("changes");
    const cp = this.current!;
    if (cp.files.some((f) => f.abs === abs)) return;
    const snap: FileSnapshot = { abs, rel, existed: existsSync(abs) };
    if (snap.existed) {
      const data = await readFile(abs);
      const blob = `${cp.files.length}-${sha256(data).slice(0, 12)}.bin`;
      await mkdir(this.cpDir(cp.id), { recursive: true });
      await writeFile(join(this.cpDir(cp.id), blob), data);
      snap.blob = blob;
      snap.mode = (await stat(abs)).mode;
    }
    cp.files.push(snap);
    if (!this.checkpoints.includes(cp)) this.checkpoints.push(cp);
    await this.save(cp);
  }

  /** Forget a saved file that was not changed after all. */
  async discard(abs: string): Promise<void> {
    const cp = this.current;
    if (!cp?.files.some((f) => f.abs === abs && f.hashAfter === undefined)) return;
    cp.files = cp.files.filter((f) => f.abs !== abs);
    await this.save(cp);
  }

  /** Record the file hash after Mendit's write (for conflict detection on undo). */
  async recordAfter(abs: string): Promise<void> {
    const cp = this.current;
    const f = cp?.files.find((x) => x.abs === abs);
    if (!cp || !f) return;
    f.hashAfter = await fileHash(abs);
    await this.save(cp);
  }

  list(): Checkpoint[] {
    return this.checkpoints.filter((c) => c.files.length || c.changed?.length);
  }

  /** Files touched by file tools in the current turn. */
  currentFiles(): FileSnapshot[] {
    return this.current?.files ?? [];
  }

  /** Revert all checkpoints with id >= fromId. */
  async restore(fromId: number, force = false): Promise<RestoreResult> {
    const targets = this.list()
      .filter((c) => c.id >= fromId && !c.restored)
      .sort((a, b) => a.id - b.id);
    if (!targets.length) return { restored: [], deleted: [], conflicts: [] };
    const plan = await planRestore(targets, (cp) => this.cpDir(cp.id), this.snapshots);
    if (plan.conflicts.length && !force) return { restored: [], deleted: [], conflicts: plan.conflicts };
    const result = await applyRestore(plan, this.snapshots);
    for (const cp of targets) {
      cp.restored = true;
      await this.save(cp);
    }
    if (this.current && targets.includes(this.current)) this.current = undefined;
    return result;
  }

  /** Undo the most recent checkpoint that has not been restored yet. */
  async undoLast(force = false): Promise<(RestoreResult & { checkpoint?: Checkpoint }) | undefined> {
    const last = [...this.list()].reverse().find((c) => !c.restored);
    if (!last) return undefined;
    const r = await this.restore(last.id, force);
    return { ...r, checkpoint: last };
  }

  /** Unified diff of everything not yet undone, when snapshots are available. */
  async sessionDiff(): Promise<string | undefined> {
    const first = this.list().find((c) => !c.restored && c.before);
    if (!this.snapshots || !first?.before) return undefined;
    return this.snapshots.diff(first.before);
  }
}
