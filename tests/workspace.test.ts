// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { EventEmitter } from "node:events";
import { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenEmulator } from "../e2e/screen.js";
import { PromptHistory } from "../src/cli/history.js";
import { rankFiles } from "../src/cli/suggest.js";
import type { PickItem } from "../src/cli/terminal.js";
import { makeTheme } from "../src/cli/theme.js";
import { TextBuffer } from "../src/cli/workspace/buffer.js";
import { CellReader, cells, emphasize, fit, paint, textOf, widthOf, wrapCells } from "../src/cli/workspace/cells.js";
import { CodeView } from "../src/cli/workspace/code-view.js";
import { CommandPanel } from "../src/cli/workspace/command-panel.js";
import { Highlighter } from "../src/cli/workspace/highlight.js";
import { KeyDecoder } from "../src/cli/workspace/keys.js";
import { Transcript } from "../src/cli/workspace/transcript.js";
import { WorkspaceUI } from "../src/cli/workspace/workspace-ui.js";
import { Workspace, type Session } from "../src/cli/workspace/workspace.js";
import type { MockScript } from "../src/models/mock.js";
import { applyPatchTool } from "../src/tools/patch.js";
import { runCommandTool } from "../src/tools/shell.js";
import { unifiedDiff } from "../src/tools/helpers.js";
import { makeAgent, makeServices, RecordingUI, tempProject } from "./helpers.js";

const plain = makeTheme(process.stdout, { color: "never", unicode: "always" });
const colored = makeTheme(process.stdout, { color: "always", unicode: "always" });
const text = (rows: ReturnType<typeof cells>[]) => rows.map((r) => textOf(r).trimEnd());

describe("cells", () => {
  it("keeps colours and drops every other code", () => {
    const [line] = new CellReader().read("a\x1b[31mb\x1b[2J\x1b[5;5Hc\x1b]0;title\x07d\x1b[0m\x07e\x1b[?1049h");
    expect(textOf(line)).toBe("abcde");
    expect(line.map((c) => c.st)).toEqual(["", "31", "31", "31", ""]);
    expect(paint(line)).toBe("a\x1b[0;31mbcd\x1b[0me");
  });

  it("remembers a colour from one piece of text to the next", () => {
    const r = new CellReader();
    r.read("\x1b[1m\x1b[38;2;1;2;3mx");
    expect(r.read("y")[0][0].st).toBe("1;38;2;1;2;3");
    expect(r.read("\x1b[22my")[0][0].st).toBe("38;2;1;2;3");
  });

  it("counts columns of wide characters, accents, and tabs", () => {
    expect(widthOf(cells("日本"))).toBe(4);
    expect(widthOf(cells("e\u0301"))).toBe(1);
    expect(widthOf(cells("👍🏽"))).toBe(2);
    expect(widthOf(cells("a\tb"))).toBe(5);
    expect(textOf(cells("a\u202eb\u200bc"))).toBe("abc");
  });

  it("keeps vowel signs and accents with their letter", () => {
    expect(widthOf(cells("नमस्ते"))).toBe(4);
    expect(textOf(cells("नमस्ते"))).toBe("नमस्ते");
    expect(textOf(cells("e\u0301"))).toBe("e\u0301");
    // Thousands of accents on one letter would fill the screen.
    expect(textOf(cells(`e${"\u0301".repeat(5000)}x`)).length).toBeLessThan(20);
  });

  it("cuts and fills to an exact width, also through a wide character", () => {
    expect(textOf(fit(cells("abc"), 5))).toBe("abc  ");
    expect(textOf(fit(cells("a日b"), 2))).toBe("a ");
    expect(textOf(fit(cells("a日b"), 3, 2))).toBe(" b ");
  });

  it("wraps between words, and inside a word only when it has to", () => {
    expect(text(wrapCells(cells("the quick brown fox"), 10))).toEqual(["the quick", "brown fox"]);
    expect(text(wrapCells(cells("abcdefghijkl"), 5))).toEqual(["abcde", "fghij", "kl"]);
    expect(text(wrapCells(cells("- one two three"), 9, 2))).toEqual(["- one two", "  three"]);
    for (const row of wrapCells(cells("日本語のテキスト and words"), 7)) expect(widthOf(row)).toBeLessThanOrEqual(7);
  });

  it("marks columns", () => expect(emphasize(cells("abc"), 1, 2, "7").map((c) => c.st)).toEqual(["", "7", ""]));
});

