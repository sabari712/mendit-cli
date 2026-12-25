// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dottedToObject, loadConfig, parseConfigValue, updateUserConfig } from "../config/load.js";
import { userConfigPath } from "../config/paths.js";
import { PERMISSION_MODES, type PermissionMode } from "../config/schema.js";
import { trustProject } from "../config/trust.js";
import type { SessionUsage } from "../core/agent.js";
import { PLAN_MODE_OFF, PLAN_MODE_ON } from "../core/prompts.js";
import type { Runtime } from "../core/runtime.js";
import { runDoctor } from "../doctor/doctor.js";
import { priceFor, PRICES_AS_OF } from "../models/pricing.js";
import { PRESETS } from "../models/presets.js";
import { providerLabel } from "../models/route.js";
import { resolvePath } from "../policy/paths.js";
import { detectSecrets, maskSecret, redactSecrets, sanitizeEnv } from "../policy/secrets.js";
import { nonInteractiveEnv, runProcess } from "../runtime/process.js";
import { runReview, type ReviewResult } from "../review/review.js";
import { latestSession, listSessions, loadSession } from "../storage/sessions.js";
import { formatDuration, formatTokens, oneLine, plural, truncateEnd } from "../util/text.js";
import { runChecks, failureReport, CHECK_ORDER, type CheckName, type CheckResult } from "../verify/verify.js";
import type { RestoreResult } from "../workspace/checkpoints.js";
import { listFiles } from "../workspace/files.js";
import { git, hasGit, workingTreeDiff } from "../workspace/git.js";
import { renderDiff, type TerminalUI } from "./render.js";
import { printDoctor } from "./doctor-view.js";
import { fallbackCommand, keysCommand, type KeyCommandContext } from "./keys.js";
import { attachMentions, type Attached } from "./mentions.js";
import { ModelCatalog, type ModelChoice } from "./model-list.js";
import { chooseModel, connect, noTools } from "./setup.js";
import { clipboardCode, copyWithSystem } from "./clipboard.js";
import { fileSuggestions } from "./suggest.js";
import type { CodePane, SessionIO, Suggest, Suggestion } from "./terminal.js";
import type { Theme } from "./theme.js";
import { unifiedDiff } from "../tools/helpers.js";

export type ReplOutcome = { kind: "exit" } | { kind: "restart"; resumeId?: string; fresh?: boolean };

interface Command {
  name: string;
  aliases?: string[];
  args?: string;
  description: string;
  /** What can be typed after it: the word so far, and the words before it. */
  complete?(r: Repl, typed: string, before: string[]): Suggestion[];
  run(args: string, r: Repl): Promise<ReplOutcome | void>;
}

export const INIT_PROMPT = `Analyze this repository and create (or improve) an instruction file for future coding sessions: MENDIT.md at the project root (if AGENTS.md or CLAUDE.md already exists, update that file instead of creating a new one).
Include only what is true for this repo and useful to a coding agent:
- how to install, build, run, test (single test and full suite), lint, and type-check — verify cheap commands actually work;
- code style and conventions visible in the code (naming, error handling, testing patterns);
- a short architecture map: key directories and what lives where;
- gotchas: generated files, required env vars (names only), things not to touch.
Keep it under 80 lines, concise and skimmable. Don't copy the README.`;

export class Repl {
  private lastInterrupt = 0;
  private notes: string[] = [];
  private firstTurn = true;
  private readonly files = { at: 0, list: [] as string[] };

  constructor(
    readonly rt: Runtime,
    readonly ui: TerminalUI,
    readonly io: SessionIO,
    readonly t: Theme,
  ) {}

  private get line() {
    return this.ui.line.bind(this.ui);
  }

  // -------------------------------------------------------------------------

  async loop(initialPrompt?: string): Promise<ReplOutcome> {
    this.cachedFiles();
    if (initialPrompt) {
      this.io.echo?.(initialPrompt);
      await this.runPrompt(initialPrompt);
    }
    for (;;) {
      const outcome = await this.next();
      if (outcome && (outcome.kind !== "exit" || (await this.io.mayExit?.()) !== false)) return outcome;
    }
  }

  /** Read one request and handle it. */
  private async next(): Promise<ReplOutcome | void> {
    const mode = this.rt.permissions.getMode();
    const tag = mode === "balanced" ? "" : `${mode === "plan" ? this.t.cyan(mode) : mode === "autonomous" ? this.t.yellow(mode) : this.t.dim(mode)} `;
    const prompt = `${tag}${this.t.accentBold(this.t.sym.prompt)} `;
    const res = await this.io.readPrompt(prompt, this.t.dim("… "), this.suggest);
    if (res.kind === "eof") return { kind: "exit" };
    if (res.kind === "interrupt") {
      if (Date.now() - this.lastInterrupt < 2000) return { kind: "exit" };
      this.lastInterrupt = Date.now();
      this.tell(this.t.dim("(Press Ctrl+C again or Ctrl+D to exit.)"));
      return;
    }
    const text = res.text.trim();
    if (!text) return;
    // A request that is sent while the model changes is for the new one.
    await this.changing;
    if (text.startsWith("/")) return this.command(text);
    if (text.startsWith("!")) return this.shellEscape(text.slice(1).trim());
    await this.runPrompt(text);
  }

