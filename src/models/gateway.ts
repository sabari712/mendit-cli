// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { setTimeout as sleep } from "node:timers/promises";
import type { MenditConfig } from "../config/schema.js";
import { formatDuration } from "../util/text.js";
import { AnthropicProvider } from "./anthropic.js";
import { cancelled, endedEarly } from "./errors.js";
import { apiKeysFor, keyEnvNames as envNamesFor } from "./keys.js";
import { loadMockScriptFromEnv, MockProvider } from "./mock.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAICompatProvider } from "./openai-compat.js";
import { presetForUrl, PRESETS, type ProviderPreset } from "./presets.js";
import { RepetitionDetector } from "./repetition.js";
import { extractTextToolCalls } from "./text-tools.js";
import { separateThinking } from "./thinking.js";
import { ProviderError, type ModelRequest, type Provider, type ProviderKind, type StreamEvent } from "./types.js";

export interface ProviderSelection {
  name: string;
  kind: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  keySource: "env" | "credentials" | "none";
  keyEnvNames: string[];
  preset?: ProviderPreset;
  headers?: Record<string, string>;
}

export class SetupRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupRequiredError";
  }
}

/** Resolve which provider/model to use and where its key comes from. Throws SetupRequiredError when incomplete. */
export function selectProvider(config: MenditConfig, override: { provider?: string; model?: string } = {}): ProviderSelection {
  const name = override.provider ?? config.provider ?? autodetectProvider();
  if (!name) throw new SetupRequiredError("No model provider is configured yet.");

  const preset = PRESETS[name];
  const custom = config.providers[name];
  const kind = custom?.type ?? preset?.kind;
  if (!kind) {
    throw new SetupRequiredError(
      `Unknown provider "${name}". Use one of: ${Object.keys(PRESETS).join(", ")}, or define it under "providers:" in config.yaml.`,
    );
  }
  const baseUrl = custom?.base_url ?? preset?.baseUrl;
  if (kind === "openai-compatible" && !baseUrl) throw new SetupRequiredError(`Provider "${name}" needs a base_url.`);

  const keyEnvNames = envNamesFor(name, config);
  const key = apiKeysFor(name, config)[0];
  const apiKey = key?.value;
  const keySource = key?.source ?? "none";
  const keyRequired = preset ? preset.keyRequired : kind === "anthropic";
  if (keyRequired && !apiKey) {
    throw new SetupRequiredError(
      `No API key for ${preset?.label ?? name}. Set ${keyEnvNames[0] ?? "the API key env var"} or run \`mendit setup\`.`,
    );
  }

  const model = override.model ?? (override.provider && override.provider !== config.provider ? undefined : config.model) ?? preset?.defaultModel;
  if (!model) throw new SetupRequiredError(`No model selected for ${preset?.label ?? name}. Run \`mendit setup\` or pass --model.`);

  return { name, kind, model, baseUrl, apiKey, keySource, keyEnvNames, preset, headers: { ...preset?.headers, ...custom?.headers } };
}

/** Pick a provider from well-known env vars when none is configured (zero-config start). */
export function autodetectProvider(): string | undefined {
  for (const id of ["anthropic", "openai", "gemini", "openrouter", "deepseek", "groq", "mistral", "xai"]) {
    if (PRESETS[id].apiKeyEnv.some((e) => process.env[e]?.trim())) return id;
  }
  return undefined;
}

export function createProvider(sel: ProviderSelection, config: MenditConfig): Provider {
  const common = { name: sel.name, model: sel.model, apiKey: sel.apiKey, headers: sel.headers, options: config.model_options };
  switch (sel.kind) {
    case "anthropic":
      return new AnthropicProvider({ ...common, baseUrl: sel.baseUrl });
    case "openai-compatible": {
      const known = sel.preset ?? presetForUrl(sel.baseUrl);
      return new OpenAICompatProvider({
        ...common,
        baseUrl: sel.baseUrl!,
        useMaxCompletionTokens: known?.maxCompletionTokens,
        streamUsage: known?.streamUsage,
        strictSchemaSubset: known?.strictSchemaSubset,
      });
    }
    case "ollama":
      return new OllamaProvider({ ...common, baseUrl: sel.baseUrl ?? "http://localhost:11434" });
    case "mock":
      return new MockProvider(sel.name, sel.model, loadMockScriptFromEnv());
  }
}

export interface RetryHooks {
  onRetry?: (info: { attempt: number; delayMs: number; error: ProviderError; partialOutput: boolean }) => void;
  maxAttempts?: number;
  /** Whether another key or model can take over after this error. Then there is no point in waiting for long. */
  elsewhere?: (error: ProviderError) => boolean;
}

type Done = Extract<StreamEvent, { type: "done" }>;

/** The longest wait a provider may ask for in the middle of a turn. Beyond it, the user decides. */
const MAX_WAIT_MS = 65_000;

