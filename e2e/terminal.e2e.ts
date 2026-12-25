// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanEnv, CLI, Term, writeScript } from "./pty.js";

function project(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "mendit-pty-proj-"));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
  return dir;
}

let term: Term | undefined;
afterEach(() => term?.kill());

describe("real terminal (pseudo-TTY)", () => {
  it("builds exist", () => expect(existsSync(CLI)).toBe(true));

  it("shows the banner, runs /help, and exits with /exit", async () => {
    term = new Term(["--classic", "--provider", "mock"], { cwd: project(), env: cleanEnv() });
    await term.waitFor("/help for commands");
    await term.type("/help");
    await term.waitFor("Commands");
    await term.waitFor("interrupts Mendit");
    await term.type("/exit");
    expect(await term.wait()).toBe(0);
    expect(term.text).toContain("Session saved");
  });

  it("animates a spinner while the model works and Esc interrupts the turn", async () => {
    const env = cleanEnv({ MENDIT_MOCK_SCRIPT: writeScript([{ delayMs: 15_000, text: "too slow" }, { text: "second answer" }]) });
    term = new Term(["--classic", "--provider", "mock"], { cwd: project(), env });
    await term.waitFor("/help for commands");
    const m = term.mark();
    await term.type("do something slow");
    await term.waitFor("Thinking", { from: m });
    // Spinner frames advance over time (braille frames in Unicode terminals).
    await new Promise((r) => setTimeout(r, 400));
    const frames = new Set(term.raw.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g) ?? []);
    expect(frames.size).toBeGreaterThan(1);
    const before = Date.now();
    term.write("\x1b");
    await term.waitFor("Interrupted", { from: m, timeoutMs: 5000 });
    expect(Date.now() - before).toBeLessThan(3000);
    // The session continues normally after an interrupt.
    const m2 = term.mark();
    await term.type("again");
    await term.waitFor("second answer", { from: m2 });
    await term.type("/exit");
    expect(await term.wait()).toBe(0);
  });

  it("Ctrl+C interrupts a turn, and Ctrl+C twice at the prompt exits", async () => {
    const env = cleanEnv({ MENDIT_MOCK_SCRIPT: writeScript([{ delayMs: 15_000, text: "slow" }]) });
    term = new Term(["--classic", "--provider", "mock"], { cwd: project(), env });
    await term.waitFor("/help for commands");
    const m = term.mark();
    await term.type("slow task");
    await term.waitFor("Thinking", { from: m });
    term.write("\x03");
    await term.waitFor("Interrupted", { from: m, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    term.write("\x03");
    await term.waitFor("Press Ctrl+C again");
    term.write("\x03");
    expect(await term.wait()).toBe(0);
  });

  it("asks for approval in safe mode and applies the edit after 'y'", async () => {
    const dir = project({ "notes.txt": "status: draft\n" });
    const env = cleanEnv({
      MENDIT_MOCK_SCRIPT: writeScript([
        { toolCalls: [{ name: "read_file", input: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "edit_file", input: { path: "notes.txt", old_string: "status: draft", new_string: "status: final" } }] },
        { text: "Updated **notes.txt** — status is now `final`." },
      ]),
    });
    term = new Term(["--classic", "--provider", "mock", "--mode", "safe"], { cwd: dir, env });
    await term.waitFor("/help for commands");
    await term.type("finalize the notes");
    await term.waitFor("Mendit wants to edit a file");
    await term.waitFor("+status: final");
    await term.type("y");
    await term.waitFor("Changed 1 file");
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("status: final\n");
    // Markdown was rendered: no raw ** or backticks in the answer line.
    expect(term.text).toMatch(/Updated notes\.txt — status is now final\./);
    await term.type("/undo");
    await term.waitFor("Undid");
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("status: draft\n");
    await term.type("/exit");
    expect(await term.wait()).toBe(0);
  });

  it("keeps what the user types while Mendit is working (type-ahead)", async () => {
    const env = cleanEnv({ MENDIT_MOCK_SCRIPT: writeScript([{ delayMs: 1500, text: "first reply" }, { text: "second reply" }]) });
    term = new Term(["--classic", "--provider", "mock"], { cwd: project(), env });
    await term.waitFor("/help for commands");
    await term.type("one");
    await term.waitFor("Thinking");
    term.write("two\r");
    await term.waitFor("first reply");
    await term.waitFor("second reply", { timeoutMs: 8000 });
    await term.type("/exit");
    expect(await term.wait()).toBe(0);
  });

  it("asks the user a question mid-task and attaches @images", async () => {
    const dir = project();
    writeFileSync(join(dir, "shot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    const env = cleanEnv({
      MENDIT_MOCK_SCRIPT: writeScript([
        { toolCalls: [{ name: "ask_user", input: { question: "Which database should the app use?", options: ["Postgres", "SQLite"] } }] },
        { text: "Using your choice." },
      ]),
    });
    term = new Term(["--classic", "--provider", "mock"], { cwd: dir, env });
    await term.waitFor("/help for commands");
    await term.type("set up storage like @shot.png");
    await term.waitFor("attached image shot.png");
    await term.waitFor("Which database should the app use?");
    await term.waitFor("2 SQLite");
    await term.type("2");
    await term.waitFor("Using your choice.");
    await term.type("/exit");
    expect(await term.wait()).toBe(0);
    const sessions = readdirSync(join(env.MENDIT_HOME, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
    const log = sessions.map((f) => readFileSync(join(env.MENDIT_HOME, "sessions", f), "utf8")).join("\n");
    expect(log).toContain("The user answered: SQLite");
    expect(log).toContain('"mediaType":"image/png"');
  });
});

describe("setup wizard in a real terminal", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer sk-local-test-key-123456") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "local-coder", object: "model" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => server.close());

  it("masks the API key while typing and saves the provider", async () => {
    const env = cleanEnv();
    term = new Term(["setup"], { cwd: project(), env });
    await term.waitFor("Choose a provider");
    await term.type("13"); // custom OpenAI-compatible endpoint
    await term.waitFor("Base URL");
    await term.type(base);
    await term.waitFor("Name for this provider");
    await term.type("localgw");
    await term.waitFor("API key (Enter if none)");
    const m = term.mark();
    await term.type("sk-local-test-key-123456");
    await term.waitFor("Connected", { from: m });
    const echoed = term.text.slice(m);
    expect(echoed).toContain("************************");
    expect(term.raw).not.toContain("sk-local-test-key-123456");
    await term.waitFor("Choose a model");
    await term.type("1");
    await term.waitFor("Ready: localgw");
    expect(await term.wait()).toBe(0);
    const config = readFileSync(join(env.MENDIT_HOME, "config.yaml"), "utf8");
    expect(config).toMatch(/provider: localgw/);
    expect(config).not.toContain("sk-local-test-key");
    expect(readFileSync(join(env.MENDIT_HOME, "credentials.json"), "utf8")).toContain("sk-local-test-key-123456");
  });
});
