// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import { relative } from "node:path";
import type { MenditConfig } from "../config/schema.js";
import { toPosix } from "../util/fs.js";

export interface SandboxRunner {
  describe: string;
  /** argv to execute a command inside the sandbox, with the workspace mounted at the same logical cwd. */
  argv(command: string, cwd: string): Promise<{ file: string; args: string[] }>;
  dispose(): Promise<void>;
}

function docker(args: string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
    });
  });
}

export async function dockerAvailable(): Promise<{ ok: boolean; version?: string; error?: string }> {
  const r = await docker(["version", "--format", "{{.Server.Version}}"], 10_000);
  if (r.code === 0 && r.stdout.trim()) return { ok: true, version: r.stdout.trim() };
  return { ok: false, error: r.stderr.trim().split("\n")[0] || "Docker daemon is not running" };
}

/**
 * Runs shell commands inside a long-lived container per session, with the
 * project mounted at /workspace. File tools still operate on the host copy
 * (same files via the bind mount); only command execution is isolated:
 * no network by default, capped memory/CPU/PIDs, no capabilities, and no
 * access to the rest of the host filesystem or its credentials.
 */
export class DockerSandbox implements SandboxRunner {
  private name: string;
  private started?: Promise<void>;

  constructor(
    private readonly cfg: MenditConfig["sandbox"],
    private readonly root: string,
    sessionId: string,
  ) {
    this.name = `mendit-${sessionId}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  }

  get describe(): string {
    return `a Docker container (${this.cfg.image}, network: ${this.cfg.network}); the project is mounted at /workspace — use relative paths`;
  }

  private ensure(): Promise<void> {
    this.started ??= (async () => {
      const args = [
        "run",
        "-d",
        "--rm",
        "--name",
        this.name,
        "--network",
        this.cfg.network,
        "--memory",
        this.cfg.memory,
        "--cpus",
        this.cfg.cpus,
        "--pids-limit",
        "512",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "-v",
        `${this.root}:/workspace`,
        "-w",
        "/workspace",
      ];
      if (process.platform === "linux" && typeof process.getuid === "function") args.push("--user", `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`);
      args.push(this.cfg.image, "sleep", "infinity");
      const r = await docker(args, 300_000);
      if (r.code !== 0) throw new Error(`Could not start sandbox container: ${r.stderr.trim().split("\n").slice(-1)[0]}`);
    })();
    return this.started;
  }

  async argv(command: string, cwd: string): Promise<{ file: string; args: string[] }> {
    await this.ensure();
    const rel = toPosix(relative(this.root, cwd));
    const containerCwd = rel && !rel.startsWith("..") ? `/workspace/${rel}` : "/workspace";
    return { file: "docker", args: ["exec", "-w", containerCwd, this.name, "sh", "-lc", command] };
  }

  async dispose(): Promise<void> {
    if (this.started) await docker(["rm", "-f", this.name], 30_000);
  }
}
