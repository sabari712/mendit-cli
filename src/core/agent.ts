// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { collectEvidence, findMismatches, type EvidenceReport } from "../evidence/assess.js";
import { requestsChange } from "../evidence/claims.js";
import type { CommandRecord, FileChange } from "../evidence/ledger.js";
import type { HookRunner } from "../extensions/hooks.js";
import { streamStep } from "../models/gateway.js";
import { estimateCost, priceFor } from "../models/pricing.js";
import { failurePhrase, stopName, type ModelSource, type Switch } from "../models/route.js";
import { inputTokens, ProviderError, type ChatMessage, type ImagePart, type ModelInfo, type Provider, type StreamEvent, type Usage } from "../models/types.js";
import type { PermissionEngine } from "../policy/permissions.js";
import type { AuditLog } from "../storage/audit.js";
import type { SessionFile } from "../storage/sessions.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Tool, ToolServices } from "../tools/types.js";
import { oneLine } from "../util/text.js";
import { CompletionGate } from "./completion.js";
import { unreadNamedFiles } from "./named-files.js";
import { Conversation } from "./conversation.js";
import { CUT_OFF, STALL_NOTE } from "./prompts.js";
import { ToolExecutor } from "./tool-executor.js";
import type { AgentUI } from "./ui.js";

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** False when at least one call used a model without known pricing. */
  costComplete: boolean;
  modelCalls: number;
  toolCalls: number;
}

export type TurnStatus = "completed" | "max_steps" | "aborted" | "error" | "refused";

export interface TurnResult {
  status: TurnStatus;
  finalText: string;
  steps: number;
  changedFiles: FileChange[];
  commands: CommandRecord[];
  /** Whether the project's checks back up the result; see EvidenceStatus. */
  evidence: EvidenceReport;
  deniedActions: number;
  warnings: string[];
  error?: Error;
}

export interface AgentOptions {
  model: ModelSource;
  registry: ToolRegistry;
  services: ToolServices;
  permissions: PermissionEngine;
  config: MenditConfig;
  ui: AgentUI;
  systemPrompt: string;
  session?: SessionFile;
  hooks?: HookRunner;
  audit?: AuditLog;
  messages?: ChatMessage[];
  /** 0 for the main agent, 1+ for subagents (affects display nesting). */
  depth?: number;
  /** Restrict which tools are offered (subagents). */
  toolFilter?: (tool: Tool<unknown>) => boolean;
  maxSteps?: number;
}

type ModelStep =
  | { kind: "done"; event: Extract<StreamEvent, { type: "done" }> }
  | { kind: "aborted" }
  /** The context was too long; it has been compacted, so the step can be tried again. */
  | { kind: "retry" }
  /** Another key or model took over, so the step can be tried again there. */
  | { kind: "switched" }
  | { kind: "error"; error: Error };

const STALL_AFTER_FAILURES = 5;
/** How often a turn may go on after a reply that was cut off, for whatever reason. */
const MAX_CUT_OFF_REPLIES = 2;

const newUsage = (): SessionUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, costComplete: true, modelCalls: 0, toolCalls: 0 });

/**
 * The agent loop: ask the model for a step, run its tool calls, repeat until
 * it answers without one and the completion policies accept that answer.
 *
 * Tool execution lives in ToolExecutor, the message history and its size in
 * Conversation, the reasons to send the model back in completion.ts, and the
 * comparison of claims with facts in src/evidence.
 */
export class Agent {
  readonly usage: SessionUsage = newUsage();
  private pendingNotes: string[] = [];
  private readonly depth: number;
  private readonly executor: ToolExecutor;
  private readonly conversation: Conversation;

  constructor(private readonly o: AgentOptions) {
    this.depth = o.depth ?? 0;
    this.executor = new ToolExecutor({ ...o, depth: this.depth, maxResultChars: () => this.maxToolResultChars() });
    this.conversation = new Conversation(
      {
        ...o,
        model: () => ({ provider: this.provider, info: this.modelInfo }),
        toolChars: () => JSON.stringify(this.toolSpecs()).length,
        elsewhere: (err) => this.o.model.canLeave?.(err) ?? false,
        moveOn: (err) => this.moveOn(err),
        recordUsage: (usage, ms) => this.recordUsage(usage, ms),
      },
      [...(o.messages ?? [])],
    );
  }

  get messages(): ChatMessage[] {
    return this.conversation.messages;
  }

  get systemPrompt(): string {
    return this.o.systemPrompt;
  }

