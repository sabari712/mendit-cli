// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Suggestion } from "./terminal.js";

/** Files that match what was typed, best first: the start of the name, then any part, then the letters in order. */
export function rankFiles(files: string[], typed: string, max = 30): string[] {
  const q = typed.toLowerCase();
  if (!q) return [...files].sort((a, b) => a.split("/").length - b.split("/").length).slice(0, max);
  const scored: Array<[number, string]> = [];
  for (const f of files) {
    const path = f.toLowerCase();
    const name = path.slice(path.lastIndexOf("/") + 1);
    const score = name.startsWith(q) ? 0 : name.includes(q) ? 1 : path.includes(q) ? 2 : inOrder(name, q) ? 3 : inOrder(path, q) ? 4 : -1;
    if (score >= 0) scored.push([score * 1000 + f.length, f]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, max).map(([, f]) => f);
}

function inOrder(text: string, letters: string): boolean {
  let at = 0;
  for (const c of letters) {
    at = text.indexOf(c, at) + 1;
    if (!at) return false;
  }
  return true;
}

export const fileSuggestions = (files: string[], typed: string, prefix = ""): Suggestion[] => rankFiles(files, typed).map((f) => ({ value: prefix + f, label: f }));
