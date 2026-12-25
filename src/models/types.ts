// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Provider-neutral message and streaming types. Everything above the model
 * gateway speaks these; adapters translate to and from each wire format.
 */

export type JSONSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JSONSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  /** Set when the model produced arguments that were not valid JSON. */
  parseError?: string;
  /** Provider-specific data that must be echoed back (e.g. Gemini thought signatures). */
  providerMeta?: unknown;
}

export interface ImagePart {
  /** e.g. image/png */
  mediaType: string;
  /** base64-encoded bytes */
  data: string;
  /** where it came from (file path), for display and transcripts */
  name?: string;
}

export interface UserMessage {
  role: "user";
  content: string;
  /** Images for vision-capable models (screenshots, diagrams, UI mockups). */
  images?: ImagePart[];
}

export interface AssistantMessage {
  role: "assistant";
  content: string;
  toolCalls: ToolCall[];
  reasoning?: string;
  /**
   * The provider's raw content for this turn. Replayed verbatim when the next
   * request goes to the same provider+model, so reasoning blocks (e.g. Claude
   * thinking signatures) stay valid and the prompt cache stays warm.
   */
  native?: {
    provider: string;
    model: string;
    content: unknown;
    /** An earlier message was changed after this reply, so reasoning that was signed for the old history is no longer valid. */
    historyChanged?: boolean;
  };
}

export interface ToolResultMessage {
  role: "tool";
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export type ChatMessage = UserMessage | AssistantMessage | ToolResultMessage;

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "refusal"
  /** Stopped by the gateway: the reply was going in circles. */
  | "repetition"
  /** The connection was lost after part of the reply had been shown. */
  | "interrupted"
  | "other";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Cost reported by the provider itself (e.g. OpenRouter), in USD. */
  reportedCostUsd?: number;
}

/** Everything that was sent, cached or not. 0 means the provider gave no counts. */
export const inputTokens = (u: Usage): number => u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);

export interface ModelRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
  /** Lets adapters tune behavior, e.g. skip thinking for a summarization call. */
  purpose?: "agent" | "compaction" | "review" | "probe";
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "done"; message: AssistantMessage; stopReason: StopReason; usage: Usage; stopDetail?: string; /** What broke off an "interrupted" reply. */ cause?: ProviderError; /** Size of the last request, when `usage` covers more than one. */ contextTokens?: number };

export interface ModelInfo {
  id: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  /** USD per 1M tokens when the provider advertises it (OpenRouter). */
  pricing?: { input: number; output: number };
  description?: string;
  /** Size on disk of a model that is installed here. */
  sizeBytes?: number;
}

export interface Provider {
  /** Configured provider name, e.g. "anthropic", "ollama", "my-proxy". */
  readonly name: string;
  readonly kind: ProviderKind;
  readonly model: string;
  stream(req: ModelRequest): AsyncIterable<StreamEvent>;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  /** Capability lookup for the configured model; cached by the adapter. */
  modelInfo(signal?: AbortSignal): Promise<ModelInfo>;
}

export type ProviderKind = "anthropic" | "openai-compatible" | "ollama" | "mock";

export type ProviderErrorKind =
  | "auth"
  | "rate_limit"
  /** Exhausted daily/monthly quota or billing limit: waiting minutes won't help. */
  | "quota"
  | "overloaded"
  | "network"
  | "timeout"
  | "bad_request"
  | "not_found"
  | "context_length"
  | "server"
  | "aborted"
  | "unknown";

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly kind: ProviderErrorKind,
    public readonly opts: { status?: number; retryAfterMs?: number; provider?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "ProviderError";
  }
  /** A timeout is not here: it means many minutes of silence, and the same request would most likely take as long again. */
  get retryable(): boolean {
    return ["rate_limit", "overloaded", "network", "server"].includes(this.kind);
  }
}

/** Collect a stream into its final message (used by non-interactive callers). */
export async function collect(stream: AsyncIterable<StreamEvent>): Promise<Extract<StreamEvent, { type: "done" }>> {
  let done: Extract<StreamEvent, { type: "done" }> | undefined;
  for await (const ev of stream) if (ev.type === "done") done = ev;
  if (!done) throw new ProviderError("Model stream ended without a final message.", "unknown");
  return done;
}
