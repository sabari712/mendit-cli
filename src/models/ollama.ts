// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { apiError, cancelled, connectionProblem, endedEarly, timedOut } from "./errors.js";
import { patientFetch } from "./http.js";
import { asTextTools, extractTextToolCalls } from "./text-tools.js";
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

/**
 * Native Ollama adapter (/api/chat). We avoid Ollama's OpenAI-compatible
 * endpoint because it cannot set num_ctx: the default context is small
 * enough that the system prompt and tool schemas get silently truncated,
 * which is the main reason local models "forget" how to use tools.
 */
export interface OllamaOptions {
  name: string;
  model: string;
  baseUrl: string;
  /** For a remote Ollama behind an authenticating proxy. */
  apiKey?: string;
  headers?: Record<string, string>;
  options: MenditConfig["model_options"];
}

interface OllamaShow {
  template?: string;
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  details?: { parameter_size?: string; quantization_level?: string; family?: string };
}

interface OllamaChunk {
  error?: string;
  message?: { content?: string; thinking?: string; tool_calls?: Array<{ id?: string; function: { name: string; arguments: unknown } }> };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaReply {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage: Usage;
  doneReason?: string;
}

const DEFAULT_NUM_CTX = 16_384;
/**
 * Ollama's own default is unlimited. The gateway stops a reply that repeats
 * itself in the text, but Ollama buffers tool calls, so a loop inside one is
 * silent and only this limit ends it.
 */
const DEFAULT_NUM_PREDICT = 8192;

/** The prompt for a reply ends inside an open <think> tag, whatever is asked for. */
const ALWAYS_THINKS = /<think>\s*(?:\{\{-?\s*end\s*-?\}\}\s*)*$/;

export class OllamaProvider implements Provider {
  readonly kind = "ollama" as const;
  readonly name: string;
  readonly model: string;
  private baseUrl: string;
  private fetch: typeof fetch;
  private headers: Record<string, string>;
  private show?: OllamaShow;
  private info?: ModelInfo;

  constructor(private readonly opts: OllamaOptions) {
    this.name = opts.name;
    this.model = opts.model;
    this.baseUrl = (process.env.OLLAMA_HOST && opts.baseUrl === "http://localhost:11434" ? normalizeHost(process.env.OLLAMA_HOST) : opts.baseUrl).replace(
      /\/+$/,
      "",
    );
    this.fetch = patientFetch(opts.options.request_timeout_ms);
    this.headers = { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.headers };
  }

  /** Name used in messages. */
  private get from() {
    return { provider: this.name, label: "Ollama" };
  }

  private connectionError(err: unknown): ProviderError | undefined {
    const problem = connectionProblem(err);
    if (problem === "timeout") return timedOut(this.from, this.opts.options.request_timeout_ms);
    if (problem === "aborted") return cancelled(this.name);
    return undefined;
  }

