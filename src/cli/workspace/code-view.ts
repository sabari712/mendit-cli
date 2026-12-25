// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync, statSync } from "node:fs";
import { basename, relative } from "node:path";
import { applyPatch, diffArrays, parsePatch, reversePatch } from "diff";
import { atomicWrite, decodeText, encodeText, isProbablyBinary, sha256, toPosix, type TextFile } from "../../util/fs.js";
import { plural } from "../../util/text.js";
import type { Theme } from "../theme.js";
import { TextBuffer } from "./buffer.js";
import { cells, charWidth, fit, TAB, widthOf, type Cell } from "./cells.js";
import { Highlighter, type State } from "./highlight.js";
import type { KeyPress } from "./keys.js";

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_DOCS = 12;
/** Beyond this many changed lines the changes aren't marked. */
const MAX_MARKED = 2000;

/** A row on the screen: a line of the file, or a line Mendit removed. */
type Row = { n: number; added: boolean } | { gone: string };

interface Doc {
  abs: string;
  rel: string;
  buffer: TextBuffer;
  /** How it was stored, to write it back the same way. */
  stored?: Omit<TextFile, "hash">;
  /** What the file contains on disk, as far as we know. */
  hash?: string;
  onDisk: string;
  stamp: string;
  /** The text before Mendit's changes in this turn. */
  before?: string;
  rows: Row[];
  problem?: string;
  /** Mendit only read it; the next file it reads takes its place. */
  preview?: boolean;
  highlighter: Highlighter;
  states: State[];
  /** First visible row, first visible column. */
  top: number;
  left: number;
}

export type SaveResult = "saved" | "unchanged" | "conflict";

/** The code pane: files as they are on disk, with Mendit's changes marked, and a small editor. */
export class CodeView {
  private docs: Doc[] = [];
  private active = 0;
  private height = 20;
  private width = 80;
  editing = false;
  private query = "";

  constructor(
    private readonly t: Theme,
    private readonly root: string,
  ) {}

  private get doc(): Doc | undefined {
    return this.docs[this.active];
  }
  get current(): { abs: string; rel: string; line: number; dirty: boolean } | undefined {
    const d = this.doc;
    return d && { abs: d.abs, rel: d.rel, line: d.buffer.row + 1, dirty: isDirty(d) };
  }
  get editable(): boolean {
    return !!this.doc && !this.doc.problem;
  }
  get unsaved(): string[] {
    return this.docs.filter(isDirty).map((d) => d.rel);
  }

  /** Forget which changes are new. Called when a new turn starts. */
  newTurn(): void {
    for (const d of this.docs) {
      d.before = undefined;
      this.arrange(d);
    }
  }

  /**
   * Show a file. `keep` adds it without leaving the one being looked at.
   * `preview` shows it only until the next preview.
   */
  open(abs: string, o: { line?: number; keep?: boolean; preview?: boolean } = {}): boolean {
    let i = this.docs.findIndex((d) => samePath(d.abs, abs));
    if (i < 0) {
      const doc = this.load(abs);
      if (o.preview) {
        if (doc.problem) return false;
        doc.preview = true;
        const old = this.docs.findIndex((d) => d.preview && !isDirty(d));
        if (old >= 0) this.docs.splice(old, 1);
      }
      this.docs.push(doc);
      i = this.docs.length - 1;
      if (this.docs.length > MAX_DOCS) {
        const old = this.docs.findIndex((d, n) => n !== this.active && n !== i && !isDirty(d));
        if (old >= 0) {
          this.docs.splice(old, 1);
          if (old < this.active) this.active--;
          i--;
        }
      }
    } else this.refresh(this.docs[i]);
    if (!o.keep) {
      if (i !== this.active) this.editing = false;
      this.active = i;
    }
    const d = this.docs[i];
    if (!o.preview) d.preview = false;
    if (o.line && !d.problem) {
      d.buffer.moveTo(o.line - 1, 0);
      this.center(d);
    }
    return !d.problem;
  }

