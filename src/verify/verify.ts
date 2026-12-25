// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { join } from "node:path";
import type { MenditConfig } from "../config/schema.js";
import { redactSecrets, sanitizeEnv } from "../policy/secrets.js";
import { nonInteractiveEnv, runProcess } from "../runtime/process.js";
import type { ShellInfo } from "../runtime/shell.js";
import type { SandboxRunner } from "../runtime/sandbox.js";
import { extractErrorLines, truncateMiddle } from "../util/text.js";
import type { VerifyCommands } from "../workspace/project.js";

export type CheckName = keyof VerifyCommands;
export const CHECK_ORDER: CheckName[] = ["typecheck", "lint", "test", "build"];

export interface CheckResult {
  name: CheckName;
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  output: string;
  errors: string[];
  logPath?: string;
}

export interface VerifyContext {
  root: string;
  shell: ShellInfo;
  config: MenditConfig;
  artifactsDir: string;
  secretValues: () => string[];
  sandbox?: SandboxRunner;
}

/**
 * Deterministic verification: run the project's own checks and report
 * evidence. This is what decides "done", not the model's say-so.
 */
export async function runChecks(
  ctx: VerifyContext,
  verify: VerifyCommands,
  names: CheckName[],
  opts: { signal?: AbortSignal; onStart?: (name: CheckName, command: string) => void; onOutput?: (chunk: string) => void; onEnd?: (r: CheckResult) => void; timeoutMs?: number } = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const { env, removedValues } = sanitizeEnv(process.env, ctx.config.shell.env_passthrough);
  for (const name of names) {
    const command = verify[name];
    if (!command) continue;
    if (opts.signal?.aborted) break;
    opts.onStart?.(name, command);
    const argv = ctx.sandbox ? await ctx.sandbox.argv(command, ctx.root) : undefined;
    const res = await runProcess({
      command,
      cwd: ctx.root,
      shell: ctx.shell,
      env: nonInteractiveEnv(env),
      timeoutMs: opts.timeoutMs ?? 15 * 60_000,
      signal: opts.signal,
      maxOutputChars: 60_000,
      logPath: join(ctx.artifactsDir, "verify", `${Date.now()}-${name}.log`),
      argv,
      onOutput: opts.onOutput,
    });
    const output = redactSecrets(res.output, [...ctx.secretValues(), ...removedValues]);
    const r: CheckResult = {
      name,
      command,
      ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      output,
      errors: res.exitCode === 0 ? [] : extractErrorLines(output, 30),
      logPath: res.logPath,
    };
    results.push(r);
    opts.onEnd?.(r);
  }
  return results;
}

/** Normalized failure evidence handed to the agent for a repair attempt. */
export function failureReport(results: CheckResult[]): string {
  const failed = results.filter((r) => !r.ok);
  const parts = failed.map((r) => {
    const header = `### ${r.name}: \`${r.command}\` — ${r.timedOut ? "timed out" : `exit code ${r.exitCode}`}`;
    const errs = r.errors.length ? `Key error lines:\n${r.errors.join("\n")}\n\n` : "";
    return `${header}\n${errs}Output (tail):\n${truncateMiddle(r.output, 6000, 0.25)}`;
  });
  return `Verification failed (${failed.map((r) => r.name).join(", ")}). Fix the root cause of these failures, then re-run the failing check to confirm.\n\n${parts.join("\n\n")}`;
}
