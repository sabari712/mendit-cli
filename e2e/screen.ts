// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * A small terminal emulator: enough to know what a person would see after a
 * program's output, including the second screen that full-screen programs use.
 */
export interface Cell {
  ch: string;
  style: string;
}

const BLANK: Cell = { ch: " ", style: "" };
// Characters that take two columns, as far as the tests use them.
const WIDE = /^[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}]$/u;
// eslint-disable-next-line no-control-regex
const TOKEN = /\x1b\[([<-?]?)([0-9;:]*)([ -/]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[ -/]*[0-~]|[\s\S]/gu;
// eslint-disable-next-line no-control-regex
const UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[()])?$/;

export class ScreenEmulator {
  private grid: Cell[][];
  private main?: { grid: Cell[][]; x: number; y: number };
  private x = 0;
  private y = 0;
  private style = "";
  private pending = "";
  cursorVisible = true;
  modes = new Set<string>();

  constructor(
    private readonly cols: number,
    private readonly rows: number,
  ) {
    this.grid = this.blank();
  }

  private blank(): Cell[][] {
    return Array.from({ length: this.rows }, () => Array<Cell>(this.cols).fill(BLANK));
  }

  get fullScreen(): boolean {
    return this.main !== undefined;
  }
  /** In the middle of an update, which a terminal shows only when it is complete. */
  get updating(): boolean {
    return this.modes.has("2026");
  }
  get cursor(): { x: number; y: number } {
    return { x: this.x, y: this.y };
  }
  get cells(): Cell[][] {
    return this.grid;
  }
  get lines(): string[] {
    return this.grid.map((r) => r.map((c) => c.ch).join("").trimEnd());
  }
  get text(): string {
    return this.lines.join("\n");
  }

  write(data: string): void {
    let s = this.pending + data;
    const cut = s.match(UNFINISHED)?.index;
    this.pending = cut === undefined ? "" : s.slice(cut);
    if (cut !== undefined) s = s.slice(0, cut);
    for (const m of s.matchAll(TOKEN)) {
      if (m[4]) this.csi(m[1], m[2], m[4]);
      else if (m[0][0] !== "\x1b") this.put(m[0]);
    }
  }

  private put(ch: string): void {
    if (ch === "\r") this.x = 0;
    else if (ch === "\n") this.down();
    else if (ch === "\b") this.x = Math.max(0, this.x - 1);
    else if (ch === "\t") this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8);
    else if (ch >= " " && ch !== "\x7f") {
      const w = WIDE.test(ch) ? 2 : 1;
      if (this.x + w > this.cols) {
        if (this.modes.has("no-wrap")) this.x = this.cols - w;
        else {
          this.x = 0;
          this.down();
        }
      }
      this.grid[this.y][this.x] = { ch, style: this.style };
      if (w === 2) this.grid[this.y][this.x + 1] = { ch: "", style: this.style };
      this.x += w;
    }
  }

  private down(): void {
    if (this.y < this.rows - 1) this.y++;
    else {
      this.grid.shift();
      this.grid.push(Array<Cell>(this.cols).fill(BLANK));
    }
  }

  private csi(prefix: string, params: string, end: string): void {
    const n = params.split(";").map((p) => Number(p || 0));
    const by = Math.max(1, n[0]);
    if (prefix === "?") {
      for (const mode of n) this.mode(mode, end === "h");
      return;
    }
    if (prefix) return;
    const erase = (y: number, from: number, to: number) => {
      for (let x = from; x < to; x++) this.grid[y][x] = BLANK;
    };
    switch (end) {
      case "H":
      case "f":
        this.y = Math.min(this.rows, Math.max(1, n[0])) - 1;
        this.x = Math.min(this.cols, Math.max(1, n[1] ?? 1)) - 1;
        break;
      case "A":
        this.y = Math.max(0, this.y - by);
        break;
      case "B":
        this.y = Math.min(this.rows - 1, this.y + by);
        break;
      case "C":
        this.x = Math.min(this.cols - 1, this.x + by);
        break;
      case "D":
        this.x = Math.max(0, this.x - by);
        break;
      case "G":
        this.x = Math.min(this.cols, by) - 1;
        break;
      case "d":
        this.y = Math.min(this.rows, by) - 1;
        break;
      case "K":
        erase(this.y, n[0] === 0 ? this.x : 0, n[0] === 1 ? this.x + 1 : this.cols);
        break;
      case "X":
        erase(this.y, this.x, Math.min(this.cols, this.x + by));
        break;
      case "J":
        if (n[0] === 0) erase(this.y, this.x, this.cols);
        for (let y = n[0] === 0 ? this.y + 1 : 0; y < (n[0] === 1 ? this.y : this.rows); y++) erase(y, 0, this.cols);
        if (n[0] === 1) erase(this.y, 0, this.x + 1);
        break;
      case "m":
        this.style = params === "" || params === "0" ? "" : params.startsWith("0;") ? params.slice(2) : `${this.style};${params}`;
        break;
    }
  }

  private mode(mode: number, on: boolean): void {
    if (mode === 1049 && on !== this.fullScreen) {
      if (on) {
        this.main = { grid: this.grid, x: this.x, y: this.y };
        this.grid = this.blank();
      } else {
        ({ grid: this.grid, x: this.x, y: this.y } = this.main!);
        this.main = undefined;
      }
    } else if (mode === 25) this.cursorVisible = on;
    const name = mode === 7 ? "no-wrap" : String(mode);
    if (mode === 7 ? !on : on) this.modes.add(name);
    else this.modes.delete(name);
  }
}
