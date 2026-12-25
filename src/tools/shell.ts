// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { join } from "node:path";
import { z } from "zod";
import { classifyCheck, couldNotRun, foundNoTests } from "../evidence/checks.js";
import { analyzeCommand } from "../policy/commands.js";
import { resolvePath } from "../policy/paths.js";
import type { ShellKind } from "../policy/shell-lexer.js";
import { redactSecrets, sanitizeEnv } from "../policy/secrets.js";
import { nonInteractiveEnv, runProcess } from "../runtime/process.js";
import { extractErrorLines, formatDuration, oneLine, truncateEnd } from "../util/text.js";
import { defineTool, fail, ok, type ToolContext } from "./types.js";

function commandEnv(ctx: ToolContext): { env: NodeJS.ProcessEnv; removedValues: string[] } {
  const { env, removedValues } = sanitizeEnv(process.env, ctx.services.config.shell.env_passthrough);
  return { env: nonInteractiveEnv(env), removedValues };
}

function cwdFor(i: { cwd?: string }, ctx: ToolContext): string {
  return i.cwd ? resolvePath(i.cwd, ctx.services.ws).abs : ctx.services.ws.cwd;
}

function analyze(i: { command: string }, cwd: string, { services: s }: ToolContext) {
  const name = s.sandbox ? "sh" : s.shell.name;
  const kind: ShellKind = name === "cmd" ? "cmd" : name === "powershell" || name === "pwsh" ? "powershell" : "posix";
  return analyzeCommand(i.command, { ...s.ws, cwd }, s.matcher, kind);
}

/** Passes output on line by line, so that a secret can't slip through in two halves. */
function lineRedactor(secrets: string[], emit: (text: string) => void): { push(chunk: string): void; end(): void } {
  let held = "";
  const send = (s: string) => s && emit(redactSecrets(s, secrets));
  return {
    push(chunk) {
      held += chunk;
      const cut = Math.max(held.lastIndexOf("\n"), held.lastIndexOf("\r")) + 1;
      send(held.slice(0, cut));
      held = held.slice(cut);
    },
    end() {
      send(held);
      held = "";
    },
  };
}

let logCounter = 0;

