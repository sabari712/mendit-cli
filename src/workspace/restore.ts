// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readdirSync } from "node:fs";
import { chmod, readFile, rename, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWrite, fileHash, sha256 } from "../util/fs.js";
import type { SnapshotChange, SnapshotStore } from "./snapshots.js";

/** The original bytes of a file, saved before Mendit's file tools first changed it in a turn. */
export interface FileSnapshot {
  abs: string;
  rel: string;
  existed: boolean;
  blob?: string;
  /** File permissions, for putting a deleted file back. */
  mode?: number;
  /** Hash after Mendit's last write, used to detect later external edits. */
  hashAfter?: string | null;
}

export interface Checkpoint {
  id: number;
  label: string;
  createdAt: number;
  files: FileSnapshot[];
  /** Project snapshot (tree id) before and after the turn. */
  before?: string;
  after?: string;
  /** Every path the turn changed, including changes made by shell commands. */
  changed?: SnapshotChange[];
  /** Paths that changed while none of Mendit's tools was running: the user's own edits, or a background process. */
  others?: string[];
  /** Paths the first snapshot could not read, so nobody knows what was in them. */
  unread?: string[];
  /** Why the changes made by this turn's commands are not known. */
  untracked?: string;
  restored?: boolean;
}

export interface RestoreResult {
  restored: string[];
  deleted: string[];
  /** Files modified outside Mendit since the checkpoint; restored only when forced. */
  conflicts: string[];
  /** Changed paths that were left as they are, and why. */
  kept?: Array<{ path: string; reason: string }>;
  /** Something else the user should know about what was not undone. */
  note?: string;
}

interface SavedCopy {
  dir: string;
  file: FileSnapshot;
}

/** One path to put back, and where its original state comes from. */
interface Step {
  path: string;
  abs: string;
  /** The first undone turn that touched it. */
  turn: Checkpoint;
  /** The project snapshot that has the original… */
  tree?: string;
  /** …or, for files that snapshots leave out, the copy a file tool saved. */
  saved?: SavedCopy;
  /** The original state is "no such file". */
  remove?: boolean;
}

export interface RestorePlan {
  steps: Step[];
  conflicts: string[];
  kept: Map<string, string>;
  note?: string;
}

const savedHash = async (c: SavedCopy) => (c.file.existed && c.file.blob ? sha256(await readFile(join(c.dir, c.file.blob))) : null);
/** The name of a file as the disk spells it, which can differ in case from how it is looked up. */
function nameOnDisk(abs: string): string {
  const name = basename(abs);
  if (!existsSync(abs)) return name;
  try {
    const names = readdirSync(dirname(abs));
    return names.includes(name) ? name : (names.find((n) => n.toLowerCase() === name.toLowerCase()) ?? name);
  } catch {
    return name; // a folder that can't be listed
  }
}
const currentHash = async (abs: string) => (existsSync(abs) ? ((await fileHash(abs)) ?? "unreadable") : null);

/**
 * Work out how to undo the given turns (oldest first) without touching
 * anything. Each path goes back to how it was when the first of these turns
 * changed it. Edits by anyone else after that point are conflicts.
 */
export async function planRestore(targets: Checkpoint[], dirOf: (cp: Checkpoint) => string, snaps?: SnapshotStore): Promise<RestorePlan> {
  let unavailable = "its project snapshot is gone";
  let now: string | undefined;
  try {
    now = (await snaps?.capture())?.tree;
    if (!now) unavailable = "project snapshots are turned off";
  } catch (err) {
    unavailable = `project snapshots are not working: ${(err as Error).message}`;
  }
  const trees = targets.flatMap((cp) => [cp.before, cp.after]).filter((t) => t !== undefined);
  const known = now ? await snaps!.existing([...new Set(trees)]) : new Set<string>();
  const has = (tree?: string): tree is string => tree !== undefined && known.has(tree);

  const all = new Map<string, Step>();
  const kept = new Map<string, string>();
  const clashes = new Set<string>();
  for (const [i, cp] of targets.entries()) {
    const unread = (path: string) => cp.unread?.some((u) => path === u || path.startsWith(`${u}/`));
    for (const { path } of cp.changed ?? []) {
      if (all.has(path)) continue;
      if (has(cp.before) && !unread(path)) all.set(path, { path, abs: join(snaps!.root, path), turn: cp, tree: cp.before });
      else kept.set(path, unread(path) ? "it could not be read when the turn began" : unavailable);
    }
    const inTree = has(cp.before) ? await snaps!.existing(cp.files.map((f) => `${cp.before}:${f.rel}`)) : new Set<string>();
    for (const file of cp.files) {
      const step = all.get(file.rel);
      const saved = { dir: dirOf(cp), file };
      if (!step) all.set(file.rel, { path: file.rel, abs: file.abs, turn: cp, tree: inTree.has(`${cp.before}:${file.rel}`) && !unread(file.rel) ? cp.before : undefined, saved });
      else if (step.turn === cp) step.saved = saved;
    }
    for (const path of cp.others ?? []) {
      if (all.has(path)) clashes.add(path);
      else kept.set(path, "it changed during the turn, but not through Mendit");
    }

    // Whatever changed between this turn and the next one (or now) is someone else's work.
    const later = targets.slice(i + 1);
    const next = later.flatMap((t) => [t.before, t.after]).find(has) ?? now;
    const between = has(cp.after) && next ? new Set((await snaps!.changes(cp.after, next)).map((c) => c.path)) : undefined;
    for (const path of between ?? []) if (all.has(path)) clashes.add(path);
    for (const file of cp.files) {
      if (between && all.get(file.rel)?.tree) continue;
      const use = later.find((t) => t.files.some((f) => f.rel === file.rel));
      const found = use ? await savedHash({ dir: dirOf(use), file: use.files.find((f) => f.rel === file.rel)! }) : await currentHash(file.abs);
      if (found !== file.hashAfter) clashes.add(file.rel);
    }
  }

  // Only paths that differ from their original need work, and only there can something be lost.
  const steps: Step[] = [];
  for (const [tree, group] of byTree([...all.values()])) {
    const differs = new Map((await snaps!.changes(tree, now!)).map((c) => [c.path, c]));
    // A turn that edits .gitignore makes files show up that existed all along; deleting those would lose them.
    const rulesChanged = [...differs.keys()].some((p) => basename(p) === ".gitignore");
    const hidden = rulesChanged ? await snaps!.ignoredIn(tree, group.map((s) => s.path).filter((p) => differs.get(p)?.status === "added")) : new Set<string>();
    for (const s of group) {
      const change = differs.get(s.path);
      if (!change) continue;
      if (change.repo) kept.set(s.path, "it is a git repository of its own");
      else if (hidden.has(s.path) && !s.saved) kept.set(s.path, "it was ignored before the turn, so its original content is unknown");
      else if (hidden.has(s.path)) s.tree = undefined;
      else steps.push({ ...s, remove: change.status === "added" });
    }
  }
  for (const s of all.values()) {
    if (s.tree || !s.saved) continue;
    const original = await savedHash(s.saved);
    if ((await currentHash(s.abs)) !== original) steps.push({ ...s, remove: original === null });
  }
  for (const s of all.values()) {
    if (s.saved?.file.existed && nameOnDisk(s.abs) !== basename(s.abs) && !steps.some((x) => x.path === s.path)) steps.push(s);
  }
  for (const s of steps) kept.delete(s.path);
  const untracked = targets.find((cp) => cp.untracked)?.untracked;
  return {
    steps,
    conflicts: steps.map((s) => s.path).filter((p) => clashes.has(p)),
    kept,
    note: untracked && `Changes made by commands could not be undone, because they were not recorded: ${untracked}.`,
  };
}

