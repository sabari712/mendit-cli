// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import OpenAI from "openai";
import type { MenditConfig } from "../config/schema.js";
import { apiError, cancelled, connectionProblem, endedEarly, timedOut } from "./errors.js";
import { patientFetch } from "./http.js";
import { repairJson } from "./json-repair.js";
import { asTextTools } from "./text-tools.js";
import {
  ProviderError,
  type AssistantMessage,
  type ChatMessage,
  type JSONSchema,
  type ModelInfo,
  type ModelRequest,
  type Provider,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type Usage,
} from "./types.js";

type ChatParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export interface OpenAICompatOptions {
  name: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  // How this endpoint differs from the others; see ProviderPreset.
  useMaxCompletionTokens?: boolean;
  streamUsage?: boolean;
  strictSchemaSubset?: boolean;
  options: MenditConfig["model_options"];
}

export class OpenAICompatProvider implements Provider {
  readonly kind = "openai-compatible" as const;
  readonly name: string;
  readonly model: string;
  private client: OpenAI;
  private streamUsage: boolean;
  private modelsCache?: ModelInfo[];
  private info?: ModelInfo;

  constructor(private readonly opts: OpenAICompatOptions) {
    this.name = opts.name;
    this.model = opts.model;
    this.streamUsage = opts.streamUsage ?? true;
    this.client = new OpenAI({
      apiKey: opts.apiKey || "not-needed",
      baseURL: opts.baseUrl,
      defaultHeaders: opts.headers,
      maxRetries: 0, // retries are handled by the gateway, which honors provider retry delays
      timeout: opts.options.request_timeout_ms,
      fetch: patientFetch(opts.options.request_timeout_ms),
      logLevel: "off", // it would write to the terminal; every failure is thrown as well
    });
  }

  private mapError(err: unknown): ProviderError {
    if (err instanceof ProviderError) return err;
    const { baseUrl, options } = this.opts;
    const from = { provider: this.name, label: this.name };
    const problem =
      connectionProblem(err) ??
      (err instanceof OpenAI.APIUserAbortError ? "aborted" : err instanceof OpenAI.APIConnectionTimeoutError ? "timeout" : err instanceof OpenAI.APIConnectionError ? "network" : undefined);
    if (problem === "aborted") return cancelled(this.name);
    if (problem === "timeout") return timedOut(from, options.request_timeout_ms);
    if (problem === "network") {
      if (!(err instanceof OpenAI.APIConnectionError)) return endedEarly(from, err);
      const local = /localhost|127\.0\.0\.1/.test(baseUrl);
      const message = local ? `Could not connect to ${baseUrl}. Is the local server running?` : `Could not reach ${this.name} (${baseUrl}): ${err.message}`;
      return new ProviderError(message, "network", { provider: this.name, cause: err });
    }
    if (err instanceof OpenAI.APIError) return apiError(from, { status: err.status, message: err.message, body: err.error, headers: err.headers });
    // The SDK reports a broken event as a plain syntax error.
    if (err instanceof SyntaxError) return new ProviderError(`${this.name} sent a malformed reply.`, "server", { provider: this.name, cause: err });
    return new ProviderError(`${this.name}: ${err instanceof Error ? err.message : String(err)}`, "unknown", { provider: this.name, cause: err });
  }

