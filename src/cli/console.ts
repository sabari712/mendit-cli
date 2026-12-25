// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Output } from "./terminal.js";
import { terminalWidth, type Theme } from "./theme.js";

/** Plain lines in the normal terminal, with a spinner on the last one while Mendit works. */
export class ConsoleOutput implements Output {
  private timer?: NodeJS.Timeout;
  private text = "";
  private since = 0;
  private frame = 0;

  constructor(
    private readonly t: Theme,
    private readonly animate: boolean,
  ) {}

  write(text: string): void {
    this.busy();
    process.stdout.write(text);
  }

  width(): number {
    return terminalWidth();
  }

  busy(text?: string): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      process.stdout.write("\r\x1b[K\x1b[?25h");
    }
    if (text === undefined || !this.animate) return;
    this.text = text;
    this.since = Date.now();
    process.stdout.write("\x1b[?25l");
    this.draw();
    this.timer = setInterval(() => this.draw(), 90);
  }

  private draw(): void {
    const { t } = this;
    const symbol = t.sym.spinner[this.frame++ % t.sym.spinner.length];
    const secs = Math.floor((Date.now() - this.since) / 1000);
    process.stdout.write(`\r${t.accent(symbol)} ${t.dim(this.text)}${secs >= 3 ? t.dim(` ${secs}s · esc to interrupt`) : ""}\x1b[K`);
  }
}
