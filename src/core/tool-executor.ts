// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { classifyCheck } from "../evidence/checks.js";
import type { HookRunner } from "../extensions/hooks.js";
import type { ToolCall, ToolResultMessage } from "../models/types.js";
import type { CommandAnalysis } from "../policy/commands.js";
import type { PermissionEngine, PermissionRequest, PermissionResult } from "../policy/permissions.js";
import type { AuditLog } from "../storage/audit.js";
import type { SessionFile } from "../storage/sessions.js";
import { previewEdit } from "../tools/preview.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Tool, ToolResult, ToolServices } from "../tools/types.js";
import { oneLine, truncateMiddle } from "../util/text.js";
import type { AgentUI, ToolCallView } from "./ui.js";

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  services: ToolServices;
  permissions: PermissionEngine;
  ui: AgentUI;
  session?: SessionFile;
  hooks?: HookRunner;
  audit?: AuditLog;
  /** 0 for the main agent, 1+ for subagents (affects display nesting). */
  depth: number;
  /** Restrict which tools are offered (subagents). */
  toolFilter?: (tool: Tool<unknown>) => boolean;
  /** Largest tool result the current model can take. */
  maxResultChars: () => number;
}

interface Prepared {
  call: ToolCall;
  view: ToolCallView;
  tool?: Tool<unknown>;
  input?: unknown;
  sig?: string;
  /** Set when the call must not run; becomes the tool result. */
  blocked?: string;
  /** Blocked by a person, a policy, or a hook, not by a mistake in the call. */
  refused?: boolean;
  perm?: PermissionResult;
  approvedBy?: "policy" | "rule" | "session" | "user";
}

/**
 * Runs the tool calls of one model step: validate, check policy, ask for
 * approval, run hooks, execute, and turn every outcome into a tool result.
 * It also remembers failures, so an identical failing call isn't repeated
 * forever.
 */
export class ToolExecutor {
  consecutiveFailures = 0;
  /** Failing calls by signature; `version` is the ledger version when they last failed. */
  private failedCalls = new Map<string, { count: number; error: string; version: number }>();

  constructor(private readonly o: ToolExecutorOptions) {}

  startTurn(): void {
    this.failedCalls.clear();
    this.consecutiveFailures = 0;
  }

  /** Every call gets exactly one result, in the order of the calls, whatever goes wrong. */
  async execute(calls: ToolCall[], signal: AbortSignal): Promise<{ results: ToolResultMessage[]; abort: boolean }> {
    // Phase 1: validate, check policy, ask for approval — in order, before anything runs.
    const prepared: Prepared[] = [];
    let abort = false;
    for (const call of calls) {
      const p: Prepared = { call, view: { id: call.id, name: call.name, label: "", depth: this.o.depth } };
      if (!abort && !signal.aborted) {
        try {
          abort = (await this.prepare(p, prepared, signal)) === "stop";
        } catch (err) {
          p.blocked = `This call could not be prepared, so it did not run: ${(err as Error).message}`;
        }
      }
      prepared.push(p);
    }
    // "Stop" is about the whole step, including calls that were already approved.
    if (abort || signal.aborted) for (const p of prepared) if (!p.blocked) refuse(p, "Cancelled: the user stopped this turn before the tool ran.");

    // Phase 2: execute in order; consecutive read-only calls run concurrently.
    const results: ToolResultMessage[] = [];
    while (results.length < prepared.length) {
      const next = prepared.slice(results.length);
      const parallel = next.findIndex((p) => !p.tool?.readOnly || p.blocked);
      const batch = next.slice(0, parallel < 0 ? next.length : Math.max(1, parallel));
      results.push(...(await Promise.all(batch.map((p) => this.runOne(p, signal)))));
    }
    return { results, abort };
  }

