#!/usr/bin/env node
// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, dottedToObject, loadConfig, parseConfigValue, projectConfigNeedsTrust, readUserConfigRaw, updateUserConfig } from "../config/load.js";
import { projectConfigPath, userConfigPath } from "../config/paths.js";
import { ConfigSchema, PERMISSION_MODES, type PermissionMode } from "../config/schema.js";
import { isProjectTrusted, trustProject, untrustProject } from "../config/trust.js";
import { createRuntime, MENDIT_AUTHOR, MENDIT_VERSION, MENDIT_YEAR, projectRootFor, type Runtime } from "../core/runtime.js";
import { runDoctor } from "../doctor/doctor.js";
import { installServer } from "../lsp/install.js";
import { LspManager } from "../lsp/manager.js";
import { createProvider, selectProvider, SetupRequiredError } from "../models/gateway.js";
import { ProviderError } from "../models/types.js";
import { runReview } from "../review/review.js";
import { listSessions } from "../storage/sessions.js";
import { oneLine, stripAnsi } from "../util/text.js";
import { currentBranch } from "../workspace/git.js";
import { printDoctor } from "./doctor-view.js";
import { EXIT, HeadlessUI, printErrorResult, runHeadless } from "./headless.js";
import { PromptHistory } from "./history.js";
import { fallbackCommand, isKeyAction, keysCommand, UsageError } from "./keys.js";
import { TerminalUI } from "./render.js";
import { INIT_PROMPT, printReview, Repl } from "./repl.js";
import { providerLabel } from "../models/route.js";
import type { ModelChoice } from "./model-list.js";
import { noTools, runSetup } from "./setup.js";
import { isMintty, TerminalIO, type SessionIO } from "./terminal.js";
import { logo, makeTheme, terminalWidth, type Theme } from "./theme.js";
import { WorkspaceUI } from "./workspace/workspace-ui.js";
import { Workspace } from "./workspace/workspace.js";

const COPYRIGHT = `Copyright (c) ${MENDIT_YEAR} ${MENDIT_AUTHOR}. MIT License.`;
const VERSION = `mendit ${MENDIT_VERSION}\n${COPYRIGHT}\n`;

const HELP = `Mendit ${MENDIT_VERSION} — AI coding agent for your terminal

Usage
  mendit                      Start an interactive session in the current project
  mendit "fix the login bug"  Start a session with a first request
  mendit -p "task"            Run one task non-interactively and print the result
  mendit --ci --verify "task" CI mode: strict, non-interactive, verify with project checks
  cat issue.md | mendit -p    Read the task from stdin

Commands
  setup                       Connect a model provider (API key or local model)
  doctor [--json]             Check environment, configuration, and connectivity
  review [base] [--security]  Review uncommitted changes (or changes since <base>)
  sessions                    List sessions for this project
  resume [id]                 Resume a session (latest if no id)
  init                        Create a MENDIT.md instruction file for this repo
  models                      List models from the configured provider
  keys [add|remove|test …]    Manage API keys; several per provider are used in turn
  fallback [add|remove|…]     Models to continue with when yours fails
  lsp [install <language>]    Show language servers, or install one (typescript, python)
  config [path|set <k> <v>]   Show config sources or set a value (e.g. mode autonomous)
  trust | untrust             Trust this project's .mendit/config.yaml

Options
  -m, --model <id>            Model to use (e.g. claude-opus-5-6, qwen3:8b)
      --provider <name>       anthropic, openai, gemini, openrouter, ollama, lmstudio, …
      --mode <mode>           plan | safe | balanced | autonomous
  -c, --continue              Continue the most recent session
  -r, --resume <id>           Resume a specific session
  -p, --print                 Non-interactive: run once, print the answer, exit
      --ci                    Non-interactive with machine-friendly output
      --json                  Print a JSON result (non-interactive)
      --events                Stream JSONL events (non-interactive)
      --verify                Run project checks after the task; let Mendit fix failures
      --max-steps <n>         Maximum agent steps per request
      --cwd <dir>             Project directory (default: current directory)
      --add-dir <dir>         Allow access to an extra directory (repeatable)
      --no-mcp                Don't start MCP servers
      --allow-secrets         Allow prompts that contain API keys (non-interactive)
      --verbose               Show model reasoning and full command output
      --debug                 Show internal events (policy decisions, latency)
      --classic               Plain lines instead of the full-screen interface
      --no-color              Disable colors
  -v, --version               Print version
  -h, --help                  Show this help

Exit codes: 0 ok · 1 task failed · 2 config error · 3 permission denied · 4 verification failed
            5 runtime error · 6 provider error · 7 aborted · 8 blocked for security

${COPYRIGHT}`;

