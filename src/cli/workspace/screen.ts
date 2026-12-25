// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { clipboardCode } from "../clipboard.js";

/** What was switched on, in reverse. Also used when Mendit ends unexpectedly, so the terminal is never left unusable. */
const LEAVE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l";
const enter = (mouse: boolean) => `\x1b[?1049h\x1b[?7l\x1b[?2004h${mouse ? "\x1b[?1000h\x1b[?1002h\x1b[?1006h" : ""}\x1b[2J`;

export interface Cursor {
  x: number;
  y: number;
}

/** The terminal's second screen. Only rows that changed are sent, so it doesn't flicker and works over slow connections. */
export class Screen {
  private shown: string[] = [];
  private size = "";
  private active = false;
  private readonly restore = () => this.leave();

  constructor(
    private readonly out: NodeJS.WriteStream,
    private readonly mouse: boolean,
  ) {}

  get cols(): number {
    return Math.max(20, this.out.columns || 80);
  }
  get rows(): number {
    return Math.max(6, this.out.rows || 24);
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.shown = [];
    this.out.write(enter(this.mouse));
    process.on("exit", this.restore);
  }

  leave(): void {
    if (!this.active) return;
    this.active = false;
    process.off("exit", this.restore);
    this.out.write(LEAVE);
  }

  /** Show these rows. Without a cursor position the cursor is hidden. */
  paint(rows: string[], cursor?: Cursor): void {
    if (!this.active) return;
    const size = `${this.cols}x${this.rows}`;
    let body = "";
    if (size !== this.size) {
      this.size = size;
      this.shown = [];
      body += "\x1b[2J";
    }
    rows.forEach((row, y) => {
      if (row !== this.shown[y]) body += `\x1b[${y + 1};1H${row}\x1b[0m`;
    });
    this.shown = rows;
    const place = cursor ? `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h` : "";
    // The two outer codes make terminals that know them show the whole frame at once.
    this.out.write(`\x1b[?2026h\x1b[?25l${body}${place}\x1b[?2026l`);
  }

  /** Send everything again next time, after something else wrote to the terminal. */
  refresh(): void {
    this.size = "";
  }

  copy(text: string): void {
    this.out.write(clipboardCode(text));
  }
}