  /** Queue an operator note (mode change, etc.) that is prepended to the next user message. */
  addNote(note: string): void {
    this.pendingNotes.push(note);
  }

  get provider(): Provider {
    return this.o.model.provider;
  }

  get modelInfo(): ModelInfo {
    return this.o.model.info;
  }

  /** Continue with another key or model after `error`. False when there is none. */
  private async moveOn(error: ProviderError, failed = this.provider): Promise<boolean> {
    const change = await this.o.model.next?.(failed, error);
    if (!change) return false;
    this.report(change);
    return true;
  }

  private report(change: Switch): void {
    const { name: provider, model } = change.to.selection;
    this.o.ui.onSwitch?.(change);
    this.o.session?.meta("model_switch", { provider, model, reason: change.error?.kind });
  }

  private toolSpecs() {
    return this.o.registry.specs(this.o.toolFilter);
  }

  private push(m: ChatMessage): void {
    this.conversation.push(m);
  }

  private maxToolResultChars(): number {
    const window = this.modelInfo.contextWindow ?? 128_000;
    return Math.max(4000, Math.min(40_000, Math.floor(window * 3.5 * 0.2)));
  }

  /** What the model last said, or "" when it hasn't said anything yet. */
  lastAnswer(): string {
    const said = this.messages.flatMap((m) => (m.role === "assistant" && m.content.trim() ? [m.content] : []));
    return said.at(-1) ?? "";
  }

  currentContextTokens(): number {
    return this.conversation.tokens();
  }

  /** Summarize the conversation now. False when there is nothing to summarize. */
  compact(signal?: AbortSignal, reason?: string): Promise<boolean> {
    return this.conversation.compact(signal, reason);
  }

  private recordUsage(usage: Usage, latencyMs: number): void {
    const u = this.usage;
    u.modelCalls++;
    u.inputTokens += usage.inputTokens;
    u.outputTokens += usage.outputTokens;
    u.cacheReadTokens += usage.cacheReadTokens ?? 0;
    u.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
    const cost = estimateCost(usage, priceFor(this.provider.model, this.o.config.pricing, this.modelInfo));
    // Without token counts (a reply that was cut off) the cost isn't fully known.
    if (cost === undefined || !inputTokens(usage)) u.costComplete = false;
    if (cost !== undefined) u.costUsd += cost;
    this.o.session?.append({ type: "usage", ts: Date.now(), model: this.provider.model, usage, costUsd: cost, latencyMs });
  }

  /** Merge usage from a subagent into this agent's totals. */
  absorbUsage(child: SessionUsage): void {
    const u = this.usage;
    u.inputTokens += child.inputTokens;
    u.outputTokens += child.outputTokens;
    u.cacheReadTokens += child.cacheReadTokens;
    u.cacheWriteTokens += child.cacheWriteTokens;
    u.costUsd += child.costUsd;
    u.costComplete &&= child.costComplete;
    u.modelCalls += child.modelCalls;
    u.toolCalls += child.toolCalls;
  }

