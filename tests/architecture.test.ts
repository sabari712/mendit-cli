// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

/**
 * What each folder may import (type-only imports included). Lower layers never
 * import higher ones. Adding an entry is an architecture change: record why in
 * docs/architecture-decisions.md.
 */
const ALLOWED: Record<string, string[]> = {
  util: [],
  config: ["util"],
  models: ["config", "util"],
  policy: ["config", "util"],
  runtime: ["config", "util"],
  workspace: ["config", "util"],
  storage: ["config", "models", "policy"],
  lsp: ["config", "policy", "util"],
  evidence: ["policy"],
  verify: ["config", "policy", "runtime", "util", "workspace"],
  tools: ["config", "evidence", "lsp", "models", "policy", "runtime", "util", "workspace"],
  extensions: ["config", "policy", "runtime", "tools", "util"],
  core: ["config", "evidence", "extensions", "lsp", "models", "policy", "runtime", "storage", "tools", "util", "workspace"],
  review: ["core", "policy", "util", "workspace"],
  doctor: ["config", "core", "extensions", "lsp", "models", "policy", "runtime", "util", "workspace"],
  cli: ["config", "core", "doctor", "evidence", "lsp", "models", "policy", "review", "runtime", "storage", "tools", "util", "verify", "workspace"],
};

function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

const rel = (f: string) => relative(SRC, f).split(sep).join("/");
const folder = (f: string) => f.split("/")[0];
const files = sources();
const graph = new Map(
  files.map((f) => {
    const text = readFileSync(f, "utf8");
    const imports = [...text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)].map((m) => rel(resolve(dirname(f), m[1]).replace(/\.js$/, ".ts")));
    return [rel(f), [...new Set(imports)]] as const;
  }),
);

describe("architecture", () => {
  it("every folder only imports the layers it may", () => {
    const wrong = [...graph].flatMap(([f, deps]) => deps.filter((d) => folder(d) !== folder(f) && !ALLOWED[folder(f)]?.includes(folder(d))).map((d) => `${f} -> ${d}`));
    expect(wrong).toEqual([]);
  });

  it("the allowed dependencies form layers, without cycles", () => {
    const done = new Set<string>();
    const visit = (n: string, path: string[]) => {
      if (path.includes(n)) throw new Error(`cycle: ${[...path, n].join(" -> ")}`);
      if (done.has(n)) return;
      for (const d of ALLOWED[n]) visit(d, [...path, n]);
      done.add(n);
    };
    for (const n of Object.keys(ALLOWED)) visit(n, []);
    expect([...new Set(files.map((f) => folder(rel(f))))].sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it("no file is part of an import cycle", () => {
    const state = new Map<string, "open" | "done">();
    const visit = (n: string, path: string[]) => {
      if (state.get(n) === "open") throw new Error(`cycle: ${[...path, n].join(" -> ")}`);
      if (state.has(n)) return;
      state.set(n, "open");
      for (const d of graph.get(n) ?? []) visit(d, [...path, n]);
      state.set(n, "done");
    };
    for (const n of graph.keys()) visit(n, []);
  });

  it("only the CLI writes to the terminal", () => {
    const writers = files.filter((f) => folder(rel(f)) !== "cli" && /\bconsole\.\w+\(|process\.(stdout|stderr)\.write/.test(readFileSync(f, "utf8")));
    expect(writers.map(rel)).toEqual([]);
  });
});
