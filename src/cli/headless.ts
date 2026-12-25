// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { TurnResult } from "../core/agent.js";
import { createRuntime, type Runtime, type RuntimeOptions } from "../core/runtime.js";
import type { AgentUI, ApprovalDecision, ToolCallView } from "../core/ui.js";
import { collectEvidence, findMismatches } from "../evidence/assess.js";
import { foundNoTests } from "../evidence/checks.js";
import { describeSwitch, stopName, type Switch } from "../models/route.js";
import { ProviderError } from "../models/types.js";
import { detectSecrets } from "../policy/secrets.js";
import type { ToolResult } from "../tools/types.js";
import { formatDuration, oneLine } from "../util/text.js";
import { failureReport, runChecks, CHECK_ORDER, type CheckResult } from "../verify/verify.js";
import { attachMentions } from "./mentions.js";
import { toolVerb } from "./render.js";

/** Stable process exit codes (documented in README; keep backward compatible). */
export const EXIT = {
  OK: 0,
  TASK_FAILED: 1,
  CONFIG: 2,
  PERMISSION: 3,
  VERIFY_FAILED: 4,
  RUNTIME: 5,
  PROVIDER: 6,
  ABORTED: 7,
  SECURITY: 8,
} as const;

/** Non-interactive UI: final answer on stdout, activity on stderr. Approvals are impossible (policy denies instead). */
export class HeadlessUI implements AgentUI {
  constructor(private readonly opts: { json: boolean; events: boolean; quiet?: boolean }) {}
  private get chatty() {
    return !this.opts.json && !this.opts.events;
  }
  onText(delta: string): void {
    if (this.chatty) process.stdout.write(delta);
  }
  onTextEnd(): void {
    if (this.chatty) process.stdout.write("\n");
  }
  onToolStart(call: ToolCallView): void {
    if (this.chatty && !this.opts.quiet) process.stderr.write(`${"  ".repeat(call.depth)}* ${toolVerb(call.name)} ${oneLine(call.label, 100)}\n`);
  }
  onToolEnd(call: ToolCallView, r: ToolResult, info: { durationMs: number; denied?: boolean }): void {
    if (!this.chatty || this.opts.quiet) return;
    const status = info.denied ? "DENIED" : r.ok ? "ok" : "FAILED";
    process.stderr.write(`${"  ".repeat(call.depth)}  -> ${status}${r.summary ? ` (${r.summary})` : ""}${!r.ok ? `: ${oneLine(r.content, 160)}` : ""}\n`);
  }
  onNotice(level: string, message: string): void {
    if (!this.opts.json || level !== "info") process.stderr.write(`[${level}] ${message}\n`);
  }
  onRetry(info: { attempt: number; delayMs: number; error: ProviderError }): void {
    if (!this.opts.quiet) process.stderr.write(`[retry] ${info.error.message} — waiting ${formatDuration(info.delayMs)} (attempt ${info.attempt + 1})\n`);
  }
  onSwitch(change: Switch): void {
    process.stderr.write(`[model] ${describeSwitch(change)}\n`);
  }
  async approve(): Promise<ApprovalDecision> {
    return { action: "deny", feedback: "Running non-interactively." };
  }
}

export interface HeadlessOptions extends Omit<RuntimeOptions, "ui" | "interactive"> {
  prompt: string;
  json: boolean;
  events: boolean;
  verify: boolean;
  allowSecrets: boolean;
}

export function exitCodeFor(r: TurnResult, verifyFailed: boolean): number {
  if (r.status === "aborted") return EXIT.ABORTED;
  if (r.status === "error") return r.error instanceof ProviderError && r.error.kind !== "unknown" ? EXIT.PROVIDER : EXIT.RUNTIME;
  if (r.status === "max_steps" || r.status === "refused") return EXIT.TASK_FAILED;
  if (verifyFailed) return EXIT.VERIFY_FAILED;
  if (!r.finalText.trim() && !r.changedFiles.length && !r.commands.length) return EXIT.TASK_FAILED; // the model did and said nothing
  if (r.deniedActions > 0 && !r.changedFiles.some((f) => f.kind !== "command")) return EXIT.PERMISSION;
  return EXIT.OK;
}

