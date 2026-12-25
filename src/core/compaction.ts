// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { streamStep } from "../models/gateway.js";
import { collect, ProviderError, type ChatMessage, type ImagePart, type ModelInfo, type ModelRequest, type Provider, type Usage } from "../models/types.js";
import { IMAGE_TOKENS } from "../models/images.js";
import { estimateTokens, truncateMiddle } from "../util/text.js";
import { COMPACTION_SYSTEM } from "./prompts.js";

export function messageTokens(m: ChatMessage): number {
  return estimateTokens(messageText(m)) + (m.role === "user" ? (m.images?.length ?? 0) * IMAGE_TOKENS : 0);
}

export function messageText(m: ChatMessage): string {
  if (m.role === "user") return m.content;
  if (m.role === "tool") return m.content;
  return m.content + m.toolCalls.map((t) => JSON.stringify(t.input)).join("");
}

export function estimateConversationTokens(system: string, messages: ChatMessage[], toolSchemaChars: number): number {
  return estimateTokens(system) + Math.ceil(toolSchemaChars / 3.6) + messages.reduce((n, m) => n + messageTokens(m) + 4, 0);
}

export function shouldCompact(tokens: number, info: ModelInfo, threshold: number): boolean {
  const window = info.contextWindow ?? 128_000;
  return tokens > window * threshold;
}

/** The latest steps (assistant message plus its tool results) are never trimmed. */
const KEEP_STEPS = 2;
/** Shorter outputs aren't worth replacing. */
const MIN_TRIM_CHARS = 600;

export interface TrimResult {
  messages: ChatMessage[];
  /** How many tool outputs were replaced. */
  trimmed: number;
  savedTokens: number;
  /** Paths passed to read_file whose contents the model can no longer see. */
  forgottenFiles: string[];
}

/**
 * Replace old, bulky tool outputs with a one-line stub. This costs no model
 * call, so it is tried before summarizing; see ADR-0021.
 */
export function trimToolOutputs(messages: ChatMessage[]): TrimResult {
  const steps = messages.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  const keepFrom = steps.at(-KEEP_STEPS) ?? 0;
  const inputs = new Map(messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => [t.id, t.input] as const) : [])));
  const pathOf = (id: string) => (inputs.get(id) as { path?: unknown } | undefined)?.path;
  const forgotten = new Set<string>();
  let trimmed = 0;
  let savedTokens = 0;
  const out = messages.map((m, i) => {
    if (m.role === "assistant" && m.native && trimmed) return { ...m, native: { ...m.native, historyChanged: true } };
    if (m.role !== "tool") return m;
    const path = m.toolName === "read_file" ? pathOf(m.toolCallId) : undefined;
    if (i >= keepFrom || m.content.length < MIN_TRIM_CHARS) {
      // Still visible, or read again later.
      if (typeof path === "string") forgotten.delete(path);
      return m;
    }
    const lines = m.content.split("\n");
    const stub: ChatMessage = {
      ...m,
      content: `${lines[0].slice(0, 160)}\n[Mendit: the rest of this output (${lines.length - 1} lines) was removed to free up context. Run the tool again if you need it.]`,
    };
    if (typeof path === "string") forgotten.add(path);
    trimmed++;
    savedTokens += messageTokens(m) - messageTokens(stub);
    return stub;
  });
  return { messages: out, trimmed, savedTokens, forgottenFiles: [...forgotten] };
}

/** Render the transcript as plain text for summarization (provider-agnostic, bounded). */
export function renderTranscript(messages: ChatMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") parts.push(`USER:\n${m.content}${m.images?.length ? `\n[${m.images.length} image(s): ${m.images.map((i) => i.name ?? "image").join(", ")}]` : ""}`);
    else if (m.role === "assistant") {
      const calls = m.toolCalls.map((t) => `→ ${t.name}(${truncateMiddle(JSON.stringify(t.input ?? {}), 600)})`).join("\n");
      parts.push(`ASSISTANT:\n${m.content}${calls ? `\n${calls}` : ""}`);
    } else parts.push(`TOOL RESULT (${m.toolName}${m.isError ? ", error" : ""}):\n${truncateMiddle(m.content, 2500)}`);
  }
  let text = parts.join("\n\n");
  // Keep the most recent part when the transcript itself is too large.
  if (text.length > maxChars) text = `[earliest part of the transcript omitted]\n…${text.slice(text.length - maxChars)}`;
  return text;
}

export interface CompactionResult {
  summary: string;
  messages: ChatMessage[];
}

/** Summarize the conversation. Throws when the model returns no summary, so the history isn't replaced with nothing. */
export async function compactConversation(opts: {
  provider: Provider;
  messages: ChatMessage[];
  info: ModelInfo;
  /** The user's latest request. Kept word for word, because a summary may drop or change it. */
  request: string;
  /** Images sent with that request. A summary can't stand in for them. */
  images?: ImagePart[];
  plan: string;
  signal?: AbortSignal;
  onUsage?: (usage: Usage) => void;
  elsewhere?: (error: ProviderError) => boolean;
}): Promise<CompactionResult> {
  const window = opts.info.contextWindow ?? 128_000;
  const maxChars = Math.floor(window * 0.55 * 3.5);
  const transcript = renderTranscript(opts.messages, maxChars);
  const summarize: ModelRequest = {
    system: COMPACTION_SYSTEM,
    messages: [{ role: "user", content: `Summarize this session transcript.\n\n<transcript>\n${transcript}\n</transcript>` }],
    tools: [],
    maxTokens: Math.min(8000, Math.max(1500, Math.floor(window * 0.08))),
    signal: opts.signal,
    purpose: "compaction",
  };
  const done = await collect(streamStep(opts.provider, summarize, new Set(), { elsewhere: opts.elsewhere }));
  opts.onUsage?.(done.usage);
  const summaryBody = done.message.content.trim();
  if (!summaryBody || done.stopReason === "refusal") throw new ProviderError("the model returned no summary", "unknown");
  const request = opts.request ? `## The user's latest request, word for word\n${truncateMiddle(opts.request, Math.min(8000, Math.floor(window * 0.35)))}\n\n` : "";
  const planNote = opts.plan && opts.plan !== "(no plan)" ? `\n\n## Plan checklist\n${opts.plan}` : "";
  const summary = `[Mendit: earlier conversation was summarized to free up context. Continue from this summary; re-read files before editing them.]\n\n${request}${summaryBody}${planNote}`;
  return { summary, messages: [{ role: "user", content: summary, ...(opts.images?.length ? { images: opts.images } : {}) }] };
}
