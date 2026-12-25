// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { z } from "zod";
import { redactKnownValues } from "../policy/secrets.js";
import { resolvePath } from "../policy/paths.js";
import { MAX_LINE_CHARS, numberLines, plural, toLines } from "../util/text.js";
import { applyChanges, ChangeError, loadFile, moveTo, reportProblems, requireFreshRead, textOf, type Applied, type Change } from "./change.js";
import { EditMatchError, countOccurrences, findEditTarget } from "./edit-match.js";
import { notFoundMessage } from "./helpers.js";
import { defineTool, ok, type ToolServices } from "./types.js";

/** The tools that change single files. Each one plans a change; change.ts carries it out. */

const LF = (s: string) => s.replace(/\r\n/g, "\n");

export interface WriteInput {
  path: string;
  content: string;
}

export interface EditInput {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export async function planWrite(i: WriteInput, services: ToolServices): Promise<Change> {
  const p = resolvePath(i.path, services.ws);
  return { p, before: await loadFile(p), after: LF(i.content) };
}

/** `at` is the changed region in the new text; `match` says how old_string was found, unless it was exact. */
export async function planEdit(i: EditInput, services: ToolServices, check = requireFreshRead): Promise<{ change: Change; at: [start: number, end: number]; match?: string }> {
  const p = resolvePath(i.path, services.ws);
  const before = await loadFile(p);
  if (!before) throw new ChangeError(`${await notFoundMessage(p, services)} To create a new file use write_file.`);
  check(services, p, before);
  const text = textOf(p, before);
  const [search, replacement] = [LF(i.old_string), LF(i.new_string)];
  if (i.replace_all) {
    const n = countOccurrences(text, search);
    if (!n) throw new ChangeError(`old_string was not found in ${p.rel}. Re-read the file and copy the exact text.`);
    if (search === replacement) throw new ChangeError(`${p.rel} already has exactly this text (${n}×), so there is nothing to change. If a check still fails, the cause is in a different line.`);
    const start = text.indexOf(search);
    return { change: { p, before, after: text.split(search).join(replacement) }, at: [start, start + replacement.length], match: `replace_all ×${n}` };
  }
  try {
    const m = findEditTarget(text, search, replacement);
    const after = text.slice(0, m.start) + m.replacement + text.slice(m.end);
    if (after === text) throw new ChangeError("The edit would not change the file.");
    return { change: { p, before, after }, at: [m.start, m.start + m.replacement.length], match: m.strategy === "exact" ? undefined : m.strategy };
  } catch (err) {
    if (!(err instanceof EditMatchError)) throw err;
    const hidden = search.includes("[REDACTED]") && redactKnownValues(text, services.secretValues()) !== text;
    throw new ChangeError(`${p.rel}: ${err.message}${hidden ? " A secret value in this file is hidden from you and shown as [REDACTED], so that line can't be quoted; leave it out." : ""}`);
  }
}

/** Replacing a whole file is only safe if the model has seen all of it. */
function requireFullRead(services: ToolServices, { p, before }: Change): void {
  if (!before) return;
  requireFreshRead(services, p, before);
  const rest = services.tracker.unseen(p.abs);
  if (!rest) return;
  if (toLines(textOf(p, before))[rest.from - 1]?.length > MAX_LINE_CHARS) {
    throw new ChangeError(`In ${p.rel}, line ${rest.from} is too long to be shown in full, and replacing the file would lose the rest of it. Change only what you need with edit_file.`);
  }
  const range = rest.from === rest.to ? `line ${rest.from}` : `lines ${rest.from}-${rest.to}`;
  throw new ChangeError(
    `You have only seen a part of ${p.rel}: ${range} ${rest.from === rest.to ? "was" : "were"} not shown, and replacing the file would lose that text. ` +
      `Read the rest first (read_file with offset=${rest.from}), or change only the part you know with edit_file.`,
  );
}

const summaryOf = (a: Applied) => `+${a.added} -${a.removed}${a.lspErrors ? ` · ${plural(a.lspErrors, "LSP error")}` : ""}`;
const displayOf = (a: Applied) => ({ kind: "diff" as const, path: a.p.rel, diff: a.diff, added: a.added, removed: a.removed });

// ---------------------------------------------------------------------------

export const writeFileTool = defineTool<WriteInput>({
  name: "write_file",
  description:
    "Create a new file, or completely replace an existing file (read all of it first). Parent directories are created. " +
    "Prefer edit_file for changes to existing files.",
  schema: z.object({
    path: z.string().describe("File path, relative to the project root."),
    content: z.string().describe("Complete file content."),
  }),
  kind: "edit",
  readOnly: false,
  idempotent: true,
  label: (i) => i.path,
  permission: (i, ctx) => {
    const p = resolvePath(i.path, ctx.services.ws);
    return { tool: "write_file", kind: "edit", paths: [p], summary: `Write ${p.rel} (${plural(toLines(LF(i.content)).length, "line")})` };
  },
  run: (i, ctx) =>
    reportProblems(async () => {
      const change = await planWrite(i, ctx.services);
      const { p, before, after } = change;
      requireFullRead(ctx.services, change);
      if (before && textOf(p, before) === after) return ok(`${p.rel} already has exactly this content; nothing changed.`, { summary: "unchanged" });
      const [a] = await applyChanges(ctx, [change]);
      if (before) return ok(`Rewrote ${p.rel} (+${a.added} -${a.removed}).${a.note}`, { display: { ...displayOf(a), created: false }, summary: summaryOf(a) });
      const lines = plural(toLines(a.final).length, "line");
      return ok(`Created ${p.rel} (${lines}).${a.note}`, {
        display: { ...displayOf(a), created: true },
        summary: `created, ${lines}${a.lspErrors ? ` · ${plural(a.lspErrors, "LSP error")}` : ""}`,
      });
    }),
});

export const editFileTool = defineTool<EditInput>({
  name: "edit_file",
  description:
    "Replace an exact snippet in an existing file. old_string must match the file's current text (copy it from read_file output without the line-number prefix) " +
    "and must identify exactly one location — include enough surrounding lines. Set replace_all to change every occurrence. " +
    "Small whitespace/indentation differences are tolerated.",
  schema: z.object({
    path: z.string().describe("File path, relative to the project root."),
    old_string: z.string().describe("Exact existing text to replace."),
    new_string: z.string().describe("Replacement text."),
    replace_all: z.boolean().optional().describe("Replace every occurrence of old_string."),
  }),
  kind: "edit",
  readOnly: false,
  idempotent: false,
  label: (i) => i.path,
  permission: (i, ctx) => {
    const p = resolvePath(i.path, ctx.services.ws);
    return { tool: "edit_file", kind: "edit", paths: [p], summary: `Edit ${p.rel}` };
  },
  run: (i, ctx) =>
    reportProblems(async () => {
      const { change, at, match } = await planEdit(i, ctx.services);
      const [a] = await applyChanges(ctx, [change]);
      const lineAt = (index: number) => change.after!.slice(0, index).split("\n").length;
      const from = Math.max(1, lineAt(at[0]) - 2);
      const region = numberLines(toLines(a.final).slice(from - 1, lineAt(at[1]) + 2), from);
      return ok(`Edited ${a.p.rel}: +${a.added} -${a.removed}${match ? ` (matched via ${match})` : ""}. Updated region:\n${redactKnownValues(region, ctx.services.secretValues())}${a.note}`, {
        display: displayOf(a),
        summary: summaryOf(a),
      });
    }),
});

export const deleteFileTool = defineTool({
  name: "delete_file",
  description: "Delete a single file. Undoable with /undo (prefer this over `rm` in run_command).",
  schema: z.object({ path: z.string() }),
  kind: "edit",
  readOnly: false,
  idempotent: true,
  label: (i) => i.path,
  permission: (i, ctx) => {
    const p = resolvePath(i.path, ctx.services.ws);
    return { tool: "delete_file", kind: "edit", paths: [p], summary: `Delete ${p.rel}` };
  },
  run: (i, ctx) =>
    reportProblems(async () => {
      const p = resolvePath(i.path, ctx.services.ws);
      const before = await loadFile(p);
      if (!before) throw new ChangeError(await notFoundMessage(p, ctx.services));
      const [a] = await applyChanges(ctx, [{ p, before, after: null }]);
      return ok(`Deleted ${p.rel}.`, { display: { ...displayOf(a), deleted: true }, summary: "deleted" });
    }),
});

export const moveFileTool = defineTool({
  name: "move_file",
  description: "Move or rename a file. Undoable with /undo.",
  schema: z.object({ from: z.string(), to: z.string() }),
  kind: "edit",
  readOnly: false,
  idempotent: false,
  label: (i) => `${i.from} → ${i.to}`,
  permission: (i, ctx) => {
    const a = resolvePath(i.from, ctx.services.ws);
    const b = resolvePath(i.to, ctx.services.ws);
    return { tool: "move_file", kind: "edit", paths: [a, b], summary: `Move ${a.rel} → ${b.rel}` };
  },
  run: (i, ctx) =>
    reportProblems(async () => {
      const p = resolvePath(i.from, ctx.services.ws);
      const before = await loadFile(p);
      if (!before) throw new ChangeError(await notFoundMessage(p, ctx.services));
      const [a] = await applyChanges(ctx, [{ p, before, ...moveTo(p, resolvePath(i.to, ctx.services.ws)) }]);
      return ok(`Moved ${p.rel} → ${a.p.rel}.`, { summary: "moved" });
    }),
});
