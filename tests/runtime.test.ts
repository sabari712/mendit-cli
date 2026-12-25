// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProcessManager, nonInteractiveEnv, runProcess, type RunOptions } from "../src/runtime/process.js";
import { resolveShell } from "../src/runtime/shell.js";
import { tempProject } from "./helpers.js";

const cwd = tempProject();
const base = { cwd, shell: resolveShell(), env: nonInteractiveEnv(process.env), timeoutMs: 20_000, maxOutputChars: 10_000 };
/** Run a Node one-liner directly, so the tests don't depend on the shell's own quoting. */
const node = (code: string, over: Partial<RunOptions> = {}) => runProcess({ ...base, command: "node", argv: { file: process.execPath, args: ["-e", code] }, ...over });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Starts a child that outlives its parent and keeps the inherited output pipe open. */
const leaveChild = (ms: number, parentEnd: string) =>
  `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, ${ms})"], { stdio: "inherit" }); console.log("pid=" + c.pid); ${parentEnd}`;
const pidIn = (s: string) => Number(/pid=(\d+)/.exec(s)?.[1]);

describe("runProcess", () => {
  it("returns when the command has finished even if a child it left behind holds the output open", async () => {
    const started = Date.now();
    const r = await runProcess({ ...base, command: "sleep 9 & echo hi", timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(r).toMatchObject({ exitCode: 0, timedOut: false, output: "hi\n" });
  }, 20_000);

  it("kills the whole tree on timeout and returns promptly", async () => {
    const started = Date.now();
    const r = await node(leaveChild(15_000, "setTimeout(() => {}, 15000)"), { timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
    await new Promise((res) => setTimeout(res, 500));
    expect(alive(pidIn(r.output))).toBe(false);
  }, 20_000);

  it("does not start a command whose turn was already cancelled", async () => {
    const marker = join(cwd, "ran.txt");
    const r = await node(`require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); setTimeout(() => {}, 5000)`, { signal: AbortSignal.abort() });
    expect(r.aborted).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it("keeps characters and escape codes that arrive split across chunks", async () => {
    const r = await node(
      `const b = Buffer.from("caf\\u00e9 \\u{1F600} \\u001b[31mred\\u001b[0m a\\r\\nb"); let i = 0; const t = setInterval(() => { if (i >= b.length) return clearInterval(t); process.stdout.write(b.subarray(i, ++i)); }, 4);`,
    );
    expect(r.output).toBe("café 😀 red a\nb");
  }, 20_000);

  it("survives a log file that cannot be written", async () => {
    const dir = join(cwd, "is-a-folder");
    mkdirSync(dir, { recursive: true });
    const crashes: unknown[] = [];
    const others = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException").on("uncaughtException", (e) => crashes.push(e));
    try {
      expect(await node(`console.log("fine")`, { logPath: dir })).toMatchObject({ exitCode: 0, output: "fine\n" });
      await new Promise((res) => setTimeout(res, 200));
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const l of others) process.on("uncaughtException", l);
    }
    expect(crashes).toEqual([]);
  }, 20_000);

  it("writes the full output to the log", async () => {
    const logPath = join(cwd, "logs", "a.log");
    const r = await node(`console.log("x".repeat(50000))`, { logPath });
    expect(r.truncated).toBe(true);
    await expect.poll(() => statSync(logPath).size).toBe(50_001);
    expect(readFileSync(logPath, "utf8")).toMatch(/^x+\n$/);
  }, 20_000);
});

describe("ProcessManager", () => {
  it("decodes split characters and stops the whole tree", async () => {
    const pm = new ProcessManager();
    const p = pm.start({ ...base, command: "node", argv: { file: process.execPath, args: ["-e", `${leaveChild(15_000, "")} const b = Buffer.from("\\u{1F600}"); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 100); setTimeout(() => {}, 15000);`] } });
    await expect.poll(() => p.output, { timeout: 5000 }).toContain("😀");
    expect(pm.kill(p.id)).toBe(true);
    await expect.poll(() => p.exited, { timeout: 5000 }).toBe(true);
    expect(alive(pidIn(p.output))).toBe(false);
  }, 20_000);
});

describe.runIf(process.platform === "win32")("programs planted in the current folder", () => {
  it("are never started in place of the real ones", async () => {
    const repo = tempProject();
    // A harmless stand-in: it prints the computer name instead of a version.
    for (const name of ["git.exe", "pwsh.exe", "gopls.exe"]) copyFileSync(join(process.env.SystemRoot!, "System32", "hostname.exe"), join(repo, name));
    const back = process.cwd();
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    process.chdir(repo);
    try {
      vi.resetModules();
      const fresh = await import("../src/runtime/process.js");
      expect(String(spawnSync("git", ["--version"]).stdout)).toMatch(/^git version/);
      expect(fresh.nonInteractiveEnv(process.env)).not.toHaveProperty("NoDefaultCurrentDirectoryInExePath");
      const { resolveShell: pick } = await import("../src/runtime/shell.js");
      let path = "";
      try {
        path = pick("pwsh").path;
      } catch {
        /* PowerShell 7 isn't installed: also fine, as long as the planted one wasn't picked */
      }
      expect(path).not.toContain(basename(repo));
      const { SERVERS } = await import("../src/lsp/servers.js");
      expect(SERVERS.find((s) => s.id === "go")!.resolve(repo)?.[0] ?? "").not.toContain(basename(repo));
    } finally {
      process.chdir(back);
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });
});
