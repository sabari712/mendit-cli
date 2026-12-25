// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI, writeScript } from "./pty.js";

function dockerUp(): boolean {
  try {
    // Windows runners have a Docker that only runs Windows containers.
    return execFileSync("docker", ["version", "--format", "{{.Server.Os}}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim() === "linux";
  } catch {
    return false;
  }
}

// Runs where Docker can run Linux containers (CI Linux runners, or locally with Docker running).
describe.runIf(dockerUp())("Docker sandbox", () => {
  it("runs commands in an isolated Linux container with no network, sharing only the project", () => {
    const proj = mkdtempSync(join(tmpdir(), "mendit-sbx-"));
    writeFileSync(join(proj, "hello.txt"), "from host\n");
    const home = mkdtempSync(join(tmpdir(), "mendit-sbx-home-"));
    writeFileSync(join(home, "config.yaml"), "sandbox:\n  mode: docker\n  image: alpine:3.20\n  network: none\npermissions:\n  shell:\n    '*': allow\n");
    // The rule lets the probe try the network; without it the policy would refuse before the container could.
    execFileSync("docker", ["pull", "-q", "alpine:3.20"], { stdio: "ignore", timeout: 300_000 });
    const probe =
      "uname -s; cat hello.txt; echo made-in-container > created.txt; id -u; " +
      "(wget -q -T 3 -O- http://example.com >/dev/null 2>&1 && echo NET_OK || echo NET_BLOCKED); " +
      "ls /home/*/.ssh 2>/dev/null | wc -l";
    const script = writeScript([{ toolCalls: [{ name: "run_command", input: { command: probe } }] }, { text: "done" }]);
    const r = spawnSync(process.execPath, [CLI, "--provider", "mock", "--mode", "autonomous", "--json", "probe the sandbox"], {
      cwd: proj,
      env: { ...process.env, MENDIT_HOME: home, MENDIT_MOCK_SCRIPT: script },
      encoding: "utf8",
      timeout: 300_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const summary = JSON.parse(r.stdout);
    expect(summary.commands[0].exitCode).toBe(0);
    // The session log holds the tool output.
    const sessions = spawnSync(process.execPath, [CLI, "sessions", "--json"], { cwd: proj, env: { ...process.env, MENDIT_HOME: home }, encoding: "utf8" });
    const log = readFileSync(JSON.parse(sessions.stdout)[0].path, "utf8");
    expect(log).toContain("Linux");
    expect(log).toContain("from host");
    expect(log).toContain("NET_BLOCKED");
    expect(existsSync(join(proj, "created.txt"))).toBe(true);
  }, 400_000);
});
