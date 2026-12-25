// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { cleanEnv, Term, writeScript } from "./pty.js";

const ESC = "\x1b";
const [UP, DOWN] = [`${ESC}[A`, `${ESC}[B`];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function project(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "mendit-full-"));
  for (const [k, v] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, k)), { recursive: true });
    writeFileSync(join(dir, k), v);
  }
  return dir;
}

/** The tests run side by side, so each one cleans up through its own context. */
async function start({ onTestFinished }: TestContext, o: { files?: Record<string, string>; steps?: unknown[]; args?: string[]; env?: Record<string, string>; cols?: number; rows?: number; provider?: string; until?: string }): Promise<{ term: Term; dir: string; env: Record<string, string>; read(f: string): string }> {
  const dir = project(o.files);
  const env = cleanEnv({ ...(o.steps ? { MENDIT_MOCK_SCRIPT: writeScript(o.steps) } : {}), ...o.env });
  const term = new Term([...(o.provider === "" ? [] : ["--provider", o.provider ?? "mock"]), ...(o.args ?? [])], { cwd: dir, env, cols: o.cols ?? 130, rows: o.rows ?? 36 });
  onTestFinished(() => term.kill());
  await term.see(o.until ?? "Ask Mendit");
  return { term, dir, env, read: (f) => readFileSync(join(dir, f), "utf8") };
}

async function leave(term: Term): Promise<void> {
  await term.type("/exit");
  expect(await term.wait()).toBe(0);
}

/** The right side of the screen. */
const right = (term: Term) => term.screen.lines.map((l) => l.split("│").slice(1).join("│")).join("\n");

const CART = `export function total(items) {\n  return items.length;\n}\n\nexport function discount(sum, percent) {\n  return sum - sum * percent;\n}\n`;