export const runCommandTool = defineTool({
  name: "run_command",
  description:
    "Run a shell command in the project and return its exit code and output. Use for tests, builds, linters, git, and package managers. " +
    "Commands run non-interactively (no stdin): pass flags like -y / -m. For servers or watchers set background: true, then use the process tool. " +
    "Prefer read_file/grep/glob over cat/grep/find, and edit_file over sed.",
  schema: z.object({
    command: z.string().min(1),
    cwd: z.string().optional().describe("Working directory (default: project root)."),
    timeout_ms: z.number().int().min(1000).max(3_600_000).optional().describe("Default 120000."),
    background: z.boolean().optional().describe("Start and return immediately (dev servers, watchers)."),
    description: z.string().optional().describe("Why you are running this, in a few words (shown to the user)."),
  }),
  kind: "shell",
  readOnly: false,
  idempotent: false,
  label: (i) => oneLine(i.command, 100),
  permission(i, ctx) {
    const cwd = cwdFor(i, ctx);
    // First, so a long command can't push it out of the prompt.
    const folder = cwd === ctx.services.ws.cwd ? "" : `[in ${resolvePath(cwd, ctx.services.ws).rel}] `;
    return { tool: "run_command", kind: "shell", command: i.command, analysis: analyze(i, cwd, ctx), summary: folder + i.command };
  },
  async run(i, ctx) {
    const s = ctx.services;
    const cwd = cwdFor(i, ctx);
    const analysis = analyze(i, cwd, ctx);
    if (analysis.classes.has("long_running") && !i.background) {
      return fail(
        `"${i.command}" starts a long-running process (server/watcher) and would block until the timeout. ` +
          "Re-run it with background: true, then check it with the process tool.",
      );
    }
    const { env, removedValues } = commandEnv(ctx);
    const secrets = [...s.secretValues(), ...removedValues];
    const argv = s.sandbox ? await s.sandbox.argv(i.command, cwd) : undefined;

    if (i.background) {
      const proc = s.processes.start({ command: i.command, cwd, shell: s.shell, env, argv });
      await new Promise((r) => setTimeout(r, 2000));
      const early = redactSecrets(s.processes.read(proc.id) ?? "", secrets);
      if (proc.exited) {
        return fail(`Background process exited immediately with code ${proc.exitCode}.\n${truncateEnd(early, 4000)}`);
      }
      return ok(`Started background process ${proc.id} (pid ${proc.child.pid}).\nFirst output:\n${truncateEnd(early || "(no output yet)", 4000)}\nUse the process tool with id "${proc.id}" to read output or stop it.`, {
        summary: `background ${proc.id}`,
      });
    }

    const onlyRead = [...analysis.classes].every((c) => c === "read" || c === "outside_read");
    const logPath = join(s.artifactsDir, "commands", `${Date.now()}-${++logCounter}.log`);
    const live = ctx.onOutput && lineRedactor(secrets, ctx.onOutput);
    const res = await runProcess({
      command: i.command,
      cwd,
      shell: s.shell,
      env,
      timeoutMs: i.timeout_ms ?? s.config.shell.timeout_ms,
      signal: ctx.signal,
      maxOutputChars: s.config.shell.max_output_chars,
      logPath,
      argv,
      onOutput: live?.push,
    });
    live?.end();

    // Files the command changed are captured by the turn's project snapshot (see CheckpointStore.finish).
    if (!onlyRead) s.onFilesChanged?.();

    const output = redactSecrets(res.output, secrets).trimEnd();
    const okExit = res.exitCode === 0 && !res.timedOut && !res.aborted;
    s.ledger.recordCommand({ command: i.command, exitCode: res.exitCode, durationMs: res.durationMs, ok: okExit, timedOut: res.timedOut });
    const check = classifyCheck(i.command, s.verifyCommand);
    if (check && !res.aborted) {
      const ranNothing = check.kind === "test" && okExit && !check.masked && foundNoTests(output);
      const outcome = res.timedOut ? "fail" : check.masked || ranNothing ? "inconclusive" : okExit ? "pass" : "fail";
      s.ledger.recordCheck({ kind: check.kind, command: i.command, outcome, exitCode: res.exitCode, timedOut: res.timedOut, ranNothing: ranNothing || undefined, notRun: (outcome === "fail" && couldNotRun(res.exitCode, output)) || undefined, cwd: cwd === s.ws.cwd ? undefined : resolvePath(cwd, s.ws).rel, tree: await s.checkpoints.mark() });
    } else if (okExit && !onlyRead) s.ledger.touch();

    const status = res.timedOut
      ? `Timed out after ${formatDuration(res.durationMs)} (process killed).`
      : res.aborted
        ? "Cancelled by the user."
        : `Exit code: ${res.exitCode ?? "none"}${res.signal ? ` (signal ${res.signal})` : ""} · ${formatDuration(res.durationMs)}`;
    const parts = [status];
    if (!okExit && res.totalChars > 2000) {
      const errs = extractErrorLines(output);
      if (errs.length) parts.push(`Relevant error lines:\n${errs.join("\n")}`);
    }
    parts.push(output ? `Output:\n${output}` : "(no output)");
    if (res.truncated && res.logPath) parts.push(`[Full output (${res.totalChars} chars) saved to ${res.logPath}; read it with read_file if needed.]`);
    if (res.timedOut) parts.push("If this is a server or watcher, use background: true. Otherwise raise timeout_ms or run a narrower command.");

    const tail = output.split("\n").slice(-8).join("\n");
    const display = { kind: "command" as const, exitCode: res.exitCode, durationMs: res.durationMs, tail, timedOut: res.timedOut };
    return okExit
      ? ok(parts.join("\n"), { display, summary: `exit 0 · ${formatDuration(res.durationMs)}` })
      : fail(parts.join("\n"), { display, summary: res.timedOut ? "timed out" : `exit ${res.exitCode ?? "?"} · ${formatDuration(res.durationMs)}` });
  },
});

export const processTool = defineTool({
  name: "process",
  description: "Manage background processes started with run_command background: true. Actions: list, output (new output since last read), stop.",
  schema: z.object({
    action: z.enum(["list", "output", "stop"]),
    id: z.string().optional(),
    wait_ms: z.number().int().min(0).max(30_000).optional().describe("For output: wait this long first (e.g. for a server to start)."),
  }),
  kind: "meta",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.action}${i.id ? ` ${i.id}` : ""}`,
  permission: (i) => ({ tool: "process", kind: "meta", summary: `process ${i.action}` }),
  async run(i, ctx) {
    const pm = ctx.services.processes;
    if (i.action === "list") {
      const list = pm.list();
      if (!list.length) return ok("No background processes.");
      return ok(list.map((p) => `${p.id}  ${p.exited ? `exited (${p.exitCode})` : "running"}  ${p.command}`).join("\n"));
    }
    if (!i.id) return fail("id is required.");
    const p = pm.get(i.id);
    if (!p) return fail(`No background process ${i.id}.`);
    if (i.action === "stop") {
      pm.kill(i.id);
      return ok(`Stopped ${i.id}.`);
    }
    if (i.wait_ms) await new Promise((r) => setTimeout(r, i.wait_ms));
    const out = redactSecrets(pm.read(i.id) ?? "", ctx.services.secretValues());
    return ok(`${i.id} is ${p.exited ? `exited with code ${p.exitCode}` : "running"}.\n${truncateEnd(out || "(no new output)", 8000)}`);
  },
});

export const shellTools = [runCommandTool, processTool];
