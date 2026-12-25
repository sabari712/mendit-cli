// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import Anthropic from "@anthropic-ai/sdk";
import type { MenditConfig } from "../config/schema.js";
import { apiError, cancelled, connectionProblem, endedEarly, timedOut } from "./errors.js";
import {
  ProviderError,
  type AssistantMessage,
  type ChatMessage,
  type ModelInfo,
  type ModelRequest,
  type Provider,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type Usage,
} from "./types.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type CreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;

// Model-family capability checks. Kept as data-driven regexes so new model IDs
// in the same families work without code changes.
/** Claude 4.6+ and 5.x families accept `thinking: {type: "adaptive"}`; Haiku does from version 5 on. */
export const supportsAdaptiveThinking = (m: string) => /claude-((opus|sonnet|fable|mythos)-(4-[6-9]|[5-9])|haiku-[5-9])/.test(m);
/** Sampling params (temperature/top_p) are rejected on 4.7+ and 5.x. */
const rejectsSampling = (m: string) => /claude-((opus|sonnet|fable|mythos)-(4-[7-9]|[5-9])|haiku-[5-9])/.test(m);
const supportsEffort = (m: string) => supportsAdaptiveThinking(m) || /claude-opus-4-5/.test(m);
/** Models where the server-side refusal fallback ("default" routing) is available. */
const supportsServerFallback = (m: string) => /^claude-(fable-5-[12]|opus-5|opus-5-[56]|sonnet-5-[56])$/.test(m);
/** Older models that only support fixed thinking budgets. */
const supportsBudgetThinking = (m: string) => /claude-(haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|opus-4|sonnet-4)/.test(m);

const SAFE_ID = /[^a-zA-Z0-9_-]/g;
const safeId = (id: string) => id.replace(SAFE_ID, "_").slice(0, 64) || "call";

export interface AnthropicProviderOptions {
  name: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  options: MenditConfig["model_options"];
}

export class AnthropicProvider implements Provider {
  readonly kind = "anthropic" as const;
  readonly name: string;
  readonly model: string;
  private client: Anthropic;
  private firstParty: boolean;
  private info?: ModelInfo;
  /** Replies whose thinking the API has refused. It stays out of every later request. */
  private readonly refused = new WeakSet<ChatMessage>();