  buildBody(req: ModelRequest): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming {
    const o = this.opts.options;
    const body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
      model: this.model,
      messages: toOpenAIMessages(req.system, req.messages, this.name),
      stream: true,
    };
    if (this.streamUsage) body.stream_options = { include_usage: true };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({
        type: "function" as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: sanitizeSchema(t.inputSchema, !!this.opts.strictSchemaSubset) as Record<string, unknown>,
        },
      }));
    }
    const maxTokens = req.maxTokens ?? o.max_tokens;
    if (maxTokens) {
      if (this.opts.useMaxCompletionTokens) body.max_completion_tokens = maxTokens;
      else body.max_tokens = maxTokens;
    }
    if (o.temperature !== undefined) body.temperature = o.temperature;
    if (o.effort && this.opts.useMaxCompletionTokens) {
      const map = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" } as const;
      body.reasoning_effort = map[o.effort];
    }
    return body;
  }

  private async open(req: ModelRequest): Promise<AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>> {
    try {
      return await this.client.chat.completions.create(this.buildBody(req), { signal: req.signal });
    } catch (err) {
      // Some OpenAI-compatible servers reject stream_options; ask again without it.
      if (err instanceof OpenAI.BadRequestError && this.streamUsage && /stream_options|include_usage/i.test(err.message)) {
        this.streamUsage = false;
        return this.open(req);
      }
      throw this.mapError(err);
    }
  }

  async *stream(req: ModelRequest): AsyncIterable<StreamEvent> {
    const stream = await this.open(this.info?.supportsTools === false ? asTextTools(req) : req);

    let text = "";
    let reasoning = "";
    let finish: string | null = null;
    let usage: Usage | undefined;
    const acc = new ToolCallAccumulator(new Set(req.tools.map((t) => t.name)));

    try {
      for await (const chunk of stream) {
        if (chunk.usage) usage = mapUsage(chunk.usage);
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta as OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & {
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
        if (delta?.content) {
          text += delta.content;
          yield { type: "text", delta: delta.content };
        }
        const r = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof r === "string" && r) {
          reasoning += r;
          yield { type: "reasoning", delta: r };
        }
        for (const tc of delta?.tool_calls ?? []) {
          const extra = (tc as unknown as { extra_content?: unknown }).extra_content;
          const cur = acc.push({ index: tc.index, id: tc.id, name: tc.function?.name, args: tc.function?.arguments, meta: extra ? { provider: this.name, extra_content: extra } : undefined });
          if (cur.name && !cur.announced) {
            cur.announced = true;
            yield { type: "tool_call_start", id: cur.id, name: cur.name };
          }
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    } catch (err) {
      throw this.mapError(err);
    }

    const calls = acc.list().filter((c) => c.name);
    // Without a finish reason the stream may have been cut anywhere, and half a file must never be
    // written. Some servers never send one, so whatever is certainly complete is still accepted.
    const cut = finish === null && (calls.length ? calls.some((c) => !isJson(c.args)) : !text);
    if (cut || finish === "error") throw endedEarly({ provider: this.name, label: this.name });

    const toolCalls: ToolCall[] = calls.map((c) => {
      const parsed = parseArgs(c.args);
      return { id: c.id, name: c.name, input: parsed.value, parseError: parsed.error, providerMeta: c.meta };
    });

    let stopReason: StopReason;
    if (finish === "length") stopReason = "max_tokens";
    else if (finish === "content_filter") stopReason = "refusal";
    else if (toolCalls.length) stopReason = "tool_use";
    else if (finish === "stop" || usage) stopReason = "end_turn";
    else stopReason = "other";

    const message: AssistantMessage = {
      role: "assistant",
      content: text,
      toolCalls,
      reasoning: reasoning || undefined,
    };
    const stopDetail = finish === null && stopReason === "other" ? `${this.name} ended the reply without saying that it was complete.` : undefined;
    yield { type: "done", message, stopReason, usage: usage ?? { inputTokens: 0, outputTokens: 0 }, stopDetail };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (this.modelsCache) return this.modelsCache;
    const out: ModelInfo[] = [];
    try {
      for await (const m of this.client.models.list({ signal })) {
        const raw = m as unknown as {
          id: string;
          context_length?: number;
          context_window?: number;
          description?: string;
          pricing?: { prompt?: string; completion?: string };
          supported_parameters?: string[];
          architecture?: { input_modalities?: string[] };
        };
        const id = raw.id.replace(/^models\//, "");
        const promptPrice = raw.pricing?.prompt !== undefined ? Number(raw.pricing.prompt) : NaN;
        const completionPrice = raw.pricing?.completion !== undefined ? Number(raw.pricing.completion) : NaN;
        out.push({
          id,
          contextWindow: raw.context_length ?? raw.context_window,
          description: raw.description,
          supportsTools: raw.supported_parameters ? raw.supported_parameters.includes("tools") : undefined,
          supportsVision: raw.architecture?.input_modalities ? raw.architecture.input_modalities.includes("image") : undefined,
          pricing:
            Number.isFinite(promptPrice) && Number.isFinite(completionPrice)
              ? { input: promptPrice * 1_000_000, output: completionPrice * 1_000_000 }
              : undefined,
        });
      }
    } catch (err) {
      throw this.mapError(err);
    }
    this.modelsCache = out;
    return out;
  }

  async modelInfo(signal?: AbortSignal): Promise<ModelInfo> {
    if (this.info) return this.info;
    let found: ModelInfo | undefined;
    try {
      found = (await this.listModels(signal)).find((m) => m.id === this.model);
    } catch {
      /* listing is optional */
    }
    this.info = { id: this.model, supportsTools: true, ...found, contextWindow: this.opts.options.context_window ?? found?.contextWindow ?? 128_000 };
    return this.info;
  }
}

interface AccEntry {
  id: string;
  name: string;
  args: string;
  meta?: unknown;
  announced: boolean;
}

/**
 * Accumulates streamed tool-call deltas. The OpenAI format keys deltas by
 * `index`, but some compatible servers (Gemini) omit the index on parallel
 * calls or repeat the full name in later chunks. Calls are matched by id
 * when present, then by index, and a repeated complete name is not appended.
 */
export class ToolCallAccumulator {
  private entries: AccEntry[] = [];
  private byId = new Map<string, AccEntry>();
  private byIndex = new Map<number, AccEntry>();
  private last?: AccEntry;

  constructor(private readonly toolNames: Set<string>) {}

  push(d: { index?: number; id?: string | null; name?: string | null; args?: string | null; meta?: unknown }): AccEntry {
    let cur: AccEntry | undefined;
    if (d.id) cur = this.byId.get(d.id);
    if (!cur && typeof d.index === "number") {
      const e = this.byIndex.get(d.index);
      // Same index but a different id means a new call (servers that reuse index 0).
      if (e && (!d.id || e.id === d.id || e.id.startsWith("call_auto_"))) cur = e;
    }
    if (!cur && !d.id && typeof d.index !== "number") cur = this.last;
    if (!cur) {
      cur = { id: d.id || `call_auto_${this.entries.length}_${Date.now().toString(36)}`, name: "", args: "", announced: false };
      this.entries.push(cur);
      if (typeof d.index === "number" && !this.byIndex.has(d.index)) this.byIndex.set(d.index, cur);
    }
    if (d.id && cur.id !== d.id && cur.id.startsWith("call_auto_")) cur.id = d.id;
    if (d.id) this.byId.set(d.id, cur);
    if (d.name && !(this.toolNames.has(cur.name) && (d.name === cur.name || this.toolNames.has(d.name)))) cur.name += d.name;
    if (d.args) cur.args += d.args;
    if (d.meta) cur.meta = d.meta;
    this.last = cur;
    return cur;
  }

  list(): AccEntry[] {
    return this.entries;
  }
}

export function toOpenAIMessages(system: string, messages: ChatMessage[], providerName: string): ChatParam[] {
  const out: ChatParam[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.images?.length) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: m.content || "(image)" },
            ...m.images.map((img) => ({ type: "image_url" as const, image_url: { url: `data:${img.mediaType};base64,${img.data}` } })),
          ],
        });
      } else out.push({ role: "user", content: m.content });
    } else if (m.role === "tool") out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content || "(no output)" });
    else {
      const msg: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam = { role: "assistant", content: m.content || null };
      if (m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((tc) => {
          const call: OpenAI.Chat.Completions.ChatCompletionMessageToolCall & { extra_content?: unknown } = {
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) },
          };
          // Echo provider metadata (Gemini thought signatures) only to the same provider.
          const meta = tc.providerMeta as { provider?: string; extra_content?: unknown } | undefined;
          if (meta?.extra_content && meta.provider === providerName) call.extra_content = meta.extra_content;
          return call;
        });
      }
      if (!msg.content && !msg.tool_calls) msg.content = "(no response)";
      out.push(msg);
    }
  }
  return out;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(raw: string): { value: unknown; error?: string } {
  if (!raw.trim()) return { value: {} };
  try {
    return { value: JSON.parse(raw) };
  } catch {
    const repaired = repairJson(raw);
    if (repaired !== undefined) return { value: repaired };
    return { value: {}, error: `Tool arguments were not valid JSON: ${raw.slice(0, 300)}` };
  }
}

function mapUsage(u: OpenAI.Completions.CompletionUsage): Usage {
  const extra = u as unknown as { cost?: number; prompt_tokens_details?: { cached_tokens?: number } };
  const cached = extra.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    outputTokens: u.completion_tokens ?? 0,
    cacheReadTokens: cached,
    reportedCostUsd: typeof extra.cost === "number" ? extra.cost : undefined,
  };
}

/** Drop JSON-schema keywords some OpenAI-compatible endpoints reject. */
export function sanitizeSchema(schema: JSONSchema, strictSubset: boolean): JSONSchema {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema") continue;
      if (strictSubset && (k === "additionalProperties" || k === "default" || k === "$defs" || k === "exclusiveMinimum" || k === "exclusiveMaximum"))
        continue;
      out[k] = walk(v);
    }
    return out;
  };
  return walk(schema) as JSONSchema;
}
