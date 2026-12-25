// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { ProviderKind } from "./types.js";

/**
 * Known providers. Model lists are discovered live from each provider's
 * /models endpoint during setup; `defaultModel` is only a suggestion.
 */
export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl?: string;
  /** Env vars checked in order for the API key. */
  apiKeyEnv: string[];
  keyRequired: boolean;
  defaultModel?: string;
  /** Regex used to pick a sensible default from a discovered model list. */
  preferModel?: RegExp;
  local?: boolean;
  keyUrl?: string;
  headers?: Record<string, string>;
  /** Asked to check a key, for providers that list their models to anyone. */
  keyCheckUrl?: string;
  /** Whether the endpoint accepts stream_options.include_usage. */
  streamUsage?: boolean;
  /** Takes max_completion_tokens and reasoning_effort (OpenAI proper) instead of max_tokens. */
  maxCompletionTokens?: boolean;
  /** Rejects some JSON-schema keywords in tool definitions. */
  strictSchemaSubset?: boolean;
  note?: string;
}

export const PRESETS: Record<string, ProviderPreset> = {
  anthropic: {
    id: "anthropic",
    label: "Anthropic (Claude)",
    kind: "anthropic",
    apiKeyEnv: ["ANTHROPIC_API_KEY"],
    keyRequired: true,
    defaultModel: "claude-opus-5-6",
    keyUrl: "https://platform.claude.com/settings/keys",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: ["OPENAI_API_KEY"],
    keyRequired: true,
    defaultModel: "gpt-5.5",
    preferModel: /^gpt-5/,
    keyUrl: "https://platform.openai.com/api-keys",
    streamUsage: true,
    maxCompletionTokens: true,
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    keyRequired: true,
    preferModel: /gemini-[\d.]+-(pro|flash)$/,
    keyUrl: "https://aistudio.google.com/apikey",
    streamUsage: true,
    strictSchemaSubset: true,
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter (hundreds of models, some free)",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: ["OPENROUTER_API_KEY"],
    keyRequired: true,
    preferModel: /^anthropic\/claude-(opus|sonnet)/,
    keyUrl: "https://openrouter.ai/keys",
    keyCheckUrl: "https://openrouter.ai/api/v1/key",
    headers: { "HTTP-Referer": "https://github.com/mendit-cli", "X-Title": "Mendit" },
    streamUsage: true,
  },
  ollama: {
    id: "ollama",
    label: "Ollama (local, private, free)",
    kind: "ollama",
    baseUrl: "http://localhost:11434",
    apiKeyEnv: [],
    keyRequired: false,
    local: true,
    note: "Pick a model with tool-calling support (e.g. qwen3, qwen2.5-coder, llama3.1+).",
  },
  lmstudio: {
    id: "lmstudio",
    label: "LM Studio (local)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    apiKeyEnv: [],
    keyRequired: false,
    local: true,
    streamUsage: true,
  },
  groq: {
    id: "groq",
    label: "Groq",
    kind: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: ["GROQ_API_KEY"],
    keyRequired: true,
    streamUsage: true,
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: ["DEEPSEEK_API_KEY"],
    keyRequired: true,
    defaultModel: "deepseek-chat",
    streamUsage: true,
  },
  mistral: {
    id: "mistral",
    label: "Mistral",
    kind: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    apiKeyEnv: ["MISTRAL_API_KEY"],
    keyRequired: true,
    streamUsage: false,
  },
  xai: {
    id: "xai",
    label: "xAI (Grok)",
    kind: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnv: ["XAI_API_KEY"],
    keyRequired: true,
    streamUsage: true,
  },
  qwen: {
    id: "qwen",
    label: "Qwen (Alibaba DashScope)",
    kind: "openai-compatible",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: ["DASHSCOPE_API_KEY"],
    keyRequired: true,
    streamUsage: true,
  },
  together: {
    id: "together",
    label: "Together AI",
    kind: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    apiKeyEnv: ["TOGETHER_API_KEY"],
    keyRequired: true,
    streamUsage: true,
  },
  mock: {
    id: "mock",
    label: "Mock (offline demo / tests)",
    kind: "mock",
    apiKeyEnv: [],
    keyRequired: false,
    defaultModel: "mock-1",
    local: true,
  },
};

/** The known provider behind a base URL, for endpoints configured under another name. */
export function presetForUrl(baseUrl = ""): ProviderPreset | undefined {
  const host = (url = "") => (URL.canParse(url) ? new URL(url).host : "");
  return host(baseUrl) ? Object.values(PRESETS).find((p) => host(p.baseUrl) === host(baseUrl)) : undefined;
}

/** A second and third key can be given as GROQ_API_KEY_2, GROQ_API_KEY_3, … */
export function numberedEnvNames(name: string): string[] {
  return [name, ...Array.from({ length: 8 }, (_, i) => `${name}_${i + 2}`)];
}

/** Every env var name that may hold a provider key (scrubbed from subprocess env and output). */
export function allProviderKeyEnvNames(): string[] {
  return [...new Set(Object.values(PRESETS).flatMap((p) => p.apiKeyEnv))].flatMap(numberedEnvNames);
}
