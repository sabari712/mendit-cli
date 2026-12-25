// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { SessionUsage, TurnResult } from "../core/agent.js";
import type { AgentUI, ApprovalDecision, ApprovalRequest, ToolCallView } from "../core/ui.js";
import { describeSwitch, type Switch } from "../models/route.js";
import type { ProviderError } from "../models/types.js";
import { describeFailure, listFiles, type EvidenceReport } from "../evidence/assess.js";
import type { PlanStep } from "../tools/state.js";
import type { FileDiff, ToolResult } from "../tools/types.js";
import type { RunResult } from "../runtime/process.js";
import { formatDuration, formatTokens, oneLine, plural } from "../util/text.js";
import { ConsoleOutput } from "./console.js";
import { StreamStyler } from "./markdown.js";
import type { Choice, Output, SessionIO } from "./terminal.js";
import type { Theme } from "./theme.js";

const VERBS: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  apply_patch: "Patch",
  delete_file: "Delete",
  move_file: "Move",
  list_dir: "List",
  glob: "Find",
  grep: "Search",
  outline: "Outline",
  find_symbol: "Symbol",
  repo_map: "Map",
  lsp: "LSP",
  run_command: "Run",
  web_fetch: "Fetch",
  web_search: "Web search",
  process: "Process",
  git_status: "Git status",
  git_diff: "Git diff",
  git_log: "Git log",
  update_plan: "Plan",
  load_skill: "Skill",
  explore: "Explore",
  ask_user: "Ask",
};

