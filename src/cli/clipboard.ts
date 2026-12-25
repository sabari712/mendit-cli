// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { join } from "node:path";

/** The code that asks the terminal to put text on the clipboard. It also works over SSH, but not every terminal allows it. */
export const clipboardCode = (text: string): string => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;

/** Copy with the system's own tool, on systems that always have one. */
export function copyWithSystem(text: string): void {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") return;
  const child = spawn(windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "clip.exe") : "/usr/bin/pbcopy", [], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  // clip.exe needs the mark at the start to recognize Unicode, and leaves it out of what it copies.
  child.stdin.end(windows ? Buffer.from(`\ufeff${text}`, "utf16le") : text);
}
