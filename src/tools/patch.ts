// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { z } from "zod";
import { resolvePath, type ResolvedPath } from "../policy/paths.js";
import { statOrNull } from "../util/fs.js";
import { plural } from "../util/text.js";
import { applyChanges, ChangeError, loadFile, moveTo, reportProblems, textOf, type Change } from "./change.js";
import { EditMatchError, findEditTarget } from "./edit-match.js";
import { notFoundMessage } from "./helpers.js";
import { defineTool, fail, ok, type ToolServices } from "./types.js";

/**
 * Multi-file patches. Accepts the "*** Begin Patch" format (which GPT-family
 * models are trained to produce) and standard unified diffs. Hunks are located
 * by their context lines using the same strict matcher as edit_file (line
 * numbers are ignored), and the whole patch is worked out before anything is
 * written: it applies completely or not at all.
 */
interface Hunk {
  oldText: string;
  /** Null when no line is left in place of the old ones. */
  newText: string | null;
  /** Lines from "@@ context" headers, outermost first, used to tell repeated snippets apart. */
  anchor?: string;
}

export interface FilePatch {
  op: "add" | "update" | "delete";
  path: string;
  moveTo?: string;
  /** The other name in the header of a unified diff. It is a rename if only that file exists. */
  from?: string;
  content?: string;
  hunks: Hunk[];
}

export class PatchParseError extends Error {}

/** Models often leave an empty line between sections; it is not part of the file. */
function dropBlankEnd(lines: string[]): string[] {
  const end = lines.findLastIndex((l) => l !== "") + 1;
  return lines.slice(0, end);
}

function hunkFromLines(lines: string[], anchor?: string): Hunk | undefined {
  const oldL: string[] = [];
  const newL: string[] = [];
  for (const l of dropBlankEnd(lines)) {
    if (l.startsWith("\\ No newline")) continue;
    const tag = l[0];
    const body = l.slice(1);
    if (tag === "-") oldL.push(body);
    else if (tag === "+") newL.push(body);
    else {
      // context (" " prefix, or an empty line some models emit for blank context)
      oldL.push(tag === " " ? body : l);
      newL.push(tag === " " ? body : l);
    }
  }
  if (!oldL.length && !newL.length) return undefined;
  return { oldText: oldL.join("\n"), newText: newL.length ? newL.join("\n") : null, anchor };
}

/** The text of a "@@" line without line numbers: "@@ -1,2 +1,2 @@ def f():" and "@@ def f():" both give "def f():". */
const anchorOf = (line: string) => line.replace(/^@@(\s-\d+(,\d+)?\s\+\d+(,\d+)?\s@@)?/, "").replace(/@@\s*$/, "").trim();

function parseBeginPatch(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() === "*** Begin Patch");
  const end = lines.findIndex((l, i) => i > start && l.trim() === "*** End Patch");
  if (start < 0) throw new PatchParseError('Patch must start with "*** Begin Patch".');
  const files: FilePatch[] = [];
  let cur: FilePatch | undefined;
  let body: string[] = [];
  let anchors: string[] = [];
  const flush = () => {
    if (cur?.op === "update") {
      const h = hunkFromLines(body, anchors.join("\n") || undefined);
      if (h) cur.hunks.push(h);
    } else if (cur?.op === "add") {
      cur.content = dropBlankEnd(body).map((l) => `${l.slice(1)}\n`).join("");
    }
    body = [];
    anchors = [];
  };
  for (const line of lines.slice(start + 1, end < 0 ? undefined : end)) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (header) {
      flush();
      cur = { op: header[1].toLowerCase() as FilePatch["op"], path: header[2].trim(), hunks: [] };
      files.push(cur);
      continue;
    }
    if (!cur) {
      if (line.trim()) throw new PatchParseError(`Unexpected line before a file header: "${line.slice(0, 80)}"`);
      continue;
    }
    const move = line.match(/^\*\*\* Move to: (.+)$/);
    if (move) {
      cur.moveTo = move[1].trim();
      continue;
    }
    if (line.trim() === "*** End of File" || cur.op === "delete") continue;
    if (cur.op === "add" && line !== "" && !line.startsWith("+")) throw new PatchParseError(`Lines of an added file must start with "+" (${cur.path}).`);
    if (cur.op === "update" && line.startsWith("@@")) {
      if (body.length) flush();
      if (anchorOf(line)) anchors.push(anchorOf(line)); // several in a row narrow the place down
      continue;
    }
    body.push(line);
  }
  flush();
  return files;
}

