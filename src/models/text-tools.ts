// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { repairJson } from "./json-repair.js";
import type { ChatMessage, ModelRequest, ToolCall, ToolSpec } from "./types.js";

/**
 * Text-based tool-call protocol for models without native function calling,
 * and a fallback parser for models that print tool calls as JSON in text
 * even when native tools were offered (common with small local models).
 */
function textToolProtocol(tools: ToolSpec[]): string {
  const list = tools
    .map((t) => `- ${t.name}: ${t.description.split("\n")[0]}\n  arguments schema: ${JSON.stringify(t.inputSchema)}`)
    .join("\n");
  return [
    "# Tool calling protocol",
    "This model has no native tool calling. To call a tool, reply with ONLY a JSON object on its own, in a ```json code block:",
    '```json\n{"tool": "<tool name>", "arguments": { ... }}\n```',
    "Call one tool per reply. You will receive the result in the next message. When the task is complete, reply normally without JSON.",
    "Available tools:",
    list,
  ].join("\n");
}

/** The same request without native tools: they are described in the prompt, and earlier calls and results become text. */
export function asTextTools(req: ModelRequest): ModelRequest {
  const messages = req.messages.map((m): ChatMessage => {
    if (m.role === "tool") return { role: "user", content: `Result of ${m.toolName}${m.isError ? " (error)" : ""}:\n${m.content}` };
    if (m.role === "user" || !m.toolCalls.length) return m;
    const calls = m.toolCalls.map((tc) => JSON.stringify({ tool: tc.name, arguments: tc.input }));
    return { role: "assistant", content: [m.content, ...calls].join("\n").trim(), toolCalls: [] };
  });
  const system = req.tools.length ? `${req.system}\n\n${textToolProtocol(req.tools)}` : req.system;
  return { ...req, system, messages, tools: [] };
}

let counter = 0;

/**
 * Extract tool calls written as JSON in plain text. Only names in `validNames`
 * are accepted. A code block with more text after it may be an example, so
 * that call is returned with an error for the model instead of being run.
 */
export function extractTextToolCalls(text: string, validNames: Set<string>): { calls: ToolCall[]; remainingText: string } {
  const calls: ToolCall[] = [];
  let remaining = text;

  const consider = (raw: string, whole: string, isExample = false) => {
    const parsed = repairJson(raw);
    let used = false;
    for (const obj of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      const fn = o.function && typeof o.function === "object" ? (o.function as Record<string, unknown>) : undefined;
      const name = o.tool ?? o.name ?? o.tool_name ?? fn?.name;
      const args = o.arguments ?? o.args ?? o.parameters ?? o.input ?? fn?.arguments;
      // Plenty of ordinary JSON has a "name"; only a call also has arguments.
      if (typeof name !== "string" || !validNames.has(name) || (args === undefined && !o.tool)) continue;
      const input = typeof args === "string" ? repairJson(args) : (args ?? {});
      const parseError = isExample
        ? "There was more text after this call, so it was not run. To run it, reply with only the JSON."
        : input === undefined
          ? "The tool arguments were not valid JSON."
          : undefined;
      calls.push({ id: `text_call_${++counter}`, name, input: input ?? {}, ...(parseError ? { parseError } : {}) });
      used = true;
    }
    if (used && !isExample) remaining = remaining.replace(whole, "");
  };

  for (const m of text.matchAll(/```(?:json|tool_call|tool)?\s*\n?([\s\S]*?)```/g)) {
    const after = text.slice(m.index + m[0].length).replace(/```[\s\S]*?```/g, "");
    consider(m[1], m[0], after.trim() !== "");
  }
  if (!calls.length) {
    for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)) consider(m[1], m[0]);
  }
  if (!calls.length) {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) consider(trimmed, trimmed);
  }
  return { calls, remainingText: remaining.trim() };
}
