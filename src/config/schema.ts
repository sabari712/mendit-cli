// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { z } from "zod";

export const PERMISSION_MODES = ["plan", "safe", "balanced", "autonomous"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const Decision = z.enum(["allow", "ask", "deny"]);
export type Decision = z.infer<typeof Decision>;

const RuleMap = z.record(z.string(), Decision);

const ProviderOverride = z.object({
  type: z.enum(["anthropic", "openai-compatible", "ollama", "mock"]).optional(),
  base_url: z.string().optional(),
  api_key_env: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type ProviderOverride = z.infer<typeof ProviderOverride>;

const Hook = z.object({
  /** Regex matched against the tool name (pre_tool / post_tool only). Omit to match all. */
  match: z.string().optional(),
  command: z.string(),
  timeout_ms: z.number().int().positive().max(600_000).optional(),
});
export type HookConfig = z.infer<typeof Hook>;

const McpServer = z.union([
  z.object({
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServer>;

const Price = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
});
export type Price = z.infer<typeof Price>;

export const ConfigSchema = z.object({
  version: z.literal(1).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  mode: z.enum(PERMISSION_MODES).prefault("balanced"),
  providers: z.record(z.string(), ProviderOverride).prefault({}),

  /** Where to continue when the chosen model is out of quota, rate limited, or unreachable. */
  fallback: z
    .object({
      enabled: z.boolean().prefault(true),
      /** "provider:model" entries, tried in this order. */
      models: z.array(z.string().regex(/^[^:\s]+:\S+$/, 'use "provider:model", e.g. "groq:llama-3.3-70b-versatile"')).prefault([]),
    })
    .prefault({}),

  model_options: z
    .object({
      max_tokens: z.number().int().positive().optional(),
      temperature: z.number().min(0).max(2).optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      thinking: z.enum(["auto", "on", "off"]).prefault("auto"),
      show_thinking: z.boolean().prefault(true),
      context_window: z.number().int().positive().optional(),
      /** Ollama only: context length requested from the local runtime. */
      num_ctx: z.number().int().positive().optional(),
      request_timeout_ms: z.number().int().positive().prefault(600_000),
    })
    .prefault({}),

  agent: z
    .object({
      max_steps: z.number().int().positive().max(1000).prefault(80),
      max_verify_retries: z.number().int().min(0).max(10).prefault(3),
      auto_verify: z.boolean().prefault(false),
      subagent_model: z.string().optional(),
      max_subagents: z.number().int().min(0).max(8).prefault(4),
      /** Re-prompt once when the model announces an action but ends its turn without doing it. */
      nudge_unfinished: z.boolean().prefault(true),
      /**
       * What to do when the final answer isn't backed by a passing check of the current code.
       * gate: send the model back (bounded), then report. report: only tell the user.
       */
      evidence: z.enum(["gate", "report"]).prefault("gate"),
    })
    .prefault({}),

  shell: z
    .object({
      /** bash | powershell | cmd | sh | zsh | absolute path. Auto-detected when unset. */
      program: z.string().optional(),
      timeout_ms: z.number().int().positive().max(3_600_000).prefault(120_000),
      max_output_chars: z.number().int().positive().prefault(30_000),
      /** Env vars that would normally be stripped (look like secrets) but should reach commands. */
      env_passthrough: z.array(z.string()).prefault([]),
    })
    .prefault({}),

  permissions: z
    .object({
      read: RuleMap.prefault({}),
      edit: RuleMap.prefault({}),
      shell: RuleMap.prefault({}),
      mcp: RuleMap.prefault({}),
    })
    .prefault({}),

  protected_paths: z
    .object({
      no_read: z.array(z.string()).prefault([]),
      ask_edit: z.array(z.string()).prefault([]),
    })
    .prefault({}),

  verify: z
    .object({
      test: z.string().optional(),
      lint: z.string().optional(),
      typecheck: z.string().optional(),
      build: z.string().optional(),
    })
    .prefault({}),

  compaction: z
    .object({
      enabled: z.boolean().prefault(true),
      /** Fraction of the context window at which old tool outputs are trimmed and, if needed, history is summarized. */
      threshold: z.number().min(0.3).max(0.95).prefault(0.8),
    })
    .prefault({}),

  context: z
    .object({
      instructions: z.boolean().prefault(true),
      max_instruction_chars: z.number().int().positive().prefault(24_000),
      repo_overview: z.boolean().prefault(true),
    })
    .prefault({}),

  hooks: z
    .object({
      session_start: z.array(Hook).prefault([]),
      user_prompt: z.array(Hook).prefault([]),
      pre_tool: z.array(Hook).prefault([]),
      post_tool: z.array(Hook).prefault([]),
      stop: z.array(Hook).prefault([]),
    })
    .prefault({}),

  mcp_servers: z.record(z.string(), McpServer).prefault({}),

  sandbox: z
    .object({
      mode: z.enum(["none", "docker"]).prefault("none"),
      image: z.string().prefault("node:22-bookworm"),
      network: z.enum(["none", "bridge"]).prefault("none"),
      memory: z.string().prefault("4g"),
      cpus: z.string().prefault("2"),
    })
    .prefault({}),

  /** Whole-project snapshots per turn (shadow git repo) so /undo also reverts shell-command changes. */
  snapshots: z.boolean().prefault(true),

  lsp: z
    .object({
      enabled: z.boolean().prefault(true),
      /** How long to wait for diagnostics after an edit before moving on. */
      diagnostics_timeout_ms: z.number().int().positive().max(60_000).prefault(6000),
      /** Custom or overridden servers, e.g. { python: { command: ["pylsp"], extensions: [".py"] } }. */
      servers: z
        .record(
          z.string(),
          z.object({
            command: z.array(z.string()).min(1).optional(),
            extensions: z.array(z.string()).optional(),
            enabled: z.boolean().optional(),
          }),
        )
        .prefault({}),
    })
    .prefault({}),

  format: z
    .object({
      /** Format files after edits with the formatter the project already uses (prettier, biome, ruff, black, gofmt…). */
      enabled: z.boolean().prefault(true),
      /** Explicit formatters by glob, e.g. { "*.py": "black $FILE" }. */
      commands: z.record(z.string(), z.string()).prefault({}),
    })
    .prefault({}),

  web: z
    .object({
      enabled: z.boolean().prefault(true),
      search_provider: z.enum(["auto", "tavily", "brave", "exa", "duckduckgo"]).prefault("auto"),
      /** Domains web_fetch may read without asking (in addition to well-known documentation sites). */
      allow_domains: z.array(z.string()).prefault([]),
    })
    .prefault({}),

  tools: z
    .object({
      /** Multi-file patch tool. auto = offered to models trained on it (GPT family). */
      apply_patch: z.enum(["auto", "on", "off"]).prefault("auto"),
    })
    .prefault({}),

  pricing: z.record(z.string(), Price).prefault({}),

  ui: z
    .object({
      color: z.enum(["auto", "always", "never"]).prefault("auto"),
      unicode: z.enum(["auto", "always", "never"]).prefault("auto"),
      /** The full-screen interface with the code and terminal panes, or plain lines. "auto" picks by terminal. */
      screen: z.enum(["auto", "full", "classic"]).prefault("auto"),
      /** Mouse support in the full-screen interface. */
      mouse: z.boolean().prefault(true),
    })
    .prefault({}),
});

export type MenditConfig = z.infer<typeof ConfigSchema>;
export type RawConfig = z.input<typeof ConfigSchema>;

export function defaultConfig(): MenditConfig {
  return ConfigSchema.parse({});
}

/** Human-friendly rendering of zod validation errors. */
export function formatConfigError(err: z.ZodError, source: string): string {
  const lines = err.issues.slice(0, 10).map((i) => {
    const path = i.path.length ? i.path.join(".") : "(root)";
    return `  • ${path}: ${i.message}`;
  });
  return `Invalid configuration in ${source}:\n${lines.join("\n")}`;
}
