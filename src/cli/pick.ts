// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { searchItems, type PickItem, type PickOptions, type PromptIO } from "./terminal.js";
import type { Theme } from "./theme.js";

/** What a menu needs: something to ask with, and somewhere to write. */
export interface Dialog {
  io: PromptIO;
  t: Theme;
  line(s?: string): void;
}

/** Pick from a list: with the arrows and by searching where the interface can do that, otherwise by number or name. */
export async function pickFrom({ io, t, line }: Dialog, title: string, items: () => PickItem[], opts: PickOptions = {}): Promise<string | null> {
  if (io.pick) return io.pick(title, items, opts);
  if (opts.loading?.length) {
    line(t.dim("Loading…"));
    await Promise.allSettled(opts.loading);
  }
  const all = items();
  const shown = searchItems(all, "");
  const width = Math.min(44, Math.max(0, ...shown.map((i) => i.label.length)));
  line();
  shown.forEach((item, i) => {
    if (item.group && item.group !== shown[i - 1]?.group) line(t.dim(`  ${item.group}`));
    line(`  ${t.bold(String(i + 1).padStart(2))}) ${item.label.padEnd(width)}  ${t.dim(item.hint ?? "")}`.trimEnd());
  });
  if (all.length > shown.length) line(t.dim(`  … and ${all.length - shown.length} more; type the name of any of them`));
  line();
  const start = Math.max(0, shown.findIndex((i) => i.key === opts.selected));
  for (;;) {
    const answer = await io.ask(`${title}${shown.length ? ` ${t.dim(`[${start + 1}]`)}` : ""}: `);
    if (answer === null) return null;
    const typed = answer.trim();
    if (!typed) {
      if (shown.length) return shown[start].key;
      return null;
    }
    if (/^\d+$/.test(typed)) {
      const item = shown[Number(typed) - 1];
      if (item) return item.key;
    } else {
      const named = all.find((i) => [i.key, i.label].some((n) => n.toLowerCase() === typed.toLowerCase()));
      if (named) return named.key;
      if (opts.other) return typed;
      const found = searchItems(all, typed).filter((i) => !i.always);
      if (found.length === 1) return found[0].key;
    }
    line(t.yellow("  Please enter a number from the list."));
  }
}