describe.concurrent("the full-screen interface in a real terminal", () => {
  it("shows the file Mendit changes, what its commands print, and gives the terminal back", async (test) => {
    const { term, read } = await start(test, {
      files: { "cart.js": CART, "check.js": `console.log("first line");\nsetTimeout(() => console.log("second line"), 1500);\n` },
      steps: [
        { text: "Let me look.", toolCalls: [{ name: "read_file", input: { path: "cart.js" } }] },
        { toolCalls: [{ name: "edit_file", input: { path: "cart.js", old_string: "sum * percent", new_string: "(sum * percent) / 100" } }] },
        { toolCalls: [{ name: "run_command", input: { command: "node check.js" } }] },
        { text: "The discount is a **percentage** now." },
      ],
    });
    expect(term.screen.fullScreen).toBe(true);
    await term.type("fix the discount");
    // Output appears while the command is still running.
    await term.see(/first line/);
    expect(right(term)).toMatch(/Terminal .* running[\s\S]*\$ node check\.js[\s\S]*first line/);
    expect(term.screen.text).not.toContain("second line");
    // The change is marked in the file: the old line and the new one.
    expect(right(term)).toMatch(/- {3}return sum - sum \* percent;\s*\n\s*6 \+ {3}return sum - \(sum \* percent\) \/ 100;/);
    await term.see("The discount is a percentage now.");
    await term.see(/✓ exit 0/);
    expect(right(term)).toContain("second line");
    expect(read("cart.js")).toContain("(sum * percent) / 100");
    await leave(term);
    await sleep(100);
    expect(term.screen.fullScreen).toBe(false);
    expect([...term.screen.modes].filter((m) => ["1000", "1002", "1006", "2004", "1049", "no-wrap"].includes(m))).toEqual([]);
    expect(term.screen.text).toContain("The discount is a percentage now.");
    expect(term.screen.text).toContain("Session saved");
  });

  it("asks before an edit in safe mode: a number, the arrows, or other instructions", async (test) => {
    const edit = (to: string) => ({ toolCalls: [{ name: "edit_file", input: { path: "notes.txt", old_string: "draft", new_string: to } }] });
    const { term, read, env } = await start(test, {
      files: { "notes.txt": "status: draft\n" },
      args: ["--mode", "safe"],
      steps: [{ toolCalls: [{ name: "read_file", input: { path: "notes.txt" } }] }, edit("final"), edit("done"), edit("ready"), { text: "All settled." }],
    });
    await term.type("finish the notes");
    let screen = await term.see("Allow Mendit to edit a file?");
    expect(screen).toContain("+status: final");
    expect(screen).toMatch(/❯ 1\. Yes/);
    // Down to "No".
    term.write(DOWN);
    term.write(DOWN);
    await term.see(/❯ 3\. No/);
    term.write("\r");
    await term.see("+status: done");
    screen = await term.see("Allow Mendit to edit a file?");
    await term.type("use the word ready instead");
    await term.see("+status: ready");
    expect(read("notes.txt")).toBe("status: draft\n");
    await sleep(100);
    term.write("1");
    await term.see("All settled.");
    expect(read("notes.txt")).toBe("status: ready\n");
    await leave(term);
    const sessions = join(env.MENDIT_HOME, "sessions");
    const log = readdirSync(sessions, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(sessions, f), "utf8")).join("\n");
    expect(log).toContain("use the word ready instead");
  });

  it("opens and edits a file, and doesn't write over somebody else's change", async (test) => {
    const { term, dir, read } = await start(test, { files: { "src/app.js": "const a = 1;\nconst b = 2;\n", "readme.md": "# Hello\n" } });
    term.write("\x10"); // Ctrl+P
    await term.see("Open file");
    term.write("app");
    await term.see(/❯ src\/app\.js/);
    term.write("\r");
    await term.see(/1 {3}const a = 1;/);
    term.write("e");
    await term.see("editing");
    term.write("// first\r");
    await term.see(/2 {3}const a = 1;/);
    term.write("\x13"); // Ctrl+S
    await term.see("Saved src/app.js");
    expect(read("src/app.js")).toBe("// first\nconst a = 1;\nconst b = 2;\n");

    term.write("let c;");
    await term.see(/let c;const a/);
    writeFileSync(join(dir, "src/app.js"), "somebody else\n");
    await sleep(1200);
    term.write("\x13");
    await term.see("was changed by something else");
    expect(read("src/app.js")).toBe("somebody else\n");
    term.write("3");
    await term.see(/1 {3}somebody else/);
    term.write(ESC);
    await term.see("e edit");
    term.write(ESC);
    await term.see("Tab code");
    await leave(term);
  });

  it("takes the next request while it works, and Esc stops without quitting", async (test) => {
    const { term } = await start(test, { steps: [{ delayMs: 1500, text: "first reply" }, { text: "second reply" }, { delayMs: 30_000, text: "never" }, { text: "still here" }] });
    await term.type("one");
    await term.see("Thinking");
    await term.type("two");
    await term.see("next: two");
    await term.see("second reply");
    await term.type("three");
    await term.see("Thinking");
    await term.type("four");
    await term.see("next: four");
    term.write(ESC);
    await sleep(150);
    term.write(ESC);
    await term.see("Interrupted.");
    // What was waiting is back in the box and wasn't sent.
    await term.see(/│ ❯ four/);
    await sleep(150); // Enter right after Esc would be read as Alt+Enter, a new line.
    term.write("\r");
    await term.see("still here");
    await leave(term);
  });

  it("doesn't lose edits that aren't saved when the session ends", async (test) => {
    const { term, read } = await start(test, { files: { "a.txt": "one\n" } });
    await term.type("/open a.txt");
    await term.see(/1 {3}one/);
    await term.see("Tab code");
    term.write("\t");
    await term.see("e edit");
    term.write("e");
    await term.see("editing");
    term.write("zero ");
    await term.see(/zero one/);
    term.write(ESC);
    await term.see("Save your changes to a.txt?");
    term.write(ESC);
    await term.see("Ctrl+S save");
    // Back in the chat with the edit still open.
    term.write("\x0f");
    await term.see("Ctrl+O code");
    await term.type("/exit");
    await term.see("a.txt has changes that aren't saved");
    term.write(ESC);
    await term.see("Ask Mendit");
    expect(read("a.txt")).toBe("one\n");
    await term.type("/exit");
    await term.see("a.txt has changes that aren't saved");
    term.write("1");
    expect(await term.wait()).toBe(0);
    expect(read("a.txt")).toBe("zero one\n");
  });

  it("connects to a model on the first start, and leaves cleanly when that is cancelled", async (test) => {
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer first-run-key-1") return void res.writeHead(401, { "content-type": "application/json" }).end(`{"error":{"message":"bad key"}}`);
      if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(`{"object":"list","data":[{"id":"tiny-coder","object":"model"}]}`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello there."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    test.onTestFinished(() => void server.close());

    const cancelled = await start(test, { provider: "", until: "Choose a provider" });
    expect(cancelled.term.screen.fullScreen).toBe(true);
    cancelled.term.write("\x03");
    expect(await cancelled.term.wait()).toBe(2);
    expect(cancelled.term.screen.fullScreen).toBe(false);
    expect(cancelled.term.screen.text).toContain("Connect Mendit to a model");

    const { term, env } = await start(test, { provider: "", until: "Choose a provider" });
    // The title is there from the first moment, and what setup says goes below it.
    expect(term.screen.text).toMatch(/███[\s\S]*Connect Mendit to a model[\s\S]*─ Choose a provider[\s\S]*On this computer/);
    await term.type("custom");
    await term.see(/─ Base URL/);
    await term.type(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    await term.see(/─ Name for this provider/);
    await term.type("mine");
    await term.see(/─ API key/);
    term.write("first-run-key-1");
    await term.see(/❯ \*{15}/);
    term.write("\r");
    await term.see("tiny-coder");
    await term.see(/─ Choose a model/);
    term.write("\r");
    await term.see("balanced · tiny-coder mine");
    // Setup worked, so its messages are gone again.
    expect(term.screen.text).toContain("███");
    expect(term.screen.text).not.toContain("Connect Mendit to a model");
    expect(term.raw).not.toContain("first-run-key-1");
    await term.type("hi");
    await term.see("Hello there.");
    expect(readFileSync(join(env.MENDIT_HOME, "config.yaml"), "utf8")).toMatch(/provider: mine/);
    await leave(term);
  });

  it("opens with a title, and changes the model and the key from a menu without losing the conversation", async (test) => {
    const answer = (name: string, key?: string) => {
      const server = createServer((req, res) => {
        if (key && req.headers.authorization !== `Bearer ${key}`) return void res.writeHead(401, { "content-type": "application/json" }).end(`{"error":{"message":"bad key"}}`);
        if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: `${name}-model` }] }));
        let body = "";
        req.on("data", (d) => (body += d)).on("end", () => {
          const users = JSON.parse(body).messages.filter((m: { role: string }) => m.role === "user").length;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${name} sees ${users} requests.` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        });
      });
      test.onTestFinished(() => void server.close());
      return new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)));
    };
    const home = mkdtempSync(join(tmpdir(), "mendit-menu-home-"));
    const [first, second, third] = [await answer("first"), await answer("second", "second-key-123"), await answer("third", "third-key-1234")];
    // Whatever runs on the computer of the person testing isn't used.
    writeFileSync(
      join(home, "config.yaml"),
      `provider: first\nmodel: first-model\nproviders:\n  first: { type: openai-compatible, base_url: "${first}" }\n  second: { type: openai-compatible, base_url: "${second}" }\n  ollama: { type: ollama, base_url: "http://127.0.0.1:9" }\n  lmstudio: { type: openai-compatible, base_url: "http://127.0.0.1:9/v1" }\n`,
    );
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ second: { api_key: "second-key-123" } }));
    const { term, env } = await start(test, { provider: "", env: { MENDIT_HOME: home }, until: "first-model first" });
    expect(term.screen.text).toMatch(/███    ███ ███████ ███    ██ ██████  ██ ████████[\s\S]*Ask Mendit[\s\S]*F2 change model/);
    expect(term.screen.text).toContain("by Sabarinathan");
    // The copyright makes way for a long folder name, such as macOS's temporary folders.
    expect(term.screen.lines.at(-1)).toMatch(/no git +(© 2026 Sabarinathan · )?v\d+\.\d+\.\d+/);

    // Another model, chosen before the first request.
    term.write(`${ESC}OQ`); // F2
    await term.see(/❯ first-model +▸ in use[\s\S]*second-model/);
    term.write("second");
    await term.see(/❯ second-model/);
    term.write("\r");
    await term.see("balanced · second-model second");
    expect(term.screen.text).toContain("███");
    await term.type("hello");
    await term.see("second sees 1 requests.");
    expect(term.screen.text).not.toContain("███");

    // A new provider with its key, in the middle of the conversation.
    await term.type("/model");
    await term.see(/❯ second-model +▸ in use/);
    await term.type("add an api key");
    await term.see(/─ Choose a provider/);
    await term.type("custom url");
    await term.see(/─ Base URL/);
    await term.type(third);
    await term.see(/─ Name for this provider/);
    await term.type("third");
    await term.see(/─ API key/);
    await term.type("third-key-1234");
    await term.see(/─ Choose a model[\s\S]*third-model|third-model[\s\S]*─ Choose a model/);
    term.write("\r");
    await term.see(/Now using third-model/);
    await term.see(/\n balanced · third-model · /);
    await term.type("and now?");
    await term.see("third sees 2 requests.");
    expect(term.raw).not.toContain("third-key-1234");

    // A new session starts with the title and stays with the model.
    await term.type("/clear");
    await term.see("balanced · third-model third");
    expect(term.screen.text).toContain("███");
    await leave(term);
    expect(readFileSync(join(env.MENDIT_HOME, "config.yaml"), "utf8")).toMatch(/provider: third\nmodel: third-model/);
  });

  it("suggests commands and files, and keeps a paste together", async (test) => {
    const { term, env } = await start(test, { files: { "src/cart.js": CART }, steps: [{ text: "Read it." }] });
    term.write("/mode p");
    await term.see(/❯ plan +read-only/);
    term.write("\r");
    await term.see(/plan mode: read-only/);
    expect(term.screen.lines.at(-1)).toMatch(/^ plan · mock-1/);
    term.write(`${ESC}[Z`); // Shift+Tab
    await term.see(/safe mode: asks before/);
    term.write("explain @car");
    await term.see(/❯ src\/cart\.js/);
    term.write("\t");
    await term.see("explain @src/cart.js");
    term.write(`${ESC}[200~and\nthese lines${ESC}[201~`);
    await term.see(/explain @src\/cart\.js and +│\n│ {3}these lines/);
    term.write("\r");
    await term.see("attached src/cart.js");
    await term.see("Read it.");
    await term.see(/─ .* tokens/);
    // Earlier requests are one key away.
    term.write(UP);
    await term.see(/│ ❯ explain @src\/cart\.js and these lines/);
    term.write("\x03");
    await leave(term);
    expect(readFileSync(join(env.MENDIT_HOME, "history"), "utf8")).toContain("these lines");
  });

  it("fits a small window and follows its size", async (test) => {
    const { term } = await start(test, { cols: 80, rows: 24, files: { "cart.js": CART }, steps: [{ toolCalls: [{ name: "read_file", input: { path: "cart.js" } }] }, { text: "Looked at it." }] });
    await term.type("look at the cart");
    await term.see("Looked at it.");
    expect(term.screen.text).not.toContain("export function total");
    term.write("\x0f"); // Ctrl+O
    await term.see(/1 {3}export function total/);
    expect(term.screen.text).not.toContain("Looked at it.");
    term.write("\x0f");
    await term.see("Looked at it.");
    await leave(term);
  });

  it("runs a command of the user's own in the terminal panel", async (test) => {
    const { term } = await start(test, { files: { "hello.js": `console.log("hello from the panel");\n` } });
    await term.type("!node hello.js");
    await term.see("hello from the panel");
    await term.see(/✓ exit 0/);
    expect(right(term)).toMatch(/\$ node hello\.js[\s\S]*hello from the panel/);
    await leave(term);
  });

  it("continues with the second key and then the next model when they fail", async (test) => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const key = req.headers.authorization?.slice(7);
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (!key || !["key-one-123456", "key-two-123456"].includes(key)) return void res.writeHead(401, { "content-type": "application/json" }).end(`{"error":{"message":"bad key"}}`);
        if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(`{"object":"list","data":[{"id":"big","object":"model"},{"id":"small","object":"model"}]}`);
        const { model } = JSON.parse(body) as { model: string };
        seen.push(`${key.slice(4, 7)}/${model}`);
        if (model === "big") return void res.writeHead(429, { "content-type": "application/json", "retry-after": "600" }).end(`{"error":{"message":"Rate limit reached"}}`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Answer from ${model}."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    test.onTestFinished(() => void server.close());
    const home = mkdtempSync(join(tmpdir(), "mendit-keys-home-"));
    writeFileSync(join(home, "config.yaml"), `provider: gateway\nmodel: big\nproviders:\n  gateway:\n    type: openai-compatible\n    base_url: http://127.0.0.1:${(server.address() as AddressInfo).port}/v1\n`);
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ gateway: { api_key: "key-one-123456" } }));
    const { term } = await start(test, { provider: "", env: { MENDIT_HOME: home } });

    await term.type("/keys add gateway");
    await term.see(/─ .*[Kk]ey.* ─/);
    term.write("key-two-123456");
    await term.see(/│ ❯ \*{14}/);
    term.write("\r");
    await term.see("Ask Mendit");
    const box = async () => (await term.see("Ask Mendit"), sleep(200));
    await box();
    await term.type("/fallback add gateway:small");
    await box();
    await term.type("hello");
    await term.see("Answer from small.");
    expect(seen).toEqual(["one/big", "two/big", "one/small"]);
    expect(term.screen.lines.at(-1)).toContain("small (fallback)");
    expect(term.raw).not.toContain("key-two-123456");
    expect(readFileSync(join(home, "credentials.json"), "utf8")).toContain("key-two-123456");
    await leave(term);
  });
});