export function toolVerb(name: string): string {
  if (VERBS[name]) return VERBS[name];
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]}.${m[2]}` : name;
}

/**
 * Text from the model, a server, or a file name can contain codes that move the
 * cursor, hide text, or reverse its direction. Show them as plain characters.
 */
export function plain(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "\ufffd");
}

/** The most lines of a command shown when asking for approval. */
const MAX_APPROVAL_LINES = 40;

export function renderDiff(t: Theme, diff: string, maxLines: number, indent = "    "): string[] {
  const all = diff.split("\n");
  // "--- a/x" starts a file, but inside a hunk "--- x" is a removed line that begins with "-- ".
  let inHunk = false;
  const lines = all.filter((l, i) => {
    const newFile = /^(Index:|diff )/.test(l) || (l.startsWith("--- ") && all[i + 1]?.startsWith("+++ ") && all[i + 2]?.startsWith("@@"));
    inHunk = !newFile && (inHunk || l.startsWith("@@"));
    return inHunk || !/^(---|\+\+\+|Index:|diff )/.test(l);
  });
  const out: string[] = [];
  for (const l of lines.slice(0, maxLines)) {
    if (l.startsWith("@@")) out.push(indent + t.dim(l.replace(/@@ (.*?) @@.*/, "@@ $1 @@")));
    else if (l.startsWith("+")) out.push(indent + t.green(l));
    else if (l.startsWith("-")) out.push(indent + t.red(l));
    else out.push(indent + t.dim(l));
  }
  if (lines.length > maxLines) out.push(indent + t.dim(`… ${lines.length - maxLines} more lines (/diff to see everything)`));
  return out;
}

/** Interactive terminal implementation of the agent UI. */
export class TerminalUI implements AgentUI {
  private styler: StreamStyler;
  private col = 0; // cursor column of streamed text (0 = start of line)
  private reasoningChars = 0;
  private reasoningStart = 0;
  private lastToolId?: string;
  private startedIds = new Set<string>();
  private stopWatch?: () => void;
  private onInterrupt?: () => void;
  private streamedText = false;
  private block?: "request" | "text" | "thought" | "tool";
  verbose = false;
  showThinking = true;

  constructor(
    protected readonly t: Theme,
    private readonly io: SessionIO,
    private readonly out: Output = new ConsoleOutput(t, io.isTTY),
  ) {
    this.styler = new StreamStyler(t);
  }

  // ---- low-level output -------------------------------------------------

  write(s: string): void {
    this.out.write(s);
    const nl = s.lastIndexOf("\n");
    this.col = nl === -1 ? this.col + s.length : s.length - nl - 1;
  }

  line(s = ""): void {
    this.ensureNewline();
    this.write(s + "\n");
  }

  ensureNewline(): void {
    if (this.col > 0) this.write("\n");
  }

  /** An empty line between what the model says and what it does. */
  private begin(kind: "text" | "thought" | "tool"): void {
    if (this.block && this.block !== kind && this.block !== "thought") this.line();
    this.block = kind;
  }

  private startSpinner(text: string): void {
    this.ensureNewline();
    this.out.busy(text);
  }

  stopSpinner(): void {
    this.out.busy();
  }

  // ---- turn lifecycle ---------------------------------------------------

  /** A new request of the user's begins. */
  beginRequest(): void {
    this.block = "request";
  }

  beginTurn(onInterrupt: () => void): void {
    this.startedIds.clear();
    this.onInterrupt = onInterrupt;
    this.stopWatch = this.io.watchInterrupt(onInterrupt);
  }

  endTurn(): void {
    this.flushText();
    this.stopSpinner();
    this.stopWatch?.();
    this.stopWatch = undefined;
    this.onInterrupt = undefined;
  }

  // ---- AgentUI ----------------------------------------------------------

  onStepStart(): void {
    this.reasoningChars = 0;
    this.streamedText = false;
    this.startSpinner("Thinking…");
  }

  onReasoning(delta: string): void {
    if (!this.reasoningChars) this.reasoningStart = Date.now();
    this.reasoningChars += delta.length;
    if (this.showThinking && this.verbose) {
      this.write(this.t.dim(this.t.italic(delta)));
    }
  }

  onText(delta: string): void {
    if (this.reasoningChars && !this.streamedText) this.noteThought();
    if (!this.streamedText) {
      this.ensureNewline();
      this.begin("text");
      this.streamedText = true;
    }
    this.write(this.styler.push(plain(delta)));
  }

  private noteThought(): void {
    if (!this.reasoningChars) return;
    const secs = (Date.now() - this.reasoningStart) / 1000;
    if (!this.verbose) this.begin("thought");
    if (!this.verbose) this.line(this.t.dim(`${this.t.sym.thinking} Thought for ${secs < 1 ? "<1" : Math.round(secs)}s`));
    else this.ensureNewline();
    this.reasoningChars = 0;
  }

  private flushText(): void {
    const tail = this.styler.end();
    if (tail) this.write(tail);
  }

  onTextEnd(): void {
    this.stopSpinner();
    this.noteThought();
    this.flushText();
    if (this.streamedText) this.ensureNewline();
  }

  onToolStart(call: ToolCallView): void {
    call = { ...call, label: plain(call.label) };
    this.stopSpinner();
    const indent = "  ".repeat(call.depth);
    const verb = toolVerb(call.name);
    if (call.name === "update_plan") return;
    if (!call.depth) this.begin("tool");
    const label = oneLine(call.label, this.out.width() - verb.length - 8 - indent.length);
    const head = call.depth ? this.t.dim(`${indent}${this.t.sym.branch} ${verb} ${label}`) : `${this.t.accent(this.t.sym.tool)} ${this.t.bold(verb)} ${label}`;
    this.line(head);
    this.lastToolId = call.id;
    this.startedIds.add(call.id);
    if (!call.depth && (call.name === "run_command" || call.name === "explore" || call.name.startsWith("mcp__"))) {
      this.startSpinner(call.name === "explore" ? "Exploring…" : call.name === "run_command" ? "Running…" : "Working…");
    }
  }

  /** Run a command of the user's own and show what it prints. */
  runCommand(_command: string, run: (onOutput: (chunk: string) => void) => Promise<RunResult>): Promise<RunResult> {
    return run((chunk) => this.write(chunk));
  }

  /** One of the project's checks runs, prints something, or is done. */
  onCheck(_id: string, _event: { command: string } | { output: string } | { exitCode: number | null; durationMs: number; timedOut?: boolean }): void {}

  onToolEnd(call: ToolCallView, result: ToolResult, info: { durationMs: number; denied?: boolean }): void {
    call = { ...call, label: plain(call.label) };
    this.stopSpinner();
    if (call.name === "update_plan" && result.ok) return;
    if (call.depth) {
      if (!result.ok) this.line(this.t.dim(`${"  ".repeat(call.depth + 1)}${this.t.red(this.t.sym.fail)} ${oneLine(plain(result.content), 100)}`));
      return;
    }
    const pad = "  ";
    const started = this.startedIds.has(call.id);
    if (!started) {
      // Blocked calls (denied, invalid arguments) never started; show what was attempted.
      this.begin("tool");
      this.line(`${this.t.accent(this.t.sym.tool)} ${this.t.bold(toolVerb(call.name))} ${oneLine(call.label, this.out.width() - 20)}`);
      this.lastToolId = call.id;
    }
    // When read-only tools run concurrently, results can arrive out of order: label them.
    const who = this.lastToolId === call.id ? "" : this.t.dim(`${toolVerb(call.name)} ${oneLine(call.label, 40)}: `);
    if (!result.ok) {
      const first = result.content.split("\n").find((l) => l.trim()) ?? "failed";
      const color = info.denied ? this.t.yellow : this.t.red;
      this.line(`${pad}${this.t.sym.branch} ${who}${color(`${info.denied ? this.t.sym.warn : this.t.sym.fail} ${oneLine(plain(first), this.out.width() - 10)}`)}`);
      if (result.display?.kind === "command" && result.display.tail && !info.denied) {
        for (const l of result.display.tail.split("\n").slice(-4)) this.line(this.t.dim(`${pad}  ${oneLine(l, this.out.width() - 6)}`));
      }
      return;
    }
    const d = result.display;
    if (d?.kind === "diff" || d?.kind === "diffs") {
      const files = d.kind === "diff" ? [d] : d.files;
      for (const f of files) this.printChange(f, `${pad}${this.t.sym.branch} ${who}${d.kind === "diffs" ? `${plain(f.path)} ` : ""}`);
      return;
    }
    if (d?.kind === "command") {
      const status = d.exitCode === 0 ? this.t.green(`${this.t.sym.ok} exit 0`) : this.t.red(`${this.t.sym.fail} exit ${d.exitCode}`);
      this.line(`${pad}${this.t.sym.branch} ${who}${status} ${this.t.dim(`· ${formatDuration(d.durationMs)}`)}`);
      if (this.verbose && d.tail) for (const l of d.tail.split("\n")) this.line(this.t.dim(`${pad}  ${oneLine(l, this.out.width() - 6)}`));
      return;
    }
    if (call.name === "explore") {
      this.line(`${pad}${this.t.sym.branch} ${who}${this.t.dim("report ready")}`);
      return;
    }
    this.line(`${pad}${this.t.sym.branch} ${who}${this.t.dim(result.summary ?? "done")}`);
  }

  private printChange(f: FileDiff, before: string): void {
    const { t } = this;
    this.line(before + (f.deleted ? t.red("deleted") : f.created ? t.green(`created · ${plural(f.added, "line")}`) : `${t.green(`+${f.added}`)} ${t.red(`-${f.removed}`)}`));
    if (f.diff && !f.created) for (const l of renderDiff(t, plain(f.diff), this.verbose ? 80 : 14)) this.line(l);
  }

  onPlan(steps: PlanStep[]): void {
    this.stopSpinner();
    this.begin("tool");
    this.line(`${this.t.accent("◆")} ${this.t.bold("Plan")}`);
    for (const step of steps) {
      const s = { ...step, text: plain(step.text) };
      const mark = s.status === "done" ? this.t.green(this.t.sym.done) : s.status === "in_progress" ? this.t.accent(this.t.sym.doing) : this.t.dim(this.t.sym.todo);
      const text = s.status === "done" ? this.t.dim(s.text) : s.status === "in_progress" ? this.t.bold(s.text) : s.text;
      this.line(`  ${mark} ${text}`);
    }
  }

  onNotice(level: "info" | "warn" | "error", message: string): void {
    message = plain(message);
    const sym = level === "error" ? this.t.red(this.t.sym.fail) : level === "warn" ? this.t.yellow(this.t.sym.warn) : this.t.cyan(this.t.sym.info);
    this.line(`${sym} ${level === "info" ? this.t.dim(message) : message}`);
  }

  onRetry(info: { attempt: number; delayMs: number; error: ProviderError; partialOutput: boolean }): void {
    this.onTextEnd();
    this.line(this.t.yellow(`${this.t.sym.retry} ${info.error.message} Retrying in ${formatDuration(info.delayMs)}…`));
  }

  onSwitch(change: Switch): void {
    this.onTextEnd();
    this.onNotice(change.error ? "warn" : "info", describeSwitch(change));
  }

  onCompaction(info: { beforeTokens: number; afterTokens: number }): void {
    this.line(this.t.dim(`${this.t.sym.retry} Compacted conversation: ~${formatTokens(info.beforeTokens)} → ~${formatTokens(info.afterTokens)} tokens`));
  }

  async approve(req: ApprovalRequest): Promise<ApprovalDecision> {
    this.onTextEnd();
    this.stopWatch?.();
    try {
      return await this.askApproval({ ...req, summary: plain(req.summary), reason: plain(req.reason), detail: req.detail && plain(req.detail), grantLabel: req.grantLabel && plain(req.grantLabel) });
    } finally {
      if (this.onInterrupt) this.stopWatch = this.io.watchInterrupt(this.onInterrupt);
    }
  }

  async ask(question: string, options?: string[]): Promise<string | null> {
    this.onTextEnd();
    this.stopWatch?.();
    try {
      const t = this.t;
      const width = Math.min(this.out.width() - 2, 100);
      const bar = t.dim(t.sym.pipe);
      this.line(t.accent(`${t.unicode ? "╭─" : "+-"} Mendit has a question`));
      for (const l of wrapText(plain(question), width - 4).slice(0, 20)) this.line(`${bar} ${t.bold(l)}`);
      options?.forEach((o, i) => this.line(`${bar} ${t.accent(String(i + 1))} ${plain(o)}`));
      this.line(t.accent(t.unicode ? "╰─" : "+-"));
      if (this.io.choose && options?.length) {
        const choices = [...options.map((o, i) => ({ key: String(i + 1), label: plain(o) })), { key: "", label: "Let Mendit decide" }];
        const a = await this.io.choose("Your answer:", choices, { typed: "or type your own answer" });
        const picked = options[Number(a) - 1];
        return picked ?? (a || null);
      }
      this.line(t.dim(`  ${options?.length ? "Type a number or your own answer" : "Type your answer"} (empty = let Mendit decide)`));
      const answer = await this.io.ask(this.io.choose ? "Your answer" : `${t.accent(t.sym.prompt)} `);
      if (answer === null) return null;
      const a = answer.trim();
      const n = Number(a);
      if (options?.length && Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1];
      return a || null;
    } finally {
      if (this.onInterrupt) this.stopWatch = this.io.watchInterrupt(this.onInterrupt);
    }
  }

  private async askApproval(req: ApprovalRequest): Promise<ApprovalDecision> {
    const t = this.t;
    const riskColor = req.risk === "critical" || req.risk === "high" ? t.red : req.risk === "medium" ? t.yellow : t.green;
    const width = Math.min(this.out.width() - 2, 100);
    const bar = t.dim(t.sym.pipe);
    this.line(t.yellow(`${t.unicode ? "╭─" : "+-"} Mendit wants to ${actionPhrase(req.tool)} ${t.dim(`(${req.tool})`)}`));
    const summary = wrapText(req.summary, width - 4);
    for (const l of summary.slice(0, MAX_APPROVAL_LINES)) this.line(`${bar} ${t.bold(l)}`);
    if (summary.length > MAX_APPROVAL_LINES) this.line(`${bar} ${t.yellow(`${t.sym.warn} ${plural(summary.length - MAX_APPROVAL_LINES, "more line")} not shown`)}`);
    this.line(`${bar} ${t.dim("Why asking:")} ${req.reason}`);
    this.line(`${bar} ${t.dim("Risk:")} ${riskColor(req.risk.toUpperCase())}`);
    if (req.detail && !req.summary.endsWith(req.detail)) {
      const plainLines = req.detail.split("\n");
      const more = plainLines.length > 16 ? [t.yellow(`${t.sym.warn} ${plural(plainLines.length - 16, "more line")} not shown`)] : [];
      const detailLines = req.detail.includes("@@") ? renderDiff(t, req.detail, 24, "") : [...plainLines.slice(0, 16).map((l) => t.dim(l)), ...more];
      for (const l of detailLines) this.line(`${bar} ${l}`);
    }
    this.line(t.yellow(t.unicode ? "╰─" : "+-"));
    const dangerous = req.risk === "high" || req.risk === "critical";
    if (this.io.choose) return this.chooseApproval(req, dangerous);
    const opts = [`${t.bold("y")} yes`, req.grantable ? `${t.bold("a")} ${req.grantLabel ?? "allow for this session"}` : "", `${t.bold("n")} no`, `${t.bold("s")} stop`]
      .filter(Boolean)
      .join(t.dim("  ·  "));
    this.line(`  ${opts}  ${t.dim(dangerous ? "(type y to approve)" : "(Enter = yes; or type instructions to decline with feedback)")}`);
    for (;;) {
      const answer = (await this.io.ask(`${t.accent(t.sym.prompt)} `))?.trim() ?? null;
      if (answer === "" && dangerous) this.line(t.dim("  Type y to approve, n to decline, or s to stop."));
      else return decide(answer === "" ? "y" : answer, req.grantable);
    }
  }

  private async chooseApproval(req: ApprovalRequest, dangerous: boolean): Promise<ApprovalDecision> {
    const choices: Choice[] = [
      { key: "y", label: "Yes" },
      ...(req.grantable ? [{ key: "a", label: `Yes, and ${req.grantLabel ?? "allow for this session"}` }] : []),
      { key: "n", label: "No" },
    ];
    const answer = await this.io.choose!(`Allow Mendit to ${actionPhrase(req.tool)}?`, choices, { selected: dangerous ? choices.length - 1 : 0, typed: "or type what Mendit should do instead" });
    return decide(answer, req.grantable);
  }

  // ---- summaries --------------------------------------------------------

  printTurnFooter(r: TurnResult, usage: SessionUsage, turnUsage: { tokens: number; cost?: number; ms: number }): void {
    const t = this.t;
    this.ensureNewline();
    if (this.block && this.block !== "request") this.line();
    this.block = undefined;
    for (const w of r.warnings) this.line(t.yellow(`${t.sym.warn} ${w}`));
    if (r.status === "error" && r.error) this.line(t.red(`${t.sym.fail} ${r.error.message}`));
    if (r.status === "aborted") this.line(t.yellow(`${t.sym.warn} Interrupted.`));
    if (r.status === "refused") this.line(t.yellow(`${t.sym.warn} The model declined to continue with this request.`));

    const edits = r.changedFiles.filter((f) => f.kind !== "command");
    const byCommand = r.changedFiles.filter((f) => f.kind === "command");
    const parts: string[] = [];
    if (edits.length) {
      const added = edits.reduce((n, f) => n + f.added, 0);
      const removed = edits.reduce((n, f) => n + f.removed, 0);
      const names = edits.slice(0, 4).map((f) => f.rel).join(", ") + (edits.length > 4 ? `, +${edits.length - 4} more` : "");
      parts.push(`${t.sym.hr} Changed ${plural(edits.length, "file")} (${t.green(`+${added}`)} ${t.red(`-${removed}`)}): ${names}  ${t.dim("· /diff · /undo")}`);
    }
    if (byCommand.length) {
      parts.push(`${t.sym.hr} Modified by commands: ${byCommand.slice(0, 5).map((f) => f.rel).join(", ")}${byCommand.length > 5 ? ` +${byCommand.length - 5}` : ""} ${t.dim("(included in /undo)")}`);
    }
    const cmds = r.commands.slice(-4);
    if (cmds.length) {
      parts.push(
        `${t.sym.hr} Ran: ${cmds
          .map((c) => `${oneLine(c.command, 40)} ${c.ok ? t.green(t.sym.ok) : t.red(c.timedOut ? "timeout" : `${t.sym.fail}${c.exitCode}`)}`)
          .join(t.dim(" · "))}${r.commands.length > 4 ? t.dim(` (+${r.commands.length - 4} more)`) : ""}`,
      );
    }
    // Mismatches were already printed as warnings above; one about an announced step says nothing about the checks.
    const evidence = r.evidence.mismatches.some((m) => m.kind !== "announced_step") ? undefined : evidenceLine(r.evidence);
    if (evidence) parts.push(`${t.sym.hr} ${evidence.good ? t.green(`${t.sym.ok} ${evidence.text}`) : t.yellow(evidence.text)}`);
    const cost = turnUsage.cost !== undefined ? ` · ~$${turnUsage.cost < 0.01 ? turnUsage.cost.toFixed(4) : turnUsage.cost.toFixed(2)}` : "";
    const session = usage.costComplete && usage.costUsd > 0 ? t.dim(` (session ~$${usage.costUsd.toFixed(2)})`) : "";
    parts.push(t.dim(`${t.sym.hr} ${formatTokens(turnUsage.tokens)} tokens${cost} · ${formatDuration(turnUsage.ms)}${r.steps > 1 ? ` · ${r.steps} steps` : ""}`) + session);
    for (const p of parts) this.line(p);
  }
}

/** What an answer to "may I do this?" means. Anything that isn't one of the answers tells Mendit what to do instead. */
function decide(answer: string | null, grantable: boolean): ApprovalDecision {
  if (answer === null) return { action: "abort" };
  switch (answer.toLowerCase()) {
    case "y":
    case "yes":
      return { action: "once" };
    case "a":
    case "always":
      return grantable ? { action: "session" } : { action: "deny", feedback: answer };
    case "":
    case "n":
    case "no":
      return { action: "deny" };
    case "s":
    case "stop":
      return { action: "abort" };
    default:
      return { action: "deny", feedback: answer };
  }
}

/** One line on whether the project's checks back up the result. Nothing to say when no code changed. */
export function evidenceLine(e: EvidenceReport): { good: boolean; text: string } | undefined {
  const of = (o: EvidenceReport["checks"][number]["outcome"]) => e.checks.find((c) => c.outcome === o);
  switch (e.status) {
    case "verified":
      return { good: true, text: `Verified: ${e.checks.map((c) => c.kind).join(", ")} passed on the current code` };
    case "unchecked":
      return { good: false, text: "Not verified: no test, type check, linter, or build ran · /verify" };
    case "failing":
      return { good: false, text: `Not verified: ${oneLine(of("fail")!.command, 60)} ${describeFailure(of("fail")!)}` };
    case "stale":
      return { good: false, text: `Not verified: ${listFiles(of("stale")!.changedSince)} changed after the last passing check · /verify` };
    case "inconclusive":
      if (of("inconclusive")!.ranNothing) return { good: false, text: `Not verified: ${oneLine(of("inconclusive")!.command, 60)} found no tests to run · /verify` };
      return { good: false, text: `Not verified: the exit code of ${oneLine(of("inconclusive")!.command, 60)} hides the check's result · /verify` };
    case "not_needed":
      return undefined;
  }
}

function actionPhrase(tool: string): string {
  switch (tool) {
    case "run_command":
      return "run a command";
    case "edit_file":
      return "edit a file";
    case "write_file":
      return "write a file";
    case "delete_file":
      return "delete a file";
    case "move_file":
      return "move a file";
    case "apply_patch":
      return "apply a patch";
    case "web_fetch":
      return "fetch a web page";
    case "web_search":
      return "search the web";
    case "read_file":
    case "grep":
    case "glob":
    case "list_dir":
      return "read outside the usual scope";
    default:
      return tool.startsWith("mcp__") ? "use an MCP tool" : `use ${tool}`;
  }
}

export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw;
    while (line.length > width) {
      let cut = line.lastIndexOf(" ", width);
      if (cut < width * 0.5) cut = width;
      out.push(line.slice(0, cut));
      line = line.slice(cut).trimStart();
    }
    out.push(line);
  }
  return out;
}