describe("key decoding", () => {
  const read = (...chunks: string[]) => {
    const d = new KeyDecoder();
    return [...chunks.flatMap((c) => d.push(c)), ...d.flush()];
  };

  it("reads keys, also when a sequence arrives in pieces", () => {
    expect(read("\x1b[A")).toEqual([{ type: "key", name: "up" }]);
    expect(read("\x1b", "[", "1;5C")).toEqual([{ type: "key", name: "right", ctrl: true }]);
    expect(read("\x1b[Z", "\x13", "\r", "\x1b\r", "\n")).toEqual([
      { type: "key", name: "tab", shift: true },
      { type: "key", name: "s", ctrl: true },
      { type: "key", name: "enter" },
      { type: "key", name: "enter", alt: true },
      { type: "key", name: "j", ctrl: true },
    ]);
    expect(read("\x1b")).toEqual([{ type: "key", name: "escape" }]);
  });

  it("keeps a paste in one piece, whatever is in it", () => {
    expect(read("\x1b[200~line 1\r\nline", " 2\x1b[A\x1b[20", "1~x")).toEqual([{ type: "text", text: "line 1\nline 2\x1b[A", pasted: true }, { type: "text", text: "x" }]);
  });

  it("reads characters that arrive in two halves", () => {
    const d = new KeyDecoder();
    const bytes = Buffer.from("é");
    expect([...d.push(bytes.subarray(0, 1)), ...d.push(bytes.subarray(1))]).toEqual([{ type: "text", text: "é" }]);
  });

  it("reads the mouse, and the wheel from terminals that send arrows for it", () => {
    expect(read("\x1b[<0;5;3M", "\x1b[<0;6;3m", "\x1b[<65;1;1M")).toEqual([
      { type: "mouse", action: "down", x: 4, y: 2 },
      { type: "mouse", action: "up", x: 5, y: 2 },
      { type: "mouse", action: "wheeldown", x: 0, y: 0 },
    ]);
    expect(read("\x1b[A\x1b[A\x1b[A").map((e) => e.type === "mouse" && e.action)).toEqual(["wheelup", "wheelup", "wheelup"]);
  });
});

describe("text buffer", () => {
  it("inserts, moves, deletes words, and undoes a typed word at once", () => {
    const b = new TextBuffer();
    for (const ch of "hello world") b.insert(ch);
    b.key({ type: "key", name: "w", ctrl: true });
    expect(b.text).toBe("hello ");
    b.undo();
    expect(b.text).toBe("hello world");
    b.undo();
    expect(b.text).toBe("hello ");
    b.redo();
    expect(b.text).toBe("hello world");
  });

  it("splits and joins lines, and says when it can't go further", () => {
    const b = new TextBuffer("one\ntwo");
    b.moveTo(0, 1);
    b.insert("X\nY");
    expect(b.lines).toEqual(["oX", "Yne", "two"]);
    b.moveTo(1, 0);
    b.key({ type: "key", name: "backspace" });
    expect(b.lines).toEqual(["oXYne", "two"]);
    expect(b.key({ type: "key", name: "up" })).toBe(false);
    expect(b.key({ type: "key", name: "down" })).toBe(true);
    expect(b.key({ type: "key", name: "down" })).toBe(false);
  });

  it("treats an emoji as one character", () => {
    const b = new TextBuffer();
    b.insert("a👍🏽");
    b.key({ type: "key", name: "backspace" });
    expect(b.text).toBe("a");
  });
});

describe("transcript", () => {
  it("wraps to the width it is shown at and scrolls by rows", () => {
    const t = new Transcript();
    t.write("first line\nsecond ");
    t.write("line is longer\n");
    expect(text(t.rows(12, 10))).toEqual(["first line", "second line", "is longer"]);
    expect(t.height(12)).toBe(3);
    expect(t.height(80)).toBe(2);
    expect(text(t.rows(12, 2, 1))).toEqual(["first line", "second line"]);
  });

  it("forgets the oldest lines of a very long session", () => {
    const t = new Transcript();
    for (let i = 0; i < 12_000; i++) t.write(`line ${i}\n`);
    expect(t.height(80)).toBeLessThan(6000);
    expect(text(t.rows(80, 1))).toEqual(["line 11999"]);
  });
});

describe("command panel", () => {
  it("shows commands with their output, progress lines, and result", () => {
    const p = new CommandPanel(plain);
    p.begin("1", "npm test");
    p.output("10%\r50%\r100%\ndone");
    expect(text(p.render(60, 6))[0]).toContain("running");
    p.end("other", { exitCode: 1, durationMs: 5 });
    p.end("1", { exitCode: 0, durationMs: 1500 });
    const rows = text(p.render(60, 6));
    expect(rows[0]).toMatch(/Terminal .* ✓ exit 0 1\.5s/);
    expect(rows.slice(1)).toEqual([" $ npm test", " 100%", " done"]);
    p.begin("2", "npm run lint");
    p.end("2", { note: "did not run", ok: false });
    expect(text(p.render(60, 9))).toEqual([expect.stringContaining("✗ did not run"), " $ npm test", " 100%", " done", "", " $ npm run lint"]);
  });
});