/**
 * Stream a model step, and make sure it ends in one of three ways: a complete
 * reply, a reply that was cut short and says so, or an error.
 *
 * All retries happen here, because only this function knows what has been
 * shown. A request is repeated only while nothing has: afterwards the partial
 * reply is returned as "interrupted" and the agent continues from it.
 */
export async function* streamStep(provider: Provider, req: ModelRequest, toolNames: Set<string>, hooks: RetryHooks = {}): AsyncIterable<StreamEvent> {
  const baseAttempts = hooks.maxAttempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    const written = { text: "", reasoning: "" };
    const watch = { text: new RepetitionDetector(), reasoning: new RepetitionDetector() };
    let done: Done | undefined;
    try {
      for await (const ev of separateThinking(provider.stream(req))) {
        // An SDK may end a cancelled stream quietly, as if the reply were complete.
        if (req.signal?.aborted) throw cancelled(provider.name);
        if (ev.type === "done") {
          done = normalizeDone(ev, toolNames);
          break;
        }
        yield ev;
        if (ev.type !== "text" && ev.type !== "reasoning") continue;
        written[ev.type] += ev.delta;
        const start = watch[ev.type].push(ev.delta);
        if (start !== undefined) {
          done = cutShort("repetition", { ...written, [ev.type]: beforeRepetition(written[ev.type], start) }, written);
          break; // closes the adapter's stream, which stops the request
        }
      }
      if (!done) throw endedEarly({ provider: provider.name, label: provider.name });
    } catch (raw) {
      const err = raw instanceof ProviderError ? raw : new ProviderError(String((raw as Error)?.message ?? raw), "unknown", { cause: raw });
      if (req.signal?.aborted || err.kind === "aborted") throw cancelled(provider.name);
      const elsewhere = hooks.elsewhere?.(err) ?? false;
      const shown = req.purpose !== "compaction" && written.text.trim() !== "";
      // With another model to go on, a reply that broke off is continued there, whatever broke it off.
      if (!err.retryable && !(shown && elsewhere)) throw err;
      if (shown) {
        done = { ...cutShort("interrupted", written, written), cause: err };
      } else {
        // Rate limits (e.g. free tiers at 5 requests/minute) deserve more patience than transient errors.
        const rateLimited = err.kind === "rate_limit";
        if (elsewhere && (rateLimited || attempt >= 2)) throw err;
        if (attempt >= (rateLimited ? baseAttempts + 2 : baseAttempts)) throw err;
        const delayMs = err.opts.retryAfterMs ?? (rateLimited ? 5000 : 1000) * 2 ** (attempt - 1) + Math.random() * 250;
        if (delayMs > MAX_WAIT_MS) throw new ProviderError(`${err.message} Try again in ${formatDuration(delayMs)}.`, err.kind, err.opts);
        hooks.onRetry?.({ attempt, delayMs, error: err, partialOutput: written.reasoning !== "" });
        await sleep(delayMs, undefined, { signal: req.signal }).catch(() => {
          throw cancelled(provider.name);
        });
        continue;
      }
    }
    yield done;
    return;
  }
}

/** The end of a reply that didn't finish by itself: the part worth keeping, and no tool calls. */
function cutShort(stopReason: "repetition" | "interrupted", keep: { text: string; reasoning: string }, written: { text: string; reasoning: string }): Done {
  return {
    type: "done",
    stopReason,
    message: { role: "assistant", content: keep.text, toolCalls: [], reasoning: keep.reasoning || undefined },
    // Providers count tokens at the end of a stream, so there are no real numbers. Input stays 0, which means unknown.
    usage: { inputTokens: 0, outputTokens: Math.ceil((written.text.length + written.reasoning.length) / 4) },
  };
}

/** The text before a repetition, up to the end of its last whole sentence or line. */
function beforeRepetition(text: string, start: number): string {
  const closing = text.slice(start).match(/^[.!?。！？"'`)*]{0,3}/)![0];
  const kept = text.slice(0, start + closing.length);
  return (kept.match(/^[\s\S]*(?:[.!?:]["'`)*]*(?=\s|$)|[。！？\n])/)?.[0] ?? kept).trimEnd();
}

/** Decide which tool calls in a finished reply count, including those a model wrote as text. */
function normalizeDone(ev: Done, toolNames: Set<string>): Done {
  const { message, stopReason } = ev;
  if (stopReason === "refusal" && message.toolCalls.length) {
    // The calls won't run, and providers reject a history with unanswered calls.
    return { ...ev, message: { ...message, toolCalls: [], native: undefined } };
  }
  const complete = stopReason !== "refusal" && stopReason !== "max_tokens";
  if (!complete || message.toolCalls.length || !toolNames.size || !message.content.includes("{")) return ev;
  const { calls, remainingText } = extractTextToolCalls(message.content, toolNames);
  if (!calls.length) return ev;
  return { ...ev, stopReason: "tool_use", message: { ...message, content: remainingText, toolCalls: calls, native: undefined } };
}
