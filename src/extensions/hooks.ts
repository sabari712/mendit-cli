// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { HookConfig, MenditConfig } from "../config/schema.js";
import { sanitizeEnv } from "../policy/secrets.js";
import { killTree } from "../runtime/process.js";
import type { ShellInfo } from "../runtime/shell.js";
import { formatDuration, truncateEnd } from "../util/text.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** How long to keep reading after a hook exits, when a process it started holds the output open. */
const DRAIN_MS = 500;

/**
 * Lifecycle hooks: user-configured commands run at session_start,
 * user_prompt, pre_tool, post_tool, and stop. Each receives a JSON payload
 * on stdin. For pre_tool, exit code 2 blocks the tool call and stderr is
 * shown to the model as the reason. stdout of user_prompt/post_tool hooks
 * is added to the model's context. Hooks are an extension point, not the
 * security boundary: policy is enforced by the permission engine first.
 */
export type HookEvent = "session_start" | "user_prompt" | "pre_tool" | "post_tool" | "stop";

export interface HookOutcome {
  blocked: boolean;
  reason?: string;
  context: string[];
  warnings: string[];
}

export class HookRunner {
  constructor(
    private readonly hooks: MenditConfig["hooks"],
    private readonly shell: ShellInfo,
    private readonly cwd: string,
    private readonly sessionId: string,
  ) {}

  has(event: HookEvent): boolean {
    return this.hooks[event].length > 0;
  }

  async run(event: HookEvent, payload: Record<string, unknown>, toolName?: string): Promise<HookOutcome> {
    const outcome: HookOutcome = { blocked: false, context: [], warnings: [] };
    for (const hook of this.hooks[event]) {
      if (toolName && hook.match) {
        let re: RegExp;
        try {
          re = new RegExp(`^(?:${hook.match})$`);
        } catch {
          outcome.warnings.push(`Invalid hook matcher "${hook.match}"`);
          continue;
        }
        if (!re.test(toolName)) continue;
      }
      const r = await this.exec(hook, { event, session_id: this.sessionId, cwd: this.cwd, ...payload }, payload);
      if (r.code === 2 && event === "pre_tool") {
        outcome.blocked = true;
        outcome.reason = r.stderr.trim() || `Blocked by hook: ${hook.command}`;
        break;
      }
      if (r.timedOut) outcome.warnings.push(`Hook "${hook.command}" timed out after ${formatDuration(hook.timeout_ms ?? DEFAULT_TIMEOUT_MS)}`);
      else if (r.code !== 0) outcome.warnings.push(`Hook "${hook.command}" exited with ${r.code ?? "a signal"}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n")[0]}` : ""}`);
      else if (r.stdout.trim() && (event === "user_prompt" || event === "post_tool" || event === "session_start")) outcome.context.push(truncateEnd(r.stdout.trim(), 4000));
    }
    return outcome;
  }

  private exec(hook: HookConfig, payload: Record<string, unknown>, raw: Record<string, unknown>): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      const { env } = sanitizeEnv(process.env);
      const firstPath = (raw.input as { path?: string } | undefined)?.path;
      const child = spawn(this.shell.path, this.shell.args(hook.command), {
        cwd: this.cwd,
        env: {
          ...env,
          MENDIT_EVENT: String(payload.event),
          MENDIT_SESSION_ID: this.sessionId,
          MENDIT_PROJECT_DIR: this.cwd,
          MENDIT_TOOL: String(raw.tool ?? ""),
          MENDIT_FILE_PATH: firstPath ?? "",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      let drain: NodeJS.Timeout | undefined;
      const finish = (code: number | null, timedOut = false) => {
        clearTimeout(timer);
        clearTimeout(drain);
        // Whatever the hook left running must not keep Mendit alive or fill its memory.
        for (const s of [child.stdout, child.stderr]) {
          s.removeAllListeners("data").resume();
          (s as unknown as Socket).unref?.();
        }
        resolve({ code, stdout, stderr, timedOut });
      };
      const timer = setTimeout(() => {
        killTree(child);
        finish(null, true);
      }, hook.timeout_ms ?? DEFAULT_TIMEOUT_MS);
      child.on("error", (err) => {
        stderr = err.message;
        finish(1);
      });
      // "close" waits for every process holding the output pipe, so a hook that starts a server would never end.
      child.on("exit", (code) => (drain = setTimeout(() => finish(code), DRAIN_MS)));
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });
  }
}