const SUBCOMMANDS = new Set(["setup", "keys", "fallback", "doctor", "review", "sessions", "resume", "init", "models", "config", "lsp", "trust", "untrust", "help", "version"]);

/** "mendit review main" is a subcommand; "mendit review the auth module" is a task for the agent. */
function isSubcommand(first: string | undefined, rest: string[]): first is string {
  if (!first || !SUBCOMMANDS.has(first)) return false;
  if (first === "config") return true;
  if (first === "keys" || first === "fallback") return isKeyAction(rest[0]);
  if (first === "lsp") return rest.length === 0 || (rest[0] === "install" && rest.length === 2);
  if (first === "review" || first === "resume") return rest.length <= 1;
  return rest.length === 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      print: { type: "boolean", short: "p" },
      ci: { type: "boolean" },
      json: { type: "boolean" },
      events: { type: "boolean" },
      verify: { type: "boolean" },
      model: { type: "string", short: "m" },
      provider: { type: "string" },
      mode: { type: "string" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      cwd: { type: "string" },
      "add-dir": { type: "string", multiple: true },
      "max-steps": { type: "string" },
      "no-mcp": { type: "boolean" },
      "allow-secrets": { type: "boolean" },
      security: { type: "boolean" },
      verbose: { type: "boolean" },
      debug: { type: "boolean" },
      classic: { type: "boolean" },
      "no-color": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type Parsed = ReturnType<typeof parse>;

function cliOverrides(v: Parsed["values"]) {
  let mode: PermissionMode | undefined;
  if (v.mode) {
    mode = PERMISSION_MODES.find((m) => m === v.mode);
    if (!mode) throw new ConfigError(`--mode must be one of: ${PERMISSION_MODES.join(", ")}`);
  }
  const maxSteps = v["max-steps"] ? Number(v["max-steps"]) : undefined;
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) throw new ConfigError("--max-steps must be a positive integer");
  return { provider: v.provider, model: v.model, mode, maxSteps };
}

function shortPath(path: string): string {
  // Git writes paths with forward slashes on Windows, too.
  const full = resolve(path);
  return full.startsWith(homedir() + sep) ? `~${full.slice(homedir().length)}` : full;
}

/** Settings a project isn't trusted with are always mentioned. */
function warnings(t: Theme, line: (s?: string) => void, rt: Runtime): void {
  if (rt.loaded.ignoredProjectSettings.length) line(t.yellow(`${t.sym.warn} Project config is untrusted; ignored: ${rt.loaded.ignoredProjectSettings.join(", ")} (/trust to enable)`));
  if (rt.agent.modelInfo.supportsTools === false) line(t.yellow(`${t.sym.warn} ${noTools(rt.agent.provider.model)}`));
}

function banner(t: Theme, line: (s?: string) => void, rt: Runtime, branch: string | undefined, full: boolean, width: number): void {
  const where = shortPath(rt.root);
  const model = `${rt.agent.provider.model} ${t.dim(`via ${rt.selection.preset?.label.split(" (")[0] ?? rt.selection.name}`)}`;
  line();
  const about = [`${t.bold(`v${MENDIT_VERSION}`)} ${t.dim(`· terminal coding agent by ${MENDIT_AUTHOR}`)}`, `${model} ${t.dim("·")} ${modeTag(t, rt.permissions.getMode())}`];
  const art = logo(t);
  const beside = art.map((l, i) => `${l}  ${about[i]}`);
  // Next to the logo where there is room for it, otherwise below.
  if (art.length === about.length && beside.every((l) => stripAnsi(l).length <= width)) beside.forEach((l) => line(l));
  else [...art, ...about].forEach((l) => line(l));
  line(t.dim(`${where}${branch ? ` · git ${branch}` : " · no git (changes are checkpointed; /undo works)"}${rt.resumed ? ` · resumed ${rt.session.id}` : ""}`));
  if (rt.instructions.length) line(t.dim(`instructions: ${rt.instructions.map((i) => i.path).join(", ")}`));
  line(t.dim(`/help for commands · @file to attach · ${full ? "!command to run one yourself" : "Esc/Ctrl+C interrupts"} · Ctrl+D exits`));
  line();
}

function modeTag(t: Theme, m: PermissionMode): string {
  return m === "autonomous" ? t.yellow(`${m} mode`) : m === "plan" ? t.cyan(`${m} mode`) : t.dim(`${m} mode`);
}

function projectDir(given: string | undefined): string {
  const dir = resolve(given ?? process.cwd());
  if (given !== undefined && !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ConfigError(`--cwd: there is no folder ${dir}`);
  return dir;
}

function uiSettings() {
  try {
    return ConfigSchema.parse(readUserConfigRaw()).ui;
  } catch {
    // A broken config is reported by the command that needs it.
    return ConfigSchema.parse({}).ui;
  }
}

/** Whether to use the whole screen: the flag first, then the config, then what the terminal can do. */
function fullScreen(v: Parsed["values"]): boolean {
  const { stdin, stdout } = process;
  const { screen } = uiSettings();
  if (!stdin.isTTY || !stdout.isTTY || v.classic || screen === "classic") return false;
  return screen === "full" || (process.env.TERM !== "dumb" && stdout.columns >= 60 && stdout.rows >= 16);
}

/** Colours and symbols: the flag first, then your config, then what the terminal can do. */
function themeFor(v: Parsed["values"], color: "auto" | "always"): Theme {
  const ui = uiSettings();
  return makeTheme(process.stdout, { color: v["no-color"] || v.json ? "never" : ui.color === "auto" ? color : ui.color, unicode: ui.unicode });
}

async function interactive(v: Parsed["values"], initialPrompt: string | undefined, resumeId?: string): Promise<number> {
  const t = themeFor(v, isMintty() ? "always" : "auto");
  const cwd = projectDir(v.cwd);
  const root = projectRootFor(cwd);
  if (!fullScreen(v)) {
    const io = new TerminalIO();
    return session(v, { t, io, ui: new TerminalUI(t, io), cwd, root }, initialPrompt, resumeId);
  }
  const { stdin, stdout } = process;
  const workspace = new Workspace(t, root, new PromptHistory(), { stdin, stdout, mouse: uiSettings().mouse });
  if (!initialPrompt && !resumeId && !v.resume && !v.continue) workspace.showHome({ version: MENDIT_VERSION, author: MENDIT_AUTHOR, year: MENDIT_YEAR, place: shortPath(root) });
  workspace.start();
  try {
    return await session(v, { t, io: workspace, ui: new WorkspaceUI(t, workspace), workspace, cwd, root }, initialPrompt, resumeId);
  } finally {
    workspace.stop();
  }
}

interface FrontEnd {
  t: Theme;
  io: SessionIO;
  ui: TerminalUI;
  workspace?: Workspace;
  cwd: string;
  root: string;
}

async function session(v: Parsed["values"], front: FrontEnd, initialPrompt: string | undefined, resumeId: string | undefined): Promise<number> {
  const { t, io, ui, workspace, cwd, root } = front;
  ui.verbose = !!v.verbose;
  const line = (s = "") => ui.line(s);

  if (root === resolve(homedir()) || /^([A-Za-z]:\\?|\/)$/.test(root)) {
    line(t.yellow(`${t.sym.warn} You're running Mendit in ${root === resolve(homedir()) ? "your home directory" : "a drive root"}. It will be able to read and edit everything under it.`));
    const a = await io.ask(`  Continue anyway? ${t.dim("[y/N]")} `);
    if (!a || !/^y/i.test(a.trim())) {
      line(t.dim("Tip: cd into a project folder and run mendit there."));
      return EXIT.OK;
    }
  }

  if (projectConfigNeedsTrust(root) && !isProjectTrusted(root)) {
    line(t.yellow(`${t.sym.warn} This project has ${projectConfigPath(root)} with hooks, MCP servers, allow rules, or model settings.`));
    line(t.dim("  Until you trust it, those settings are ignored (restrictions still apply). Only trust repositories you know."));
    const a = await io.ask(`  Trust this project? ${t.dim("[y/N]")} `);
    if (a && /^y/i.test(a.trim())) await trustProject(root);
  }

  let pending: { resumeId?: string; continueLatest?: boolean; prompt?: string } = { resumeId: resumeId ?? v.resume, continueLatest: v.continue, prompt: initialPrompt };
  let setupTried = false;
  /** Setup's messages needn't stay on the start screen when it worked out. */
  const setup = (reason?: string) => {
    const run = () => runSetup({ io, t, line }, { reason });
    return workspace ? workspace.aside(run) : run();
  };
  let chosen: ModelChoice | undefined;
  for (;;) {
    let rt: Runtime;
    try {
      rt = await createRuntime({
        cwd,
        addDirs: v["add-dir"],
        cli: { ...cliOverrides(v), ...chosen },
        interactive: true,
        ui,
        resumeId: pending.resumeId,
        continueLatest: pending.continueLatest,
        noMcp: v["no-mcp"],
      });
    } catch (err) {
      if (err instanceof SetupRequiredError && !setupTried && io.isTTY) {
        setupTried = true;
        chosen = await setup(err.message);
        if (chosen) continue;
        return EXIT.CONFIG;
      }
      if (err instanceof ProviderError && (err.kind === "network" || err.kind === "not_found" || err.kind === "auth") && !setupTried && io.isTTY) {
        line(t.red(`${t.sym.fail} ${err.message}`));
        const a = await io.ask(`  Run setup to fix the connection? ${t.dim("[Y/n]")} `);
        setupTried = true;
        const fixed = a !== null && !/^n/i.test(a.trim()) ? await setup() : undefined;
        if (fixed) {
          chosen = fixed;
          continue;
        }
        return EXIT.PROVIDER;
      }
      throw err;
    }
    ui.showThinking = rt.config.model_options.show_thinking;
    if (v.debug) {
      rt.session.onAppend = (e) => {
        if (e.type !== "event" && e.type !== "usage") return;
        const text = t.dim(`[debug] ${JSON.stringify(e).slice(0, 400)}\n`);
        if (workspace) ui.write(text);
        else process.stderr.write(text);
      };
    }
    const branch = await currentBranch(rt.root);
    if (!workspace?.atHome) banner(t, line, rt, branch, !!workspace, workspace?.width() ?? terminalWidth());
    warnings(t, line, rt);
    const repl = new Repl(rt, ui, io, t);
    if (ui instanceof WorkspaceUI) ui.roots = rt.services.ws;
    workspace?.connect({
      title: `${basename(rt.root)}${branch ? ` · ${branch}` : ""}`,
      place: [shortPath(rt.root), branch ? `git ${branch}` : "no git", ...rt.instructions.map((i) => basename(i.path))].join(" · "),
      status: () => repl.statusParts(),
      provider: () => (rt.selection.preset?.local ? `${providerLabel(rt.selection.name)}, on this computer` : providerLabel(rt.selection.name)),
      cycleMode: () => repl.cycleMode(),
      changeModel: () => void repl.changeModel(),
      opensMenu: (text) => repl.opensMenu(text),
      saved: (rel) => repl.fileSaved(rel),
    });
    let outcome;
    try {
      outcome = await repl.loop(pending.prompt);
    } finally {
      await rt.dispose();
    }
    if (outcome.kind === "exit") {
      line(t.dim(`Session saved. Continue later with: mendit --resume ${rt.session.id}  (or mendit -c)`));
      return EXIT.OK;
    }
    pending = { resumeId: outcome.resumeId };
    // A model chosen from the menu also counts for a new session, whatever the command line said.
    chosen = outcome.fresh ? (repl.chosen ?? chosen) : undefined;
    if (outcome.fresh && workspace) {
      workspace.clear();
      workspace.showHome({ version: MENDIT_VERSION, author: MENDIT_AUTHOR, year: MENDIT_YEAR, place: shortPath(rt.root) });
    } else if (outcome.fresh) line(t.dim("Starting a new session…"));
  }
}

async function main(argv: string[]): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parse(argv);
  } catch (err) {
    throw new ConfigError(`${(err as Error).message}\nRun mendit --help for usage.`);
  }
  const v = parsed.values;
  if (v.version) {
    process.stdout.write(VERSION);
    return EXIT.OK;
  }
  if (v.help) {
    process.stdout.write(HELP + "\n");
    return EXIT.OK;
  }

  const [first, ...restArgs] = parsed.positionals;
  const sub = isSubcommand(first, restArgs) ? first : undefined;
  const cwd = projectDir(v.cwd);
  const t = themeFor(v, "auto");
  const line = (s = "") => process.stdout.write(s + "\n");

  switch (sub) {
    case "help":
      process.stdout.write(HELP + "\n");
      return EXIT.OK;
    case "version":
      process.stdout.write(VERSION);
      return EXIT.OK;
    case "setup": {
      const ok = await runSetup({ io: new TerminalIO(), t, line });
      return ok ? EXIT.OK : EXIT.CONFIG;
    }
    case "doctor": {
      const res = await runDoctor({ cwd, cli: cliOverrides(v) });
      if (v.json) line(JSON.stringify(res, null, 2));
      else printDoctor(t, line, res.checks);
      return res.checks.some((c) => c.status === "fail") ? EXIT.CONFIG : EXIT.OK;
    }
    case "sessions": {
      const list = listSessions(projectRootFor(cwd), 50);
      if (v.json) line(JSON.stringify(list, null, 2));
      else if (!list.length) line("No sessions for this project yet.");
      else for (const s of list) line(`${t.bold(s.id)}  ${t.dim(new Date(s.updatedAt).toLocaleString())}  ${oneLine(s.title, 70)}`);
      return EXIT.OK;
    }
    case "resume":
      return interactive({ ...v, continue: !restArgs[0] }, undefined, restArgs[0]);
    case "init":
      return interactive(v, INIT_PROMPT);
    case "trust":
      await trustProject(projectRootFor(cwd));
      line(`Trusted ${projectRootFor(cwd)}.`);
      return EXIT.OK;
    case "untrust":
      await untrustProject(projectRootFor(cwd));
      line(`Removed trust for ${projectRootFor(cwd)}.`);
      return EXIT.OK;
    case "models": {
      const loaded = loadConfig({ projectRoot: projectRootFor(cwd), cli: cliOverrides(v) });
      // Listing doesn't need a chosen model; fall back to a placeholder.
      let sel;
      try {
        sel = selectProvider(loaded.config, { provider: v.provider, model: v.model });
      } catch (err) {
        if (!(err instanceof SetupRequiredError) || !/No model selected/.test(err.message)) throw err;
        sel = selectProvider(loaded.config, { provider: v.provider, model: "(none)" });
      }
      const models = await createProvider(sel, loaded.config).listModels();
      if (v.json) line(JSON.stringify(models, null, 2));
      else for (const m of models) line(`${m.id === sel.model ? t.accent("*") : " "} ${m.id}${m.contextWindow ? t.dim(`  ${Math.round(m.contextWindow / 1000)}k`) : ""}`);
      return EXIT.OK;
    }
    case "keys":
    case "fallback": {
      const { config } = loadConfig({ projectRoot: projectRootFor(cwd), cli: cliOverrides(v) });
      const io = new TerminalIO();
      try {
        const ok = await (sub === "keys" ? keysCommand : fallbackCommand)(restArgs.join(" "), { io, t, line, config, prefix: "mendit ", changed: () => undefined });
        return ok ? EXIT.OK : EXIT.TASK_FAILED;
      } catch (err) {
        if (err instanceof UsageError) throw new ConfigError(err.message);
        throw err;
      } finally {
        io.close();
      }
    }
    case "lsp": {
      if (restArgs[0] === "install") return (await installServer(restArgs[1], line)) ? EXIT.OK : EXIT.TASK_FAILED;
      const root = projectRootFor(cwd);
      const loaded = loadConfig({ projectRoot: root, cli: cliOverrides(v) });
      const mgr = new LspManager(root, loaded.config.lsp);
      if (!loaded.config.lsp.enabled) line(t.yellow("Language servers are disabled (lsp.enabled: false)."));
      for (const s of mgr.status()) {
        const mark = s.state === "available" ? t.green(t.sym.ok) : t.dim("-");
        line(`${mark} ${t.bold(s.label.padEnd(22))} ${s.state === "available" ? t.dim(s.detail) : `not installed · ${s.detail}`}`);
      }
      return EXIT.OK;
    }
    case "config": {
      const [action, key, ...val] = restArgs;
      if (action === "path") {
        line(userConfigPath());
        return EXIT.OK;
      }
      if (action === "set" && key && val.length) {
        await updateUserConfig(dottedToObject(key, parseConfigValue(val.join(" "))));
        line(`Saved ${key} in ${userConfigPath()}`);
        return EXIT.OK;
      }
      const loaded = loadConfig({ projectRoot: projectRootFor(cwd), cli: cliOverrides(v) });
      if (action === "get" && key) {
        const value = key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), loaded.config);
        line(typeof value === "object" ? JSON.stringify(value, null, 2) : String(value));
        return EXIT.OK;
      }
      line(`Sources: ${loaded.sources.join(" + ")}`);
      line(JSON.stringify(loaded.config, null, 2));
      return EXIT.OK;
    }
    case "review": {
      const rt = await createRuntime({ cwd, cli: cliOverrides(v), interactive: false, ui: new HeadlessUI({ json: !!v.json, events: false, quiet: true }), noMcp: v["no-mcp"] });
      try {
        const res = await runReview(rt, { base: restArgs[0], focus: v.security ? "security" : "general", signal: new AbortController().signal, ui: new HeadlessUI({ json: true, events: false }) });
        if (v.json) line(JSON.stringify(res, null, 2));
        else printReview(t, line, res);
        return res.incomplete || res.findings.some((f) => f.severity === "critical" || f.severity === "high") ? EXIT.TASK_FAILED : EXIT.OK;
      } finally {
        await rt.dispose();
      }
    }
  }

  // Task / interactive mode
  let prompt = parsed.positionals.join(" ").trim();
  // Git Bash (mintty) and scripted sessions have no TTY but still want the interactive REPL.
  const lineModeInteractive = process.env.MENDIT_INTERACTIVE === "1" || isMintty();
  const headless = v.print || v.ci || v.json || v.events || (!lineModeInteractive && (!process.stdout.isTTY || (!process.stdin.isTTY && !prompt)));
  if (!process.stdin.isTTY && !lineModeInteractive && (headless || !prompt)) {
    const piped = (await readStdin()).trim();
    if (piped) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
  }
  if (headless) {
    if (!prompt) throw new ConfigError('No task given. Usage: mendit -p "your task"  (or pipe it on stdin)');
    return runHeadless({
      cwd,
      addDirs: v["add-dir"],
      cli: cliOverrides(v),
      prompt,
      json: !!(v.json || (v.ci && !v.events)),
      events: !!v.events,
      verify: !!v.verify,
      allowSecrets: !!v["allow-secrets"],
      resumeId: v.resume,
      continueLatest: v.continue,
      noMcp: v["no-mcp"],
    });
  }
  return interactive(v, prompt || undefined);
}