  private readonly suggest: Suggest = (text) => {
    const name = text.match(/^\/(\S*)$/)?.[1].toLowerCase();
    if (name !== undefined) {
      const rank = (c: Command) => (c.name === name ? 0 : c.name.startsWith(name) ? 1 : c.aliases?.some((a) => a.startsWith(name)) ? 2 : 3);
      const hits = COMMANDS.filter((c) => rank(c) < 3).sort((a, b) => rank(a) - rank(b));
      return { from: 0, items: hits.map((c) => (c.args?.startsWith("<") ? { value: `/${c.name} `, label: `/${c.name}`, hint: c.description } : { value: `/${c.name}`, label: `/${c.name}`, hint: c.description, send: true })) };
    }
    const args = text.match(/^\/(\S+) +(.*)$/);
    const command = args && COMMANDS.find((c) => c.name === args[1] || c.aliases?.includes(args[1]));
    if (command) {
      const before = args[2].split(/ +/);
      const typed = before.pop()!;
      if (command.complete) return { from: text.length - typed.length, items: command.complete(this, typed, before) };
    }
    const file = text.match(/(?:^|\s)@([^\s@]*)$/)?.[1];
    if (file === undefined) return undefined;
    return { from: text.length - file.length, items: fileSuggestions(this.cachedFiles(), file).map((f) => ({ ...f, value: `${f.value} ` })) };
  };

  /** The project's files. Listing them takes a moment, so an old list is used until the new one is there. */
  cachedFiles(): string[] {
    if (Date.now() - this.files.at > 30_000) {
      this.files.at = Date.now();
      listFiles(this.rt.root, { max: 20_000 }).then((r) => (this.files.list = r.files)).catch(() => undefined);
    }
    return this.files.list;
  }

  // -------------------------------------------------------------------------

  /** Guard against pasting credentials into a prompt (they would be sent to the model provider). */
  private async checkSecrets(text: string): Promise<string | null> {
    const found = detectSecrets(text);
    if (!found.length) return text;
    this.line(this.t.yellow(`${this.t.sym.warn} Your message contains what looks like a secret: ${found.map((f) => `${f.kind} ${maskSecret(f.value)}`).join(", ")}.`));
    this.line(this.t.dim("  It would be sent to the model provider and stored in the session log. To configure an API key use /setup instead."));
    const a = await this.io.ask(`  ${this.t.bold("r")} redact and send · ${this.t.bold("s")} send as is · ${this.t.bold("c")} cancel ${this.t.dim("[r]")}: `);
    if (a === null || /^c/i.test(a.trim())) return null;
    if (/^s/i.test(a.trim())) return text;
    return redactSecrets(text);
  }

  private expandMentions(text: string): Promise<Attached> {
    return attachMentions(this.rt, text, {
      info: (s) => this.line(this.t.dim(`  ${this.t.sym.arrow} ${s}`)),
      warn: (s) => this.ui.onNotice("warn", s),
    });
  }

  async runPrompt(raw: string): Promise<void> {
    const checked = await this.checkSecrets(raw);
    if (checked === null) return;
    const expanded = await this.expandMentions(checked);
    let text = expanded.text;
    if (this.notes.length) {
      text = `${this.notes.join("\n\n")}\n\n${text}`;
      this.notes = [];
    }
    if (this.firstTurn) {
      this.rt.session.meta("title", oneLine(raw, 80));
      this.firstTurn = false;
    }
    const controller = new AbortController();
    this.ui.beginRequest();
    let presses = 0;
    this.ui.beginTurn(() => {
      presses++;
      if (presses === 1) {
        controller.abort();
        this.ui.onNotice("warn", "Interrupting… (press again to force quit)");
      } else {
        this.ui.stopSpinner();
        process.stdout.write("\x1b[?25h\n");
        process.exit(130);
      }
    });
    const before = snapshotUsage(this.rt.agent.usage);
    const started = Date.now();
    let result;
    try {
      result = await this.rt.agent.runTurn(text, controller.signal, expanded.images);
    } finally {
      this.ui.endTurn();
    }
    const u = this.rt.agent.usage;
    const tokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens - before.tokens;
    const cost = u.costComplete ? u.costUsd - before.cost : undefined;
    this.ui.printTurnFooter(result, u, { tokens, cost, ms: Date.now() - started });
    const edits = result.changedFiles.filter((f) => f.kind !== "command");
    if (this.rt.config.agent.auto_verify && edits.length && result.status === "completed") await this.verify([]);
  }

  private async shellEscape(cmd: string): Promise<void> {
    if (!cmd) {
      this.line(this.t.dim("Usage: !<command> — runs a shell command yourself; its output is shared with Mendit in your next message."));
      return;
    }
    const { env, removedValues } = sanitizeEnv(process.env, this.rt.config.shell.env_passthrough);
    const controller = new AbortController();
    this.ui.beginTurn(() => controller.abort());
    const res = await this.ui.runCommand(cmd, (onOutput) =>
      runProcess({
        command: cmd,
        cwd: this.rt.services.ws.cwd,
        shell: this.rt.shell,
        env: nonInteractiveEnv(env),
        timeoutMs: this.rt.config.shell.timeout_ms,
        signal: controller.signal,
        maxOutputChars: 20_000,
        onOutput,
      }),
    );
    this.ui.endTurn();
    this.ui.ensureNewline();
    this.line(res.exitCode === 0 ? this.t.green(`${this.t.sym.ok} exit 0 · ${formatDuration(res.durationMs)}`) : this.t.red(`${this.t.sym.fail} exit ${res.exitCode} · ${formatDuration(res.durationMs)}`));
    const out = redactSecrets(res.output, [...this.rt.services.secretValues(), ...removedValues]);
    this.notes.push(`[The user ran \`${cmd}\` themselves; exit code ${res.exitCode}. Output:]\n${truncateEnd(out, 8000)}`);
  }

  private async command(text: string): Promise<ReplOutcome | void> {
    const [head, ...rest] = text.slice(1).split(/\s+/);
    const args = rest.join(" ").trim();
    const name = head.toLowerCase();
    const cmd = COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
    if (!cmd) {
      const guess = COMMANDS.find((c) => c.name.startsWith(name));
      this.line(this.t.yellow(`Unknown command /${name}.${guess ? ` Did you mean /${guess.name}?` : ""} Type /help.`));
      return;
    }
    try {
      return await cmd.run(args, this);
    } catch (err) {
      this.line(this.t.red(`${this.t.sym.fail} /${cmd.name} failed: ${(err as Error).message}`));
    }
  }

