// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { charWidth } from "./cells.js";
import type { KeyPress } from "./keys.js";

interface Snapshot {
  lines: string[];
  row: number;
  col: number;
}

const MAX_UNDO = 300;
const WORD = /[\p{L}\p{N}_]/u;

/** Text with a cursor: the prompt and the code editor. Positions are lines and characters, from 0. */
export class TextBuffer {
  lines: string[] = [""];
  row = 0;
  col = 0;
  private undone: Snapshot[] = [];
  private done: Snapshot[] = [];
  private lastEdit = "";
  /** The column to return to when moving through shorter lines. */
  private goal?: number;

  constructor(text = "") {
    this.lines = text.split("\n");
  }

  get text(): string {
    return this.lines.join("\n");
  }
  get empty(): boolean {
    return this.lines.length === 1 && !this.lines[0];
  }
  get line(): string {
    return this.lines[this.row];
  }

  /** Replace everything, with the cursor at the end. */
  set(text: string): void {
    this.remember("set");
    this.lines = text.split("\n");
    this.row = this.lines.length - 1;
    this.col = this.line.length;
  }

  /** Replace the text but stay where the cursor is, for a file that changed on disk. */
  reload(text: string): void {
    this.lines = text.split("\n");
    this.done = [];
    this.undone = [];
    this.moveTo(this.row, this.col);
  }

  moveTo(row: number, col: number): void {
    this.row = Math.max(0, Math.min(row, this.lines.length - 1));
    this.col = Math.max(0, Math.min(col, this.line.length));
    this.goal = undefined;
    this.lastEdit = "";
  }

  insert(text: string): void {
    this.remember(text.length === 1 && WORD.test(text) ? "type" : "insert");
    const parts = text.split("\n");
    const [before, after] = [this.line.slice(0, this.col), this.line.slice(this.col)];
    if (parts.length === 1) this.lines[this.row] = before + text + after;
    else this.lines.splice(this.row, 1, before + parts[0], ...parts.slice(1, -1), parts.at(-1)! + after);
    this.row += parts.length - 1;
    this.col = parts.length === 1 ? this.col + text.length : parts.at(-1)!.length;
  }

  undo(): boolean {
    return this.swap(this.done, this.undone);
  }
  redo(): boolean {
    return this.swap(this.undone, this.done);
  }

  /** Handles movement and deletion. False when the key means nothing here. */
  key(k: KeyPress): boolean {
    const word = k.ctrl || k.alt;
    switch (k.name) {
      case "left":
        return this.go(word ? this.wordLeft() : this.before());
      case "right":
        return this.go(word ? this.wordRight() : this.after());
      case "up":
        return this.vertical(-1);
      case "down":
        return this.vertical(1);
      case "home":
        return k.ctrl ? this.go([0, 0]) : this.go([this.row, 0]);
      case "end":
        return k.ctrl ? this.go([this.lines.length - 1, this.lines.at(-1)!.length]) : this.go([this.row, this.line.length]);
      case "backspace":
        return this.remove(word ? this.wordLeft() : this.before(), "backspace");
      case "delete":
        return this.remove(word ? this.wordRight() : this.after(), "delete");
    }
    if (k.alt && k.name === "b") return this.go(this.wordLeft());
    if (k.alt && k.name === "f") return this.go(this.wordRight());
    if (!k.ctrl || k.alt) return false;
    switch (k.name) {
      case "a":
        return this.go([this.row, 0]);
      case "e":
        return this.go([this.row, this.line.length]);
      case "w":
        return this.remove(this.wordLeft(), "word");
      case "u":
        return this.remove([this.row, 0], "kill");
      case "k":
        return this.remove(this.col < this.line.length ? [this.row, this.line.length] : this.after(), "kill");
      default:
        return false;
    }
  }

  private go([row, col]: [number, number]): boolean {
    this.moveTo(row, col);
    return true;
  }

  private vertical(by: number): boolean {
    const to = this.row + by;
    if (to < 0 || to >= this.lines.length) return false;
    const goal = this.goal ?? this.col;
    this.moveTo(to, goal);
    this.goal = goal;
    return true;
  }

  private before(): [number, number] {
    if (!this.col) return this.row ? [this.row - 1, this.lines[this.row - 1].length] : [0, 0];
    let col = this.col;
    // An accent or a joiner goes together with the character before it.
    do col -= col > 1 && /[\udc00-\udfff]/.test(this.line[col - 1]) ? 2 : 1;
    while (col > 0 && charWidth(this.line.codePointAt(col)!) === 0);
    return [this.row, Math.max(0, col)];
  }

  private after(): [number, number] {
    if (this.col >= this.line.length) return this.row < this.lines.length - 1 ? [this.row + 1, 0] : [this.row, this.col];
    let col = this.col;
    do col += this.line.codePointAt(col)! > 0xffff ? 2 : 1;
    while (col < this.line.length && charWidth(this.line.codePointAt(col)!) === 0);
    return [this.row, col];
  }

  private wordLeft(): [number, number] {
    if (!this.col) return this.before();
    let i = this.col;
    while (i > 0 && !WORD.test(this.line[i - 1])) i--;
    while (i > 0 && WORD.test(this.line[i - 1])) i--;
    return [this.row, i];
  }

  private wordRight(): [number, number] {
    if (this.col >= this.line.length) return this.after();
    let i = this.col;
    while (i < this.line.length && !WORD.test(this.line[i])) i++;
    while (i < this.line.length && WORD.test(this.line[i])) i++;
    return [this.row, i];
  }

  /** Delete between the cursor and another position. */
  private remove(to: [number, number], kind: string): boolean {
    const here: [number, number] = [this.row, this.col];
    const [a, b] = to[0] < here[0] || (to[0] === here[0] && to[1] < here[1]) ? [to, here] : [here, to];
    if (a[0] === b[0] && a[1] === b[1]) return true;
    this.remember(kind);
    this.lines.splice(a[0], b[0] - a[0] + 1, this.lines[a[0]].slice(0, a[1]) + this.lines[b[0]].slice(b[1]));
    [this.row, this.col] = a;
    return true;
  }

  /** Save the state before an edit. Typing a word counts as one edit. */
  private remember(kind: string): void {
    this.goal = undefined;
    const same = kind === this.lastEdit && kind !== "insert" && kind !== "set" && kind !== "kill";
    this.lastEdit = kind;
    this.undone = [];
    if (same) return;
    this.done.push({ lines: [...this.lines], row: this.row, col: this.col });
    if (this.done.length > MAX_UNDO) this.done.shift();
  }

  private swap(from: Snapshot[], to: Snapshot[]): boolean {
    const s = from.pop();
    if (!s) return false;
    to.push({ lines: this.lines, row: this.row, col: this.col });
    ({ lines: this.lines, row: this.row, col: this.col } = s);
    this.lastEdit = "";
    this.goal = undefined;
    return true;
  }
}
