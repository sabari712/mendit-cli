// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, openSync, lstatSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LspManager } from "../src/lsp/manager.js";
import { PathMatcher } from "../src/policy/paths.js";
import { applyPatchTool, parsePatch } from "../src/tools/patch.js";
import { previewEdit } from "../src/tools/preview.js";
import { deleteFileTool, editFileTool, globTool, listDirTool, moveFileTool, readFileTool, writeFileTool } from "../src/tools/fs.js";
import { gitDiffTool, gitStatusTool } from "../src/tools/meta.js";
import { findSymbolTool, grepTool, outlineTool, repoMapTool } from "../src/tools/search.js";
import { runCommandTool } from "../src/tools/shell.js";
import type { Tool, ToolContext } from "../src/tools/types.js";
import { toPosix } from "../src/util/fs.js";
import { makeAgent, makeServices, tempProject } from "./helpers.js";

/** Lets the tests use the built-in search even where ripgrep is installed. */
const engine = vi.hoisted(() => ({ rg: true }));
vi.mock("../src/workspace/files.js", async (load) => {
  const real = await load<typeof import("../src/workspace/files.js")>();
  return { ...real, ripgrep: () => (engine.rg ? real.ripgrep() : null) };
});

function ctxFor(root: string): ToolContext {
  return { services: makeServices(root), signal: new AbortController().signal, toolCallId: "t" };
}
const run = <I>(tool: Tool<I>, input: I, ctx: ToolContext) => tool.run(tool.schema.parse(input), ctx);

describe("file tools", () => {
  it("reads with line numbers, bounds large files, and suggests similar names", async () => {
    const lines = Array.from({ length: 800 }, (_, i) => `line ${i + 1}`).join("\n");
    const root = tempProject({ "big.txt": lines, "src/config.ts": "export const x = 1;\n" });
    const ctx = ctxFor(root);
    const r = await run(readFileTool, { path: "big.txt" }, ctx);
    expect(r.content).toMatch(/lines 1-500 of 800/);
    expect(r.content).toMatch(/offset=501/);
    expect((await run(readFileTool, { path: "big.txt", offset: 790, limit: 5 }, ctx)).content).toMatch(/790\tline 790/);
    const miss = await run(readFileTool, { path: "src/confg.ts" }, ctx);
    expect(miss.ok).toBe(false);
    expect(miss.content).toMatch(/Did you mean: src\/config\.ts/);
  });

  it("scrubs the user's known secret values from reads", async () => {
    const root = tempProject({ "notes.md": "key=sk-test-SECRETVALUE-123456\n" });
    const r = await run(readFileTool, { path: "notes.md" }, ctxFor(root));
    expect(r.content).not.toContain("SECRETVALUE");
  });

  it("preserves CRLF line endings and BOM on edit", async () => {
    const root = tempProject();
    writeFileSync(join(root, "win.txt"), "﻿alpha\r\nbeta\r\n");
    const ctx = ctxFor(root);
    await run(readFileTool, { path: "win.txt" }, ctx);
    const r = await run(editFileTool, { path: "win.txt", old_string: "beta", new_string: "gamma" }, ctx);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(root, "win.txt"), "utf8")).toBe("﻿alpha\r\ngamma\r\n");
  });

  it("requires a fresh read before overwriting and detects external changes", async () => {
    const root = tempProject({ "a.txt": "1\n" });
    const ctx = ctxFor(root);
    expect((await run(writeFileTool, { path: "a.txt", content: "2\n" }, ctx)).ok).toBe(false);
    await run(readFileTool, { path: "a.txt" }, ctx);
    writeFileSync(join(root, "a.txt"), "changed elsewhere, longer\n");
    const stale = await run(editFileTool, { path: "a.txt", old_string: "changed", new_string: "x" }, ctx);
    expect(stale.content).toMatch(/changed on disk/);
    // New files need no prior read.
    const created = await run(writeFileTool, { path: "dir/new.json", content: '{"ok": true}\n' }, ctx);
    expect(created.ok).toBe(true);
    expect(created.display).toMatchObject({ kind: "diff", created: true });
  });

  it("flags syntax errors after writing JSON", async () => {
    const root = tempProject();
    const r = await run(writeFileTool, { path: "bad.json", content: '{"a": }' }, ctxFor(root));
    expect(r.content).toMatch(/Syntax check failed/);
  });

  it("checks YAML files with several documents, as Kubernetes uses them", async () => {
    const root = tempProject();
    expect((await run(writeFileTool, { path: "a.yaml", content: "a: 1\n---\nb: 2\n" }, ctxFor(root))).content).not.toMatch(/Syntax check failed/);
    expect((await run(writeFileTool, { path: "b.yaml", content: "a: 1\n---\nb: [2\n" }, ctxFor(root))).content).toMatch(/Syntax check failed/);
  });

  it("deletes and moves files with checkpoint support", async () => {
    const root = tempProject({ "a.txt": "A\n", "b.txt": "B\n" });
    const ctx = ctxFor(root);
    await ctx.services.checkpoints.begin("t");
    expect((await run(deleteFileTool, { path: "a.txt" }, ctx)).ok).toBe(true);
    expect((await run(moveFileTool, { from: "b.txt", to: "sub/c.txt" }, ctx)).ok).toBe(true);
    expect(existsSync(join(root, "sub", "c.txt"))).toBe(true);
    const undo = await ctx.services.checkpoints.undoLast();
    expect(undo?.restored.sort()).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("A\n");
    expect(existsSync(join(root, "sub", "c.txt"))).toBe(false);
    expect(ctx.services.ledger.changedFiles.map((f) => f.kind)).toEqual(["deleted", "moved"]);
  });

  it("lists directories and globs without expanding dependency folders", async () => {
    const root = tempProject({ "src/a.ts": "", "src/b.test.ts": "", "node_modules/x/index.js": "", ".env": "SECRET=1" });
    const ctx = ctxFor(root);
    const list = await run(listDirTool, {}, ctx);
    expect(list.content).toMatch(/node_modules\/ {2}\(1 entries, not expanded\)/);
    const g = await run(globTool, { pattern: "**/*.ts" }, ctx);
    expect(g.content.split("\n").sort()).toEqual(["src/a.ts", "src/b.test.ts"]);
    expect((await run(globTool, { pattern: ".env*" }, ctx)).content).toMatch(/No files match/);
  });
});