function parseUnifiedDiff(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: FilePatch[] = [];
  let cur: FilePatch | undefined;
  let hunk: string[] | undefined;
  let anchor = "";
  const strip = (p: string) => p.replace(/\t.*$/, "").trim().replace(/^[ab]\//, "");
  const flush = () => {
    if (cur && hunk) {
      if (cur.op === "add") cur.content += hunk.filter((l) => l.startsWith("+")).map((l) => `${l.slice(1)}\n`).join("");
      else {
        const h = hunkFromLines(hunk, anchor || undefined);
        if (h) cur.hunks.push(h);
      }
    }
    hunk = undefined;
  };
  const section = (f: FilePatch) => {
    flush();
    files.push((cur = f));
  };
  let git = "";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const from = strip(l.slice(4));
      const to = strip(lines[++i].slice(4));
      // Git's own header lines have already said that this file is new, deleted, or renamed.
      if (cur && !hunk && !cur.hunks.length && [cur.path, cur.moveTo].includes(to === "/dev/null" ? from : to)) continue;
      if (from === "/dev/null") section({ op: "add", path: to, hunks: [], content: "" });
      else if (to === "/dev/null") section({ op: "delete", path: from, hunks: [] });
      else section({ op: "update", path: to, hunks: [], from: from === to ? undefined : from });
    } else if (l.startsWith("@@")) {
      flush();
      hunk = [];
      anchor = anchorOf(l);
    } else if (l.startsWith("diff --git ")) {
      flush();
      cur = undefined;
      git = l.slice(l.indexOf(" b/") + 3);
    } else if (hunk) hunk.push(l);
    else if (l.startsWith("new file mode")) section({ op: "add", path: git, hunks: [], content: "" });
    else if (l.startsWith("deleted file mode")) section({ op: "delete", path: git, hunks: [] });
    else if (l.startsWith("rename from ")) section({ op: "update", path: l.slice(12), hunks: [] });
    else if (l.startsWith("rename to ") && cur) cur.moveTo = l.slice(10);
  }
  flush();
  return files;
}

export function parsePatch(text: string): FilePatch[] {
  const unified = /^--- .*\n\+\+\+ /m.test(text) || /^diff --git /m.test(text);
  const files = text.includes("*** Begin Patch") ? parseBeginPatch(text) : unified ? parseUnifiedDiff(text) : undefined;
  if (!files) throw new PatchParseError('Unrecognized patch format. Use "*** Begin Patch" … "*** End Patch", or a unified diff.');
  if (!files.length) throw new PatchParseError("The patch contains no file changes.");
  return files;
}

/** The candidate line that follows the @@ lines, if they lead to only one. */
function byAnchor(content: string, anchor: string, candidates: number[]): number | undefined {
  const lines = content.split("\n").map((l) => l.trim());
  let from: number[] = [];
  for (const [i, a] of anchor.split("\n").map((l) => l.trim()).entries()) {
    const exact = lines.flatMap((l, n) => (l === a ? [n + 1] : []));
    const found = exact.length ? exact : lines.flatMap((l, n) => (l.includes(a) ? [n + 1] : []));
    from = i === 0 ? found : from.flatMap((at) => found.find((n) => n > at) ?? []);
  }
  const places = new Set(from.flatMap((at) => candidates.find((c) => c >= at) ?? []));
  return places.size === 1 ? [...places][0] : undefined;
}

/** Apply hunks to content in order; anchors disambiguate repeated snippets. */
export function applyHunks(content: string, hunks: Hunk[], path: string): string {
  let out = content;
  for (const [n, { oldText, newText, anchor }] of hunks.entries()) {
    if (oldText === newText) continue; // only context
    if (!oldText) {
      if (out.trim()) throw new EditMatchError(`hunk ${n + 1} in ${path} has no context lines; include a few unchanged lines around the change.`);
      out = `${newText}\n`;
      continue;
    }
    try {
      const m = findEditTarget(out, oldText, newText ?? "", "hunk", anchor ? (candidates) => byAnchor(out, anchor, candidates) : undefined);
      let { start, end } = m;
      // Removing lines includes the line break.
      if (newText === null && out[end] === "\n") end++;
      else if (newText === null && start > 0) start--;
      out = out.slice(0, start) + m.replacement + out.slice(end);
    } catch (err) {
      if (err instanceof EditMatchError) throw new EditMatchError(`hunk ${n + 1} in ${path}: ${err.message}`);
      throw err;
    }
  }
  return out;
}

