// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { z } from "zod";
import type { MenditConfig } from "../config/schema.js";
import type { PathMatcher, WorkspaceRoots } from "../policy/paths.js";
import type { PermissionKind, PermissionRequest } from "../policy/permissions.js";
import type { ProcessManager } from "../runtime/process.js";
import type { SandboxRunner } from "../runtime/sandbox.js";
import type { ShellInfo } from "../runtime/shell.js";
import type { CheckpointStore } from "../workspace/checkpoints.js";
import type { ChangeLedger } from "../evidence/ledger.js";
import type { FileTracker, PlanState } from "./state.js";
import type { LspManager } from "../lsp/manager.js";
import type { FormatService } from "./format.js";
import type { ImagePart } from "../models/types.js";

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
}

export interface ToolServices {
  ws: WorkspaceRoots;
  matcher: PathMatcher;
  config: MenditConfig;
  shell: ShellInfo;
  processes: ProcessManager;
  checkpoints: CheckpointStore;
  tracker: FileTracker;
  ledger: ChangeLedger;
  plan: PlanState;
  artifactsDir: string;
  /** The project's own test/check command, if one was detected or configured. */
  verifyCommand?: string;
  /** Secret values that must never appear in tool output sent to the model. */
  secretValues: () => string[];
  skills: () => SkillInfo[];
  loadedInstructions: Set<string>;
  sandbox?: SandboxRunner;
  /** Language servers: diagnostics after edits, navigation. */
  lsp?: LspManager;
  /** Project formatter, run after edits. */
  format?: FormatService;
  /** Ask the user a question mid-task (interactive sessions only). */
  askUser?: (question: string, options?: string[]) => Promise<string | null>;
  /** Images the agent loaded (read_file on an image) to attach to the next model call. */
  pendingImages?: ImagePart[];
  /** Whether the current model can view images. */
  vision?: () => boolean;
  /** Runs a read-only exploration subagent and returns its report. */
  explore?: (task: string, signal: AbortSignal) => Promise<string>;
  /** Called when files change so cached listings are refreshed. */
  onFilesChanged?: () => void;
}

export interface ToolContext {
  services: ToolServices;
  signal: AbortSignal;
  toolCallId: string;
  /** Longest result the model can take; longer ones lose their middle. */
  maxChars?: number;
  /** Shows the user what a command prints while it runs. */
  onOutput?: (chunk: string) => void;
}

export interface FileDiff {
  path: string;
  diff: string;
  added: number;
  removed: number;
  created?: boolean;
  deleted?: boolean;
}

export type ToolDisplay =
  | ({ kind: "diff" } & FileDiff)
  | { kind: "diffs"; files: FileDiff[] }
  | { kind: "command"; exitCode: number | null; durationMs: number; tail: string; timedOut?: boolean }
  | { kind: "text"; text: string };

export interface ToolResult {
  ok: boolean;
  /** What the model sees. */
  content: string;
  /** Richer rendering for the user (diffs, command tails). */
  display?: ToolDisplay;
  /** One-line result summary for the transcript, e.g. "212 lines". */
  summary?: string;
}

export interface Tool<I = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  /** Provider-facing JSON schema when it cannot be derived from `schema` (MCP tools). */
  jsonSchema?: Record<string, unknown>;
  kind: PermissionKind;
  /** Safe to run concurrently with other read-only tools. */
  readOnly: boolean;
  /** Safe to retry automatically after an uncertain failure. */
  idempotent: boolean;
  /** Describe the resources this call touches, for the permission engine. */
  permission(input: I, ctx: ToolContext): PermissionRequest;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
  /** Short label for the transcript, e.g. "src/app.ts (1-200)". */
  label(input: I): string;
}

export function defineTool<I>(tool: Tool<I>): Tool<I> {
  return tool;
}

export const ok = (content: string, extra: Partial<ToolResult> = {}): ToolResult => ({ ok: true, content, ...extra });
export const fail = (content: string, extra: Partial<ToolResult> = {}): ToolResult => ({ ok: false, content, ...extra });