/** Scripts always get one result object, with the same keys, even when the task never started. */
export function printErrorResult(format: { json?: boolean; events?: boolean }, code: number, error: string): void {
  if (!format.json && !format.events) return;
  const result = {
    status: "error",
    exit_code: code,
    session_id: null,
    final_text: "",
    changed_files: [],
    commands: [],
    evidence: null,
    verification: [],
    repair_attempts: 0,
    denied_actions: 0,
    warnings: [],
    error,
    usage: null,
    model: null,
    model_switches: [],
    duration_ms: 0,
  };
  printResult(format, result);
}

function printResult(format: { events?: boolean }, result: object): void {
  process.stdout.write((format.events ? JSON.stringify({ type: "result", ...result }) : JSON.stringify(result, null, 2)) + "\n");
}

/** Record Mendit's own check results, so the evidence describes the code as it is now. */
async function withCheckEvidence(rt: Runtime, request: string, result: TurnResult, checks: CheckResult[]): Promise<TurnResult> {
  const { ledger, checkpoints } = rt.services;
  const tree = await checkpoints.mark();
  for (const c of checks) {
    const ranNothing = (c.ok && c.name === "test" && foundNoTests(c.output)) || undefined;
    ledger.recordCheck({ kind: c.name, command: c.command, outcome: !c.ok ? "fail" : ranNothing ? "inconclusive" : "pass", exitCode: c.exitCode, timedOut: c.timedOut, ranNothing, tree });
  }
  const now = await collectEvidence(ledger, checkpoints);
  const evidence = { ...now, editedTests: [...new Set([...result.evidence.editedTests, ...now.editedTests])] };
  const mismatches = result.status === "error" ? [] : findMismatches(result.finalText, request, evidence, ledger, result.status === "completed");
  const outdated = new Set(result.evidence.mismatches.map((m) => m.message));
  return { ...result, evidence: { ...evidence, mismatches }, warnings: [...result.warnings.filter((w) => !outdated.has(w)), ...mismatches.map((m) => m.message)] };
}

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const ui = new HeadlessUI({ json: opts.json, events: opts.events });
  const secrets = detectSecrets(opts.prompt);
  if (secrets.length && !opts.allowSecrets) {
    const message = `Refusing to send the prompt: it seems to contain a secret (${secrets[0].kind}). Remove it or pass --allow-secrets.`;
    process.stderr.write(`${message}\n`);
    printErrorResult(opts, EXIT.SECURITY, message);
    return EXIT.SECURITY;
  }
  const rt: Runtime = await createRuntime({ ...opts, ui, interactive: false });
  if (opts.events) rt.session.onAppend = (e) => process.stdout.write(JSON.stringify(e) + "\n");
  const controller = new AbortController();
  const onSig = () => controller.abort();
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  const started = Date.now();
  let result: TurnResult;
  let checks: CheckResult[] = [];
  let verifyFailed = false;
  let repairs = 0;
  try {
    rt.session.meta("title", oneLine(opts.prompt, 80));
    const { text, images } = await attachMentions(rt, opts.prompt, { info: (s) => ui.onNotice("info", s), warn: (s) => ui.onNotice("warn", s) });
    result = await rt.agent.runTurn(text, controller.signal, images);
    // Evidence-based completion: run the project's checks and let the agent repair failures (bounded).
    // Checks also run when the turn errored after changing files, so the result still carries evidence.
    const edited = result.changedFiles.some((f) => f.kind !== "command");
    if (opts.verify && (result.status === "completed" || (result.status === "error" && edited))) {
      const names = CHECK_ORDER.filter((n) => rt.project.verify[n]);
      if (!names.length) process.stderr.write("[warn] --verify: no verification commands detected; set verify: in config.\n");
      while (names.length) {
        checks = await runChecks(
          { root: rt.root, shell: rt.shell, config: rt.config, artifactsDir: rt.session.artifactsDir, secretValues: rt.services.secretValues, sandbox: rt.sandbox },
          rt.project.verify,
          names,
          { signal: controller.signal, onEnd: (c) => !opts.json && process.stderr.write(`[verify] ${c.name}: ${c.ok ? "passed" : "FAILED"} (${formatDuration(c.durationMs)})\n`) },
        );
        if (controller.signal.aborted) {
          result = { ...result, status: "aborted" };
          break;
        }
        result = await withCheckEvidence(rt, opts.prompt, result, checks);
        verifyFailed = checks.some((c) => !c.ok);
        if (!verifyFailed || result.status !== "completed" || repairs >= rt.config.agent.max_verify_retries) break;
        repairs++;
        if (!opts.json) process.stderr.write(`[verify] repair attempt ${repairs}/${rt.config.agent.max_verify_retries}\n`);
        const fix = await rt.agent.runTurn(failureReport(checks), controller.signal);
        const outdated = new Set(result.evidence.mismatches.map((m) => m.message));
        result = {
          ...fix,
          changedFiles: mergeChanges(result.changedFiles, fix.changedFiles),
          commands: [...result.commands, ...fix.commands],
          evidence: { ...fix.evidence, editedTests: [...new Set([...result.evidence.editedTests, ...fix.evidence.editedTests])] },
          deniedActions: result.deniedActions + fix.deniedActions,
          warnings: [...result.warnings.filter((w) => !outdated.has(w)), ...fix.warnings],
        };
        // A repair that stopped early may still have changed files, so check once more.
        if (fix.status === "aborted") break;
      }
    }
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    await rt.dispose();
  }
  const code = exitCodeFor(result, verifyFailed);
  const u = rt.agent.usage;
  const summary = {
    status: result.status,
    exit_code: code,
    session_id: rt.session.id,
    final_text: result.finalText,
    changed_files: result.changedFiles,
    commands: result.commands,
    evidence: result.evidence,
    verification: checks.map((c) => ({ name: c.name, command: c.command, ok: c.ok, exit_code: c.exitCode, duration_ms: c.durationMs, errors: c.errors.slice(0, 10) })),
    repair_attempts: repairs,
    denied_actions: result.deniedActions,
    warnings: result.warnings,
    error: result.error?.message,
    usage: { input_tokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens, output_tokens: u.outputTokens, model_calls: u.modelCalls, tool_calls: u.toolCalls, cost_usd: u.costComplete ? Number(u.costUsd.toFixed(6)) : null },
    model: `${rt.selection.name}:${rt.agent.provider.model}`,
    model_switches: rt.route.switches.map((s) => ({ from: stopName(s.from), to: stopName(s.to), reason: s.error?.kind ?? "recovered" })),
    duration_ms: Date.now() - started,
  };
  if (opts.json || opts.events) printResult(opts, summary);
  else {
    for (const w of result.warnings) process.stderr.write(`[warn] ${w}\n`);
    if (result.error) process.stderr.write(`[error] ${result.error.message}\n`);
    const edits = result.changedFiles.filter((f) => f.kind !== "command").map((f) => f.rel);
    process.stderr.write(`[done] ${result.status} · ${edits.length ? `changed: ${edits.join(", ")}` : "no files changed"} · session ${rt.session.id}\n`);
  }
  return code;
}

function mergeChanges(a: TurnResult["changedFiles"], b: TurnResult["changedFiles"]) {
  const map = new Map(a.map((f) => [f.rel, { ...f }]));
  for (const f of b) {
    const prev = map.get(f.rel);
    if (prev) {
      prev.added += f.added;
      prev.removed += f.removed;
    } else map.set(f.rel, { ...f });
  }
  return [...map.values()];
}