describe("highlighting", () => {
  it("colours code without changing it, and follows comments over lines", () => {
    const h = new Highlighter("a.ts");
    const first = h.line("const a = 1; /* start", "");
    expect(first.styles.length).toBe("const a = 1; /* start".length);
    expect(first.styles[0]).not.toBe("");
    const second = h.line("still */ return", first.next);
    expect(new Set(second.styles.slice(0, 8)).size).toBe(1);
    expect(second.next).toBe("");
    expect(new Highlighter("unknown.xyz").line("const", "").styles.every((s) => !s)).toBe(true);
  });
});

describe("suggested files", () => {
  it("prefers names that start with what was typed", () => {
    const files = ["src/deep/recart.ts", "docs/carts/readme.md", "src/cart.ts", "src/other.ts", "src/c/a/r/tea.ts"];
    expect(rankFiles(files, "cart")).toEqual(["src/cart.ts", "src/deep/recart.ts", "docs/carts/readme.md", "src/c/a/r/tea.ts"]);
    expect(rankFiles(files, "zzz")).toEqual([]);
  });
});

describe("code view", () => {
  const BEFORE = "one\ntwo\nthree\nfour\n";
  const show = (v: CodeView, h = 12) => text(v.render(50, h, true, []).rows);

  it("marks what Mendit changed, with the lines that are gone", () => {
    const root = tempProject({ "a.txt": "one\n2\nthree\nfour\nfive\n" });
    const v = new CodeView(plain, root);
    v.changed(join(root, "a.txt"), unifiedDiff("a.txt", BEFORE, "one\n2\nthree\nfour\nfive\n").diff, false);
    expect(show(v)).toEqual([" 1   one", "   - two", " 2 + 2", " 3   three", " 4   four", " 5 + five", " 6"]);
    expect(v.position()).toBe("a.txt:2 of 6 lines · +2 -1");
    // A second change in the same turn adds to the first one.
    writeFileSync(join(root, "a.txt"), "one\n2\n3\nfour\nfive\n");
    v.changed(join(root, "a.txt"), unifiedDiff("a.txt", "one\n2\nthree\nfour\nfive\n", "one\n2\n3\nfour\nfive\n").diff, false);
    expect(v.position()).toContain("+3 -2");
    v.newTurn();
    expect(v.position()).toBe("a.txt:3 of 6 lines");
  });

  it("keeps line endings and the byte order mark when it saves", async () => {
    const root = tempProject({ "w.txt": "\ufeffone\r\ntwo\r\n" });
    const v = new CodeView(plain, root);
    v.open(join(root, "w.txt"));
    v.editing = true;
    v.type("X");
    v.key({ type: "key", name: "enter" });
    expect(v.unsaved).toEqual(["w.txt"]);
    expect(await v.save()).toBe("saved");
    expect(readFileSync(join(root, "w.txt"), "utf8")).toBe("\ufeffX\r\none\r\ntwo\r\n");
    expect(v.unsaved).toEqual([]);
    expect(await v.save()).toBe("unchanged");
  });

  it("notices changes on disk, but never replaces what is being typed", async () => {
    const root = tempProject({ "a.txt": "one\n" });
    const path = join(root, "a.txt");
    const v = new CodeView(plain, root);
    v.open(path);
    writeFileSync(path, "one\nnew\n");
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    expect(v.poll()).toBe(true);
    expect(show(v)).toContain(" 2   new");
    v.editing = true;
    v.type("mine ");
    writeFileSync(path, "theirs\n");
    v.poll();
    expect(show(v)[0]).toBe(" 1   mine one");
    expect(await v.save()).toBe("conflict");
    expect(readFileSync(path, "utf8")).toBe("theirs\n");
    v.discard();
    expect(show(v)[0]).toBe(" 1   theirs");
  });

  it("says why a file can't be shown", () => {
    const root = tempProject({ "a.bin": "a\0b" });
    const v = new CodeView(plain, root);
    expect(v.open(join(root, "a.bin"))).toBe(false);
    expect(show(v).join()).toContain("not a text file");
    expect(v.open(join(root, "none.txt"))).toBe(false);
    expect(show(v).join()).toContain("doesn't exist");
  });

  it("uses one tab for files that were only read", () => {
    const root = tempProject({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const v = new CodeView(plain, root);
    const tabs = () => textOf(v.tabs(60, false)).trim().split(/ *│ */);
    v.open(join(root, "a.txt"), { preview: true });
    v.open(join(root, "b.txt"), { preview: true });
    expect(tabs()).toEqual(["b.txt"]);
    v.open(join(root, "c.txt"));
    v.open(join(root, "a.txt"), { preview: true });
    expect(tabs()).toEqual(["c.txt", "a.txt"]);
    v.removed(join(root, "a.txt"));
    expect(v.current?.rel).toBe("c.txt");
  });

  it("finds text and lines, and moves between changes", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
    const after = lines.map((l, i) => (i === 49 || i === 149 ? `${l} changed` : l)).join("\n");
    const root = tempProject({ "long.txt": after });
    const v = new CodeView(plain, root);
    v.changed(join(root, "long.txt"), unifiedDiff("long.txt", lines.join("\n"), after).diff, false);
    show(v);
    expect(v.current?.line).toBe(50);
    v.nextChange(1);
    expect(v.current?.line).toBe(150);
    v.nextChange(1);
    expect(v.current?.line).toBe(50);
    expect(v.find("LINE 120")).toBe(true);
    expect(v.current?.line).toBe(120);
    expect(v.find(":7")).toBe(true);
    expect(v.current?.line).toBe(7);
    expect(v.find("nothing like this")).toBe(false);
  });

  it("shows control characters instead of sending them", () => {
    const root = tempProject({ "evil.txt": "a\x1b[2Jb\x07\n" });
    const v = new CodeView(colored, root);
    v.open(join(root, "evil.txt"));
    const rows = v.render(40, 5, false, []).rows;
    // eslint-disable-next-line no-control-regex
    expect(textOf(rows[0])).not.toMatch(/[\x00-\x1f]/);
    expect(textOf(rows[0])).toContain("[2Jb");
  });
});

// ---------------------------------------------------------------------------

class FakeOut extends EventEmitter {
  isTTY = true;
  sent = "";
  readonly screen: ScreenEmulator;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.screen = new ScreenEmulator(columns, rows);
  }
  write(s: string): boolean {
    this.sent += s;
    this.screen.write(s);
    return true;
  }
}
class FakeIn extends EventEmitter {
  raw = false;
  setRawMode(on: boolean): void {
    this.raw = on;
  }
  resume(): void {}
  pause(): void {}
}