  // -------------------------------------------------------------------------
  // Command implementations
  // -------------------------------------------------------------------------

  keyContext(): KeyCommandContext {
    const { rt, t, io } = this;
    return { io, t, line: (s = "") => this.line(s), config: rt.config, route: rt.route, prefix: "/", changed: () => rt.reloadRoute() };
  }

  private tell(text: string): void {
    if (this.io.tell) this.io.tell(text);
    else this.line(text);
  }

  /** The model chosen from the menu, for the next session too. */
  chosen?: ModelChoice;
  private changing?: Promise<void>;
  private catalog?: ModelCatalog;

  /** The menu with every model that can be used, or straight to connecting something new. One at a time. */
  changeModel(how: "choose" | "connect" = "choose"): Promise<void> {
    const change = async () => {
      const { io, t, rt } = this;
      const s = { io, t, line: (l = "") => this.line(l), config: rt.config };
      this.catalog ??= new ModelCatalog(t);
      const { name: provider, model } = rt.selection;
      // A key may have been added, whatever happened after that.
      const choice = await (how === "connect" ? connect(s) : chooseModel(s, this.catalog, { provider, model })).finally(() => rt.reloadRoute());
      if (choice) await this.useModel(choice);
      return !!choice;
    };
    this.changing ??= (this.io.aside ? this.io.aside(change) : change())
      .then((changed) => {
        if (changed && this.rt.agent.modelInfo.supportsTools === false) this.ui.onNotice("warn", noTools(this.rt.agent.provider.model));
      })
      .catch((err) => this.line(this.t.red(`${this.t.sym.fail} ${(err as Error).message}`)))
      .finally(() => (this.changing = undefined));
    return this.changing;
  }

  /** Whether a command only opens the menu, so that it needn't be shown in the conversation. */
  opensMenu(text: string): boolean {
    const name = text.match(/^\/(\S+)$/)?.[1].toLowerCase();
    const cmd = COMMANDS.find((c) => c.name === name || (name && c.aliases?.includes(name)));
    return cmd?.name === "model" || cmd?.name === "setup";
  }

  /** Go on with another model, in this conversation and from now on. */
  async useModel(choice: ModelChoice): Promise<void> {
    const { t, rt } = this;
    await rt.switchModel(choice.provider, choice.model);
    await updateUserConfig({ ...choice });
    this.chosen = choice;
    const project = loadConfig({ projectRoot: rt.root }).config;
    const stays = project.provider === choice.provider && project.model === choice.model;
    this.tell(`${t.green(t.sym.ok)} Now using ${t.bold(choice.model)} · ${providerLabel(choice.provider)}${stays ? "" : t.dim(` (new sessions here start with ${project.model ?? project.provider}, because this project or your environment says so)`)}`);
  }

  /** The next mode for Shift+Tab. The one that hardly asks has to be chosen by name. */
  cycleMode(): void {
    const order: PermissionMode[] = ["plan", "safe", "balanced"];
    this.setMode(order[(order.indexOf(this.rt.permissions.getMode()) + 1) % order.length]);
  }

  /** Mode, model, context, and cost, for the status line. */
  statusParts(): string[] {
    const { t, rt } = this;
    const mode = rt.permissions.getMode();
    const u = rt.agent.usage;
    const window = rt.agent.modelInfo.contextWindow;
    if (!this.context || Date.now() - this.context.at > 1000) this.context = { at: Date.now(), tokens: rt.agent.currentContextTokens() };
    const used = window ? Math.round((this.context.tokens / window) * 100) : undefined;
    return [
      (mode === "autonomous" ? t.yellow : mode === "plan" ? t.cyan : t.bold)(mode),
      `${rt.agent.provider.model}${rt.route.onFallback ? t.yellow(" (fallback)") : ""}`,
      used === undefined ? "" : (used >= 80 ? t.yellow : t.dim)(`${used}% context`),
      u.costComplete && u.costUsd > 0 ? t.dim(`~$${u.costUsd.toFixed(2)}`) : "",
    ].filter(Boolean);
  }
  private context?: { at: number; tokens: number };

  /** The user edited a file next to Mendit. */
  fileSaved(rel: string): void {
    this.rt.agent.addNote(`[Mendit] The user edited ${rel} in the code pane. Re-read it before relying on what you know about it.`);
  }

  setMode(mode: PermissionMode): void {
    const prev = this.rt.permissions.getMode();
    if (prev === mode) {
      this.line(this.t.dim(`Already in ${mode} mode.`));
      return;
    }
    this.rt.permissions.setMode(mode);
    if (mode === "plan") this.rt.agent.addNote(PLAN_MODE_ON);
    else if (prev === "plan") this.rt.agent.addNote(PLAN_MODE_OFF);
    this.rt.session.event("mode", { from: prev, to: mode });
    this.tell(`${this.t.accent(this.t.sym.arrow)} ${this.t.bold(mode)} mode: ${MODE_HELP[mode]}`);
  }