  async runTurn(input: string, signal: AbortSignal, images?: ImagePart[]): Promise<TurnResult> {
    const { services, ui, config } = this.o;
    const { ledger } = services;
    const isMain = this.depth === 0;
    const planMode = this.o.permissions.getMode() === "plan";
    const warnings: string[] = [];

    if (isMain) {
      const back = await this.o.model.restart?.();
      if (back) this.report(back);
    }
    ledger.reset();
    if (isMain) await services.checkpoints.begin(oneLine(input, 60));
    this.o.session?.event("turn_started", { input: oneLine(input, 200), mode: this.o.permissions.getMode() });
    await this.pushRequest(input, images, warnings);

    const maxSteps = this.o.maxSteps ?? config.agent.max_steps;
    const gate = new CompletionGate({ progress: config.agent.nudge_unfinished, evidence: isMain && !planMode && config.agent.evidence === "gate" });
    const wantsChange = isMain && !planMode && requestsChange(input);
    this.executor.startTurn();
    this.conversation.startTurn(input, images);
    let stallNoted = false;
    let contextRecovered = false;
    let cutOffReplies = 0;
    let finalText = "";
    let status: TurnStatus = "max_steps";
    let error: Error | undefined;
    let step = 0;

    for (step = 1; step <= maxSteps; step++) {
      if (signal.aborted) {
        status = "aborted";
        break;
      }
      // Keep the context window healthy before each model call.
      const tight = await this.conversation.makeRoom(signal);
      if (tight) warnings.push(tight);

      ui.onStepStart?.(step);
      const r = await this.modelStep(signal, !contextRecovered);
      if (r.kind === "retry") {
        contextRecovered = true;
        warnings.push("The model reported the context was too long; compacted and retried.");
        step--;
        continue;
      }
      if (r.kind === "switched") {
        step--;
        continue;
      }
      if (r.kind !== "done") {
        status = r.kind;
        if (r.kind === "error") error = r.error;
        break;
      }
      const { message: msg, stopReason, stopDetail, cause } = r.event;

      const truncated = stopReason === "max_tokens" && (msg.toolCalls.length > 0 || !msg.content.trim());
      if (truncated || stopReason === "repetition" || stopReason === "interrupted") {
        // Not an answer, and a tool call cut off mid-arguments must never run.
        const cut = CUT_OFF[stopReason];
        this.push({ role: "assistant", content: msg.content || "(response cut off)", toolCalls: [] });
        this.o.session?.event("reply_cut_off", { reason: stopReason });
        // A lost connection may be back in a moment; an empty account, or a connection that keeps breaking, isn't.
        const moved = cause && (!cause.retryable || cutOffReplies > 0) && (await this.moveOn(cause));
        if (!moved && cutOffReplies++ >= MAX_CUT_OFF_REPLIES) {
          status = "error";
          error = new Error(cut.error);
          break;
        }
        ui.onNotice("warn", `${cut.notice} Asking it to continue.`);
        this.push({ role: "user", content: cut.note });
        continue;
      }

      if (stopReason === "refusal") {
        // Its tool calls won't run. A call without a result makes the history invalid for every provider.
        this.push(msg.toolCalls.length ? { role: "assistant", content: msg.content || "(request declined)", toolCalls: [] } : msg);
        finalText = msg.content || `The model declined this request${stopDetail ? ` (${stopDetail})` : ""}.`;
        status = "refused";
        break;
      }

      this.push(msg);
      if (!msg.toolCalls.length) {
        if (step < maxSteps) {
          if (isMain) await this.settleCommandChanges();
          const evidence = await collectEvidence(ledger, services.checkpoints);
          const unread = isMain && step === 1 ? await unreadNamedFiles(input, services) : undefined;
          const objection = gate.objection({ text: msg.content, ledger, evidence, verifyCommand: services.verifyCommand, wantsChange, unread });
          if (objection) {
            if (objection.notice) ui.onNotice("info", objection.notice);
            this.o.session?.event(objection.id, { n: objection.n, evidence: evidence.status, text: oneLine(msg.content.slice(-200)) });
            this.push({ role: "user", content: objection.message });
            continue;
          }
        }
        finalText = msg.content;
        status = "completed";
        if (!finalText.trim()) warnings.push("The model ended its turn without an answer.");
        if (stopReason === "max_tokens") warnings.push("The response was cut off at the output token limit.");
        if (stopReason === "other" && stopDetail) warnings.push(stopDetail);
        break;
      }

      this.usage.toolCalls += msg.toolCalls.length;
      const { results, abort } = await this.executor.execute(msg.toolCalls, signal);
      for (const res of results) this.push(res);
      // Images loaded by read_file travel in a user message right after the tool results.
      const imgs = services.pendingImages?.splice(0);
      if (imgs?.length) this.push({ role: "user", content: `[Image${imgs.length > 1 ? "s" : ""} from read_file: ${imgs.map((i) => i.name).join(", ")}]`, images: imgs });
      if (abort || signal.aborted) {
        status = "aborted";
        break;
      }
      if (this.executor.consecutiveFailures >= STALL_AFTER_FAILURES && !stallNoted) {
        stallNoted = true;
        this.o.session?.event("stall", { failures: this.executor.consecutiveFailures });
        this.push({ role: "user", content: STALL_NOTE });
      }
      finalText = msg.content;
    }
    if (step > maxSteps) {
      status = "max_steps";
      warnings.push(`Stopped after ${maxSteps} steps (agent.max_steps). Say "continue" to keep going.`);
    }

    if (isMain) {
      // Everything the turn changed on disk, including through shell commands.
      const tracked = services.checkpoints.tracking;
      const changed = await services.checkpoints.finish();
      if (tracked) ledger.settle(changed.map((c) => c.path));
    }
    const evidence: EvidenceReport = { ...(await collectEvidence(ledger, services.checkpoints)), mismatches: [] };
    if (isMain && status !== "error") {
      evidence.mismatches = findMismatches(finalText, input, evidence, ledger, status === "completed" && !planMode);
      warnings.push(...evidence.mismatches.map((m) => m.message));
    }
    if (this.o.hooks?.has("stop")) {
      const h = await this.o.hooks.run("stop", { status, final_text: finalText.slice(0, 4000) });
      warnings.push(...h.warnings);
    }

    const steps = Math.min(step, maxSteps);
    this.o.session?.event("turn_finished", {
      status,
      steps,
      changed: ledger.changedFiles.map((f) => f.rel),
      commands: ledger.commands.map((c) => ({ command: c.command, exit: c.exitCode })),
      evidence,
      error: error?.message,
    });
    return { status, finalText, steps, changedFiles: ledger.changedFiles, commands: ledger.commands, evidence, deniedActions: ledger.deniedActions, warnings, error };
  }