  private async request(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: this.headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw (
        this.connectionError(err) ??
        new ProviderError(`Ollama is not reachable at ${this.baseUrl}. Start it with \`ollama serve\` (or open the Ollama app).`, "network", { provider: this.name, cause: err })
      );
    }
    if (res.ok) return res;
    if (res.status === 404) {
      throw new ProviderError(`Ollama model "${this.model}" is not installed. Run: ollama pull ${this.model}`, "not_found", { status: 404, provider: this.name });
    }
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      message = JSON.parse(text).error ?? text;
    } catch {
      /* plain text */
    }
    throw apiError(this.from, { status: res.status, message, headers: res.headers });
  }

  private async getShow(signal?: AbortSignal): Promise<OllamaShow> {
    if (this.show) return this.show;
    try {
      const res = await this.request("/api/show", { model: this.model }, signal);
      this.show = (await res.json()) as OllamaShow;
    } catch (err) {
      if (err instanceof ProviderError && (err.kind === "not_found" || err.kind === "network")) throw err;
      this.show = {};
    }
    return this.show;
  }

  async modelInfo(signal?: AbortSignal): Promise<ModelInfo> {
    if (this.info) return this.info;
    const show = await this.getShow(signal);
    const ctxEntry = Object.entries(show.model_info ?? {}).find(([k]) => k.endsWith(".context_length"));
    const trained = typeof ctxEntry?.[1] === "number" ? (ctxEntry[1] as number) : undefined;
    const numCtx = this.numCtx(trained);
    this.info = {
      id: this.model,
      contextWindow: numCtx,
      supportsTools: show.capabilities ? show.capabilities.includes("tools") : true,
      supportsVision: show.capabilities?.includes("vision"),
      description: [show.details?.parameter_size, show.details?.quantization_level].filter(Boolean).join(" "),
    };
    return this.info;
  }

  private numCtx(trained?: number): number {
    const wanted = this.opts.options.num_ctx ?? this.opts.options.context_window ?? DEFAULT_NUM_CTX;
    return trained ? Math.min(wanted, trained) : wanted;
  }

  private buildBody(req: ModelRequest, info: ModelInfo): Record<string, unknown> {
    const o = this.opts.options;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: toOllamaMessages(req.system, req.messages),
      stream: true,
      options: {
        num_ctx: info.contextWindow,
        num_predict: req.maxTokens ?? o.max_tokens ?? DEFAULT_NUM_PREDICT,
        ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
      },
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (this.show?.capabilities?.includes("thinking")) {
      // Measured on an 8 GB GPU: thinking was ~80% of output tokens and ~5x step latency
      // for routine edits. Local default is off; `thinking: on` opts in.
      // Some models always think (e.g. qwen3:4b). Asked not to, Ollama sends the thoughts as the answer.
      body.think = ALWAYS_THINKS.test(this.show.template ?? "") || (o.thinking === "on" && req.purpose !== "compaction");
    }
    return body;
  }

  async *stream(req: ModelRequest): AsyncIterable<StreamEvent> {
    const info = await this.modelInfo(req.signal);
    const native = info.supportsTools !== false;
    let contextTokens: number | undefined;
    let r = yield* this.once(native ? req : asTextTools(req), info);
    const lost = !r.text.trim() && !r.toolCalls.length && r.usage.outputTokens >= 8 && r.doneReason !== "length";
    if (native && req.tools.length && lost) {
      // Ollama's tool-call parser sometimes discards a call it fails to parse
      // (seen with qwen3: ~80 tokens generated, nothing returned). Ask again
      // without native tools; the gateway parses the call from the text.
      const first = r.usage;
      r = yield* this.once(asTextTools(req), info, new Set(req.tools.map((t) => t.name)));
      contextTokens = r.usage.inputTokens;
      r.usage = { inputTokens: first.inputTokens + r.usage.inputTokens, outputTokens: first.outputTokens + r.usage.outputTokens };
    }
    const stopReason: StopReason = r.toolCalls.length ? "tool_use" : r.doneReason === "length" ? "max_tokens" : "end_turn";
    const message: AssistantMessage = { role: "assistant", content: r.text, toolCalls: r.toolCalls, reasoning: r.reasoning || undefined };
    yield { type: "done", message, stopReason, usage: r.usage, contextTokens };
  }

  /**
   * One /api/chat request. With `expectCall`, text that may turn out to be a
   * call to one of these tools is held back, so it isn't shown as an answer.
   */
  private async *once(req: ModelRequest, info: ModelInfo, expectCall?: Set<string>): AsyncGenerator<StreamEvent, OllamaReply> {
    const res = await this.request("/api/chat", this.buildBody(req, info), req.signal);
    const r: OllamaReply = { text: "", reasoning: "", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
    let shown = 0;
    let finished = false;
    try {
      for await (const line of lines(res)) {
        let part: OllamaChunk;
        try {
          part = JSON.parse(line);
        } catch {
          continue;
        }
        if (part.error) throw new ProviderError(`Ollama: ${part.error}`, "server", { provider: this.name });
        const m = part.message;
        if (m?.thinking) {
          r.reasoning += m.thinking;
          yield { type: "reasoning", delta: m.thinking };
        }
        if (m?.content) {
          r.text += m.content;
          if (!expectCall || !/^\s*($|[<{`])/.test(r.text)) {
            yield { type: "text", delta: r.text.slice(shown) };
            shown = r.text.length;
          }
        }
        for (const tc of m?.tool_calls ?? []) {
          const id = tc.id || `call_${r.toolCalls.length}_${Date.now().toString(36)}`;
          let input = tc.function.arguments;
          if (typeof input === "string") {
            try {
              input = JSON.parse(input);
            } catch {
              /* keep as string; the tool validator reports it */
            }
          }
          r.toolCalls.push({ id, name: tc.function.name, input });
          yield { type: "tool_call_start", id, name: tc.function.name };
        }
        if (part.done) {
          finished = true;
          r.doneReason = part.done_reason;
          r.usage = { inputTokens: part.prompt_eval_count ?? 0, outputTokens: part.eval_count ?? 0 };
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw this.connectionError(err) ?? endedEarly(this.from, err);
    }
    if (!finished) throw endedEarly(this.from);
    if (shown < r.text.length && !extractTextToolCalls(r.text, expectCall!).calls.length) yield { type: "text", delta: r.text.slice(shown) };
    return r;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res = await this.request("/api/tags", undefined, signal);
    const data = (await res.json()) as { models?: Array<{ name: string; size?: number; details?: { parameter_size?: string; quantization_level?: string } }> };
    return (data.models ?? []).map((m) => ({
      id: m.name,
      description: [m.details?.parameter_size, m.details?.quantization_level, m.size ? `${(m.size / 1e9).toFixed(1)} GB` : ""]
        .filter(Boolean)
        .join(" · "),
      sizeBytes: m.size,
    }));
  }
}

function normalizeHost(h: string): string {
  if (/^https?:\/\//.test(h)) return h;
  if (/^[\d.]+$|^[^:]+$/.test(h)) return `http://${h}:11434`;
  return `http://${h}`;
}

/** The non-empty lines of a response, as they arrive. The last one may lack a line break. */
async function* lines(res: Response): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const part of parts) if (part.trim()) yield part;
  }
  if (rest.trim()) yield rest;
}

function toOllamaMessages(system: string, messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "tool") out.push({ role: "tool", content: m.content, tool_name: m.toolName });
    else if (m.role === "user") out.push({ role: "user", content: m.content, ...(m.images?.length ? { images: m.images.map((i) => i.data) } : {}) });
    else {
      const calls = m.toolCalls.map((tc) => ({ function: { name: tc.name, arguments: tc.input ?? {} } }));
      out.push({ role: "assistant", content: m.content, ...(calls.length ? { tool_calls: calls } : {}) });
    }
  }
  return out;
}