describe("editing never damages a file", () => {
  const WIN = process.platform === "win32";
  const EXLOCK = constants.O_RDWR | 0x10000000; // UV_FS_O_EXLOCK: opened by one program only
  const setup = (files: Record<string, string | Buffer>) => {
    const root = tempProject();
    for (const [f, data] of Object.entries(files)) writeFileSync(join(root, f), data);
    return { root, ctx: ctxFor(root) };
  };
  const bytes = (root: string, rel: string) => readFileSync(join(root, rel));
  const text = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");
  const edit = (path: string, old_string: string, new_string: string, ctx: ToolContext) => run(editFileTool, { path, old_string, new_string }, ctx);
  const read = (path: string, ctx: ToolContext) => run(readFileTool, { path }, ctx);

  it("keeps the bytes of files that are not UTF-8", async () => {
    const latin1 = Buffer.from("name = 'caf\xe9 \x80 \x81'\nb = 2\n", "latin1");
    const { root, ctx } = setup({ "old.py": latin1 });
    expect((await read("old.py", ctx)).content).toContain("café €");
    expect((await edit("old.py", "b = 2", "b = 'é'", ctx)).ok).toBe(true);
    expect(bytes(root, "old.py")).toEqual(Buffer.from("name = 'caf\xe9 \x80 \x81'\nb = '\xe9'\n", "latin1"));
    // Text that the file's encoding can't hold is refused, not mangled.
    const r = await edit("old.py", "b = 'é'", "b = '→'", ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/→.*Windows-1252/);
    expect(bytes(root, "old.py").includes("b = '\xe9'", 0, "latin1")).toBe(true);
  });

  it("reads and edits UTF-16 files, as PowerShell writes them", async () => {
    const utf16 = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
    const { root, ctx } = setup({ "out.txt": utf16("one → 1\r\ntwo\r\n") });
    expect((await read("out.txt", ctx)).content).toContain("1\tone → 1");
    expect((await edit("out.txt", "two", "zwei", ctx)).ok).toBe(true);
    expect(bytes(root, "out.txt")).toEqual(utf16("one → 1\r\nzwei\r\n"));
  });

  it("keeps the line endings of lines it does not change", async () => {
    const { root, ctx } = setup({ "mixed.txt": "a\r\nb\nc\r\nd\ne\r\n" });
    await read("mixed.txt", ctx);
    await edit("mixed.txt", "c", "C", ctx);
    expect(text(root, "mixed.txt")).toBe("a\r\nb\nC\r\nd\ne\r\n");
    await run(writeFileTool, { path: "mixed.txt", content: "A\nb\nnew\nC\nd\nE\n" }, ctx);
    expect(text(root, "mixed.txt")).toBe("A\r\nb\nnew\r\nC\r\nd\nE\r\n");
  });

  it("notices a change that kept the size and modification time", async () => {
    const { root, ctx } = setup({ "a.txt": "one\n" });
    const at = new Date(2026, 0, 1);
    utimesSync(join(root, "a.txt"), at, at);
    await read("a.txt", ctx);
    writeFileSync(join(root, "a.txt"), "two\n");
    utimesSync(join(root, "a.txt"), at, at);
    const r = await run(writeFileTool, { path: "a.txt", content: "three\n" }, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/changed on disk/);
    expect(text(root, "a.txt")).toBe("two\n");
  });

  it("does not ask for another read when only the timestamp changed", async () => {
    const { root, ctx } = setup({ "a.txt": "one\n" });
    await read("a.txt", ctx);
    utimesSync(join(root, "a.txt"), new Date(), new Date(Date.now() + 60_000));
    expect((await edit("a.txt", "one", "two", ctx)).ok).toBe(true);
  });

  it("does not replace a file of which only a part was read", async () => {
    const lines = Array.from({ length: 800 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const { root, ctx } = setup({ "big.txt": lines });
    await read("big.txt", ctx);
    const r = await run(writeFileTool, { path: "big.txt", content: "line 1\n" }, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/lines 501-800.*offset=501.*edit_file/s);
    expect(text(root, "big.txt")).toBe(lines);
    // Edits only replace text that was quoted, so they are fine; the rest is still unread afterwards.
    expect((await edit("big.txt", "line 7\n", "line seven\n", ctx)).ok).toBe(true);
    expect((await run(writeFileTool, { path: "big.txt", content: "x\n" }, ctx)).ok).toBe(false);
    await run(readFileTool, { path: "big.txt", offset: 501 }, ctx);
    expect((await run(writeFileTool, { path: "big.txt", content: "x\n" }, ctx)).ok).toBe(true);
  });

  it("does not write the placeholder of a hidden secret over the secret", async () => {
    const src = "key = 'sk-test-SECRETVALUE-123456'\nretries = 1\nname = 'x'\n";
    const { root, ctx } = setup({ "conf.py": src });
    expect((await read("conf.py", ctx)).content).toContain("[REDACTED]");
    const whole = await run(writeFileTool, { path: "conf.py", content: "key = '[REDACTED]'\nretries = 2\nname = 'x'\n" }, ctx);
    expect(whole.ok).toBe(false);
    expect(whole.content).toMatch(/\[REDACTED\].*edit_file/s);
    expect(text(root, "conf.py")).toBe(src);
    expect((await edit("conf.py", "retries = 1", "retries = 2", ctx)).ok).toBe(true);
    expect(text(root, "conf.py")).toContain("SECRETVALUE");
  });

  it("does not show a hidden secret after an edit next to it", async () => {
    const { ctx } = setup({ "conf.py": "retries = 1\nkey = 'sk-test-SECRETVALUE-123456'\n" });
    await read("conf.py", ctx);
    const r = await edit("conf.py", "retries = 1", "retries = 2", ctx);
    expect(r.ok).toBe(true);
    expect(r.content).not.toContain("SECRETVALUE");
    // Quoting the placeholder can't work, so the message has to say why.
    const quoted = await edit("conf.py", "key = '[REDACTED]'", "key = load()", ctx);
    expect(quoted.content).toMatch(/hidden.*\[REDACTED\]/s);
  });

  it.skipIf(WIN)("keeps a script executable", async () => {
    const { root, ctx } = setup({ "run.sh": "echo one\n" });
    chmodSync(join(root, "run.sh"), 0o755);
    await read("run.sh", ctx);
    expect((await edit("run.sh", "one", "two", ctx)).ok).toBe(true);
    expect(statSync(join(root, "run.sh")).mode & 0o777).toBe(0o755);
  });

  it("says that a file is read-only, and leaves it alone", async () => {
    const { root, ctx } = setup({ "gen.ts": "a\n" });
    chmodSync(join(root, "gen.ts"), 0o444);
    await read("gen.ts", ctx);
    const r = await edit("gen.ts", "a", "b", ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/read-only/);
    expect(text(root, "gen.ts")).toBe("a\n");
  });

  it("puts back a deleted file with its permissions", async () => {
    const { root, ctx } = setup({ "gen.ts": "a\n" });
    chmodSync(join(root, "gen.ts"), 0o444);
    const mode = statSync(join(root, "gen.ts")).mode;
    await ctx.services.checkpoints.begin("t");
    expect((await run(deleteFileTool, { path: "gen.ts" }, ctx)).ok).toBe(true);
    await ctx.services.checkpoints.undoLast();
    expect(statSync(join(root, "gen.ts")).mode).toBe(mode);
  });

  it("can change the case of a file name", async () => {
    const { root, ctx } = setup({ "readme.md": "hi\n" });
    const r = await run(moveFileTool, { from: "readme.md", to: "README.md" }, ctx);
    expect(r.ok).toBe(true);
    expect(readdirSync(root)).toEqual(["README.md"]);
    await ctx.services.checkpoints.undoLast();
    expect(text(root, "readme.md")).toBe("hi\n");
    expect(readdirSync(root)).toEqual(["readme.md"]);
  });

  it.runIf(WIN)("waits for a program that holds the file for a moment", async () => {
    const { root, ctx } = setup({ "a.txt": "one\n" });
    await run(readFileTool, { path: "a.txt" }, ctx);
    await ctx.services.checkpoints.snapshot(join(root, "a.txt"), "a.txt");
    const { atomicWrite } = await import("../src/util/fs.js");
    const fd = openSync(join(root, "a.txt"), EXLOCK);
    setTimeout(() => closeSync(fd), 200);
    await atomicWrite(join(root, "a.txt"), "two\n");
    expect(text(root, "a.txt")).toBe("two\n");
  });

  it.runIf(WIN)("keeps the old content when another program has a part of the file locked", async () => {
    const { root } = setup({ "a.txt": "old ".repeat(5000) });
    const { atomicWrite } = await import("../src/util/fs.js");
    const file = join(root, "a.txt");
    const script = `$f=[IO.File]::Open('${file}','Open','ReadWrite','ReadWrite'); $f.Lock(5000,10); 'locked'; [Console]::In.ReadLine() | Out-Null; $f.Close()`;
    const holder = spawn("powershell", ["-NoProfile", "-Command", script], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const closed = new Promise((r) => holder.on("close", r));
    await new Promise((r) => holder.stdout.once("data", r));
    await expect(atomicWrite(file, "new ".repeat(5000))).rejects.toThrow();
    holder.stdin.end("\n");
    await closed;
    expect(text(root, "a.txt")).toBe("old ".repeat(5000));
    expect(readdirSync(root)).toEqual(["a.txt"]);
  });

  it("does not freeze when a large file is rewritten", async () => {
    const make = (word: string) => Array.from({ length: 12_000 }, (_, i) => `${word} ${(i * 7919) % 100_003}`).join("\n") + "\n";
    const { ctx } = setup({ "data.txt": make("a") });
    for (let offset = 1; offset < 12_000; offset += 2000) await run(readFileTool, { path: "data.txt", offset, limit: 2000 }, ctx);
    const started = Date.now();
    const r = await run(writeFileTool, { path: "data.txt", content: make("b") }, ctx);
    expect(r.ok).toBe(true);
    expect(r.display).toMatchObject({ added: 12_000, removed: 12_000 });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

/** Windows allows links to files only in developer mode or for administrators. */
const canLink = (() => {
  const dir = tempProject({ "a.txt": "a" });
  try {
    symlinkSync(join(dir, "a.txt"), join(dir, "link"));
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!canLink)("links to files", () => {
  const setup = () => {
    const root = tempProject({ "real.txt": "precious\n" });
    symlinkSync(join(root, "real.txt"), join(root, "link.txt"));
    return { root, ctx: ctxFor(root) };
  };

  it.each([
    ["delete_file", deleteFileTool, { path: "link.txt" }],
    ["move_file", moveFileTool, { from: "link.txt", to: "other.txt" }],
    ["apply_patch", applyPatchTool, { patch: "*** Begin Patch\n*** Delete File: link.txt\n*** End Patch" }],
  ] as Array<[string, Tool, unknown]>)("%s doesn't touch the file behind a link", async (_name, tool, input) => {
    const { root, ctx } = setup();
    const r = await run(tool, input, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toContain("link.txt is a link to real.txt");
    expect(readFileSync(join(root, "real.txt"), "utf8")).toBe("precious\n");
    expect(lstatSync(join(root, "link.txt")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(root, "other.txt"))).toBe(false);
  });

  it("still edits the file behind a link", async () => {
    const { root, ctx } = setup();
    await run(readFileTool, { path: "link.txt" }, ctx);
    expect((await run(editFileTool, { path: "link.txt", old_string: "precious", new_string: "changed" }, ctx)).ok).toBe(true);
    expect(readFileSync(join(root, "real.txt"), "utf8")).toBe("changed\n");
  });
});

describe("apply_patch is all or nothing", () => {
  const patch = (body: string, ctx: ToolContext) => run(applyPatchTool, { patch: `*** Begin Patch\n${body}\n*** End Patch` }, ctx);
  const text = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");

  it("applies every section when a file appears twice", async () => {
    const root = tempProject({ "a.txt": "one\ntwo\nthree\n" });
    const r = await patch("*** Update File: a.txt\n@@\n-one\n+1\n two\n*** Update File: a.txt\n@@\n two\n-three\n+3", ctxFor(root));
    expect(r.ok).toBe(true);
    expect(text(root, "a.txt")).toBe("1\ntwo\n3\n");
  });

  it("puts everything back when the last file can't be written", async () => {
    const root = tempProject({ "a.txt": "one\n", "b.txt": "gone?\n", "c.txt": "move\n", "file": "not a folder\n" });
    const ctx = ctxFor(root);
    const r = await patch(
      "*** Update File: a.txt\n@@\n-one\n+1\n*** Delete File: b.txt\n*** Update File: c.txt\n*** Move to: sub/d.txt\n@@\n-move\n+moved\n*** Add File: new.txt\n+x\n*** Add File: file/x.txt\n+y",
      ctx,
    );
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/no files were changed.*file\/x\.txt/is);
    expect(text(root, "a.txt")).toBe("one\n");
    expect(text(root, "b.txt")).toBe("gone?\n");
    expect(text(root, "c.txt")).toBe("move\n");
    expect(readdirSync(root).sort()).toEqual(["a.txt", "b.txt", "c.txt", "file"]);
    expect(ctx.services.ledger.changedFiles).toEqual([]);
  });

  it("renames files as unified diffs say", async () => {
    const root = tempProject({ "old.txt": "one\ntwo\n", "same.txt": "keep\n" });
    const diff = [
      "diff --git a/old.txt b/new.txt", "similarity index 60%", "rename from old.txt", "rename to new.txt", "--- a/old.txt", "+++ b/new.txt", "@@ -1,2 +1,2 @@", " one", "-two", "+2",
      "diff --git a/same.txt b/moved.txt", "similarity index 100%", "rename from same.txt", "rename to moved.txt", "",
    ].join("\n");
    const r = await run(applyPatchTool, { patch: diff }, ctxFor(root));
    expect(r.ok).toBe(true);
    expect(readdirSync(root).sort()).toEqual(["moved.txt", "new.txt"]);
    expect(text(root, "new.txt")).toBe("one\n2\n");
    expect(text(root, "moved.txt")).toBe("keep\n");
  });

  it("keeps blank lines at the start of a new file", () => {
    expect(parsePatch("*** Begin Patch\n*** Add File: a.txt\n+\n+\n+x\n*** End Patch")[0].content).toBe("\n\nx\n");
  });

  it("uses the @@ line when the snippet appears many times", async () => {
    const root = tempProject({ "a.py": ["a", "b", "c", "d"].map((f) => `def ${f}():\n    x = 1\n    return x\n`).join("\n") });
    const r = await patch("*** Update File: a.py\n@@ def b():\n-    x = 1\n+    x = 2\n     return x", ctxFor(root));
    expect(r.ok).toBe(true);
    expect(text(root, "a.py")).toMatch(/def b\(\):\n    x = 2/);
    expect(text(root, "a.py").match(/x = 1/g)).toHaveLength(3);
  });

  it("follows nested @@ lines, and never guesses when they fit several places", async () => {
    const cls = (name: string) => `class ${name}:\n    def setup(self):\n        pass\n\n    def run(self):\n        x = 1\n`;
    const src = `${cls("A")}\n${cls("B")}`;
    const root = tempProject({ "a.py": src });
    const vague = await patch("*** Update File: a.py\n@@ def run(self):\n-        x = 1\n+        x = 2", ctxFor(root));
    expect(vague.ok).toBe(false);
    expect(text(root, "a.py")).toBe(src);
    const r = await patch("*** Update File: a.py\n@@ class B:\n@@     def run(self):\n-        x = 1\n+        x = 2", ctxFor(root));
    expect(r.ok).toBe(true);
    expect(text(root, "a.py")).toBe(`${cls("A")}\n${cls("B").replace("x = 1", "x = 2")}`);
  });

  it("only matches whole lines", async () => {
    const root = tempProject({ "a.ini": "max_retries = 3\nname = x\n" });
    const r = await patch("*** Update File: a.ini\n@@\n-retries = 3\n+retries = 5", ctxFor(root));
    expect(r.ok).toBe(false);
    expect(text(root, "a.ini")).toBe("max_retries = 3\nname = x\n");
  });

  it("removes lines without leaving an empty one", async () => {
    const root = tempProject({ "a.txt": "a\nb\nc\nd\n", "b.txt": "a\nb" });
    const r = await patch("*** Update File: a.txt\n@@\n-b\n@@\n-c\n+\n*** Update File: b.txt\n@@\n-b", ctxFor(root));
    expect(r.ok).toBe(true);
    expect(text(root, "a.txt")).toBe("a\n\nd\n");
    expect(text(root, "b.txt")).toBe("a");
  });

  it("creates and deletes empty files in unified diffs", async () => {
    const root = tempProject({ "old/__init__.py": "", "a.txt": "one\n" });
    const diff = [
      "diff --git a/new/__init__.py b/new/__init__.py", "new file mode 100644", "index 0000000..e69de29",
      "diff --git a/old/__init__.py b/old/__init__.py", "deleted file mode 100644", "index e69de29..0000000",
      "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-one", "+two", "",
    ].join("\n");
    expect((await run(applyPatchTool, { patch: diff }, ctxFor(root))).ok).toBe(true);
    expect(existsSync(join(root, "new", "__init__.py"))).toBe(true);
    expect(existsSync(join(root, "old", "__init__.py"))).toBe(false);
    expect(text(root, "a.txt")).toBe("two\n");
  });

  it("deletes a binary file", async () => {
    const root = tempProject({ "a.txt": "one\n" });
    writeFileSync(join(root, "logo.bin"), Buffer.from([0, 1, 2, 3]));
    const ctx = ctxFor(root);
    expect((await patch("*** Delete File: logo.bin", ctx)).ok).toBe(true);
    await ctx.services.checkpoints.undoLast();
    expect([...readFileSync(join(root, "logo.bin"))]).toEqual([0, 1, 2, 3]);
  });

  it("explains problems in terms of the patch, not of another tool", async () => {
    const root = tempProject({ "a.txt": "x\ny\nx\n" });
    const r = await patch("*** Update File: a.txt\n@@\n-x\n+z", ctxFor(root));
    expect(r.ok).toBe(false);
    expect(r.content).not.toMatch(/old_string|replace_all/);
    expect(r.content).toMatch(/lines 1, 3.*context lines/s);
  });

  it("is shown to the user before they approve it", async () => {
    const root = tempProject({ "a.txt": "one\n", "b.txt": "x\n" });
    const preview = await previewEdit("apply_patch", { patch: "*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+1\n*** Delete File: b.txt\n*** End Patch" }, makeServices(root));
    expect(preview).toContain("-one");
    expect(preview).toContain("+1");
    expect(preview).toContain("b.txt");
  });
});

describe("reading says exactly what it shows", () => {
  it("fits whole lines into the space the model has, and continues where it stopped", async () => {
    const root = tempProject({ "big.txt": Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`).join("\n") + "\n" });
    const { agent, model } = makeAgent({
      root,
      mode: "autonomous",
      script: [{ toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] }, { toolCalls: [{ name: "write_file", input: { path: "big.txt", content: "line 1\n" } }] }, { text: "ok" }],
    });
    model.info = { id: "mock-1", contextWindow: 8_000 };
    await agent.runTurn("read", new AbortController().signal);
    const [shown, written] = agent.messages.flatMap((m) => (m.role === "tool" ? [m] : []));
    const numbers = [...shown.content.matchAll(/^ *(\d+)\tline \1 x+$/gm)].map((m) => Number(m[1]));
    expect(numbers.length).toBeGreaterThan(50);
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    expect(shown.content).toContain(`offset=${numbers.length + 1}`);
    expect(written.isError).toBe(true);
    expect(written.content).toContain(`offset=${numbers.length + 1}`);
  });

  it("reads parts of very large files", async () => {
    const root = tempProject({ "big.log": Array.from({ length: 120_000 }, (_, i) => `entry ${i + 1} ${"x".repeat(40)}`).join("\n") });
    const r = await run(readFileTool, { path: "big.log", offset: 100_000, limit: 2 }, ctxFor(root));
    expect(r.ok).toBe(true);
    expect(r.content).toMatch(/100000\tentry 100000 /);
  });

  it("does not count a line that was cut off as read", async () => {
    const root = tempProject({ "a.json": `{"a": 1,\n"b": "${"x".repeat(5000)}"}\n` });
    const ctx = ctxFor(root);
    await run(readFileTool, { path: "a.json" }, ctx);
    const r = await run(writeFileTool, { path: "a.json", content: "{}\n" }, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/line 2 is too long.*edit_file/s);
  });
});

describe("search tools", () => {
  const root = tempProject({
    "src/auth.ts": "export function login(user: string) {\n  return createSession(user);\n}\n",
    "src/session.ts": "export function createSession(u: string) {\n  return { u };\n}\n",
    ".env": "createSession=secret",
  });
  const ctx = ctxFor(root);

  it("greps with grouped output and never searches secret files", async () => {
    const r = await run(grepTool, { pattern: "createSession" }, ctx);
    expect(r.content).toContain("src/auth.ts");
    expect(r.content).toContain("2: ");
    expect(r.content).not.toContain(".env");
    expect((await run(grepTool, { pattern: "createSession", output_mode: "files" }, ctx)).content.split("\n").sort()).toEqual(["src/auth.ts", "src/session.ts"]);
    expect((await run(grepTool, { pattern: "nomatch_zz" }, ctx)).content).toMatch(/No matches/);
  });

  it("finds definitions vs references", async () => {
    const def = await run(findSymbolTool, { name: "createSession" }, ctx);
    expect(def.content).toContain("src/session.ts");
    expect(def.content).not.toContain("src/auth.ts");
    const refs = await run(findSymbolTool, { name: "createSession", kind: "references" }, ctx);
    expect(refs.content).toContain("src/auth.ts");
  });

  it("outlines files and maps the repo", async () => {
    expect((await run(outlineTool, { path: "src/auth.ts" }, ctx)).content).toMatch(/function login {2}:1 {2}\(exported\)/);
    const map = await run(repoMapTool, {}, ctx);
    expect(map.content).toMatch(/src\/auth\.ts\n {2}function login:1/);
  });
});

describe.each([
  ["ripgrep, if installed", true],
  ["the built-in search", false],
])("searching with %s", (_name, rg) => {
  beforeAll(() => void (engine.rg = rg));
  afterAll(() => void (engine.rg = true));
  const grep = (root: string, input: object, ctx = ctxFor(root)) => run(grepTool, input as { pattern: string }, ctx);

  it("never shows secret files, whatever the filter says", async () => {
    const root = tempProject({ ".env": "TOKEN=abc\n", "conf/private.txt": "TOKEN=abc\n", ".env.example": "TOKEN=\n", "a.ts": "TOKEN\n" });
    const ctx = ctxFor(root);
    ctx.services.matcher = new PathMatcher({ noRead: ["conf/private.txt"] });
    for (const input of [{}, { glob: ".env" }, { glob: ".env*" }, { glob: "**/*" }]) expect((await grep(root, { pattern: "TOKEN", ...input }, ctx)).content).not.toMatch(/\.env$|abc/m);
    // The template is meant to be read.
    expect((await grep(root, { pattern: "TOKEN", output_mode: "files" }, ctx)).content.split("\n").sort()).toEqual([".env.example", "a.ts"]);
    expect((await run(findSymbolTool, { name: "TOKEN", kind: "references" }, ctx)).content).not.toContain("abc");
  });

  it("shows files that may hold tokens only when they are named, because that asks the user", async () => {
    const root = tempProject({ ".npmrc": "//registry/:_authToken=abc\n", "a.ts": "_authToken\n" });
    expect((await grep(root, { pattern: "_authToken" })).content).toBe("a.ts\n  1: _authToken");
    expect((await grep(root, { pattern: "_authToken", path: ".npmrc" })).content).toContain(".npmrc\n  1: ");
  });

  it("supports filters that leave files out, and shows each context line once", async () => {
    const root = tempProject({ "a.ts": "1\nx\nx\n4\n", "b.md": "x\n" });
    expect((await grep(root, { pattern: "x", glob: "!*.md", context: 1 })).content).toBe("a.ts\n  1- 1\n  2: x\n  3: x\n  4- 4");
  });

  it("handles file names that look like results or patterns", async () => {
    const root = tempProject({ "notes/2024-01-15-plan.md": "needle\n", "app/[id].tsx": "one\nneedle\n", "app/i.tsx": "needle\n", "café.txt": "needle\n" });
    const all = await grep(root, { pattern: "needle" });
    expect(all.content).toContain("notes/2024-01-15-plan.md\n  1: needle");
    expect(all.content).toContain("café.txt\n  1: needle");
    const one = await grep(root, { pattern: "needle", path: "app/[id].tsx" });
    expect(one.content).toBe("app/[id].tsx\n  2: needle");
  });

  it("counts all matches when it lists files", async () => {
    const root = tempProject({ "a.txt": "x\n".repeat(150), "b.txt": "x\n", "c.txt": "y\n" });
    expect((await grep(root, { pattern: "x", output_mode: "files" })).content.split("\n").sort()).toEqual(["a.txt", "b.txt"]);
    expect((await grep(root, { pattern: "x", output_mode: "count" })).content.split("\n").sort()).toEqual(["a.txt: 150", "b.txt: 1"]);
    expect((await grep(root, { pattern: "x", path: "a.txt", max_results: 10 })).content).toMatch(/Stopped at 10 matches/);
  });

  it("matches the end of a line in files with Windows line endings", async () => {
    const root = tempProject({ "a.ts": "import x\r\nimport xy\r\n" });
    expect((await grep(root, { pattern: "x$" })).content).toBe("a.ts\n  1: import x");
  });

  it("explains what is wrong with a pattern", async () => {
    const r = await grep(tempProject({ "a.ts": "call(\n" }), { pattern: "call(" });
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/(unclosed|unterminated) group.*fixed_strings/is);
  });

  it("is not affected by the user's own ripgrep settings", async () => {
    const root = tempProject({ "a.ts": "Needle\n" });
    writeFileSync(join(root, "rc"), "--glob=!*.ts\n");
    process.env.RIPGREP_CONFIG_PATH = join(root, "rc");
    try {
      expect((await grep(root, { pattern: "Needle" })).content).toContain("a.ts");
    } finally {
      delete process.env.RIPGREP_CONFIG_PATH;
    }
  });

  it.runIf(process.platform === "win32")("searches the rest when a file can't be read, and says so", async () => {
    const root = tempProject({ "a.txt": "needle\n", "b.txt": "needle\n" });
    const fd = openSync(join(root, "a.txt"), constants.O_RDWR | 0x10000000);
    try {
      const r = await grep(root, { pattern: "needle" });
      expect(r.content).toContain("b.txt\n  1: needle");
      expect(r.content).toMatch(/not searched.*a\.txt/s);
      const none = await grep(root, { pattern: "nothing" });
      expect(none.ok).toBe(true);
      expect(none.content).toMatch(/No matches.*not searched.*a\.txt/s);
    } finally {
      closeSync(fd);
    }
  });

  it("gives up on a pattern that takes forever", { timeout: 60_000 }, async () => {
    const root = tempProject({ "a.txt": `${"a".repeat(36)}!\n`, "b.txt": "aa\n" });
    const started = Date.now();
    const r = await grep(root, { pattern: "^(a+)+$" });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.content).toContain("b.txt\n  1: aa");
    if (!rg) expect(r.content).toMatch(/not searched.*a\.txt/s);
  });

  it("finds definitions in the usual languages", async () => {
    const root = tempProject({
      "a.go": "func (s *Server) Start(ctx context.Context) error {\n}\n",
      "b.kt": "suspend fun load(id: Int): User {\n}\n",
      "c.c": "static int parse_args(int argc, char **argv)\n{\n}\n",
      "d.ts": "export const $store = create();\nclass A {\n  get<T>(key: string): T | undefined {\n  }\n}\nparse_args(1, 2);\n",
      "e.rb": "def self.build(x)\nend\n",
      "f.py": "async def handler(event):\n    return load(event)\n",
    });
    const at = async (name: string) => (await run(findSymbolTool, { name }, ctxFor(root))).content;
    expect(await at("Start")).toContain("a.go\n  1: ");
    expect(await at("load")).toBe("b.kt\n  1: suspend fun load(id: Int): User {");
    expect(await at("parse_args")).toBe("c.c\n  1: static int parse_args(int argc, char **argv)");
    expect(await at("$store")).toContain("d.ts\n  1: ");
    expect(await at("get")).toContain("d.ts\n  3: ");
    expect(await at("build")).toContain("e.rb\n  1: ");
    expect(await at("handler")).toContain("f.py\n  1: ");
  });
});

describe("maps and listings", () => {
  it("maps other directories the user added", async () => {
    const root = tempProject({ "a.ts": "export function here() {}\n" });
    const other = tempProject({ "lib/b.ts": "export function there() {}\n" });
    const ctx = ctxFor(root);
    ctx.services.ws.extra = [other];
    const r = await run(repoMapTool, { path: other }, ctx);
    expect(r.content).toContain("function there:1");
    expect(r.content).toContain(`${toPosix(other)}/lib/b.ts`);
  });

  it("shows a part of a file whose outline alone is too long", async () => {
    const root = tempProject({ "a.ts": Array.from({ length: 60 }, (_, i) => `export function someLongFunctionName${i}() {}`).join("\n") });
    const r = await run(repoMapTool, { max_chars: 1000 }, ctxFor(root));
    expect(r.content).toContain("function someLongFunctionName0:1");
    expect(r.content).toMatch(/truncated/);
  });

  it("does not outline secret files in the map", async () => {
    const root = tempProject({ "a.ts": "export function a() {}\n", "secrets.ts": "export const hiddenKey = 1;\n" });
    const ctx = ctxFor(root);
    ctx.services.matcher = new PathMatcher({ noRead: ["secrets.ts"] });
    expect((await run(repoMapTool, {}, ctx)).content).not.toContain("hiddenKey");
  });

  it("says when a directory to search in does not exist", async () => {
    const r = await run(globTool, { pattern: "*.ts", path: "scr" }, ctxFor(tempProject({ "src/a.ts": "" })));
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/not found.*src/);
  });

  it("does not show secret files in a git diff, and mentions new files", async () => {
    const root = tempProject({ ".env": "TOKEN=old\n", "a.ts": "one\n" });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "ignore" });
    git("init");
    git("add", "-Af");
    git("commit", "-m", "x");
    writeFileSync(join(root, ".env"), "TOKEN=new\n");
    writeFileSync(join(root, "a.ts"), "two\n");
    writeFileSync(join(root, "naïve name.ts"), "new\n");
    const r = await run(gitDiffTool, {}, ctxFor(root));
    expect(r.content).toContain("+two");
    expect(r.content).not.toContain("TOKEN");
    expect(r.content).toMatch(/new files.*naïve name\.ts/is);
    expect((await run(gitDiffTool, { base: "HEAD" }, ctxFor(root))).content).not.toContain("TOKEN");
    expect((await run(gitStatusTool, {}, ctxFor(root))).content).toContain("?? naïve name.ts");
  });
});

describe("a language server that misbehaves", () => {
  /** Reports an error for every new version of a file, but how and when depends on the mode. */
  const SERVER = `
    import { writeFileSync } from "node:fs";
    const mode = process.argv[2];
    writeFileSync(process.argv[3], String(process.pid));
    setInterval(() => {}, 1000);
    const send = (m) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b); };
    const publish = (d) => send({ method: "textDocument/publishDiagnostics", params: { uri: d.uri, version: d.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "problem in version " + d.version }] } });
    let buf = "";
    process.stdin.on("data", (c) => {
      buf += c;
      for (let m; (m = buf.match(/^Content-Length: (\\d+)\\r\\n\\r\\n/)) && buf.length >= m[0].length + Number(m[1]); ) {
        const msg = JSON.parse(buf.slice(m[0].length, m[0].length + Number(m[1])));
        buf = buf.slice(m[0].length + Number(m[1]));
        if (mode === "silent") continue;
        if (msg.method === "initialize") send({ id: msg.id, result: { capabilities: {} } });
        if (msg.method === "textDocument/didOpen") publish(msg.params.textDocument);
        if (msg.method === "textDocument/didChange" && mode === "crash") process.exit(3);
        if (msg.method === "textDocument/didChange") setTimeout(() => publish(msg.params.textDocument), 1200);
      }
    });`;
  const start = async (mode: string) => {
    const root = tempProject({ "a.py": "one\n" });
    const ctx = ctxFor(root);
    const script = join(ctx.services.artifactsDir, "server.mjs");
    const pidFile = join(ctx.services.artifactsDir, "pid");
    writeFileSync(script, SERVER);
    const lsp = new LspManager(root, { enabled: true, diagnostics_timeout_ms: 700, servers: { python: { command: [process.execPath, script, mode, pidFile] } } });
    ctx.services.lsp = lsp;
    await run(readFileTool, { path: "a.py" }, ctx);
    await vi.waitFor(() => expect(readFileSync(pidFile, "utf8")).not.toBe(""), { timeout: 10_000 });
    const edit = (from: string, to: string) => run(editFileTool, { path: "a.py", old_string: from, new_string: to }, ctx);
    const alive = () => {
      try {
        return process.kill(Number(readFileSync(pidFile, "utf8")), 0);
      } catch {
        return false;
      }
    };
    return { lsp, edit, alive };
  };

  it("does not hold up an edit when it never answers, and is stopped at the end", async () => {
    const { lsp, edit, alive } = await start("silent");
    const started = Date.now();
    expect((await edit("one", "two")).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
    await lsp.dispose();
    expect(alive()).toBe(false);
  }, 60_000);

  it("is not quoted with results for an older version of the file", async () => {
    const { lsp, edit } = await start("slow");
    await vi.waitFor(async () => expect(await lsp.diagnostics(join(tempProject(), "warm.py"), "x")).toHaveLength(1), { timeout: 10_000 });
    expect((await edit("one", "two")).content).not.toMatch(/Language server/);
    const second = await edit("two", "three"); // version 2 arrives while version 3 is awaited
    expect(second.content).not.toMatch(/version [12]/);
    await lsp.dispose();
  }, 60_000);

  it("is shown as failed after a crash, and edits go on", async () => {
    const { lsp, edit } = await start("crash");
    expect((await edit("one", "two")).ok).toBe(true);
    expect((await edit("two", "three")).ok).toBe(true);
    expect(lsp.status().find((s) => s.id === "python")).toMatchObject({ state: "failed" });
    await lsp.dispose();
  }, 60_000);
});

describe("run_command", () => {
  it("runs commands, reports exit codes, and records evidence", async () => {
    const root = tempProject();
    const ctx = ctxFor(root);
    const ok = await run(runCommandTool, { command: "echo hello" }, ctx);
    expect(ok.ok).toBe(true);
    expect(ok.content).toMatch(/Exit code: 0/);
    expect(ok.content).toContain("hello");
    const bad = await run(runCommandTool, { command: "exit 3" }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.content).toMatch(/Exit code: 3/);
    expect(ctx.services.ledger.commands.map((c) => c.exitCode)).toEqual([0, 3]);
  });

  it("times out and kills the process", async () => {
    const root = tempProject();
    const r = await run(runCommandTool, { command: "sleep 30", timeout_ms: 1500 }, ctxFor(root));
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/Timed out/);
  });

  it("refuses to block on long-running servers", async () => {
    const r = await run(runCommandTool, { command: "npm run dev" }, ctxFor(tempProject()));
    expect(r.content).toMatch(/background: true/);
  });

  it("does not leak credential env vars to commands", async () => {
    process.env.MENDIT_TEST_API_KEY = "super-secret-value-1234";
    try {
      const r = await run(runCommandTool, { command: "env" }, ctxFor(tempProject()));
      expect(r.content).not.toContain("super-secret-value-1234");
      expect(r.content).not.toContain("MENDIT_TEST_API_KEY");
    } finally {
      delete process.env.MENDIT_TEST_API_KEY;
    }
  });

  it("truncates huge output and saves the full log", async () => {
    const root = tempProject();
    const ctx = ctxFor(root);
    ctx.services.config.shell.max_output_chars = 2000;
    const r = await run(runCommandTool, { command: "seq 1 20000" }, ctx);
    expect(r.content).toMatch(/characters of output omitted/);
    const logPath = r.content.match(/saved to (.+?);/)?.[1];
    expect(logPath && statSync(logPath).size).toBeGreaterThan(50_000);
  });
});
