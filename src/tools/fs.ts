// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import { resolvePath, type ResolvedPath } from "../policy/paths.js";
import { BinaryFileError, readTextFile, statOrNull, type TextFile } from "../util/fs.js";
import { isImagePath, loadImage } from "../models/images.js";
import { formatBytes, plural, toLines } from "../util/text.js";
import { DEFAULT_IGNORE_DIRS, listFiles } from "../workspace/files.js";
import { directoryInstructionFor } from "../workspace/instructions.js";
import { deleteFileTool, editFileTool, moveFileTool, writeFileTool } from "./edit.js";
import { notFoundMessage, prefixOf, showLines } from "./helpers.js";
import { defineTool, fail, ok, type ToolContext } from "./types.js";

const MAX_READ_BYTES = 50 * 1024 * 1024;
const DEFAULT_READ_LINES = 500;

const resolve = (p: string, ctx: ToolContext): ResolvedPath => resolvePath(p, ctx.services.ws);

// ---------------------------------------------------------------------------

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read a text file with line numbers. Reads up to 500 lines by default; use offset/limit for large files. " +
    "You must read a file before editing it. Reading a directory lists it. Reading an image (png, jpg, gif, webp) shows it to you if the model supports vision.",
  schema: z.object({
    path: z.string().describe("File path, relative to the project root or absolute."),
    offset: z.number().int().min(1).optional().describe("1-based line to start from."),
    limit: z.number().int().min(1).max(2000).optional().describe("Maximum lines to return (default 500)."),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.path}${i.offset || i.limit ? ` (${i.offset ?? 1}-${(i.offset ?? 1) + (i.limit ?? DEFAULT_READ_LINES) - 1})` : ""}`,
  permission: (i, ctx) => ({ tool: "read_file", kind: "read", paths: [resolve(i.path, ctx)], summary: `Read ${i.path}` }),
  async run(i, ctx) {
    const p = resolve(i.path, ctx);
    const st = await statOrNull(p.abs);
    if (!st) return fail(await notFoundMessage(p, ctx.services));
    if (st.isDirectory()) return listDirTool.run({ path: i.path, depth: 1 }, ctx);
    if (isImagePath(p.abs)) {
      if (!ctx.services.pendingImages || ctx.services.vision?.() === false) {
        return fail(`${p.rel} is an image, and the current model can't view images. Switch to a vision-capable model (/model) to inspect it.`);
      }
      try {
        const img = await loadImage(p.abs, p.rel);
        ctx.services.pendingImages.push(img);
        return ok(`Image ${p.rel} (${img.mediaType}, ${formatBytes(st.size)}) is attached below for you to view.`, { summary: "image" });
      } catch (err) {
        return fail((err as Error).message);
      }
    }
    if (st.size > MAX_READ_BYTES) return fail(`${p.rel} is ${formatBytes(st.size)}; too large to read. Use grep with a specific pattern to see the matching lines.`);
    let file: TextFile;
    try {
      file = await readTextFile(p.abs);
    } catch (err) {
      if (err instanceof BinaryFileError) return fail(`${p.rel} is a binary file (${formatBytes(st.size)}); it can't be shown as text.`);
      throw err;
    }
    // Start the language server early so diagnostics after the next edit are fast.
    ctx.services.lsp?.warm(p.abs, file.text);
    const lines = toLines(file.text);
    const total = lines.length;
    const start = Math.max(1, Math.min(i.offset ?? 1, total));
    const seen = (from: number, to: number) => ctx.services.tracker.markSeen(p.abs, st, { hash: file.hash, from, to, total });
    seen(start, start - 1);
    if (!total) return ok(`${p.rel} is empty.`, { summary: "empty" });

    const dirInstr = directoryInstructionFor(ctx.services.ws.root, p.abs, ctx.services.loadedInstructions);
    const note = dirInstr ? `\n\n[Project instructions from ${dirInstr.path} apply to this directory]\n${dirInstr.content}` : "";
    const { shown, end, complete } = showLines(lines, start, i.limit ?? DEFAULT_READ_LINES, (ctx.maxChars ?? Infinity) - note.length - 300, ctx.services.secretValues());
    for (const [from, to] of complete) seen(from, to);
    const header = end < total || start > 1 ? `${p.rel} (lines ${start}-${end} of ${total})` : `${p.rel} (${plural(total, "line")})`;
    const more = end < total ? `\n… ${total - end} more lines. Continue with offset=${end + 1}.` : "";
    return ok(`${header}\n${shown.join("\n")}${more}${note}`, { summary: `${end - start + 1} of ${plural(total, "line")}` });
  },
});