/** Carry out a plan, then check the result. Throws, naming the files, if some could not be put back. */
export async function applyRestore(plan: RestorePlan, snaps?: SnapshotStore): Promise<RestoreResult> {
  const { steps } = plan;
  // Deletions first: on a case-insensitive disk "readme.md" and the "README.md" to restore are one file.
  for (const s of steps.filter((s) => s.remove)) {
    await unlink(s.abs).catch(() => undefined); // checked below
    await removeNewDirs(dirname(s.abs), s.turn.createdAt);
  }
  const writes = steps.filter((s) => !s.remove);
  for (const s of writes) {
    // From the name on disk: macOS ignores a rename between two equal names.
    const name = nameOnDisk(s.abs);
    if (name !== basename(s.abs)) await rename(join(dirname(s.abs), name), s.abs).catch(() => undefined);
  }
  for (const [tree, group] of byTree(writes)) await snaps!.checkout(tree, group.map((s) => s.path));
  for (const s of writes) {
    if (!s.tree && s.saved?.file.blob) await atomicWrite(s.abs, await readFile(join(s.saved.dir, s.saved.file.blob))).catch(() => undefined); // checked below
  }

  for (const s of writes) if (s.saved?.file.mode !== undefined) await chmod(s.abs, s.saved.file.mode & 0o777).catch(() => undefined);

  const failed = await notRestored(steps, snaps);
  if (failed.length) {
    const others = steps.length > failed.length ? " The other files were put back." : "";
    throw new Error(`Could not restore ${failed.join(", ")}: another program may be using ${failed.length > 1 ? "them" : "it"}.${others} Close that program and undo again.`);
  }
  return {
    restored: writes.map((s) => s.path),
    deleted: steps.filter((s) => s.remove).map((s) => s.path),
    conflicts: plan.conflicts,
    kept: [...plan.kept].map(([path, reason]) => ({ path, reason })),
    note: plan.note,
  };
}

function byTree(steps: Step[]): Map<string, Step[]> {
  const out = new Map<string, Step[]>();
  for (const s of steps) if (s.tree) out.set(s.tree, [...(out.get(s.tree) ?? []), s]);
  return out;
}

async function notRestored(steps: Step[], snaps?: SnapshotStore): Promise<string[]> {
  const failed = new Set<string>();
  const groups = byTree(steps);
  if (groups.size) {
    const now = await snaps!.capture();
    for (const [tree, group] of groups) {
      const differs = new Set((await snaps!.changes(tree, now.tree)).map((c) => c.path));
      for (const s of group) if (differs.has(s.path) || now.unread.includes(s.path)) failed.add(s.path);
    }
  }
  for (const s of steps) if (!s.tree && s.saved && (await currentHash(s.abs)) !== (await savedHash(s.saved))) failed.add(s.path);
  return [...failed];
}

/** File times and Date.now() differ by a millisecond or so. A turn takes a snapshot first, so its own folders are later than this. */
const CLOCK_SKEW_MS = 5;

/** Remove folders that only held deleted files. A folder from before the turn stays, even if it is empty now. */
async function removeNewDirs(dir: string, since: number): Promise<void> {
  for (;;) {
    const st = await stat(dir).catch(() => undefined);
    if (!st || st.birthtimeMs < since + CLOCK_SKEW_MS) return;
    try {
      await rmdir(dir);
    } catch {
      return; // not empty
    }
    dir = dirname(dir);
  }
}