  constructor(private readonly opts: AnthropicProviderOptions) {
    this.name = opts.name;
    this.model = opts.model;
    this.firstParty = !opts.baseUrl || /^https:\/\/api\.anthropic\.com\/?$/.test(opts.baseUrl);
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      baseURL: opts.baseUrl,
      defaultHeaders: opts.headers,
      maxRetries: 0, // retries are handled by the gateway
      timeout: opts.options.request_timeout_ms,
    });
  }

  private mapError(err: unknown): ProviderError {
    if (err instanceof ProviderError) return err;
    const from = { provider: this.name, label: "Anthropic" };
    const problem =
      connectionProblem(err) ??
      (err instanceof Anthropic.APIUserAbortError ? "aborted" : err instanceof Anthropic.APIConnectionTimeoutError ? "timeout" : err instanceof Anthropic.APIConnectionError ? "network" : undefined);
    if (problem === "aborted") return cancelled(this.name);
    if (problem === "timeout") return timedOut(from, this.opts.options.request_timeout_ms);
    if (problem === "network") {
      if (!(err instanceof Anthropic.APIConnectionError)) return endedEarly(from, err);
      return new ProviderError(`Could not reach the Anthropic API: ${err.message}`, "network", { provider: this.name, cause: err });
    }
    if (err instanceof Anthropic.APIError) return apiError(from, { status: err.status, message: err.message, body: err.error, headers: err.headers });
    // What is left are streams the SDK could not assemble: no proper end, or a tool input it could not parse.
    const message = err instanceof Error ? err.message : String(err);
    return new ProviderError(`Anthropic's reply was incomplete or malformed (${message}).`, "server", { provider: this.name, cause: err });
  }

  buildParams(req: ModelRequest): CreateParams {
    const o = this.opts.options;
    const model = this.model;
    const params: CreateParams = {
      model,
      max_tokens: req.maxTokens ?? o.max_tokens ?? 32_000,
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages: toAnthropicMessages(req.messages, model, this.refused),
      // Automatic caching of the growing conversation prefix.
      cache_control: { type: "ephemeral" },
    };
    if (req.tools.length) {
      params.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
        // Stream large tool inputs (file contents) as they are generated.
        // Proxies may reject the field, so only send it to the first-party API.
        ...(this.firstParty ? { eager_input_streaming: true } : {}),
      }));
    }

    const lightweight = req.purpose === "compaction" || req.purpose === "probe";
    if (supportsAdaptiveThinking(model)) {
      if (o.thinking !== "off" || !/-(4-[6-8])/.test(model)) {
        params.thinking = { type: "adaptive", display: o.show_thinking ? "summarized" : "omitted" };
      }
    } else if (o.thinking === "on" && supportsBudgetThinking(model) && !lightweight) {
      const budget = Math.min(16_000, Math.floor(params.max_tokens / 2));
      if (budget >= 1024) params.thinking = { type: "enabled", budget_tokens: budget };
    }

    const effort = lightweight ? "low" : o.effort;
    if (effort && supportsEffort(model)) params.output_config = { effort };
    if (o.temperature !== undefined && !rejectsSampling(model) && !params.thinking) params.temperature = o.temperature;

    if (this.firstParty && supportsServerFallback(model)) {
      // On a safety-classifier refusal the API re-runs the request on a
      // fallback model inside the same call instead of stopping the task.
      params.betas = ["server-side-fallback-2026-07-01"];
      params.fallbacks = "default";
    }
    return params;
  }

  /**
   * Newer models accept their earlier thinking only together with the exact
   * history it was written for. Mendit marks the changes it makes itself; when
   * something else changed (a resumed session, another set of tools), the
   * request is refused before any output and is sent once more without thinking.
   */
  async *stream(req: ModelRequest): AsyncIterable<StreamEvent> {
    try {
      yield* this.attempt(req);
    } catch (err) {
      if (!isThinkingRefusal(err) || !this.refuseThinking(req.messages)) throw err;
      yield* this.attempt(req);
    }
  }

  /** Leave out the thinking of all these replies from now on. False when none of it was being sent. */
  private refuseThinking(messages: ChatMessage[]): boolean {
    if (!supportsAdaptiveThinking(this.model)) return false;
    const replayed = messages.filter((m) => m.role === "assistant" && nativeBlocks(m, this.model, this.refused).some(isThinking));
    for (const m of replayed) this.refused.add(m);
    return replayed.length > 0;
  }

  private async *attempt(req: ModelRequest): AsyncIterable<StreamEvent> {
    const params = this.buildParams(req);
    let stream: ReturnType<Anthropic["beta"]["messages"]["stream"]>;
    try {
      stream = this.client.beta.messages.stream(params, { signal: req.signal });
    } catch (err) {
      throw this.mapError(err);
    }

    let message: Anthropic.Beta.BetaMessage;
    try {
      for await (const ev of stream) {
        if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
          yield { type: "tool_call_start", id: ev.content_block.id, name: ev.content_block.name };
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "text_delta") yield { type: "text", delta: ev.delta.text };
          else if (ev.delta.type === "thinking_delta") yield { type: "reasoning", delta: ev.delta.thinking };
        }
      }
      message = await stream.finalMessage();
    } catch (err) {
      throw this.mapError(err);
    }

    yield fromAnthropicMessage(message, this.model);
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    try {
      for await (const m of this.client.models.list({ limit: 100 }, { signal })) {
        const extra = m as unknown as { max_input_tokens?: number; max_tokens?: number };
        out.push({
          id: m.id,
          description: m.display_name,
          contextWindow: extra.max_input_tokens,
          maxOutputTokens: extra.max_tokens,
          supportsTools: true,
          supportsVision: true,
        });
      }
    } catch (err) {
      throw this.mapError(err);
    }
    return out;
  }

  async modelInfo(signal?: AbortSignal): Promise<ModelInfo> {
    if (this.info) return this.info;
    try {
      const m = await this.client.models.retrieve(this.model, {}, { signal });
      const extra = m as unknown as { max_input_tokens?: number; max_tokens?: number };
      this.info = { id: m.id, contextWindow: this.opts.options.context_window ?? extra.max_input_tokens, maxOutputTokens: extra.max_tokens, supportsTools: true, supportsVision: true };
    } catch {
      // Proxies and older gateways may not implement the Models API.
      const contextWindow = this.opts.options.context_window ?? (/haiku-4-5|claude-3/.test(this.model) ? 200_000 : 1_000_000);
      this.info = { id: this.model, contextWindow, supportsTools: true, supportsVision: true };
    }
    return this.info;
  }
}

