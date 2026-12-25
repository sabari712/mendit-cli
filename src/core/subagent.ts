// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { ChangeLedger } from "../evidence/ledger.js";
import type { ModelSource } from "../models/route.js";
import { PermissionEngine } from "../policy/permissions.js";
import { EXPLORER_TOOLS, type ToolRegistry } from "../tools/registry.js";
import { FileTracker, PlanState } from "../tools/state.js";
import type { ToolServices } from "../tools/types.js";
import { Agent, type SessionUsage, type TurnResult } from "./agent.js";
import type { AgentUI } from "./ui.js";

/**
 * Services for a subagent. Stateless parts are shared; everything that records
 * what an agent has seen or done is new. Otherwise a file only the subagent
 * read would count as read by the main agent (which could then edit it blind),
 * and the subagent's commands would show up as the main agent's evidence.
 */
export function forkServices(parent: ToolServices): ToolServices {
  return {
    ...parent,
    tracker: new FileTracker(),
    ledger: new ChangeLedger(),
    plan: new PlanState(),
    loadedInstructions: new Set(parent.loadedInstructions),
    pendingImages: [],
    askUser: undefined,
    explore: undefined,
  };
}

export interface SubagentOptions {
  model: ModelSource;
  registry: ToolRegistry;
  services: ToolServices;
  config: MenditConfig;
  ui: AgentUI;
  systemPrompt: string;
  maxSteps: number;
}

/** Run one task in a read-only subagent with its own context, permissions, and records. */
export async function runSubagent(o: SubagentOptions, task: string, signal: AbortSignal): Promise<{ result: TurnResult; usage: SessionUsage }> {
  const agent = new Agent({
    ...o,
    services: forkServices(o.services),
    permissions: new PermissionEngine({ mode: "plan", permissions: o.config.permissions, web: o.config.web }, o.services.matcher, false),
    depth: 1,
    toolFilter: (t) => EXPLORER_TOOLS.has(t.name),
  });
  const result = await agent.runTurn(task, signal);
  return { result, usage: agent.usage };
}

export interface ExplorerOptions extends Omit<SubagentOptions, "model" | "maxSteps"> {
  /** The model to use, asked for at each run because the user can switch models. */
  model: () => Promise<ModelSource>;
  onUsage: (usage: SessionUsage) => void;
}

/** The `explore` tool's service: read-only subagents, a few at a time, whose steps are shown indented. */
export function createExplorer(o: ExplorerOptions): NonNullable<ToolServices["explore"]> {
  const slots = new Slots(o.config.agent.max_subagents);
  const ui: AgentUI = {
    onText: () => undefined,
    onToolStart: (c) => o.ui.onToolStart({ ...c, depth: 1 }),
    onToolEnd: (c, r, i) => o.ui.onToolEnd({ ...c, depth: 1 }, r, i),
    onNotice: () => undefined,
    onSwitch: (change) => o.ui.onSwitch?.(change),
    approve: async () => ({ action: "deny", feedback: "Explorer subagents are read-only." }),
  };
  return (task, signal) =>
    slots.run(signal, async () => {
      const { result, usage } = await runSubagent({ ...o, model: await o.model(), ui, maxSteps: 30 }, task, signal);
      o.onUsage(usage);
      if (result.status === "error") return `Explorer failed: ${result.error?.message ?? "unknown error"}`;
      const report = result.finalText || "(the explorer returned no report)";
      if (result.status === "completed") return report;
      const why = { max_steps: "ran out of steps", aborted: "was interrupted", refused: "declined the task" }[result.status];
      return `[Incomplete: the explorer ${why} before it could finish. What follows is its last message, not a conclusion.]\n\n${report}`;
    });
}

/** Lets a fixed number of tasks run at once; the rest wait their turn. */
export class Slots {
  private waiting: Array<() => void> = [];

  constructor(private free: number) {}

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await this.wait(signal);
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.waiting = this.waiting.filter((w) => w !== start);
        reject(signal.reason);
      };
      if (signal.aborted) return reject(signal.reason);
      this.waiting.push(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
}