  async showDiff(args: string): Promise<void> {
    if (hasGit() && (await git(["rev-parse", "--git-dir"], this.rt.root)).code === 0) {
      const { diff, untracked } = await workingTreeDiff(this.rt.root);
      if (!diff.trim() && !untracked.length) {
        this.line(this.t.dim("No uncommitted changes."));
        return;
      }
      const filtered = args ? diff.split(/(?=^diff --git )/m).filter((b) => b.includes(args)).join("") : diff;
      for (const l of renderDiff(this.t, filtered, 400, "")) this.line(l);
      if (untracked.length) this.line(this.t.dim(`Untracked: ${untracked.slice(0, 20).join(", ")}${untracked.length > 20 ? " …" : ""}`));
      return;
    }
    // No git: prefer the project snapshots (they include shell-command changes).
    const snapDiff = await this.rt.services.checkpoints.sessionDiff();
    if (snapDiff !== undefined) {
      if (!snapDiff.trim()) this.line(this.t.dim("No changes made by Mendit in this session."));
      else for (const l of renderDiff(this.t, snapDiff, 400, "")) this.line(l);
      return;
    }
    // Fallback without git: diff session changes from file checkpoints.
    const cps = this.rt.services.checkpoints.list().filter((c) => !c.restored);
    const firstSnap = new Map<string, { rel: string; before: string }>();
    for (const cp of cps) {
      for (const f of cp.files) {
        if (firstSnap.has(f.abs)) continue;
        let before = "";
        if (f.existed && f.blob) before = readFileSync(join(this.rt.session.artifactsDir, "checkpoints", `cp-${cp.id}`, f.blob), "utf8");
        firstSnap.set(f.abs, { rel: f.rel, before });
      }
    }
    if (!firstSnap.size) {
      this.line(this.t.dim("No changes made by Mendit in this session."));
      return;
    }
    for (const [abs, { rel, before }] of firstSnap) {
      let after = "";
      try {
        after = readFileSync(abs, "utf8");
      } catch {
        /* deleted */
      }
      if (before === after) continue;
      this.line(this.t.bold(rel));
      for (const l of renderDiff(this.t, unifiedDiff(rel, before, after).diff, 200, "  ")) this.line(l);
    }
  }

  async undo(force = false): Promise<void> {
    const r = await this.rt.services.checkpoints.undoLast(force);
    if (!r) {
      this.line(this.t.dim("Nothing to undo."));
      return;
    }
    if (r.conflicts.length) {
      this.line(this.t.yellow(`${this.t.sym.warn} These files changed after Mendit edited them: ${r.conflicts.join(", ")}`));
      const a = await this.io.ask(`  Undo anyway and discard those later changes? ${this.t.dim("[y/N]")} `);
      if (a && /^y/i.test(a.trim())) return this.undo(true);
      return;
    }
    const parts = [r.restored.length ? `restored ${r.restored.join(", ")}` : "", r.deleted.length ? `removed ${r.deleted.join(", ")}` : ""].filter(Boolean);
    this.line(this.t.green(`${this.t.sym.ok} Undid "${r.checkpoint?.label}": ${parts.join("; ") || "nothing left to change"}`));
    this.notRestored(r);
    // Restored files have new mtimes, so the read-before-edit check already forces a re-read.
    this.rt.agent.addNote(`[Mendit] The user undid your last changes (${[...r.restored, ...r.deleted].join(", ")}). Those files are back to their previous state; re-read before editing.`);
  }

  /** Say what an undo left as it is, and why. */
  notRestored(r: RestoreResult): void {
    for (const k of (r.kept ?? []).slice(0, 10)) this.line(this.t.dim(`  left alone: ${k.path} (${k.reason})`));
    if (r.kept && r.kept.length > 10) this.line(this.t.dim(`  … and ${r.kept.length - 10} more`));
    if (r.note) this.line(this.t.yellow(`${this.t.sym.warn} ${r.note}`));
  }

  async verify(names: CheckName[]): Promise<CheckResult[]> {
    const verify = this.rt.project.verify;
    const selected = (names.length ? names : CHECK_ORDER).filter((n) => verify[n]);
    if (!selected.length) {
      this.line(this.t.yellow(`${this.t.sym.warn} No verification commands found. Set them in config, e.g.: /config set verify.test "npm test"`));
      return [];
    }
    const controller = new AbortController();
    this.ui.beginTurn(() => controller.abort());
    let running = "";
    const results = await runChecks(
      { root: this.rt.root, shell: this.rt.shell, config: this.rt.config, artifactsDir: this.rt.session.artifactsDir, secretValues: this.rt.services.secretValues, sandbox: this.rt.sandbox },
      verify,
      selected,
      {
        signal: controller.signal,
        onStart: (n, c) => {
          this.line(`${this.t.accent(this.t.sym.tool)} ${this.t.bold(n)} ${this.t.dim(c)}`);
          this.ui.onCheck((running = n), { command: c });
        },
        onOutput: (output) => this.ui.onCheck(running, { output }),
        onEnd: (r) => {
          this.ui.onCheck(r.name, r);
          this.line(`  ${this.t.sym.branch} ${r.ok ? this.t.green(`${this.t.sym.ok} passed`) : this.t.red(`${this.t.sym.fail} ${r.timedOut ? "timed out" : `failed (exit ${r.exitCode})`}`)} ${this.t.dim(`· ${formatDuration(r.durationMs)}`)}`);
          if (!r.ok) for (const e of r.errors.slice(0, 8)) this.line(this.t.dim(`    ${oneLine(e, 150)}`));
        },
      },
    );
    this.ui.endTurn();
    this.rt.session.event("verify", { results: results.map((r) => ({ name: r.name, ok: r.ok, exit: r.exitCode })) });
    const failed = results.filter((r) => !r.ok);
    if (failed.length) {
      const a = await this.io.ask(`${this.t.yellow(this.t.sym.warn)} ${plural(failed.length, "check")} failed. Ask Mendit to fix? ${this.t.dim("[Y/n]")} `);
      if (a !== null && !/^n/i.test(a.trim())) await this.runPrompt(failureReport(results));
    } else if (results.length) this.line(this.t.green(`${this.t.sym.ok} All ${plural(results.length, "check")} passed.`));
    return results;
  }