const isThinking = (b: ContentBlockParam) => b.type === "thinking" || b.type === "redacted_thinking";
const isThinkingRefusal = (err: unknown) => err instanceof ProviderError && err.opts.status === 400 && /thinking|signature/i.test(err.message);

/** The blocks this model itself wrote for a reply, without thinking that no longer fits the history. Empty when there are none. */
function nativeBlocks(m: AssistantMessage, model: string, refused?: WeakSet<ChatMessage>): ContentBlockParam[] {
  const native = m.native;
  if (native?.provider !== "anthropic" || native.model !== model || !Array.isArray(native.content)) return [];
  const blocks = native.content as ContentBlockParam[];
  // Models with a fixed thinking budget don't check the history, and need the thinking next to its tool call.
  const outdated = supportsAdaptiveThinking(model) && (native.historyChanged || refused?.has(m));
  return outdated ? blocks.filter((b) => !isThinking(b)) : blocks;
}

/** Convert neutral history into Anthropic messages. Tool results and follow-up text share one user turn. */
export function toAnthropicMessages(messages: ChatMessage[], model: string, refused?: WeakSet<ChatMessage>): MessageParam[] {
  const out: MessageParam[] = [];
  let userBlocks: ContentBlockParam[] = [];
  const flushUser = () => {
    if (userBlocks.length) out.push({ role: "user", content: userBlocks });
    userBlocks = [];
  };

  for (const m of messages) {
    if (m.role === "user") {
      for (const img of m.images ?? []) {
        userBlocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType as "image/png", data: img.data } });
      }
      if (m.content.trim()) userBlocks.push({ type: "text", text: m.content });
    } else if (m.role === "tool") {
      userBlocks.push({
        type: "tool_result",
        tool_use_id: safeId(m.toolCallId),
        content: m.content || "(no output)",
        is_error: m.isError || undefined,
      });
    } else {
      flushUser();
      if (!out.length) out.push({ role: "user", content: "(conversation continues)" });
      const own = nativeBlocks(m, model, refused);
      if (own.length) {
        // Replay unchanged: thinking signatures are bound to the exact prior content.
        out.push({ role: "assistant", content: own });
      } else {
        const blocks: ContentBlockParam[] = [];
        if (m.content.trim()) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls) {
          blocks.push({ type: "tool_use", id: safeId(tc.id), name: tc.name, input: (isRecord(tc.input) ? tc.input : {}) as Record<string, unknown> });
        }
        if (!blocks.length) blocks.push({ type: "text", text: "(no response)" });
        out.push({ role: "assistant", content: blocks });
      }
    }
  }
  flushUser();
  if (!out.length || out[0].role !== "user") out.unshift({ role: "user", content: "(start)" });
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function fromAnthropicMessage(msg: Anthropic.Beta.BetaMessage, model: string): Extract<StreamEvent, { type: "done" }> {
  let text = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  for (const block of msg.content as ContentBlock[]) {
    if (block.type === "text") text += block.text;
    else if (block.type === "thinking") reasoning += block.thinking;
    else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
  }

  let stopReason: StopReason;
  switch (msg.stop_reason) {
    case "end_turn":
    case "stop_sequence":
      stopReason = "end_turn";
      break;
    case "tool_use":
      stopReason = "tool_use";
      break;
    case "max_tokens":
    case "model_context_window_exceeded":
      stopReason = "max_tokens";
      break;
    case "refusal":
      stopReason = "refusal";
      break;
    default:
      stopReason = toolCalls.length ? "tool_use" : "other";
  }

  const u = msg.usage;
  const usage: Usage = {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };

  const details = (msg as unknown as { stop_details?: { category?: string | null; explanation?: string | null } | null }).stop_details;
  const stopDetail = stopReason === "refusal" && details ? [details.category, details.explanation].filter(Boolean).join(": ") : undefined;

  const message: AssistantMessage = {
    role: "assistant",
    content: text,
    toolCalls,
    reasoning: reasoning || undefined,
    // Record the model that produced the content; a fallback may have served it.
    // An alias is answered under its dated name, which is still the same model.
    native: { provider: "anthropic", model: msg.model && msg.model.replace(/-\d{8}$/, "") !== model ? msg.model : model, content: msg.content },
  };
  return { type: "done", message, stopReason, usage, stopDetail };
}