function handleFatal(v: { debug?: boolean; json?: boolean; events?: boolean }) {
  return (err: unknown): number => {
    const fail = (code: number, prefix = "", hint = ""): number => {
      const message = (err as Error)?.message ?? String(err);
      process.stderr.write(`${prefix}${message}\n${hint}`);
      printErrorResult(v, code, message);
      return code;
    };
    if (err instanceof ConfigError) return fail(EXIT.CONFIG);
    if (err instanceof SetupRequiredError) return fail(EXIT.CONFIG, "", "Run: mendit setup\n");
    if (err instanceof ProviderError) return fail(EXIT.PROVIDER, "Model provider error: ");
    const code = fail(EXIT.RUNTIME, "Mendit crashed: ");
    if (v.debug && err instanceof Error) process.stderr.write(`${err.stack}\n`);
    else process.stderr.write("Run with --debug for details. Your session log is kept in ~/.mendit/sessions.\n");
    return code;
  };
}

process.on("exit", () => {
  // Always hand the terminal back in a sane state: cursor visible, cooked mode.
  if (process.stdout.isTTY) process.stdout.write("\x1b[?25h");
  if (process.stdin.isTTY && process.stdin.isRaw) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* stdin already closed */
    }
  }
});

// `mendit -p "…" | head` closes the pipe early. The task still has to be finished; only its output has no reader.
for (const out of [process.stdout, process.stderr]) {
  out.on("error", (err: NodeJS.ErrnoException) => {
    if (!["EPIPE", "EOF", "ERR_STREAM_DESTROYED"].includes(err.code ?? "")) throw err;
  });
}

const argv = process.argv.slice(2);
main(argv)
  // The flags are read directly, because parsing them may be what failed.
  .catch(handleFatal({ debug: argv.includes("--debug"), json: argv.includes("--json") || argv.includes("--ci"), events: argv.includes("--events") }))
  .then((code) => {
    // Give stdout a chance to flush before exiting.
    process.exitCode = code;
    setTimeout(() => process.exit(code), 50).unref();
  });