  async review(args: string, focus: "general" | "security"): Promise<void> {
    const controller = new AbortController();
    this.ui.beginTurn(() => controller.abort());
    this.line(this.t.dim(`Reviewing${args ? ` changes since ${args}` : ""}${focus === "security" ? " (security focus)" : ""}…`));
    let result: ReviewResult;
    try {
      result = await runReview(this.rt, { base: args || undefined, focus, signal: controller.signal, ui: this.ui });
    } finally {
      this.ui.endTurn();
    }
    printReview(this.t, this.line, result);
    const actionable = result.findings.filter((f) => ["critical", "high", "medium"].includes(f.severity));
    if (actionable.length) {
      const a = await this.io.ask(`Ask Mendit to fix the ${plural(actionable.length, "critical/high/medium finding")}? ${this.t.dim("[y/N]")} `);
      if (a && /^y/i.test(a.trim())) {
        await this.runPrompt(
          `Fix these review findings. Verify each one first; skip any that turn out to be false positives and say why.\n\n${actionable
            .map((f, i) => `${i + 1}. [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} — ${f.title}\n   Evidence: ${f.evidence}\n   Suggested fix: ${f.recommendation}`)
            .join("\n")}`,
        );
      }
    }
  }

  printStatus(): void {
    const rt = this.rt;
    const u = rt.agent.usage;
    const ctx = rt.agent.currentContextTokens();
    const window = rt.agent.modelInfo.contextWindow ?? 0;
    const rows: Array<[string, string]> = [
      ["Session", `${rt.session.id}${rt.resumed ? " (resumed)" : ""}`],
      ["Model", `${rt.agent.provider.model} via ${rt.selection.preset?.label ?? rt.selection.name}${rt.route.onFallback ? " (fallback)" : ""}`],
      ["Fallback", rt.config.fallback.enabled ? rt.config.fallback.models.join(", ") || "none · /fallback add <provider:model>" : "switched off"],
      ["Mode", rt.permissions.getMode()],
      ["Project", rt.root],
      ["Context", window ? `~${formatTokens(ctx)} / ${formatTokens(window)} tokens (${Math.round((ctx / window) * 100)}%)` : `~${formatTokens(ctx)} tokens`],
      ["Usage", `${formatTokens(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens)} in · ${formatTokens(u.outputTokens)} out · ${u.modelCalls} model calls · ${u.toolCalls} tool calls`],
      ["Cost", u.costComplete ? `~$${u.costUsd.toFixed(4)}` : "unknown for this model (tokens shown above)"],
      ["Shell", rt.sandbox ? rt.sandbox.describe : rt.shell.describe],
      ["Instructions", rt.instructions.map((i) => i.path).join(", ") || "none"],
      ["Verification", Object.entries(rt.project.verify).map(([k, v]) => `${k}: ${v}`).join(" · ") || "none detected"],
      ["MCP", rt.mcp.statuses().map((s) => `${s.name} (${s.status})`).join(", ") || "none"],
      ["Skills", rt.skills.map((s) => s.name).join(", ") || "none"],
    ];
    for (const [k, v] of rows) this.line(`${this.t.dim(k.padEnd(13))} ${v}`);
  }
}

function snapshotUsage(u: SessionUsage) {
  return { tokens: u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens, cost: u.costUsd };
}

export const MODE_HELP: Record<PermissionMode, string> = {
  plan: "read-only — Mendit investigates and proposes a plan without changing anything.",
  safe: "asks before every edit and every non-read-only command.",
  balanced: "edits and routine commands run automatically; deletes, installs, network, and anything unusual ask first.",
  autonomous: "runs without asking except for dangerous actions (push, publish, sudo, outside-workspace writes). Use in a git repo.",
};