  /** Mendit changed a file: show it, mark the changes, and go to the first one of them. */
  changed(abs: string, diff: string | undefined, keep: boolean): void {
    this.open(abs, { keep });
    const d = this.docs.find((x) => samePath(x.abs, abs));
    if (!d || d.problem) return;
    d.before ??= textBefore(d.onDisk, diff);
    this.arrange(d);
    if (isDirty(d)) return;
    d.buffer.moveTo(firstChange(diff), 0);
    this.center(d);
  }

  /** Mendit deleted or moved a file. One with unsaved typing stays open. */
  removed(abs: string): void {
    const i = this.docs.findIndex((d) => samePath(d.abs, abs) && !isDirty(d));
    if (i < 0) return;
    this.docs.splice(i, 1);
    if (i < this.active || this.active === this.docs.length) this.active = Math.max(0, this.active - 1);
  }

  /** Read all open files again, after a command that may have changed any of them. */
  refreshAll(): void {
    for (const d of this.docs) this.refresh(d);
  }

  /** Read the visible file again if another program changed it. Returns whether anything is new. */
  poll(): boolean {
    return !!this.doc && this.refresh(this.doc);
  }

  close(): void {
    this.docs.splice(this.active, 1);
    this.active = Math.max(0, Math.min(this.active, this.docs.length - 1));
    this.editing = false;
  }

  step(by: number): void {
    if (!this.docs.length) return;
    this.active = (this.active + by + this.docs.length) % this.docs.length;
    this.editing = false;
    this.poll();
  }

  /** Write the file. "conflict" when it changed on disk since it was read; nothing is written then. */
  async save(force = false): Promise<SaveResult> {
    const d = this.doc;
    if (!d || d.problem || !isDirty(d)) return "unchanged";
    const now = hashOf(d.abs);
    if (now !== d.hash && !force) return "conflict";
    const text = d.buffer.text;
    const bytes = encodeText(text, d.stored);
    await atomicWrite(d.abs, bytes);
    d.onDisk = text;
    d.hash = sha256(bytes);
    d.stored = decodeText(bytes);
    d.stamp = stampOf(d.abs);
    return "saved";
  }

  /** Save every file with changes. Stops at the first one that changed on disk, and shows it. */
  async saveAll(): Promise<boolean> {
    for (const d of this.docs.filter(isDirty)) {
      this.active = this.docs.indexOf(d);
      if ((await this.save()) === "conflict") return false;
    }
    return true;
  }

  /** Go back to what is on disk. */
  discard(): void {
    const d = this.doc;
    if (!d) return;
    d.stamp = "";
    d.buffer.reload(d.onDisk);
    d.states = [];
    this.arrange(d);
    this.refresh(d);
  }

  find(query: string | undefined): boolean {
    const d = this.doc;
    if (query !== undefined) this.query = query;
    if (!d || !this.query) return false;
    const line = this.query.match(/^:(\d+)$/)?.[1];
    if (line) {
      d.buffer.moveTo(Number(line) - 1, 0);
      this.center(d);
      return true;
    }
    const q = this.query.toLowerCase();
    const { lines, row, col } = d.buffer;
    for (let i = 0; i <= lines.length; i++) {
      const n = (row + i) % lines.length;
      const at = lines[n].toLowerCase().indexOf(q, i === 0 ? col + 1 : 0);
      if (at < 0 || (i === lines.length && at > col)) continue;
      d.buffer.moveTo(n, at);
      this.center(d);
      return true;
    }
    return false;
  }

  /** Go to the next or previous change of Mendit's. */
  nextChange(by: 1 | -1): boolean {
    const d = this.doc;
    if (!d) return false;
    const isMark = (r: Row | undefined) => !!r && ("gone" in r || r.added);
    const starts = d.rows.flatMap((r, i) => (isMark(r) && !isMark(d.rows[i - 1]) ? [i] : []));
    const here = this.rowOf(d);
    const block = by > 0 ? (starts.find((i) => i > here) ?? starts[0]) : (starts.findLast((i) => i < here - 1) ?? starts.at(-1));
    if (block === undefined) return false;
    const line = d.rows.slice(block).find((r) => "n" in r) as { n: number } | undefined;
    d.buffer.moveTo(line?.n ?? d.buffer.lines.length - 1, 0);
    this.center(d);
    return true;
  }