// ---------------------------------------------------------------------------

export const listDirTool = defineTool({
  name: "list_dir",
  description: "List a directory as a compact tree (dependency and build folders are summarized, not expanded).",
  schema: z.object({
    path: z.string().optional().describe("Directory (default: project root)."),
    depth: z.number().int().min(1).max(4).optional().describe("Levels to expand (default 2)."),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => i.path ?? ".",
  permission: (i, ctx) => ({ tool: "list_dir", kind: "read", paths: [resolve(i.path ?? ".", ctx)], summary: `List ${i.path ?? "."}` }),
  async run(i, ctx) {
    const p = resolve(i.path ?? ".", ctx);
    const st = await statOrNull(p.abs);
    if (!st) return fail(await notFoundMessage(p, ctx.services));
    if (!st.isDirectory()) return fail(`${p.rel} is a file; use read_file.`);
    const maxDepth = i.depth ?? 2;
    const lines: string[] = [];
    let count = 0;
    const LIMIT = 400;
    const walk = async (dir: string, prefix: string, depth: number) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((x, y) => (x.isDirectory() === y.isDirectory() ? x.name.localeCompare(y.name) : x.isDirectory() ? -1 : 1));
      for (const e of entries) {
        if (count >= LIMIT) return;
        count++;
        if (e.isDirectory()) {
          if (DEFAULT_IGNORE_DIRS.has(e.name) || depth >= maxDepth) {
            let n = 0;
            try {
              n = (await readdir(join(dir, e.name))).length;
            } catch {
              /* unreadable */
            }
            lines.push(`${prefix}${e.name}/  (${n} entries${DEFAULT_IGNORE_DIRS.has(e.name) ? ", not expanded" : ""})`);
          } else {
            lines.push(`${prefix}${e.name}/`);
            await walk(join(dir, e.name), prefix + "  ", depth + 1);
          }
        } else {
          lines.push(`${prefix}${e.name}`);
        }
      }
    };
    await walk(p.abs, "", 1);
    const more = count >= LIMIT ? `\n… listing truncated at ${LIMIT} entries; narrow the path.` : "";
    return ok(`${p.rel}/\n${lines.map((l) => "  " + l).join("\n")}${more}`, { summary: plural(count, "entry", "entries") });
  },
});

export const globTool = defineTool({
  name: "glob",
  description: 'Find files by glob pattern, e.g. "src/**/*.ts" or "**/test_*.py". Honors .gitignore.',
  schema: z.object({
    pattern: z.string(),
    path: z.string().optional().describe("Directory to search in (default: project root)."),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => i.pattern + (i.path ? ` in ${i.path}` : ""),
  permission: (i, ctx) => ({ tool: "glob", kind: "read", paths: [resolve(i.path ?? ".", ctx)], summary: `Find ${i.pattern}` }),
  async run(i, ctx) {
    const base = resolve(i.path ?? ".", ctx);
    if (!(await statOrNull(base.abs))) return fail(await notFoundMessage(base, ctx.services));
    const { files } = await listFiles(base.abs, { max: 100_000 });
    const pattern = i.pattern.replace(/^\.\//, "");
    const m = picomatch(pattern.includes("/") ? pattern : `**/${pattern}`, { dot: true, nocase: process.platform === "win32" });
    const matched = files.filter((f) => m(f) && !ctx.services.matcher.isSecret(resolvePath(join(base.abs, f), ctx.services.ws)));
    const LIMIT = 200;
    const prefix = prefixOf(base);
    const shown = matched.slice(0, LIMIT).map((f) => prefix + f);
    if (!shown.length) return ok(`No files match ${i.pattern}${i.path ? ` in ${i.path}` : ""}.`, { summary: "0 files" });
    return ok(`${shown.join("\n")}${matched.length > LIMIT ? `\n… ${matched.length - LIMIT} more; refine the pattern.` : ""}`, {
      summary: plural(matched.length, "file"),
    });
  },
});

export { deleteFileTool, editFileTool, moveFileTool, writeFileTool };
export const fsTools = [readFileTool, writeFileTool, editFileTool, deleteFileTool, moveFileTool, listDirTool, globTool];