export function printReview(t: Theme, line: (s?: string) => void, r: ReviewResult): void {
  if (r.empty) {
    line(t.dim("Nothing to review: no uncommitted changes and no commits."));
    return;
  }
  const counts = ["critical", "high", "medium", "low", "info"]
    .map((s) => [s, r.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${s}`);
  line();
  line(`${t.accentBold("Mendit Review")} ${t.dim(`— ${r.scope}`)}`);
  if (r.incomplete) line(t.yellow(`Status: incomplete, because ${r.incomplete}${r.findings.length ? ` (so far: ${counts.join(", ")})` : ""}`));
  else line(r.findings.length ? `Status: ${t.yellow("findings")} (${counts.join(", ")})` : `Status: ${t.green("no issues found")}`);
  if (r.summary) line(t.dim(truncateEnd(r.summary, 1200)));
  r.findings.forEach((f, i) => {
    const color = f.severity === "critical" || f.severity === "high" ? t.red : f.severity === "medium" ? t.yellow : t.dim;
    line();
    line(`${t.bold(`${i + 1}.`)} ${color(f.severity.toUpperCase())}  ${t.bold(f.file)}${f.line ? `:${f.line}` : ""}  ${f.title}`);
    if (f.evidence) line(`   ${t.dim("evidence:")} ${truncateEnd(f.evidence.replace(/\s+/g, " "), 300)}`);
    if (f.recommendation) line(`   ${t.dim("fix:")} ${truncateEnd(f.recommendation, 300)}`);
    line(`   ${t.dim(`confidence: ${f.confidence}${f.source === "scanner" ? " · deterministic scanner" : " · model finding (verify before acting)"}`)}`);
  });
}

/** Suggestions for a word. One that ends with a space or colon needs more after it, so Enter doesn't send it yet. */
function words(typed: string, options: Partial<Record<string, string>>): Suggestion[] {
  return Object.entries(options)
    .filter(([w]) => w.startsWith(typed.toLowerCase()))
    .map(([w, hint]) => ({ value: w, label: w.trim(), hint, send: !/[ :]$/.test(w) }));
}

function codePane(r: Repl): CodePane {
  if (!r.io.code) throw new Error("the code pane is part of the full-screen interface, which needs a terminal window of at least 60 by 16 characters and no --classic");
  return r.io.code;
}

const COMMANDS: Command[] = [
  {
    name: "help",
    aliases: ["?"],
    description: "Show commands and tips",
    async run(_a, r) {
      const t = r.t;
      r.ui.line(t.bold("Commands"));
      const width = Math.min(34, Math.max(...COMMANDS.map((c) => c.name.length + 1 + (c.args ? c.args.length + 1 : 0))) + 2);
      for (const c of COMMANDS) {
        const plain = `/${c.name}${c.args ? ` ${c.args}` : ""}`;
        const styled = `${t.accent(`/${c.name}`)}${c.args ? t.dim(` ${c.args}`) : ""}`;
        r.ui.line(plain.length + 2 > width ? `  ${styled}\n  ${" ".repeat(width)}${c.description}` : `  ${styled}${" ".repeat(width - plain.length)}${c.description}`);
      }
      r.ui.line();
      r.ui.line(t.bold("Tips"));
      r.ui.line(`  Just describe what you want: ${t.dim('"fix the failing login test", "add a --json flag to the export command"')}`);
      r.ui.line(`  ${t.accent("@path")} attaches a file · ${t.accent("!cmd")} runs a command yourself · end a line with ${t.accent("\\")} for multi-line input`);
      r.ui.line(`  ${t.accent("Esc")}/${t.accent("Ctrl+C")} interrupts Mendit · ${t.accent("Ctrl+D")} exits · ${t.accent("Tab")} completes commands and @files`);
      if (!r.io.code) return;
      r.ui.line();
      r.ui.line(t.bold("Keys"));
      const keys: Array<[string, string]> = [
        ["Tab", "go to the code pane and back"],
        ["Ctrl+O / Ctrl+T", "show or hide the code pane / resize the terminal panel"],
        ["Ctrl+P", "open a file"],
        ["F2", "change the model: local, cloud, or a new API key"],
        ["Shift+Tab", "change the mode: plan, safe, balanced"],
        ["Ctrl+J", "new line (also Alt+Enter)"],
        ["PgUp / PgDn", "scroll the conversation"],
        ["In the code pane", "e edit · Ctrl+S save · / find · c next change · [ ] files · x close"],
      ];
      for (const [key, what] of keys) r.ui.line(`  ${t.accent(key.padEnd(17))} ${what}`);
    },
  },
  { name: "status", description: "Session, model, context, cost, and project info", async run(_a, r) { r.printStatus(); } },
  {
    name: "mode",
    args: "[plan|safe|balanced|autonomous]",
    description: "Show or change the permission mode",
    complete: (_r, typed, before) => (before.length ? [] : words(typed, MODE_HELP)),
    async run(a, r) {
      if (!a) {
        for (const m of PERMISSION_MODES) r.ui.line(`  ${m === r.rt.permissions.getMode() ? r.t.accent(r.t.sym.doing) : " "} ${r.t.bold(m.padEnd(11))} ${MODE_HELP[m]}`);
        return;
      }
      const m = PERMISSION_MODES.find((x) => x.startsWith(a.toLowerCase()));
      if (!m) throw new Error(`Unknown mode "${a}". Use: ${PERMISSION_MODES.join(", ")}`);
      r.setMode(m);
    },
  },
  {
    name: "plan",
    args: "[task]",
    description: "Switch to read-only plan mode (optionally with a task)",
    async run(a, r) {
      r.setMode("plan");
      if (a) await r.runPrompt(a);
    },
  },
  {
    name: "model",
    args: "[name | provider:name]",
    description: "Change the model: local, cloud, or a new API key",
    async run(a, r) {
      if (!a) return r.changeModel();
      // "provider:model" only when the prefix names a provider; Ollama tags like "qwen3:8b" are model names.
      const colon = a.indexOf(":");
      const prefix = colon > 0 ? a.slice(0, colon) : "";
      const isProvider = !!prefix && (prefix in PRESETS || prefix in r.rt.config.providers);
      const provider = isProvider ? prefix : r.rt.selection.name;
      const model = isProvider ? a.slice(colon + 1) : a;
      await r.useModel({ provider, model: model || (PRESETS[provider]?.defaultModel ?? "") });
    },
  },
  {
    name: "models",
    description: "List models available from the current provider",
    async run(_a, r) {
      const models = await r.rt.agent.provider.listModels();
      for (const m of models.slice(0, 60)) r.ui.line(`  ${m.id === r.rt.agent.provider.model ? r.t.accent(r.t.sym.doing) : " "} ${m.id}${m.contextWindow ? r.t.dim(`  ${Math.round(m.contextWindow / 1000)}k`) : ""}${m.description ? r.t.dim(`  ${oneLine(m.description, 50)}`) : ""}`);
      if (models.length > 60) r.ui.line(r.t.dim(`  … ${models.length - 60} more`));
    },
  },
  {
    name: "keys",
    args: "[add|remove|first|test] [provider]",
    description: "Your API keys: list, add, remove, reorder, test",
    complete(_r, typed, before) {
      if (!before.length) return words(typed, { list: "show the saved keys", "add ": "add a key", "remove ": "forget a key", "first ": "use this key first", test: "check that the keys work" });
      return before.length === 1 && before[0] !== "list" ? words(typed, Object.fromEntries(Object.entries(PRESETS).filter(([id, p]) => !p.local && id !== "mock").map(([id, p]) => [before[0] === "remove" || before[0] === "first" ? `${id} ` : id, p.label]))) : [];
    },
    async run(a, r) {
      await keysCommand(a, r.keyContext());
    },
  },
  {
    name: "fallback",
    args: "[add|remove|move|test|on|off]",
    description: "Models to continue with when yours fails",
    complete(_r, typed, before) {
      if (!before.length) return words(typed, { list: "show the order", "add ": "add a model", "remove ": "remove a model", "move ": "change the order", test: "check that they answer", on: "switch it on", off: "switch it off" });
      return before.length === 1 && before[0] === "add" ? words(typed, Object.fromEntries(Object.entries(PRESETS).filter(([id]) => id !== "mock").map(([id, p]) => [`${id}:`, p.label]))) : [];
    },
    async run(a, r) {
      await fallbackCommand(a, r.keyContext());
    },
  },
  {
    name: "open",
    args: "<path[:line]>",
    description: "Open a file in the code pane",
    complete: (r, typed, before) => (before.length ? [] : fileSuggestions(r.cachedFiles(), typed)).map((s) => ({ ...s, send: true })),
    async run(a, r) {
      if (!a) throw new Error("which file? Usage: /open src/app.ts:20");
      const [, path, line] = a.match(/^(.*?)(?::(\d+))?$/)!;
      const p = resolvePath(path, r.rt.services.ws);
      if (!codePane(r).open(p.rel, line ? Number(line) : undefined)) r.ui.line(r.t.yellow(`${r.t.sym.warn} ${p.rel} can't be shown.`));
    },
  },
  { name: "code", description: "Show or hide the code pane", async run(_a, r) { codePane(r).toggle(); } },
  {
    name: "copy",
    description: "Copy Mendit's last answer",
    async run(_a, r) {
      const text = r.rt.agent.lastAnswer();
      if (!text) return r.ui.line(r.t.dim("Nothing to copy yet."));
      if (r.io.isTTY) process.stdout.write(clipboardCode(text));
      copyWithSystem(text);
      r.ui.line(r.t.dim(`Copied ${plural(text.length, "character")}.`));
    },
  },
  { name: "diff", args: "[path]", description: "Show uncommitted changes (or this session's changes without git)", async run(a, r) { await r.showDiff(a); } },
  { name: "undo", description: "Revert the file changes from Mendit's last turn", async run(_a, r) { await r.undo(); } },
  {
    name: "checkpoints",
    description: "List checkpoints (one per turn that changed files)",
    async run(_a, r) {
      const list = r.rt.services.checkpoints.list();
      if (!list.length) return r.ui.line(r.t.dim("No checkpoints yet."));
      for (const c of list) r.ui.line(`  ${r.t.bold(String(c.id).padStart(3))} ${c.restored ? r.t.dim("(undone) ") : ""}${new Date(c.createdAt).toLocaleTimeString()}  ${oneLine(c.label, 50)}  ${r.t.dim(c.files.map((f) => f.rel).join(", "))}`);
      r.ui.line(r.t.dim("  /restore <id> reverts that checkpoint and everything after it."));
    },
  },
  {
    name: "restore",
    args: "<id>",
    description: "Revert files to before checkpoint <id>",
    async run(a, r) {
      const id = Number(a);
      if (!Number.isInteger(id)) throw new Error("Usage: /restore <checkpoint id> (see /checkpoints)");
      let res = await r.rt.services.checkpoints.restore(id);
      if (res.conflicts.length) {
        const ans = await r.io.ask(`${r.t.yellow(r.t.sym.warn)} Changed since Mendit edited them: ${res.conflicts.join(", ")}. Restore anyway? [y/N] `);
        if (!ans || !/^y/i.test(ans.trim())) return;
        res = await r.rt.services.checkpoints.restore(id, true);
      }
      r.ui.line(r.t.green(`${r.t.sym.ok} Restored ${plural(res.restored.length + res.deleted.length, "file")}.`));
      r.notRestored(res);
      r.rt.agent.addNote(`[Mendit] The user restored files to checkpoint ${id}: ${[...res.restored, ...res.deleted].join(", ")}. Re-read before editing.`);
    },
  },
  {
    name: "verify",
    aliases: ["check"],
    args: "[test|lint|typecheck|build]",
    description: "Run the project's checks; offer to fix failures",
    complete: (r, typed) => words(typed, { ...r.rt.project.verify }),
    async run(a, r) {
      const names = a.split(/[\s,]+/).filter(Boolean) as CheckName[];
      const bad = names.filter((n) => !CHECK_ORDER.includes(n));
      if (bad.length) throw new Error(`Unknown check ${bad.join(", ")}. Use: ${CHECK_ORDER.join(", ")}`);
      await r.verify(names);
    },
  },
  { name: "test", description: "Run the project's tests", async run(_a, r) { await r.verify(["test"]); } },
  { name: "review", args: "[base]", description: "Review uncommitted changes (or changes since <base>)", async run(a, r) { await r.review(a, "general"); } },
  { name: "security", args: "[base]", description: "Security review of changes + secret scan", async run(a, r) { await r.review(a, "security"); } },
  {
    name: "compact",
    description: "Summarize the conversation to free context",
    async run(_a, r) {
      const controller = new AbortController();
      r.ui.beginTurn(() => controller.abort());
      try {
        const ok = await r.rt.agent.compact(controller.signal, "manual");
        if (!ok) r.ui.line(r.t.dim("Nothing to compact yet."));
      } finally {
        r.ui.endTurn();
      }
    },
  },
  { name: "clear", aliases: ["new"], description: "Start a fresh session", async run() { return { kind: "restart", fresh: true }; } },
  {
    name: "sessions",
    description: "List recent sessions in this project",
    async run(_a, r) {
      const list = listSessions(r.rt.root, 20);
      if (!list.length) return r.ui.line(r.t.dim("No sessions yet."));
      for (const s of list) r.ui.line(`  ${r.t.bold(s.id)}  ${r.t.dim(new Date(s.updatedAt).toLocaleString())}  ${oneLine(s.title, 60)}`);
      r.ui.line(r.t.dim("  /resume <id> to continue one."));
    },
  },
  {
    name: "resume",
    args: "[id]",
    description: "Resume a previous session (latest if no id)",
    async run(a, r) {
      const id = a || latestSession(r.rt.root, r.rt.session.id)?.id;
      if (!id) throw new Error("No other session to resume.");
      // Loading it here reports a wrong id while the current session is still open.
      return { kind: "restart", resumeId: loadSession(r.rt.root, id).file.id };
    },
  },
  {
    name: "cost",
    aliases: ["usage"],
    description: "Token usage and estimated cost",
    async run(_a, r) {
      const u = r.rt.agent.usage;
      const price = priceFor(r.rt.agent.provider.model, r.rt.config.pricing, r.rt.agent.modelInfo);
      r.ui.line(`Input ${formatTokens(u.inputTokens)} · cache read ${formatTokens(u.cacheReadTokens)} · cache write ${formatTokens(u.cacheWriteTokens)} · output ${formatTokens(u.outputTokens)}`);
      r.ui.line(`Model calls ${u.modelCalls} · tool calls ${u.toolCalls}`);
      r.ui.line(u.costComplete ? `Estimated cost ~$${u.costUsd.toFixed(4)} ${r.t.dim(price ? `(list prices as of ${PRICES_AS_OF} or config)` : "(provider-reported)")}` : r.t.dim("Cost unknown for this model; add pricing: in config.yaml to estimate it."));
    },
  },
  {
    name: "permissions",
    description: "Show the permission mode, rules, and session approvals",
    async run(_a, r) {
      const p = r.rt.config.permissions;
      r.ui.line(`Mode: ${r.t.bold(r.rt.permissions.getMode())} — ${MODE_HELP[r.rt.permissions.getMode()]}`);
      for (const k of ["shell", "edit", "read", "mcp"] as const) {
        const rules = Object.entries(p[k]);
        if (rules.length) r.ui.line(`${k} rules: ${rules.map(([pat, d]) => `"${pat}" → ${d}`).join(", ")}`);
      }
      const grants = r.rt.permissions.listGrants();
      r.ui.line(`Session approvals: ${grants.length ? grants.join(", ") : "none"}`);
      r.ui.line(r.t.dim("Always blocked: credential files (.env, keys), catastrophic commands. Always asks: push, publish/deploy, sudo, writes outside the project."));
    },
  },
  {
    name: "mcp",
    description: "MCP servers and their tools",
    async run(_a, r) {
      const list = r.rt.mcp.statuses();
      if (!list.length) return r.ui.line(r.t.dim(`No MCP servers configured. Add them under mcp_servers: in ${userConfigPath()}`));
      for (const s of list) r.ui.line(`  ${s.status === "connected" ? r.t.green(r.t.sym.ok) : r.t.red(r.t.sym.fail)} ${r.t.bold(s.name)} ${r.t.dim(s.status === "connected" ? `${s.tools.length} tools: ${s.tools.join(", ")}` : (s.error ?? s.status))}`);
    },
  },
  {
    name: "skills",
    description: "List available skills",
    async run(_a, r) {
      if (!r.rt.skills.length) return r.ui.line(r.t.dim("No skills. Add folders with a SKILL.md under .mendit/skills/ or ~/.mendit/skills/."));
      for (const s of r.rt.skills) r.ui.line(`  ${r.t.bold(s.name)} ${r.t.dim(oneLine(s.description, 90))}`);
    },
  },
  { name: "init", description: "Create/improve MENDIT.md for this repository", async run(_a, r) { await r.runPrompt(INIT_PROMPT); } },
  {
    name: "doctor",
    description: "Check the environment and configuration",
    async run(_a, r) {
      const res = await runDoctor({ cwd: r.rt.services.ws.cwd });
      printDoctor(r.t, r.ui.line.bind(r.ui), res.checks);
    },
  },
  {
    name: "config",
    args: "[set <key> <value>]",
    description: "Show config sources, or set a user config value",
    async run(a, r) {
      const [sub, key, ...val] = a.split(/\s+/);
      if (sub === "set" && key) {
        const raw = val.join(" ").replace(/^["']|["']$/g, "");
        await updateUserConfig(dottedToObject(key, parseConfigValue(raw)));
        r.ui.line(r.t.green(`${r.t.sym.ok} Saved ${key} in ${userConfigPath()} (takes effect next session; /clear to restart now).`));
        return;
      }
      r.ui.line(`Sources: ${r.rt.loaded.sources.join(" + ")}`);
      r.ui.line(`User config: ${userConfigPath()}`);
      r.ui.line(`Provider: ${r.rt.selection.name} · model ${r.rt.agent.provider.model} · mode ${r.rt.permissions.getMode()} · max_steps ${r.rt.config.agent.max_steps}`);
      if (r.rt.loaded.ignoredProjectSettings.length) r.ui.line(r.t.yellow(`Ignored (project untrusted): ${r.rt.loaded.ignoredProjectSettings.join(", ")} — /trust to enable.`));
    },
  },
  {
    name: "trust",
    description: "Trust this project's .mendit/config.yaml (hooks, MCP, allow rules)",
    async run(_a, r) {
      await trustProject(r.rt.root);
      r.ui.line(r.t.green(`${r.t.sym.ok} Trusted ${r.rt.root}. Restarting session to apply project settings…`));
      return { kind: "restart", fresh: true };
    },
  },
  {
    name: "setup",
    aliases: ["connect", "login"],
    description: "Connect a model provider (API key, local model)",
    async run(_a, r) {
      await r.changeModel("connect");
    },
  },
  {
    name: "verbose",
    description: "Toggle showing model reasoning and command output",
    async run(_a, r) {
      r.ui.verbose = !r.ui.verbose;
      r.ui.line(`Verbose output ${r.ui.verbose ? "on" : "off"}.`);
    },
  },
  { name: "exit", aliases: ["quit", "q"], description: "Exit Mendit", async run() { return { kind: "exit" }; } },
];