  /** Add the user's message, with hook output and queued notes. */
  private async pushRequest(input: string, images: ImagePart[] | undefined, warnings: string[]): Promise<void> {
    let content = input;
    if (this.o.hooks?.has("user_prompt")) {
      const h = await this.o.hooks.run("user_prompt", { prompt: input });
      warnings.push(...h.warnings);
      if (h.context.length) content += `\n\n[Context from user_prompt hook]\n${h.context.join("\n")}`;
    }
    if (this.pendingNotes.length) {
      content = `${this.pendingNotes.join("\n")}\n\n${content}`;
      this.pendingNotes = [];
    }
    this.push(images?.length ? { role: "user", content, images } : { role: "user", content });
  }

  /** One model call, streamed to the UI. */
  private async modelStep(signal: AbortSignal, mayCompact: boolean): Promise<ModelStep> {
    const { ui } = this.o;
    const started = Date.now();
    const provider = this.provider;
    const tools = this.toolSpecs();
    let done: Extract<StreamEvent, { type: "done" }> | undefined;
    let partial = "";
    try {
      for await (const ev of streamStep(
        provider,
        { system: this.o.systemPrompt, messages: this.messages, tools, signal, purpose: "agent" },
        new Set(tools.map((t) => t.name)),
        { onRetry: (info) => ui.onRetry?.(info), elsewhere: (err) => this.o.model.canLeave?.(err) ?? false },
      )) {
        if (ev.type === "text") {
          partial += ev.delta;
          ui.onText(ev.delta);
        } else if (ev.type === "reasoning") ui.onReasoning?.(ev.delta);
        else if (ev.type === "done") done = ev;
      }
    } catch (err) {
      ui.onTextEnd?.();
      const perr = err instanceof ProviderError ? err : new ProviderError((err as Error).message, "unknown", { cause: err });
      if (perr.kind === "aborted" || signal.aborted) {
        if (partial.trim()) this.push({ role: "assistant", content: `${partial}\n\n[interrupted by the user]`, toolCalls: [] });
        return { kind: "aborted" };
      }
      if (perr.kind === "context_length" && mayCompact && this.messages.length > 2) {
        try {
          if (await this.compact(signal)) return { kind: "retry" };
        } catch {
          /* report the original error */
        }
      }
      if (!partial.trim() && (await this.moveOn(perr, provider))) return { kind: "switched" };
      return { kind: "error", error: this.withAlternatives(perr) };
    }
    ui.onTextEnd?.();
    if (!done) return { kind: "error", error: new ProviderError("The model returned no response.", "unknown") };
    this.recordUsage(done.usage, Date.now() - started);
    this.conversation.measure(done.usage, done.contextTokens);
    return { kind: "done", event: done };
  }

  /** Say why nothing else took over, when there is something else. */
  private withAlternatives(error: ProviderError): ProviderError {
    const others = this.o.model.overview?.().filter((s) => !s.current) ?? [];
    if (!others.length || error.kind === "context_length") return error;
    const tried = others.map((s) => `${stopName(s)}${s.resting ? ` (${failurePhrase(s.resting.kind)})` : ""}`);
    return new ProviderError(`${error.message} Nothing else is available either: ${tried.slice(0, 5).join(", ")}${tried.length > 5 ? ", …" : ""}. See /fallback.`, error.kind, error.opts);
  }

  /** Add files that shell commands changed to the ledger, if any command may have. */
  private async settleCommandChanges(): Promise<void> {
    const { ledger, checkpoints } = this.o.services;
    if (!ledger.maybeChanged) return;
    const changed = await checkpoints.changesSoFar();
    if (changed) ledger.settle(changed);
  }
}
