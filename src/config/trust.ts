// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWrite } from "../util/fs.js";
import { trustStorePath } from "./paths.js";

/**
 * A cloned repository is untrusted input. Until the user trusts a project,
 * its .mendit/config.yaml may only tighten policy: it cannot add allow rules,
 * hooks, MCP servers, env passthrough, or redirect the model provider (which
 * could exfiltrate API keys to an attacker-controlled base URL).
 */
function norm(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function read(): string[] {
  const p = trustStorePath();
  if (!existsSync(p)) return [];
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(data?.trusted) ? data.trusted.filter((x: unknown) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isProjectTrusted(root: string): boolean {
  const n = norm(root);
  return read().some((t) => norm(t) === n);
}

export async function trustProject(root: string): Promise<void> {
  const list = read();
  if (!list.some((t) => norm(t) === norm(root))) list.push(resolve(root));
  await atomicWrite(trustStorePath(), JSON.stringify({ trusted: list }, null, 2) + "\n");
}

export async function untrustProject(root: string): Promise<void> {
  const list = read().filter((t) => norm(t) !== norm(root));
  await atomicWrite(trustStorePath(), JSON.stringify({ trusted: list }, null, 2) + "\n");
}