  /** Decide whether a call may run. Sets `blocked` if not; returns "stop" when the user ended the turn. */
  private async prepare(p: Prepared, earlier: Prepared[], signal: AbortSignal): Promise<"stop" | undefined> {
    const { registry, permissions, ui, services } = this.o;
    const { call } = p;
    const tool = registry.get(call.name);
    if (!tool || (this.o.toolFilter && !this.o.toolFilter(tool))) {
      p.blocked = `Unknown tool "${call.name}". Available tools: ${registry.names(this.o.toolFilter).join(", ")}.`;
      return;
    }
    if (call.parseError) {
      p.blocked = `${call.parseError}\nSend the tool call again with valid JSON arguments.`;
      return;
    }
    const parsed = tool.schema.safeParse(call.input ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`);
      p.blocked = `Invalid arguments for ${tool.name}:\n${issues.join("\n")}\nFix the arguments and call the tool again.`;
      return;
    }
    p.tool = tool;
    p.input = p.view.input = parsed.data;
    try {
      p.view.label = tool.label(parsed.data);
    } catch {
      p.view.label = "";
    }
    p.sig = `${tool.name}:${stableStringify(parsed.data)}`;
    // An earlier call of this step may change the project first, so then it is decided just before running.
    if (!earlier.some((e) => !e.blocked && !e.tool?.readOnly)) p.blocked = this.repeatedFailure(p);
    if (p.blocked) return;

    let req: PermissionRequest;
    try {
      req = tool.permission(parsed.data, { services, signal, toolCallId: call.id });
    } catch (err) {
      p.blocked = `Could not evaluate permissions: ${(err as Error).message}`;
      return;
    }
    const perm = permissions.evaluate(req);
    p.perm = perm;
    this.o.session?.event("policy", { tool: tool.name, decision: perm.decision, source: perm.source, risk: perm.risk, reason: perm.reason });

    const declined = (message: string) => {
      services.ledger.deniedActions++;
      if (req.command && classifyCheck(req.command, services.verifyCommand)) services.ledger.checkDeclined = true;
      refuse(p, message);
      this.audit(tool.name, req.summary, perm, "denied");
    };
    if (perm.decision === "deny") {
      declined(`Permission denied: ${perm.reason}. Do not retry this or work around it; choose another approach or ask the user.`);
      return;
    }
    if (perm.decision === "ask") {
      const detail = await previewEdit(tool.name, parsed.data, services).catch(() => undefined);
      const decision = await ui.approve({
        tool: tool.name,
        summary: req.summary,
        reason: perm.reason,
        risk: perm.risk,
        detail: detail ?? (req.analysis ? req.command : undefined),
        grantable: perm.sessionKeys.length > 0,
        grantLabel: grantLabel(perm.sessionKeys, req.analysis),
      });
      this.o.session?.event("approval", { tool: tool.name, summary: oneLine(req.summary, 200), action: decision.action });
      if (decision.action === "abort") {
        refuse(p, "Cancelled: the user stopped this turn.");
        this.audit(tool.name, req.summary, perm, "denied");
        return "stop";
      }
      if (decision.action === "deny") {
        declined(`The user declined this action${decision.feedback ? ` and said: "${decision.feedback}"` : ""}. Do not retry it; adjust your approach or ask the user.`);
        return;
      }
      if (decision.action === "session") permissions.grant(perm.sessionKeys);
      p.approvedBy = "user";
    } else {
      p.approvedBy = perm.source === "rule" ? "rule" : perm.source === "session" ? "session" : "policy";
    }

    if (this.o.hooks?.has("pre_tool")) {
      const h = await this.o.hooks.run("pre_tool", { tool: tool.name, input: parsed.data }, tool.name);
      for (const w of h.warnings) ui.onNotice("warn", w);
      if (h.blocked) refuse(p, `Blocked by a pre_tool hook: ${h.reason}`);
    }
  }

  /** Why this call is a pointless repeat, if it is one. Re-running a failing test after an edit is not. */
  private repeatedFailure(p: Prepared): string | undefined {
    const prior = p.sig ? this.failedCalls.get(p.sig) : undefined;
    if (!prior || prior.count < 2 || prior.version !== this.o.services.ledger.version) return undefined;
    return (
      `You already made this exact ${p.call.name} call ${prior.count} times in this turn and it failed each time (last error: ${oneLine(prior.error, 200)}). ` +
      "Repeating it will not help. Change the approach: re-read the relevant lines, rewrite the whole function or file with write_file, or explain the blocker to the user."
    );
  }

  private async runOne(p: Prepared, signal: AbortSignal): Promise<ToolResultMessage> {
    p.blocked ??= this.repeatedFailure(p);
    const msg = await this.runOneInner(p, signal);
    if (msg.isError) {
      this.consecutiveFailures++;
      if (p.sig && !p.blocked) {
        const prev = this.failedCalls.get(p.sig);
        const version = this.o.services.ledger.version;
        this.failedCalls.set(p.sig, { count: prev && prev.version === version ? prev.count + 1 : 1, error: msg.content, version });
      }
    } else this.consecutiveFailures = 0;
    return msg;
  }

  private async runOneInner(p: Prepared, signal: AbortSignal): Promise<ToolResultMessage> {
    const { ui, services } = this.o;
    const started = Date.now();
    if (p.blocked || !p.tool) {
      const result: ToolResult = { ok: false, content: p.blocked ?? "Tool unavailable." };
      ui.onToolEnd(p.view, result, { durationMs: 0, denied: !!p.refused });
      return { role: "tool", toolCallId: p.call.id, toolName: p.call.name, content: result.content, isError: true };
    }
    if (signal.aborted) {
      return { role: "tool", toolCallId: p.call.id, toolName: p.call.name, content: "Cancelled by the user before running.", isError: true };
    }
    ui.onToolStart(p.view);
    const tool = p.tool;
    const run = () => tool.run(p.input, { services, signal, toolCallId: p.call.id, maxChars: this.o.maxResultChars(), onOutput: (chunk) => ui.onToolOutput?.(p.view, chunk) });
    let result: ToolResult;
    try {
      // Edit tools record the files they change; whatever else may change files has to be watched for undo.
      result = tool.readOnly || tool.kind === "edit" ? await run() : await services.checkpoints.during(run);
    } catch (err) {
      result = { ok: false, content: `Tool ${p.tool.name} failed unexpectedly: ${(err as Error).message}` };
    }
    if (this.o.hooks?.has("post_tool")) {
      try {
        const hooks = this.o.hooks;
        // Undo treats what a hook changes like what a command changes.
        const h = await services.checkpoints.during(() => hooks.run("post_tool", { tool: tool.name, input: p.input, ok: result.ok, output: result.content.slice(0, 4000) }, tool.name));
        for (const w of h.warnings) ui.onNotice("warn", w);
        if (h.context.length) result = { ...result, content: `${result.content}\n\n[post_tool hook output]\n${h.context.join("\n")}` };
      } catch (err) {
        // The tool did run; its result must still reach the model.
        ui.onNotice("warn", `A post_tool hook failed: ${(err as Error).message}`);
      }
    }
    const durationMs = Date.now() - started;
    ui.onToolEnd(p.view, result, { durationMs });
    this.o.session?.event("tool", { name: p.tool.name, label: p.view.label, ok: result.ok, ms: durationMs, chars: result.content.length, approvedBy: p.approvedBy });
    if (p.tool.kind !== "read" && p.tool.kind !== "meta") {
      this.audit(p.tool.name, p.view.label, p.perm, p.approvedBy ?? "policy", result.ok, durationMs);
    }
    const max = this.o.maxResultChars();
    const content = result.content.length > max ? `${truncateMiddle(result.content, max, 0.5)}\n[Output truncated to fit the context window.]` : result.content;
    return { role: "tool", toolCallId: p.call.id, toolName: p.tool.name, content, isError: !result.ok };
  }

  private audit(tool: string, summary: string, perm: PermissionResult | undefined, approvedBy: "policy" | "rule" | "session" | "user" | "denied", ok?: boolean, durationMs?: number) {
    this.o.audit?.record({
      ts: new Date().toISOString(),
      session: this.o.session?.id ?? "-",
      project: this.o.services.ws.root,
      tool,
      summary,
      decision: perm?.decision ?? "allow",
      approvedBy,
      reason: perm?.reason ?? "",
      ok,
      durationMs,
    });
  }
}

function refuse(p: Prepared, message: string): void {
  p.blocked = message;
  p.refused = true;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function grantLabel(keys: string[], analysis?: CommandAnalysis): string | undefined {
  if (!keys.length) return undefined;
  if (keys.includes("edit:*")) return "allow all file edits this session";
  const shell = keys.filter((k) => k.startsWith("shell:")).map((k) => k.slice(6));
  if (shell.length) {
    const exact = (k: string) => analysis?.segments.some((s) => s.key === k && s.keyIsExact);
    const similar = shell.filter((k) => !exact(k)).map((k) => `"${k} …"`);
    const only = shell.filter(exact).map((k) => `"${k}"`);
    return `allow ${[similar.length ? `${similar.join(", ")} commands` : "", only.length ? `exactly ${only.join(", ")}` : ""].filter(Boolean).join(" and ")} this session`;
  }
  if (keys[0].startsWith("mcp:")) return `allow ${keys[0].slice(4)} this session`;
  if (keys[0].startsWith("edit:path:")) return `allow edits to ${keys.map((k) => k.slice(10)).join(", ")} this session`;
  if (keys[0].startsWith("read:")) return "allow reading these paths this session";
  return "allow for this session";
}
