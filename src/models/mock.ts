// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import type { AssistantMessage, ModelInfo, ModelRequest, Provider, StopReason, StreamEvent, ToolCall, Usage } from "./types.js";

export interface MockStep {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ name: string; input: unknown; id?: string }>;
  stopReason?: StopReason;
  usage?: Partial<Usage>;
  /** Throw this error instead of responding (to exercise retry paths). */
  error?: Error;
  /** Wait this long before responding (exercises spinners and interrupts). */
  delayMs?: number;
  /** Delay between streamed text chunks. */
  chunkDelayMs?: number;
}

export type MockScript = Array<MockStep | ((req: ModelRequest) => MockStep)>;

const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(abortError());
      },
      { once: true },
    );
  });
}

/**
 * Load a script for `--provider mock` from MENDIT_MOCK_SCRIPT (a JSON array of
 * steps). Used by the real-terminal end-to-end tests and the README demo.
 */
export function loadMockScriptFromEnv(): MockScript {
  const path = process.env.MENDIT_MOCK_SCRIPT;
  if (!path) return [];
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(data)) throw new Error(`MENDIT_MOCK_SCRIPT must contain a JSON array of steps (${path})`);
  return data as MockStep[];
}

/**
 * Deterministic scripted provider for tests, benchmarks of the harness itself,
 * and `--provider mock` offline demos. Records every request it receives.
 */
export class MockProvider implements Provider {
  readonly kind = "mock" as const;
  readonly requests: ModelRequest[] = [];
  private i = 0;
  private idCounter = 0;

  constructor(
    public readonly name = "mock",
    public readonly model = "mock-1",
    private readonly script: MockScript = [],
    private readonly contextWindow = 200_000,
  ) {}

  async *stream(req: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    const entry = this.script[this.i++];
    const step: MockStep = typeof entry === "function" ? entry(req) : (entry ?? defaultStep(req));
    if (step.delayMs) await sleep(step.delayMs, req.signal);
    if (step.error) throw step.error;
    if (step.reasoning) yield { type: "reasoning", delta: step.reasoning };
    if (step.text) {
      for (const part of step.text.match(/[\s\S]{1,24}/g) ?? []) {
        if (req.signal?.aborted) throw abortError();
        if (step.chunkDelayMs) await sleep(step.chunkDelayMs, req.signal);
        yield { type: "text", delta: part };
      }
    }
    const toolCalls: ToolCall[] = (step.toolCalls ?? []).map((tc) => ({ id: tc.id ?? `mock_${++this.idCounter}`, name: tc.name, input: tc.input }));
    for (const tc of toolCalls) yield { type: "tool_call_start", id: tc.id, name: tc.name };
    const message: AssistantMessage = { role: "assistant", content: step.text ?? "", toolCalls, reasoning: step.reasoning };
    // Like real providers, count tool schemas as input.
    const promptChars = req.system.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools).length;
    yield {
      type: "done",
      message,
      stopReason: step.stopReason ?? (toolCalls.length ? "tool_use" : "end_turn"),
      usage: { inputTokens: Math.ceil(promptChars / 4), outputTokens: Math.ceil((step.text ?? "").length / 4) + 5, ...step.usage },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: this.model, contextWindow: this.contextWindow, supportsTools: true, description: "scripted test model" }];
  }

  async modelInfo(): Promise<ModelInfo> {
    return { id: this.model, contextWindow: this.contextWindow, supportsTools: true, supportsVision: true };
  }

  get callCount(): number {
    return this.i;
  }
}

function defaultStep(req: ModelRequest): MockStep {
  if (req.purpose === "compaction") return { text: "## Summary\nGoal and progress summarized by mock provider." };
  const last = [...req.messages].reverse().find((m) => m.role === "user");
  return {
    text:
      "This is Mendit's offline mock model, so no real AI is connected. " +
      `You said: "${last?.content.slice(0, 80) ?? ""}". Run \`mendit setup\` to connect Anthropic, OpenAI, Gemini, OpenRouter, or a local Ollama model.`,
  };
}