/** Work out what a patch does. Sections for the same file build on each other. */
export async function planPatch(files: FilePatch[], services: ToolServices): Promise<Change[]> {
  const changes: Change[] = [];
  const placeOf = (c: Change) => (c.to ?? c.p).abs;
  for (const f of files) {
    let p = resolvePath(f.path, services.ws);
    let to = f.moveTo ? resolvePath(f.moveTo, services.ws) : undefined;
    if (f.from && !(await statOrNull(p.abs)) && !changes.some((c) => placeOf(c) === p.abs)) [p, to] = [resolvePath(f.from, services.ws), p];

    const earlier = changes.find((c) => placeOf(c) === p.abs);
    const c: Change = earlier ?? { p, before: await loadFile(p) };
    const exists = earlier ? earlier.after !== null : c.before !== null;
    if (f.op === "add") {
      if (exists) throw new ChangeError(`Cannot add ${p.rel}: it already exists. Use "*** Update File" instead.`);
      c.after = f.content ?? "";
    } else if (!exists) {
      throw new ChangeError(`Cannot ${f.op} ${p.rel}: ${earlier ? "an earlier part of the patch deletes it." : `file not found. ${await notFoundMessage(p, services)}`}`);
    } else if (f.op === "delete") {
      c.after = null;
      delete c.to;
    } else {
      if (f.hunks.length) c.after = applyHunks(c.after ?? textOf(p, c.before!), f.hunks, p.rel);
      if (to) {
        const target = moveTo(p, to);
        if (!target.recase && (changes.some((x) => placeOf(x) === to.abs) || (await statOrNull(to.abs)))) throw new ChangeError(`Cannot move ${p.rel} to ${to.rel}: destination exists.`);
        if (c.before) Object.assign(c, target);
        else c.p = to; // created by this patch, so there is nothing to move yet
      } else if (c.after === undefined || c.after === c.before?.text?.text) throw new ChangeError(`The patch would not change ${p.rel}. Mark removed lines with "-" and added lines with "+".`);
    }
    if (!earlier) changes.push(c);
  }
  return changes.filter((c) => c.before || c.after !== null);
}

export const applyPatchTool = defineTool({
  name: "apply_patch",
  description:
    "Apply a multi-file patch in one step. Format:\n*** Begin Patch\n*** Update File: path\n@@ optional context line\n context\n-old line\n+new line\n" +
    "*** Add File: path\n+content\n*** Delete File: path\n*** End Patch\n" +
    "Unified diffs (--- a/x, +++ b/x, @@) are also accepted. Include 2-3 unchanged context lines around each change; line numbers are ignored. The patch applies fully or not at all.",
  schema: z.object({ patch: z.string().min(10) }),
  kind: "edit",
  readOnly: false,
  idempotent: false,
  label: (i) => {
    try {
      return parsePatch(i.patch).map((f) => f.path).join(", ");
    } catch {
      return "patch";
    }
  },
  permission: (i, ctx) => {
    let paths: ResolvedPath[] = [];
    try {
      const files = parsePatch(i.patch);
      paths = files.flatMap((f) => [f.path, f.moveTo ?? [], f.from ?? []].flat()).map((p) => resolvePath(p, ctx.services.ws));
    } catch {
      /* validation errors are reported by run() */
    }
    return { tool: "apply_patch", kind: "edit", paths, summary: `Patch ${paths.map((p) => p.rel).join(", ") || "files"}` };
  },
  async run(i, ctx) {
    let files: FilePatch[];
    try {
      files = parsePatch(i.patch);
    } catch (err) {
      return fail(`Invalid patch: ${(err as Error).message}`);
    }
    return reportProblems(async () => {
      const changes = await planPatch(files, ctx.services).catch((err: Error) => {
        throw err instanceof ChangeError || err instanceof EditMatchError ? new ChangeError(`Patch not applied (no files changed): ${err.message}`) : err;
      });
      const applied = await applyChanges(ctx, changes);
      const report = applied.map((a) => {
        if (a.change.after === null) return `deleted ${a.p.rel}`;
        const what = a.change.to ? `moved ${a.change.p.rel} →` : a.change.before ? "updated" : "created";
        return `${what} ${a.p.rel} (+${a.added} -${a.removed})${a.note}`;
      });
      const sum = (k: "added" | "removed" | "lspErrors") => applied.reduce((n, a) => n + a[k], 0);
      const errors = sum("lspErrors");
      return ok(`Applied patch to ${plural(applied.length, "file")}:\n${report.join("\n")}`, {
        summary: `${plural(applied.length, "file")} +${sum("added")} -${sum("removed")}${errors ? ` · ${plural(errors, "LSP error")}` : ""}`,
        display: {
          kind: "diffs",
          files: applied.map((a) => ({ path: a.p.rel, diff: a.diff, added: a.added, removed: a.removed, created: !a.change.before && a.change.after !== null, deleted: a.change.after === null })),
        },
      });
    });
  },
});