  scroll(by: number): void {
    const d = this.doc;
    if (d) d.top = Math.max(0, Math.min(d.top + by, Math.max(0, d.rows.length - 1)));
  }

  /** Keys while the pane has the focus. Returns false for keys the workspace should handle. */
  key(k: KeyPress): boolean {
    const d = this.doc;
    if (!d) return false;
    if (k.name === "pageup" || k.name === "pagedown") {
      const by = (k.name === "pageup" ? -1 : 1) * Math.max(1, this.height - 2);
      d.buffer.moveTo(d.buffer.row + by, d.buffer.col);
      this.reveal(d);
      return true;
    }
    if (!this.editing) {
      if (!["up", "down", "left", "right", "home", "end"].includes(k.name)) return false;
      if (k.name === "left" || k.name === "right") {
        d.left = Math.max(0, d.left + (k.name === "left" ? -8 : 8));
        return true;
      }
      d.buffer.key(k.name === "home" || k.name === "end" ? { ...k, ctrl: true } : k);
      this.reveal(d);
      return true;
    }
    if (k.name === "enter") {
      this.type(`\n${d.buffer.line.slice(0, d.buffer.col).match(/^[ \t]*/)![0]}`);
      return true;
    }
    if (k.name === "tab") {
      if (k.shift) return true;
      this.type(/^\t/m.test(d.onDisk) ? "\t" : /^ {4}\S/m.test(d.onDisk) && !/^ {2}\S/m.test(d.onDisk) ? "    " : "  ");
      return true;
    }
    const undo = k.ctrl && k.name === "z";
    const redo = k.ctrl && k.name === "y";
    if (undo) d.buffer.undo();
    else if (redo) d.buffer.redo();
    else if (!d.buffer.key(k)) return false;
    if (undo || redo || /backspace|delete|^[wuk]$/.test(k.name)) this.edited(d);
    this.reveal(d);
    return true;
  }

  type(text: string): void {
    const d = this.doc;
    if (!d || !this.editing) return;
    d.buffer.insert(text);
    this.edited(d);
    this.reveal(d);
  }

  /** Put the cursor where the user clicked. */
  click(x: number, y: number): void {
    const d = this.doc;
    const row = d?.rows[d.top + y];
    if (!d || !row || !("n" in row)) return;
    const target = x - this.gutter(d) + d.left;
    let col = 0;
    let at = 0;
    for (const ch of d.buffer.lines[row.n]) {
      const w = ch === "\t" ? TAB - (at % TAB) : charWidth(ch.codePointAt(0)!);
      if (at + w > target) break;
      at += w;
      col += ch.length;
    }
    d.buffer.moveTo(row.n, target < 0 ? 0 : col);
  }

  /** File names on top. */
  tabs(width: number, focused: boolean): Cell[] {
    const { t } = this;
    if (!this.docs.length) return cells(` ${t.bold("Files")}`);
    const names = this.docs.map((d, i) => {
      const twins = this.docs.some((o) => o !== d && basename(o.rel) === basename(d.rel));
      const name = ` ${twins ? d.rel : basename(d.rel)}${isDirty(d) ? ` ${t.sym.bullet}` : ""} `;
      return cells(i === this.active ? (focused ? t.accentBold(name) : t.bold(name)) : t.dim(name));
    });
    // Leave out the first ones when the active one wouldn't fit.
    let from = 0;
    while (from < this.active && names.slice(from, this.active + 1).reduce((n, c) => n + widthOf(c) + 1, 0) > width) from++;
    this.tabSpans = [];
    let at = 0;
    const bar = cells(t.dim(t.sym.pipe));
    return names.slice(from).flatMap((n, i) => {
      this.tabSpans.push([at, at + widthOf(n), from + i]);
      at += widthOf(n) + 1;
      return i ? [...bar, ...n] : [...n];
    });
  }
  private tabSpans: Array<[from: number, to: number, index: number]> = [];

