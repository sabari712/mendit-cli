// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "@lydell/node-pty";
import { ScreenEmulator } from "./screen.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CLI = resolve(here, "..", "dist", "cli", "main.js");

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[=>]/g;

/** Minimal environment: no provider keys leak into tests; isolated MENDIT_HOME. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramData", "COMSPEC", "PATHEXT", "WINDIR", "LANG"];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  env.MENDIT_HOME = mkdtempSync(join(tmpdir(), "mendit-pty-home-"));
  // A fresh home dir too, so a developer's own legacy config isn't picked up.
  const home = mkdtempSync(join(tmpdir(), "mendit-pty-userhome-"));
  env.HOME = home;
  env.USERPROFILE = home;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return { ...env, ...extra };
}

export function writeScript(steps: unknown[]): string {
  const p = join(mkdtempSync(join(tmpdir(), "mendit-script-")), "script.json");
  writeFileSync(p, JSON.stringify(steps));
  return p;
}

/** A real pseudo-terminal running the built mendit binary. */
export class Term {
  raw = "";
  exitCode: number | null = null;
  private exited: Promise<number>;
  private proc: pty.IPty;
  /** What a person would see now. */
  readonly screen: ScreenEmulator;

  constructor(args: string[], opts: { cwd: string; env: Record<string, string>; cols?: number; rows?: number }) {
    this.proc = pty.spawn(process.execPath, [CLI, ...args], { name: "xterm-256color", cols: opts.cols ?? 110, rows: opts.rows ?? 40, cwd: opts.cwd, env: opts.env });
    this.screen = new ScreenEmulator(opts.cols ?? 110, opts.rows ?? 40);
    this.proc.onData((d) => {
      this.raw += d;
      this.screen.write(d);
    });
    this.exited = new Promise((r) =>
      this.proc.onExit(({ exitCode }) => {
        this.exitCode = exitCode;
        r(exitCode);
      }),
    );
  }

  get text(): string {
    // Windows may send "move right" instead of spaces.
    return this.raw.replace(/\x1b\[(\d*)C/g, (_, n) => " ".repeat(Number(n || 1))).replace(ANSI, "").replace(/\r/g, "");
  }

  mark(): number {
    return this.text.length;
  }

  async waitFor(pattern: RegExp | string, opts: { from?: number; timeoutMs?: number } = {}): Promise<string> {
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    for (;;) {
      const t = this.text.slice(opts.from ?? 0);
      if (typeof pattern === "string" ? t.includes(pattern) : pattern.test(t)) return t;
      if (this.exitCode !== null) throw new Error(`Process exited (${this.exitCode}) before ${pattern} appeared.\n--- screen ---\n${this.text.slice(-3000)}`);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern}.\n--- screen ---\n${this.text.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Wait until the screen shows something, and return the screen. */
  async see(pattern: RegExp | string, timeoutMs = 20_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { text, updating } = this.screen;
      if (!updating && (typeof pattern === "string" ? text.includes(pattern) : pattern.test(text))) return text;
      if (this.exitCode !== null || Date.now() > deadline) throw new Error(`${this.exitCode !== null ? `Process exited (${this.exitCode})` : "Timed out"} before the screen showed ${pattern}.\n--- screen ---\n${text}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  write(s: string): void {
    this.proc.write(s);
  }

  /** Type text then press Enter, the way a person would. */
  async type(s: string): Promise<void> {
    this.proc.write(s);
    await new Promise((r) => setTimeout(r, 80));
    this.proc.write("\r");
  }

  wait(timeoutMs = 20_000): Promise<number> {
    return Promise.race([this.exited, new Promise<number>((_, rej) => setTimeout(() => rej(new Error(`did not exit\n${this.text.slice(-2000)}`)), timeoutMs))]);
  }

  kill(): void {
    // On Windows node-pty ends every process in the console of this process id. Once Mendit has exited,
    // the id can belong to something else, such as the test runner.
    if (this.exitCode !== null) return;
    try {
      this.proc.kill();
    } catch {
      /* already exited */
    }
  }
}
