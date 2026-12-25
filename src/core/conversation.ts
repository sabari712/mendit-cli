// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { inputTokens, ProviderError, type ChatMessage, type ImagePart, type ModelInfo, type Provider, type Usage } from "../models/types.js";
import { resolvePath } from "../policy/paths.js";
import type { SessionFile } from "../storage/sessions.js";
import { FileTracker } from "../tools/state.js";
import type { ToolServices } from "../tools/types.js";
import { compactConversation, type CompactionResult, estimateConversationTokens, messageTokens, shouldCompact, trimToolOutputs, type TrimResult } from "./compaction.js";
import type { AgentUI } from "./ui.js";

export interface ConversationOptions {
  systemPrompt: string;
  services: ToolServices;
  config: MenditConfig;
  ui: AgentUI;
  session?: SessionFile;
  model: () => { provider: Provider; info: ModelInfo };
  /** Size of the tool definitions, which are sent with every request. */
  toolChars: () => number;
  recordUsage: (usage: Usage, latencyMs: number) => void;
  /** Whether another key or model could take over after this error. */
  elsewhere?: (error: ProviderError) => boolean;
  /** Let another key or model take over. False when there is none. */
  moveOn?: (error: ProviderError) => Promise<boolean>;
}

/** Below this share of the context window, summarizing the messages can't free enough to be worth it. */
const MIN_SHARE_TO_SUMMARIZE = 0.15;

/**
 * The messages the model sees. Knows how much of the context window they use
 * and keeps them within it. The session file always keeps everything.
 */
export class Conversation {
  /** Size of the last request plus its reply, as reported by the provider. */
  private measured = 0;
  private sinceMeasured: ChatMessage[] = [];
  private request = "";
  private images?: ImagePart[];
  private summaryFailed = false;
  /** Window size the user was already told is too small. */
  private tightWindow?: number;

  constructor(
    private readonly o: ConversationOptions,
    public messages: ChatMessage[],
  ) {}

  startTurn(request: string, images?: ImagePart[]): void {
    this.request = request;
    this.images = images;
    this.summaryFailed = false;
  }

  push(m: ChatMessage): void {
    this.messages.push(m);
    this.sinceMeasured.push(m);
    this.o.session?.message(m);
  }

  measure(usage: Usage, contextTokens?: number): void {
    const input = contextTokens ?? inputTokens(usage);
    if (!input) return; // a reply that was cut off has no counts, so the previous measurement still holds
    this.measured = input + usage.outputTokens;
    this.sinceMeasured = [];
  }

  /** Tokens the next request will use: the last measurement plus an estimate of what was added since. */
  tokens(): number {
    if (this.measured) return this.measured + this.sinceMeasured.reduce((n, m) => n + messageTokens(m), 0);
    return estimateConversationTokens(this.o.systemPrompt, this.messages, this.o.toolChars());
  }

  /**
   * Make sure the next request fits: trim old tool outputs, and summarize only
   * if that isn't enough. Returns a warning when neither can help.
   */
  async makeRoom(signal: AbortSignal): Promise<string | undefined> {
    const { enabled, threshold } = this.o.config.compaction;
    const { info } = this.o.model();
    const before = this.tokens();
    if (!enabled || !shouldCompact(before, info, threshold)) return undefined;

    const trim = trimToolOutputs(this.messages);
    const after = Math.max(1, before - trim.savedTokens);
    let warning: string | undefined;
    // Leave some headroom, or the next step would trigger this again.
    if (!trim.trimmed || shouldCompact(after, info, threshold * 0.8)) {
      const own = this.messages.reduce((n, m) => n + messageTokens(m), 0);
      if (!shouldCompact(own, info, MIN_SHARE_TO_SUMMARIZE)) warning = this.tooSmallWindow(info);
      else if (!this.summaryFailed) {
        try {
          await this.compact(signal);
          return undefined;
        } catch (err) {
          if (signal.aborted) return undefined;
          this.summaryFailed = true;
          warning = `Compaction failed: ${(err as Error).message}`;
        }
      }
    }
    if (trim.trimmed) this.applyTrim(trim, before, after);
    return warning;
  }

  /** Replace the conversation with a summary. Throws, and changes nothing, when there is none. */
  async compact(signal?: AbortSignal, reason = "auto"): Promise<boolean> {
    if (this.messages.length < 3) return false;
    const before = this.tokens();
    this.o.ui.onNotice("info", reason === "manual" ? "Compacting conversation…" : "Context is getting full — summarizing earlier conversation…");
    const started = Date.now();
    const summarize = async (): Promise<CompactionResult> => {
      const { provider, info } = this.o.model();
      try {
        return await compactConversation({
          provider,
          messages: this.messages,
          info,
          request: this.request,
          images: this.images,
          plan: this.o.services.plan.render(),
          signal,
          onUsage: (u) => this.o.recordUsage(u, Date.now() - started),
          elsewhere: this.o.elsewhere,
        });
      } catch (err) {
        if (!signal?.aborted && err instanceof ProviderError && (await this.o.moveOn?.(err))) return summarize();
        throw err;
      }
    };
    const result = await summarize();
    const replaced = this.messages.length;
    this.messages = result.messages;
    this.sinceMeasured = [...result.messages];
    this.measured = 0;
    // The model no longer has file contents in context; require fresh reads before edits.
    this.o.services.tracker = new FileTracker();
    this.o.session?.append({ type: "compaction", ts: Date.now(), summary: result.summary, replacedMessages: replaced });
    this.o.ui.onCompaction?.({ beforeTokens: before, afterTokens: this.tokens() });
    return true;
  }

  private applyTrim(trim: TrimResult, before: number, after: number): void {
    this.messages = trim.messages;
    this.measured = after;
    this.sinceMeasured = [];
    const { tracker, ws } = this.o.services;
    for (const f of trim.forgottenFiles) tracker.forget(resolvePath(f, ws).abs);
    // The session file keeps the full outputs; only what the model sees is trimmed.
    this.o.session?.event("context_trimmed", { outputs: trim.trimmed, beforeTokens: before, afterTokens: after });
    this.o.ui.onNotice("info", `Context is getting full — removed ${trim.trimmed} old tool output${trim.trimmed === 1 ? "" : "s"} (~${before} → ~${after} tokens)`);
  }

  private tooSmallWindow(info: ModelInfo): string | undefined {
    if (this.tightWindow === info.contextWindow) return undefined;
    this.tightWindow = info.contextWindow;
    return `Mendit's instructions and tool definitions nearly fill this model's context window (${info.contextWindow} tokens), so earlier steps may be cut off. Use a model or setting with a larger context window.`;
  }
}
