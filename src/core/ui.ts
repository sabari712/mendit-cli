// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Risk } from "../policy/permissions.js";
import type { Switch } from "../models/route.js";
import type { ProviderError } from "../models/types.js";
import type { PlanStep } from "../tools/state.js";
import type { ToolResult } from "../tools/types.js";

/**
 * The contract between the agent core and any front end (interactive TUI,
 * headless/CI printer, tests). The core never writes to the terminal itself.
 */
export interface ApprovalRequest {
  tool: string;
  summary: string;
  reason: string;
  risk: Risk;
  /** Extra detail such as a diff preview or the full command. */
  detail?: string;
  /** Whether "allow for this session" is offered. */
  grantable: boolean;
  grantLabel?: string;
}

export type ApprovalDecision =
  | { action: "once" }
  | { action: "session" }
  | { action: "deny"; feedback?: string }
  /** Stop the whole turn. */
  | { action: "abort" };

export interface ToolCallView {
  id: string;
  name: string;
  label: string;
  /** Nested calls come from subagents. */
  depth: number;
  /** The checked arguments. Missing when they were not valid. */
  input?: unknown;
}

export interface AgentUI {
  onStepStart?(step: number): void;
  onText(delta: string): void;
  onReasoning?(delta: string): void;
  /** The model finished streaming text for this step. */
  onTextEnd?(): void;
  onToolStart(call: ToolCallView): void;
  /** Output of a running command, as it arrives. */
  onToolOutput?(call: ToolCallView, chunk: string): void;
  onToolEnd(call: ToolCallView, result: ToolResult, info: { durationMs: number; denied?: boolean }): void;
  approve(req: ApprovalRequest): Promise<ApprovalDecision>;
  /** Ask the user a free-form question (ask_user tool). null = no answer. */
  ask?(question: string, options?: string[]): Promise<string | null>;
  onPlan?(steps: PlanStep[]): void;
  onNotice(level: "info" | "warn" | "error", message: string): void;
  onRetry?(info: { attempt: number; delayMs: number; error: ProviderError; partialOutput: boolean }): void;
  /** Another key or model took over, or the better one is back. */
  onSwitch?(change: Switch): void;
  onCompaction?(info: { beforeTokens: number; afterTokens: number }): void;
}

/** UI that prints nothing and denies every approval (subagents, tests). */
export class SilentUI implements AgentUI {
  onText(): void {}
  onToolStart(): void {}
  onToolEnd(): void {}
  onNotice(): void {}
  async approve(): Promise<ApprovalDecision> {
    return { action: "deny", feedback: "Approvals are not available here." };
  }
}