  clickTab(x: number): void {
    const hit = this.tabSpans.find(([from, to]) => x >= from && x < to);
    if (!hit) return;
    this.active = hit[2];
    this.editing = false;
    this.poll();
  }

  /** The visible part of the file. The cursor is only given while it matters. */
  render(width: number, height: number, focused: boolean, tree: string[]): { rows: Cell[][]; cursor?: { x: number; y: number } } {
    const { t } = this;
    this.width = width;
    this.height = height;
    const d = this.doc;
    if (!d) {
      const hint = [t.dim(" Files open here when Mendit reads or changes them."), t.dim(" Ctrl+P opens one yourself."), ""];
      return { rows: [...hint, ...tree.map((l) => ` ${l}`)].slice(0, height).map((l) => cells(l)) };
    }
    if (d.problem) return { rows: ["", t.yellow(`  ${t.sym.warn} ${d.problem}`)].map((l) => cells(l)) };
    const digits = this.gutter(d) - 4;
    d.top = Math.max(0, Math.min(d.top, d.rows.length - 1));
    const here = this.rowOf(d);
    const rows = d.rows.slice(d.top, d.top + height).map((row, i) => {
      if ("gone" in row) return [...cells(`${" ".repeat(digits + 1)} ${t.red("-")} `), ...fit(cells(t.red(row.gone)), Math.max(0, width - digits - 4), d.left)];
      const n = String(row.n + 1).padStart(digits + 1);
      const isHere = focused && d.top + i === here;
      const number = row.added ? t.green(n) : isHere ? t.bold(n) : t.dim(n);
      return [...cells(`${number} ${row.added ? t.green("+") : " "} `), ...fit(this.colored(d, row.n), Math.max(0, width - digits - 4), d.left)];
    });
    if (!focused || !this.editing) return { rows };
    const x = this.gutter(d) + this.column(d) - d.left;
    const y = here - d.top;
    return { rows, cursor: y >= 0 && y < height && x < width ? { x, y } : undefined };
  }

  /** One line about where we are, for the bottom of the screen. */
  position(): string {
    const d = this.doc;
    if (!d) return "";
    const added = d.rows.filter((r) => "n" in r && r.added).length;
    const gone = d.rows.length - d.buffer.lines.length;
    return `${d.rel}:${d.buffer.row + 1} of ${plural(d.buffer.lines.length, "line")}${added || gone ? ` · +${added} -${gone}` : ""}`;
  }

  // -------------------------------------------------------------------------

  /** Line numbers, a mark, and the spaces around them. */
  private gutter(d: Doc): number {
    return String(d.buffer.lines.length).length + 4;
  }

  private rowOf(d: Doc): number {
    if (d.rows.length === d.buffer.lines.length) return d.buffer.row;
    return Math.max(0, d.rows.findIndex((r) => "n" in r && r.n === d.buffer.row));
  }

  private column(d: Doc): number {
    let at = 0;
    for (const ch of d.buffer.line.slice(0, d.buffer.col)) at += ch === "\t" ? TAB - (at % TAB) : charWidth(ch.codePointAt(0)!);
    return at;
  }

  /** Scroll as little as needed to see the cursor. */
  private reveal(d: Doc): void {
    const row = this.rowOf(d);
    if (row < d.top) d.top = row;
    else if (row >= d.top + this.height) d.top = row - this.height + 1;
    const room = Math.max(8, this.width - this.gutter(d));
    const x = this.column(d);
    if (x < d.left) d.left = Math.max(0, x - 8);
    else if (x >= d.left + room) d.left = x - room + 8;
  }

  private center(d: Doc): void {
    d.top = Math.max(0, this.rowOf(d) - Math.floor(this.height / 3));
    d.left = 0;
    this.reveal(d);
  }

  private edited(d: Doc): void {
    d.states.length = Math.min(d.states.length, Math.max(0, d.buffer.row - 1));
    if (d.states.length && d.buffer.lines.length !== d.rows.length) d.states.length = Math.min(d.states.length, d.buffer.row);
    this.arrange(d);
  }

