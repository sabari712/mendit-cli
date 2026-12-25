// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Stats } from "node:fs";

type Stat = Pick<Stats, "mtimeMs" | "size">;

interface Seen {
  mtimeMs: number;
  size: number;
  /** Hash of the bytes, when known; without it, time and size have to do. */
  hash?: string;
  /** Line ranges the model was not shown, in order. */
  unseen: Array<[from: number, to: number]>;
}

/**
 * Tracks which files the model has read, and their state at that time.
 * Editing requires a fresh read: this stops blind edits (guessing file
 * content) and edits based on a stale view after the file changed on disk.
 * It also knows which lines were not shown, so a file that was read in part
 * isn't replaced as a whole.
 */
export class FileTracker {
  private seen = new Map<string, Seen>();

  private key(abs: string) {
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }

  /** The model was shown this version of the file: all of it, or lines `from` to `to`. */
  markSeen(abs: string, st: Stat, read?: { hash: string; from: number; to: number; total: number }): void {
    let unseen: Seen["unseen"] = [];
    if (read) {
      const before = this.status(abs, st, read.hash) === "fresh" ? this.seen.get(this.key(abs))!.unseen : ([[1, read.total]] as Seen["unseen"]);
      unseen = before.flatMap(([from, to]): Seen["unseen"] => [[from, Math.min(to, read.from - 1)], [Math.max(from, read.to + 1), to]]).filter(([from, to]) => from <= to);
    }
    this.seen.set(this.key(abs), { mtimeMs: st.mtimeMs, size: st.size, hash: read?.hash, unseen });
  }

  /** Mendit edited the file: the model knows the edited lines, but not more of the rest than before. */
  markEdited(abs: string, st: Stat, before: { hash: string; lines: string[] }, after: { hash: string; lines: string[] }): void {
    const known = this.seen.get(this.key(abs));
    const old = before.lines.length;
    let unseen: Seen["unseen"] = known && (known.hash ?? before.hash) === before.hash ? known.unseen : [[1, old]];
    if (unseen.length) {
      let head = 0;
      while (head < old && before.lines[head] === after.lines[head]) head++;
      let tail = 0;
      while (tail < old - head && tail < after.lines.length - head && before.lines[old - 1 - tail] === after.lines[after.lines.length - 1 - tail]) tail++;
      const grown = after.lines.length - old;
      const at = (line: number, inside: number) => (line <= head ? line : line > old - tail ? line + grown : inside);
      unseen = unseen.map(([from, to]): [number, number] => [at(from, head + 1), at(to, after.lines.length - tail)]).filter(([from, to]) => from <= to);
    }
    this.seen.set(this.key(abs), { mtimeMs: st.mtimeMs, size: st.size, hash: after.hash, unseen });
  }

  status(abs: string, st: Stat | null, hash?: string): "unread" | "stale" | "fresh" {
    const s = this.seen.get(this.key(abs));
    if (!s) return "unread";
    if (!st) return "stale";
    const same = s.hash && hash ? s.hash === hash : s.mtimeMs === st.mtimeMs && s.size === st.size;
    return same ? "fresh" : "stale";
  }

  /** The first lines of the file that the model was not shown, if any. */
  unseen(abs: string): { from: number; to: number } | undefined {
    const first = this.seen.get(this.key(abs))?.unseen[0];
    return first && { from: first[0], to: first[1] };
  }

  forget(abs: string): void {
    this.seen.delete(this.key(abs));
  }
}

export interface PlanStep {
  text: string;
  status: "pending" | "in_progress" | "done";
}

export class PlanState {
  steps: PlanStep[] = [];
  onChange?: (steps: PlanStep[]) => void;

  set(steps: PlanStep[]): void {
    this.steps = steps;
    this.onChange?.(steps);
  }

  render(): string {
    if (!this.steps.length) return "(no plan)";
    return this.steps.map((s) => `${s.status === "done" ? "[x]" : s.status === "in_progress" ? "[>]" : "[ ]"} ${s.text}`).join("\n");
  }
}
