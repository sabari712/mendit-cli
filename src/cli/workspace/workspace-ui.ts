// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { resolve } from "node:path";
import type { ToolCallView } from "../../core/ui.js";
import { resolvePath, type WorkspaceRoots } from "../../policy/paths.js";
import type { RunResult } from "../../runtime/process.js";
import type { ToolResult } from "../../tools/types.js";
import { TerminalUI } from "../render.js";
import type { Theme } from "../theme.js";
import type { Workspace } from "./workspace.js";

/** The conversation as in the plain terminal, plus files and commands in their own panes. */
export class WorkspaceUI extends TerminalUI {
  /** Where the session's paths are looked up. */
  roots?: WorkspaceRoots;
  private userCommands = 0;

  constructor(
    t: Theme,
    private readonly ws: Workspace,
  ) {
    super(t, ws, ws);
  }

  override beginRequest(): void {
    super.beginRequest();
    this.ws.files.newTurn();
  }

  override onText(delta: string): void {
    this.ws.busy("Writing…");
    super.onText(delta);
  }

  override onToolStart(call: ToolCallView): void {
    super.onToolStart(call);
    const input = call.input as { command?: string } | undefined;
    if (!call.depth && call.name === "run_command" && input?.command) this.ws.commands.begin(call.id, input.command);
  }

  onToolOutput(call: ToolCallView, chunk: string): void {
    if (call.depth) return;
    this.ws.commands.output(chunk);
    this.ws.redraw();
  }

  override onToolEnd(call: ToolCallView, result: ToolResult, info: { durationMs: number; denied?: boolean }): void {
    super.onToolEnd(call, result, info);
    if (call.depth) return;
    try {
      this.showInPanes(call, result);
    } catch {
      // The panes only show what happened. A file that can't be read must not stop the work.
    }
    this.ws.redraw();
  }

  private showInPanes(call: ToolCallView, result: ToolResult): void {
    const { files, commands } = this.ws;
    const d = result.display;
    if (call.name === "run_command") {
      commands.end(call.id, d?.kind === "command" ? d : { note: result.summary ?? "did not run", ok: result.ok });
      files.refreshAll();
      return;
    }
    if (!result.ok) return;
    const input = (call.input ?? {}) as { path?: string; offset?: number; from?: string; to?: string };
    const keep = !this.ws.following;
    if (d?.kind === "diff" || d?.kind === "diffs") {
      const changes = d.kind === "diff" ? [d] : d.files;
      for (const c of changes) if (c.deleted) files.removed(this.at(c.path));
      changes.filter((c) => !c.deleted).forEach((c, i) => files.changed(this.at(c.path), c.diff, keep || i > 0));
    } else if (call.name === "move_file" && input.from && input.to) {
      files.removed(this.at(this.inProject(input.from)));
      files.open(this.at(this.inProject(input.to)), { keep });
    } else if (call.name === "read_file" && input.path && !keep) files.open(this.at(this.inProject(input.path)), { line: input.offset, preview: true });
  }

  /** Paths in results are relative to the project; the ones in calls may be written in other ways. */
  private inProject(path: string): string {
    return this.roots ? resolvePath(path, this.roots).rel : path;
  }
  private at(rel: string): string {
    return resolve(this.ws.root, rel);
  }

  override async runCommand(command: string, run: (onOutput: (chunk: string) => void) => Promise<RunResult>): Promise<RunResult> {
    const { ws } = this;
    const id = `user-${++this.userCommands}`;
    ws.commands.begin(id, command);
    const inPanel = ws.terminalVisible;
    const res = await run((chunk) => {
      ws.commands.output(chunk);
      if (inPanel) ws.redraw();
      else this.write(chunk);
    });
    ws.commands.end(id, res);
    ws.files.refreshAll();
    return res;
  }

  override onCheck(id: string, event: { command: string } | { output: string } | { exitCode: number | null; durationMs: number; timedOut?: boolean }): void {
    const { commands } = this.ws;
    if ("command" in event) commands.begin(id, event.command);
    else if ("output" in event) commands.output(event.output);
    else commands.end(id, event);
    this.ws.redraw();
  }
}
