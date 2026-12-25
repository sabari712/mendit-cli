// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { CellReader, textOf, wrapCells, type Cell } from "./cells.js";

const MAX_LINES = 5000;

interface Line {
  cells: Cell[];
  width?: number;
  rows?: Cell[][];
}

/** How far continuation rows are indented: below the text of a list item or a tool line, not below its bullet. */
function hangOf(line: Cell[]): number {
  return textOf(line.slice(0, 14)).match(/^\s*(?:(?:\d{1,2}[.)]|[^\w\s"'([{<]{1,2})\s+)?/u)![0].length;
}

/** Text that keeps growing at the end and is wrapped to whatever width it is shown at. */
export class Transcript {
  private lines: Line[] = [{ cells: [] }];
  private reader = new CellReader();

  write(text: string): void {
    this.reader.read(text).forEach((cells, i) => {
      if (i) this.lines.push({ cells });
      else if (cells.length) {
        const last = this.lines[this.lines.length - 1];
        this.lines[this.lines.length - 1] = { cells: last.cells.length ? last.cells.concat(cells) : cells };
      }
    });
    if (this.lines.length > MAX_LINES * 1.1) this.lines.splice(0, this.lines.length - MAX_LINES);
  }

  /** Start the last line again, as programs do for progress bars. */
  restartLine(): void {
    this.lines[this.lines.length - 1] = { cells: [] };
  }

  clear(): void {
    this.lines = [{ cells: [] }];
    this.reader = new CellReader();
  }

  /** Remember the end, to take back what is written after it. */
  mark(): number {
    return this.lines.length - (this.atLineStart ? 1 : 0);
  }
  rewind(mark: number): void {
    this.lines.length = Math.min(mark, this.lines.length);
    this.lines.push({ cells: [] });
  }

  get empty(): boolean {
    return this.lines.length === 1 && !this.lines[0].cells.length;
  }

  get atLineStart(): boolean {
    return !this.lines[this.lines.length - 1].cells.length;
  }

  private rowsOf(l: Line, width: number): Cell[][] {
    if (l.width !== width || !l.rows) {
      l.rows = wrapCells(l.cells, width, hangOf(l.cells));
      l.width = width;
    }
    return l.rows;
  }

  /** Rows it takes at this width. An empty last line doesn't count. */
  height(width: number): number {
    const last = this.lines[this.lines.length - 1];
    return this.lines.reduce((n, l) => n + this.rowsOf(l, width).length, 0) - (last.cells.length ? 0 : 1);
  }

  /** The `count` rows that end `up` rows above the end. */
  rows(width: number, count: number, up = 0): Cell[][] {
    const out: Cell[][] = [];
    let skip = up + (this.lines[this.lines.length - 1].cells.length ? 0 : 1);
    for (let i = this.lines.length - 1; i >= 0 && out.length < count; i--) {
      const rows = this.rowsOf(this.lines[i], width);
      for (let r = rows.length - 1; r >= 0 && out.length < count; r--) {
        if (skip > 0) skip--;
        else out.push(rows[r]);
      }
    }
    return out.reverse();
  }

  /** The last lines, unwrapped. */
  tail(count: number): Cell[][] {
    return this.lines.slice(-count).map((l) => l.cells);
  }
}
