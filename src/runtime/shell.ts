// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type ShellName = "bash" | "zsh" | "sh" | "powershell" | "pwsh" | "cmd";

export interface ShellInfo {
  name: ShellName;
  path: string;
  /** Build argv for running a command string. */
  args(command: string): string[];
  /** Human description for the system prompt. */
  describe: string;
}

let cached: ShellInfo | undefined;

function which(cmd: string): string | undefined {
  try {
    // Plain `where x` lists the current folder first, which may be an untrusted repo.
    const [finder, query] = process.platform === "win32" ? ["where", `$PATH:${cmd}`] : ["which", cmd];
    const out = execFileSync(finder, [query], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
    return out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  } catch {
    return undefined;
  }
}

function gitBashPath(): string | undefined {
  const candidates = [
    process.env.MENDIT_GIT_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : undefined,
  ];
  const git = which("git");
  if (git) candidates.push(join(dirname(dirname(git)), "bin", "bash.exe"));
  return candidates.find((p) => p && existsSync(p));
}

function make(name: ShellName, path: string): ShellInfo {
  switch (name) {
    case "bash":
    case "zsh":
    case "sh":
      return { name, path, args: (c) => ["-c", c], describe: name === "bash" && process.platform === "win32" ? "bash (Git Bash on Windows; use forward slashes, POSIX commands)" : name };
    case "powershell":
    case "pwsh":
      return {
        name,
        path,
        args: (c) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${c}`],
        describe: `${name === "pwsh" ? "PowerShell 7" : "Windows PowerShell"} (use PowerShell syntax: ';' not '&&' on 5.x, Remove-Item, Get-ChildItem)`,
      };
    case "cmd":
      return { name, path, args: (c) => ["/d", "/s", "/c", c], describe: "cmd.exe (Windows command prompt syntax)" };
  }
}

/** Pick the shell used for run_command. Explicit config wins; otherwise prefer bash everywhere. */
export function resolveShell(preference?: string): ShellInfo {
  if (!preference && cached) return cached;
  let info: ShellInfo | undefined;
  const pref = preference?.trim();
  if (pref) {
    const lower = pref.toLowerCase();
    if (/[\\/]/.test(pref) && existsSync(pref)) {
      const base = lower.replace(/\\/g, "/").split("/").pop()!.replace(/\.exe$/, "");
      const name = (["bash", "zsh", "sh", "powershell", "pwsh", "cmd"].includes(base) ? base : "sh") as ShellName;
      info = make(name, pref);
    } else if (lower === "bash" && process.platform === "win32") {
      const gb = gitBashPath();
      if (gb) info = make("bash", gb);
    } else if (["bash", "zsh", "sh", "powershell", "pwsh", "cmd"].includes(lower)) {
      const p = which(lower === "powershell" ? "powershell.exe" : lower);
      if (p) info = make(lower as ShellName, p);
    }
    if (!info) throw new Error(`Configured shell "${pref}" was not found.`);
  } else if (process.platform === "win32") {
    const gb = gitBashPath();
    if (gb) info = make("bash", gb);
    else if (which("pwsh")) info = make("pwsh", which("pwsh")!);
    else info = make("powershell", which("powershell.exe") ?? "powershell.exe");
  } else {
    const envShell = process.env.SHELL ?? "";
    if (/bash$/.test(envShell) && existsSync(envShell)) info = make("bash", envShell);
    else if (existsSync("/bin/bash")) info = make("bash", "/bin/bash");
    else if (/zsh$/.test(envShell) && existsSync(envShell)) info = make("zsh", envShell);
    else info = make("sh", "/bin/sh");
  }
  if (!preference) cached = info;
  return info;
}
