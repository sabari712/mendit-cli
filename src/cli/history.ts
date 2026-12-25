// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { historyPath } from "../config/paths.js";
import { detectSecrets } from "../policy/secrets.js";

export const MAX_HISTORY = 1000;

/** Earlier requests, newest first, kept across sessions. */
export class PromptHistory {
  entries: string[] = [];

  constructor() {
    try {
      if (existsSync(historyPath())) this.entries = readFileSync(historyPath(), "utf8").split("\n").filter(Boolean).reverse().slice(0, MAX_HISTORY);
    } catch {
      /* no history */
    }
  }

  add(entry: string): void {
    const flat = entry.replace(/\n/g, " ").trim();
    if (!flat || detectSecrets(flat).length) return;
    this.entries = [flat, ...this.entries.filter((h) => h !== flat)].slice(0, MAX_HISTORY);
    try {
      mkdirSync(dirname(historyPath()), { recursive: true });
      writeFileSync(historyPath(), [...this.entries].reverse().join("\n") + "\n");
    } catch {
      /* the session works without it */
    }
  }
}
