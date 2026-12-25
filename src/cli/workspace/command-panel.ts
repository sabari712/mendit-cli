// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { formatDuration } from "../../util/text.js";
import type { Theme } from "../theme.js";
import { cells, widthOf, type Cell } from "./cells.js";
import { Transcript } from "./transcript.js";

/** The commands Mendit and the user run, with their output as it arrives. */
export class CommandPanel {
  private readonly log = new Transcript();
  private running?: { id: string; started: number };
  private last?: string;
  private fresh = true;
  private lastSize = { width: 80, height: 5 };
  /** Rows scrolled up from the end. */
  up = 0;

  constructor(private readonly t: Theme) {}

  get used(): boolean {
    return !this.log.empty;
  }

  begin(id: string, command: string): void {
    const { t } = this;
    if (!this.fresh) this.log.write("\n");
    if (this.used) this.log.write("\n");
    this.log.write(`${t.accent("$")} ${t.bold(command.replace(/\n/g, "\n  "))}\n`);
    this.fresh = true;
    this.running = { id, started: Date.now() };
    this.last = undefined;
    this.up = 0;
  }

  output(chunk: string): void {
    for (const part of chunk.split(/(\r\n|\n|\r)/)) {
      if (part === "\r") this.log.restartLine();
      else if (part) this.log.write(part === "\r\n" ? "\n" : part);
    }
    this.fresh = /[\r\n]$/.test(chunk);
  }

  end(id: string, r: { exitCode: number | null; durationMs: number; timedOut?: boolean } | { note: string; ok: boolean }): void {
    if (this.running?.id !== id) return;
    const { t } = this;
    this.running = undefined;
    if ("note" in r) {
      this.last = r.ok ? t.green(`${t.sym.ok} ${r.note}`) : t.red(`${t.sym.fail} ${r.note}`);
      return;
    }
    const time = t.dim(formatDuration(r.durationMs));
    this.last = r.exitCode === 0 && !r.timedOut ? `${t.green(`${t.sym.ok} exit 0`)} ${time}` : `${t.red(`${t.sym.fail} ${r.timedOut ? "timed out" : `exit ${r.exitCode ?? "?"}`}`)} ${time}`;
  }

  scroll(by: number): void {
    const most = this.log.height(this.lastSize.width) - this.lastSize.height;
    this.up = Math.max(0, Math.min(this.up + by, Math.max(0, most)));
  }

  /** A title row and the end of the output. */
  render(width: number, height: number): Cell[][] {
    const { t } = this;
    const secs = this.running ? Math.floor((Date.now() - this.running.started) / 1000) : 0;
    const state = this.running ? t.accent(`${t.sym.doing} running${secs ? ` ${formatDuration(secs * 1000)}` : ""}`) : (this.last ?? "");
    const title = cells(`${t.dim(t.sym.hr)} ${t.bold("Terminal")} `);
    const right = cells(state ? ` ${state} ` : "");
    const rule = cells(t.dim(t.sym.hr.repeat(Math.max(0, width - widthOf(title) - widthOf(right) - 1))));
    this.lastSize = { width: width - 1, height: height - 1 };
    const rows = this.log.rows(width - 1, height - 1, this.up).map((r) => [...cells(" "), ...r]);
    return [[...title, ...rule, ...right, ...cells(t.dim(t.sym.hr))], ...rows];
  }
}
