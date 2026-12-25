// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { z } from "zod";
import type { ToolSpec } from "../models/types.js";
import { fsTools } from "./fs.js";
import { lspTool } from "./lsp-tool.js";
import { metaTools } from "./meta.js";
import { applyPatchTool } from "./patch.js";
import { searchTools } from "./search.js";
import { shellTools } from "./shell.js";
import type { Tool } from "./types.js";
import { webTools } from "./web.js";

/**
 * The tool set is fixed for the lifetime of a session: adding or removing
 * tools mid-session invalidates prompt caches (and, on some providers,
 * reasoning signatures). Modes restrict tools through the permission
 * engine instead of by hiding them.
 */
export class ToolRegistry {
  private tools = new Map<string, Tool<unknown>>();

  constructor(tools: Array<Tool<any>> = []) {
    for (const t of tools) this.add(t);
  }

  add(tool: Tool<any>): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    this.tools.set(tool.name, tool as Tool<unknown>);
  }

  get(name: string): Tool<unknown> | undefined {
    return this.tools.get(name);
  }

  names(filter?: (t: Tool<unknown>) => boolean): string[] {
    return this.list().filter((t) => (filter ? filter(t) : true)).map((t) => t.name);
  }

  list(): Tool<unknown>[] {
    return [...this.tools.values()];
  }

  /** Deterministic provider-facing specs (stable order keeps caches warm). */
  specs(filter?: (t: Tool<unknown>) => boolean): ToolSpec[] {
    return this.list()
      .filter((t) => (filter ? filter(t) : true))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.jsonSchema ?? toJsonSchema(t.schema) }));
  }
}

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete js.$schema;
  if (js.type === "object" && !js.properties) js.properties = {};
  return js;
}

export interface BuiltinToolOptions {
  subagents: boolean;
  web?: boolean;
  lsp?: boolean;
  applyPatch?: boolean;
}

/** Built-in tools. MCP tools are appended at session start. */
export function builtinTools(opts: BuiltinToolOptions): Array<Tool<any>> {
  const tools: Array<Tool<any>> = [...fsTools];
  if (opts.applyPatch) tools.push(applyPatchTool);
  tools.push(...searchTools);
  if (opts.lsp) tools.push(lspTool);
  tools.push(...shellTools);
  if (opts.web) tools.push(...webTools);
  tools.push(...metaTools);
  return opts.subagents ? tools : tools.filter((t) => t.name !== "explore");
}

/** GPT-family models are trained on the apply_patch format; others do better with edit_file. */
export function wantsApplyPatch(setting: "auto" | "on" | "off", model: string): boolean {
  if (setting !== "auto") return setting === "on";
  return /(^|[/:-])(gpt-|o\d|codex)/i.test(model);
}

/** Tools the read-only explorer subagent may use. */
export const EXPLORER_TOOLS = new Set(["read_file", "list_dir", "glob", "grep", "outline", "find_symbol", "repo_map", "lsp", "git_status", "git_diff", "git_log", "run_command", "web_fetch", "web_search"]);