describe("workspace", () => {
  let ws: Workspace;
  let out: FakeOut;
  let stdin: FakeIn;
  const open = (o: { cols?: number; rows?: number; files?: Record<string, string>; theme?: typeof plain } = {}) => {
    out = new FakeOut(o.cols ?? 120, o.rows ?? 30);
    stdin = new FakeIn();
    ws = new Workspace(o.theme ?? plain, tempProject(o.files), new PromptHistory(), { stdin: stdin as unknown as NodeJS.ReadStream, stdout: out as unknown as NodeJS.WriteStream, mouse: true });
    ws.start();
    return ws;
  };
  const type = (s: string) => stdin.emit("data", Buffer.from(s));
  /** The screen after the next frame. */
  const screen = async () => {
    await vi.advanceTimersByTimeAsync(60);
    return out.screen.text;
  };
  const answerOf = <T>(p: Promise<T>) => {
    const box: { value?: T } = {};
    void p.then((v) => (box.value = v));
    return box;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    rmSync(join(process.env.MENDIT_HOME!, "history"), { force: true });
  });
  afterEach(() => {
    ws.stop();
    vi.useRealTimers();
  });

  it("restores the terminal and leaves the conversation in it", async () => {
    open();
    ws.write("hello there\n");
    expect(await screen()).toContain("hello there");
    expect(stdin.raw).toBe(true);
    ws.stop();
    expect(out.screen.fullScreen).toBe(false);
    expect(out.screen.text).toContain("hello there");
    expect([...out.screen.modes].filter((m) => m !== "25")).toEqual([]);
    expect(out.screen.cursorVisible).toBe(true);
    ws.write("afterwards\n");
    expect(out.screen.text).toContain("afterwards");
  });

  it("only sends what changed", async () => {
    open();
    ws.write("one\n");
    await screen();
    out.sent = "";
    ws.write("two\n");
    await screen();
    expect(out.sent.length).toBeLessThan(400);
  });

  it("doesn't take typing for the answer to a question that just appeared", async () => {
    open();
    ws.watchInterrupt(() => undefined);
    type("next I want 1");
    const answer = answerOf(ws.choose("Allow Mendit to run a command?", [{ key: "y", label: "Yes" }, { key: "n", label: "No" }], { typed: "or say what to do" }));
    type("1");
    type("\r");
    await screen();
    expect(answer.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(700);
    type("1");
    await screen();
    expect(answer.value).toBe("y");
    // What was being typed is still there.
    expect(await screen()).toContain("next I want 1");
  });

  it("answers questions at once when nobody was typing", async () => {
    open();
    const first = answerOf(ws.ask("Your name: "));
    type("Ada\r");
    await screen();
    expect(first.value).toBe("Ada");
    const second = answerOf(ws.ask("Your key: ", { mask: true }));
    type("s3cret");
    expect(await screen()).toContain("❯ ******");
    type("\r");
    await screen();
    expect(second.value).toBe("s3cret");
    expect(out.sent).not.toContain("s3cret");
  });

  it("keeps short answers and keys on one line", async () => {
    open();
    const key = answerOf(ws.ask("Your key: ", { mask: true }));
    type("abc");
    type("\n"); // Ctrl+J
    type("\x1b[200~def\n\x1b[201~");
    await screen();
    type("\r");
    await screen();
    expect(key.value).toBe("abcdef");
    const pick = answerOf(ws.choose!("Which one?", [{ key: "a", label: "First" }, { key: "b", label: "Second" }]));
    type("\n");
    expect(await screen()).toMatch(/❯ 1\. First/);
    type("2");
    await screen();
    expect(pick.value).toBe("b");
  });

  it("lets the user finish what they opened before Mendit's question takes the keys", async () => {
    open({ files: { "a.txt": "one\n" } });
    type("\x10"); // Ctrl+P
    expect(await screen()).toContain("Open file");
    const asked = answerOf(ws.choose!("Allow this?", [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }]));
    type("1");
    expect(await screen()).toContain("Open file");
    expect(asked.value).toBeUndefined();
    type("\x1b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await screen()).toContain("Allow this?");
    type("1");
    await screen();
    expect(asked.value).toBe("yes");
  });

  it("puts a question that is too long for the box into the conversation", async () => {
    open({ cols: 70 });
    void ws.ask(`Do you want ${"really ".repeat(12)}this? [y/N] `);
    const s = await screen();
    expect(s).toContain("Do you want really");
    expect(s).toMatch(/─ Your answer ─/);
  });

  it("keeps the place of someone who reads further up", async () => {
    open({ cols: 80, rows: 20 });
    for (let i = 1; i <= 60; i++) ws.write(`line ${i}\n`);
    await screen();
    type("\x1b[5~");
    const before = (await screen()).match(/line \d+/)![0];
    ws.write("fresh 1\nfresh 2\n");
    const after = await screen();
    expect(after.match(/line \d+/)![0]).toBe(before);
    expect(after).toContain("2 new lines below");
    type("\x1b[6~\x1b[6~");
    type("\x1b[6~");
    type("\x1b[6~");
    expect(await screen()).toContain("fresh 2");
  });

  it("scrolls, focuses, and copies with the mouse", async () => {
    open({ files: { "a.js": Array.from({ length: 80 }, (_, i) => `row${i + 1}`).join("\n") } });
    ws.write("copy this text please\n");
    ws.open("a.js");
    await screen();
    const y = out.screen.lines.findIndex((l) => l.includes("copy this")) + 1;
    type(`\x1b[<0;7;${y}M`);
    type(`\x1b[<32;15;${y}M`);
    type(`\x1b[<0;15;${y}m`);
    expect(await screen()).toContain("Copied 9 characters");
    expect(out.sent).toContain(`\x1b]52;c;${Buffer.from("this text").toString("base64")}\x07`);
    type("\x1b[<65;90;5M");
    expect(await screen()).toMatch(/4 {3}row4/);
    expect(out.screen.text).not.toMatch(/ 1 {3}row1\n/);
    type("\x1b[<0;90;5M");
    type("\x1b[<0;90;5m");
    expect(await screen()).toContain("e edit");
  });

  it("doesn't pull someone out of the file they are editing", async () => {
    open({ files: { "a.js": "code\n" } });
    ws.open("a.js");
    type("\t");
    type("e");
    type("my ");
    const answer = answerOf(ws.choose("Allow it?", [{ key: "y", label: "Yes" }, { key: "n", label: "No" }]));
    type("1");
    const s = await screen();
    expect(s).toContain("my 1code");
    expect(s).toContain("Press Esc to answer");
    expect(answer.value).toBeUndefined();
    type("\x13");
    await vi.waitFor(() => expect(readFileSync(join(ws.root, "a.js"), "utf8")).toBe("my 1code\n"));
    await screen();
    type("\x1b");
    await vi.advanceTimersByTimeAsync(100);
    type("\x1b");
    await vi.advanceTimersByTimeAsync(700);
    type("2");
    await screen();
    expect(answer.value).toBe("n");
  });

  it("wraps long input, shows the cursor in the right place, and scrolls inside the box", async () => {
    open({ cols: 60, rows: 20 });
    void ws.readPrompt("", "");
    type("x".repeat(60));
    await screen();
    expect(out.screen.cursor).toEqual({ x: 4 + 6, y: 17 });
    type(`\x1b[200~${"\nmore".repeat(20)}\x1b[201~`);
    const s = await screen();
    expect(s.split("\n").filter((l) => l.includes("more")).length).toBe(8);
    expect(out.screen.lines[0]).toContain("mendit");
  });

  it("draws exactly as wide as the window, whatever the text and the symbols", async () => {
    for (const theme of [plain, colored, makeTheme(process.stdout, { color: "never", unicode: "never" })]) {
      for (const [cols, rows] of [[60, 16], [99, 20], [100, 24], [220, 60], [30, 8]]) {
        open({ cols, rows, theme, files: { "wide.md": `# 日本語 ${"テスト".repeat(80)}\n\ttabs\n` } });
        ws.write(`日本語 ${"👍".repeat(120)} ${"long".repeat(60)}\n`);
        ws.commands.begin("1", "echo hello");
        ws.commands.output(`${"wide 語 ".repeat(60)}\n`);
        ws.open("wide.md");
        void ws.choose("A question that is quite long for a small window, isn't it?", Array.from({ length: 12 }, (_, i) => ({ key: String(i), label: `Answer ${i} ${"with words ".repeat(12)}` })));
        const { rows: drawn } = ws.compose();
        expect(drawn.length).toBe(rows);
        for (const r of drawn) expect(widthOf(r)).toBe(cols);
        ws.stop();
      }
    }
  });

  it("uses no line drawing characters where they can't be shown", async () => {
    open({ theme: makeTheme(process.stdout, { color: "never", unicode: "never" }), files: { "a.js": "x\n" } });
    ws.open("a.js");
    ws.commands.begin("1", "ls");
    void ws.choose("Allow it?", [{ key: "y", label: "Yes" }]);
    // eslint-disable-next-line no-control-regex
    expect((await screen()).replace(/·/g, "")).toMatch(/^[\x00-\x7f]*$/);
  });

  describe("the start screen", () => {
    const session = (o: Partial<Session> = {}): Session => ({
      title: "shop",
      place: "~/shop · git main",
      status: () => ["balanced", "qwen3:8b", "3% context"],
      provider: () => "Ollama, on this computer",
      cycleMode: () => undefined,
      changeModel: () => undefined,
      opensMenu: (s) => s === "/model",
      saved: () => undefined,
      ...o,
    });
    const home = (o: Parameters<typeof open>[0] = {}, s: Partial<Session> = {}) => {
      open(o);
      ws.showHome({ version: "1.2.3", author: "Ada", year: "2026", place: "~/shop" });
      ws.connect(session(s));
      return answerOf(ws.readPrompt("", ""));
    };

    it.each([
      [120, 40, /███    ███ ███████ ███    ██ ██████  ██ ████████/],
      [80, 24, /███    ███ ███████ ███    ██ ██████  ██ ████████/],
      [60, 16, /█▀▄▀█ █▀▀ █▄ █ █▀▄ █ ▀█▀/],
      [40, 10, /Ask Mendit/],
    ])("shows the title, the box, and the model in a window of %i by %i", async (cols, rows, title) => {
      home({ cols, rows });
      const s = await screen();
      expect(s).toMatch(title);
      expect(s).toContain("Ask Mendit");
      const { rows: cellRows, cursor } = ws.compose();
      expect(cellRows.length).toBe(rows);
      expect(cellRows.map(widthOf)).toEqual(Array(rows).fill(cols));
      expect(out.screen.lines[cursor!.y]).toContain("❯ Ask Mendit");
      expect(out.screen.lines.at(-1)).toContain("v1.2.3");
      if (cols < 60) return;
      expect(s).toContain(cols < 80 ? "balanced · qwen3:8b" : "balanced · qwen3:8b Ollama, on this computer");
      expect(s).toContain("F2 change model");
      expect(s).toMatch(/\n *by Ada\n/);
      expect(out.screen.lines.at(-1)).toMatch(/~\/shop · git main +© 2026 Ada · v1\.2\.3/);
      // The box is in the middle.
      const box = out.screen.lines.find((l) => l.includes("╭"))!;
      expect(Math.abs(box.indexOf("╭") - (cols - 1 - box.lastIndexOf("╮")))).toBeLessThanOrEqual(1);
    });

    it("makes way for the conversation with the first request, and for the code", async () => {
      const answer = home();
      type("fix it\r");
      const s = await screen();
      expect(answer.value).toEqual({ kind: "line", text: "fix it" });
      expect(s).not.toContain("███");
      expect(s).toContain("❯ fix it");
      ws.stop();
      home();
      type("\x0f"); // Ctrl+O
      expect(await screen()).toContain("Files open here");
    });

    it("stays while a menu is used, and takes its messages away when that worked out", async () => {
      const answer = home();
      type("/model\r");
      expect(await screen()).toContain("███");
      expect(answer.value).toEqual({ kind: "line", text: "/model" });
      await ws.aside(async () => {
        ws.write("Checking the key\n");
        expect(await screen()).toMatch(/███[\s\S]*Checking the key\n\n *╭/);
        return true;
      });
      ws.tell("Now using it");
      const s = await screen();
      expect(s).not.toContain("Checking the key");
      expect(out.screen.lines.at(-1)).toContain("Now using it");
      await ws.aside(async () => (ws.write("It was refused\n"), false));
      expect(await screen()).toContain("It was refused");
    });

    it("shows only the question while Mendit asks something", async () => {
      open();
      ws.showHome({ version: "1.2.3", author: "Ada", year: "2026", place: "~/shop" });
      expect(await screen()).toContain("Starting…");
      ws.write("This project has its own settings.\n");
      const answer = answerOf(ws.ask("Trust this project? [y/N] "));
      const s = await screen();
      expect(s).toMatch(/███[\s\S]*its own settings[\s\S]*─ Trust this project\? \[y\/N\] ─/);
      expect(s).not.toMatch(/Starting|Tip/);
      type("n\r");
      await screen();
      expect(answer.value).toBe("n");
    });

    it("gives up the title when there is more to say than fits", async () => {
      home({ rows: 20 });
      ws.write(Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join(""));
      const s = await screen();
      expect(s).not.toContain("▄▀█");
      expect(s).toContain("line 29");
    });

    it("needs no special characters or colours", async () => {
      home({ theme: makeTheme(process.stdout, { color: "never", unicode: "never" }) });
      const s = (await screen()).replace(/·/g, "");
      // eslint-disable-next-line no-control-regex
      expect(s).toMatch(/^[\x00-\x7f]*$/);
      expect(s).toMatch(/###    ### ####### ###    ## ######  ## ########/);
    });

    it("opens the model menu with F2 and by clicking on the model, but not while Mendit works", async () => {
      const changeModel = vi.fn();
      home({}, { changeModel });
      await screen();
      type("\x1bOQ");
      expect(changeModel).toHaveBeenCalledTimes(1);
      const y = out.screen.lines.findIndex((l) => l.includes("qwen3:8b"));
      const x = out.screen.lines[y].indexOf("qwen3:8b");
      type(`\x1b[<0;${x + 3};${y + 1}M\x1b[<0;${x + 3};${y + 1}m`);
      expect(changeModel).toHaveBeenCalledTimes(2);
      type("go\r");
      await screen();
      type("\x1bOQ");
      expect(changeModel).toHaveBeenCalledTimes(2);
      expect(await screen()).toContain("when Mendit is waiting for you");
    });
  });

  describe("a list that can be searched", () => {
    const item = (key: string, group: string, more: Partial<PickItem> = {}): PickItem => ({ key, label: key, group, ...more });

    it("has headings, follows the arrows and the typing, and Escape or F2 closes it", async () => {
      open();
      const items = [item("a1", "Here"), item("a2", "Here", { hint: "5 GB" }), item("b1", "There"), item("hidden", "There", { rest: true })];
      const first = answerOf(ws.pick("Choose a model", () => items, { selected: "a2" }));
      expect(await screen()).toMatch(/Here\s*│?.*\n +a1.*\n ❯ a2 +5 GB.*\n There.*\n +b1/);
      expect(out.screen.text).not.toContain("hidden");
      type("\x1b[B");
      await screen();
      type("\r");
      await screen();
      expect(first.value).toBe("b1");
      const second = answerOf(ws.pick("Choose a model", () => items));
      type("hid\r");
      await screen();
      expect(second.value).toBe("hidden");
      const third = answerOf(ws.pick("Choose a model", () => items));
      type("\x1bOQ");
      await screen();
      expect(third.value).toBeNull();
      const other = answerOf(ws.pick("Choose a model", () => items, { other: (s) => `Use "${s}"` }));
      type("zzz");
      expect(await screen()).toContain('Use "zzz"');
      type("\r");
      await screen();
      expect(other.value).toBe("zzz");
    });

    it("keeps the selection on its item while more is loading above it", async () => {
      open();
      const items = [item("cloud", "There"), item("+", "More", { always: true })];
      let loaded!: () => void;
      const answer = answerOf(ws.pick("Choose a model", () => items, { loading: [new Promise<void>((r) => (loaded = r))] }));
      expect(await screen()).toMatch(/❯ cloud[\s\S]*Loading/);
      items.unshift(item("local", "Here"));
      loaded();
      const s = await screen();
      expect(s).toMatch(/ local[\s\S]*❯ cloud/);
      expect(s).not.toContain("Loading");
      type("\r");
      await screen();
      expect(answer.value).toBe("cloud");
    });

    it("takes what is typed right away, because the user asked for it", async () => {
      open();
      type("typed before anything was asked");
      const answer = answerOf(ws.aside(async () => [await ws.pick("Choose a model", () => [item("one", "Here"), item("two", "Here")]), await ws.ask("Name: ")]));
      type("two\r");
      await screen();
      type("Ada\r");
      await screen();
      expect(answer.value).toEqual(["two", "Ada"]);
    });

    it("scrolls through a long list, and an item can be clicked", async () => {
      open({ rows: 24 });
      const items = [...Array.from({ length: 60 }, (_, i) => item(`m${i}`, i < 30 ? "Here" : "There")), { key: "+", label: "+ Add one", always: true }];
      const answer = answerOf(ws.pick("Choose a model", () => items));
      await screen();
      for (let i = 0; i < 34; i++) type("\x1b[B");
      // The wheel moves through it, too.
      type("\x1b[<65;6;9M");
      const s = await screen();
      expect(s).toContain("❯ m35");
      expect(s).toMatch(/36 of 61.*\n +\+ Add one/);
      const y = out.screen.lines.findIndex((l) => / m34\b/.test(l));
      type(`\x1b[<0;6;${y + 1}M\x1b[<0;6;${y + 1}m`);
      await screen();
      expect(answer.value).toBe("m34");
    });
  });

  it("follows the window when its size changes", async () => {
    open({ cols: 120, rows: 30 });
    ws.write("some words\n");
    await screen();
    Object.assign(out, { columns: 80, rows: 20, screen: new ScreenEmulator(80, 20) });
    out.emit("resize");
    const s = await screen();
    expect(s).toContain("some words");
    expect(s).not.toContain("Files");
    expect(out.screen.lines.length).toBe(20);
  });
});

describe("what the panes show of a session", () => {
  const run = async (files: Record<string, string>, script: MockScript) => {
    const root = tempProject(files);
    const out = new FakeOut(130, 40);
    const ws = new Workspace(plain, root, new PromptHistory(), { stdin: new FakeIn() as unknown as NodeJS.ReadStream, stdout: out as unknown as NodeJS.WriteStream, mouse: false });
    const ui = new WorkspaceUI(plain, ws);
    const { agent, services, registry } = makeAgent({ root, script, ui: ui as unknown as RecordingUI });
    registry.add(applyPatchTool);
    ui.roots = services.ws;
    ui.beginRequest();
    await agent.runTurn("go", new AbortController().signal);
    const shown = ws.compose().rows.map((r) => textOf(r)).join("\n");
    return { ws, shown, root };
  };

  it("opens every file of a patch and closes deleted ones", async () => {
    const patch = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+uno\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-two\n+due\n";
    const { ws, shown } = await run({ "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" }, [
      { toolCalls: [{ name: "read_file", input: { path: "a.txt" } }, { name: "read_file", input: { path: "b.txt" } }, { name: "read_file", input: { path: "c.txt" } }] },
      { toolCalls: [{ name: "apply_patch", input: { patch } }] },
      { toolCalls: [{ name: "delete_file", input: { path: "c.txt" } }] },
      { text: "done" },
    ]);
    expect(ws.files.current?.rel).toBe("a.txt");
    expect(shown).toMatch(/- one/);
    expect(shown).toMatch(/1 \+ uno/);
    const tabs = textOf(ws.files.tabs(60, false));
    expect(tabs).toContain("b.txt");
    expect(tabs).not.toContain("c.txt");
  });
});

describe("live command output", () => {
  it("arrives line by line without secrets", async () => {
    const root = tempProject({ "p.js": `process.stdout.write("token abc-secret-");setTimeout(()=>process.stdout.write("value end\\nlast"),200)` });
    const services = makeServices(root);
    services.secretValues = () => ["abc-secret-value"];
    const chunks: string[] = [];
    const r = await runCommandTool.run({ command: "node p.js" }, { services, signal: new AbortController().signal, toolCallId: "1", onOutput: (c) => chunks.push(c) });
    expect(r.ok).toBe(true);
    const shown = chunks.join("");
    expect(shown).toMatch(/^token .* end\nlast$/);
    expect(shown).not.toContain("secret-value");
    expect(chunks.at(-1)).toBe("last");
  });

  it("is passed from the tool to the interface", async () => {
    const ui = Object.assign(new RecordingUI(), { live: "", onToolOutput(_c: unknown, chunk: string) { this.live += chunk; } });
    const { agent } = makeAgent({ root: tempProject({ "p.js": `console.log("live line")` }), script: [{ toolCalls: [{ name: "run_command", input: { command: "node p.js" } }] }, { text: "ok" }], ui });
    await agent.runTurn("go", new AbortController().signal);
    expect(ui.live).toBe("live line\n");
  });
});