  /** Lines of the file with their colours. */
  private colored(d: Doc, n: number): Cell[] {
    const text = d.buffer.lines[n];
    const plainCells = (styles?: string[]) => {
      const out: Cell[] = [];
      let i = 0;
      let at = 0;
      for (const ch of text) {
        const st = styles?.[i] ?? "";
        i += ch.length;
        if (ch === "\t") {
          for (let k = TAB - (at % TAB); k > 0; k--, at++) out.push({ ch: " ", w: 1, st });
          continue;
        }
        // The same rule as for all other text: control characters are shown, not sent.
        const [cell = { ch: "\ufffd", w: 1, st }] = cells(ch);
        out.push({ ...cell, st });
        at += cell.w;
      }
      return out;
    };
    if (!this.t.level || text.length > 2000) return plainCells();
    while (d.states.length <= n) d.states.push(d.states.length ? d.highlighter.line(d.buffer.lines[d.states.length - 1], d.states.at(-1)!).next : "");
    return plainCells(d.highlighter.line(text, d.states[n]).styles);
  }

  /** Work out the rows: lines, plus the lines that were removed. */
  private arrange(d: Doc): void {
    const { lines } = d.buffer;
    const parts = d.before === undefined ? undefined : diffArrays(d.before.split("\n"), lines, { maxEditLength: MAX_MARKED });
    if (!parts) {
      d.rows = lines.map((_, n) => ({ n, added: false }));
      return;
    }
    d.rows = [];
    let n = 0;
    for (const p of parts) {
      if (p.removed) d.rows.push(...p.value.map((gone) => ({ gone })));
      else for (let i = 0; i < p.count; i++) d.rows.push({ n: n++, added: !!p.added });
    }
  }

  private load(abs: string): Doc {
    const rel = toPosix(relative(this.root, abs));
    const d: Doc = { abs, rel: rel.startsWith("..") ? toPosix(abs) : rel, buffer: new TextBuffer(), onDisk: "", stamp: "", rows: [], highlighter: new Highlighter(abs), states: [], top: 0, left: 0 };
    this.refresh(d);
    return d;
  }

  private refresh(d: Doc): boolean {
    const stamp = stampOf(d.abs);
    if (stamp === d.stamp) return false;
    d.stamp = stamp;
    const dirty = isDirty(d);
    try {
      if (stamp === "missing") throw new Error(`${d.rel} doesn't exist any more.`);
      if (statSync(d.abs).size > MAX_BYTES) throw new Error(`${d.rel} is too large to show here.`);
      const bytes = readFileSync(d.abs);
      if (isProbablyBinary(bytes)) throw new Error(`${d.rel} is not a text file.`);
      // Unsaved typing is never replaced; saving asks what to do.
      if (dirty) return true;
      const { text, ...stored } = decodeText(bytes);
      d.stored = { text, ...stored };
      d.hash = sha256(bytes);
      d.onDisk = text;
      d.problem = undefined;
      d.buffer.reload(text);
      d.states = [];
      this.arrange(d);
    } catch (err) {
      if (!dirty) d.problem = (err as Error).message;
    }
    return true;
  }
}

const isDirty = (d: Doc) => !d.problem && d.buffer.text !== d.onDisk;

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function stampOf(abs: string): string {
  const st = statSync(abs, { throwIfNoEntry: false });
  return st?.isFile() ? `${st.mtimeMs}:${st.size}` : "missing";
}

function hashOf(abs: string): string | undefined {
  try {
    return sha256(readFileSync(abs));
  } catch {
    return undefined;
  }
}

/** The line, from 0, where the first change of a diff is in the new file. */
function firstChange(diff = ""): number {
  const hunk = diff.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@.*\n((?: .*\n)*)/m);
  return hunk ? Number(hunk[1]) - 1 + hunk[2].split("\n").length - 1 : 0;
}

/** The text a file had before a diff was applied to it. Undefined when that can't be worked out. */
function textBefore(after: string, diff: string | undefined): string | undefined {
  if (!diff) return undefined;
  try {
    const [patch] = parsePatch(diff);
    const before = applyPatch(after, reversePatch(patch), { autoConvertLineEndings: true });
    return before === false ? undefined : before;
  } catch {
    return undefined;
  }
}
