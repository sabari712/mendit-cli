// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extname } from "node:path";
import { z } from "zod";
import { renderDiagnostics } from "../lsp/manager.js";
import { resolvePath } from "../policy/paths.js";
import { readTextFile } from "../util/fs.js";
import { plural, truncateLine } from "../util/text.js";
import { defineTool, fail, ok } from "./types.js";

const KIND_NAMES: Record<number, string> = {
  2: "module",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  22: "enum member",
  23: "struct",
  26: "type parameter",
};

export const lspTool = defineTool({
  name: "lsp",
  description:
    "Precise code navigation from the language server. Actions: definition (where a symbol is defined), references (every use), " +
    "hover (type/signature), symbols (structure of a file), diagnostics (current errors in a file). " +
    "Give the 1-based line from read_file and the symbol name on that line.",
  schema: z.object({
    action: z.enum(["definition", "references", "hover", "symbols", "diagnostics"]),
    path: z.string(),
    line: z.number().int().min(1).optional().describe("1-based line (required for definition, references, hover)."),
    symbol: z.string().optional().describe("Identifier on that line, used to find the column."),
    column: z.number().int().min(1).optional(),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.action} ${i.path}${i.line ? `:${i.line}` : ""}${i.symbol ? ` ${i.symbol}` : ""}`,
  permission: (i, ctx) => ({ tool: "lsp", kind: "read", paths: [resolvePath(i.path, ctx.services.ws)], summary: `${i.action} in ${i.path}` }),
  async run(i, ctx) {
    const lsp = ctx.services.lsp;
    const p = resolvePath(i.path, ctx.services.ws);
    const spec = lsp?.spec(p.abs);
    if (!lsp || !spec) return fail(`No language server for ${extname(p.abs) || "this file type"}. Use find_symbol, grep, or outline instead.`);
    if (!spec.resolve(ctx.services.ws.root)) return fail(`The ${spec.label} language server is not installed (${spec.hint}). Use find_symbol, grep, or outline instead.`);
    let text: string;
    try {
      text = (await readTextFile(p.abs)).text;
    } catch {
      return fail(`Cannot read ${p.rel}.`);
    }
    try {
      if (i.action === "diagnostics") {
        const diags = await lsp.diagnostics(p.abs, text, 15_000);
        if (!diags) return fail("The language server did not report diagnostics in time.");
        const shown = renderDiagnostics(p.rel, diags, { max: 40 });
        return ok(shown || `No errors or warnings in ${p.rel}.`, { summary: plural(diags.filter((d) => d.severity === "error").length, "error") });
      }
      if (i.action === "symbols") {
        const syms = await lsp.symbols(p.abs, text);
        if (!syms?.length) return ok(`No symbols reported for ${p.rel}.`);
        return ok(syms.map((s) => `${"  ".repeat(s.depth)}${KIND_NAMES[s.kind] ?? "symbol"} ${s.name}  :${s.line}`).join("\n"), { summary: plural(syms.length, "symbol") });
      }
      if (!i.line) return fail(`line is required for ${i.action}.`);
      if (i.action === "hover") {
        const h = await lsp.hover(p.abs, text, i.line, i.column, i.symbol);
        return ok(h ? h : "No hover information at that position.");
      }
      const locs = await lsp.locations(i.action, p.abs, text, i.line, i.column, i.symbol);
      if (!locs?.length) return ok(`No ${i.action} found${i.symbol ? ` for ${i.symbol}` : ""}.`, { summary: "0 found" });
      const cache = new Map<string, string[]>();
      const lineText = (uri: string, line: number) => {
        let lines = cache.get(uri);
        if (!lines) {
          try {
            lines = readFileSync(fileURLToPath(uri), "utf8").split("\n");
          } catch {
            lines = [];
          }
          cache.set(uri, lines);
        }
        return truncateLine((lines[line] ?? "").trim(), 160);
      };
      const out = locs.slice(0, 60).map((l) => `${lsp.relPath(l.uri)}:${l.range.start.line + 1}:${l.range.start.character + 1}  ${lineText(l.uri, l.range.start.line)}`);
      if (locs.length > 60) out.push(`… ${locs.length - 60} more`);
      return ok(out.join("\n"), { summary: plural(locs.length, "location") });
    } catch (err) {
      return fail(`Language server request failed: ${(err as Error).message}`);
    }
  },
});
