// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimsChanges, claimsVerification, looksUnfinished, requestsChange } from "../src/evidence/claims.js";
import { trimToolOutputs } from "../src/core/compaction.js";
import { ToolExecutor } from "../src/core/tool-executor.js";
import { defaultConfig } from "../src/config/schema.js";
import { HookRunner } from "../src/extensions/hooks.js";
import { ProviderError, type ChatMessage } from "../src/models/types.js";
import { makeAgent, RecordingUI, tempProject } from "./helpers.js";

const signal = () => new AbortController().signal;

describe("agent loop", () => {
  it("reads, edits, verifies, and records evidence", async () => {
    const root = tempProject({ "calc.py": "def add(a, b):\n    return a - b\n" });
    const { agent, ui, services } = makeAgent({
      root,
      script: [
        { text: "Let me look.", toolCalls: [{ name: "read_file", input: { path: "calc.py" } }] },
        { toolCalls: [{ name: "edit_file", input: { path: "calc.py", old_string: "return a - b", new_string: "return a + b" } }] },
        { toolCalls: [{ name: "run_command", input: { command: "echo verified" } }] },
        { text: "Fixed add() in calc.py:2 and verified." },
      ],
    });
    const r = await agent.runTurn("fix the add bug", signal());
    expect(r.status).toBe("completed");
    expect(readFileSync(join(root, "calc.py"), "utf8")).toContain("return a + b");
    expect(r.changedFiles.map((f) => f.rel)).toEqual(["calc.py"]);
    expect(r.commands[0]).toMatchObject({ command: "echo verified", ok: true, exitCode: 0 });
    expect(ui.tools.map((t) => t.name)).toEqual(["read_file", "edit_file", "run_command"]);
    expect(r.warnings).toEqual([]);
    // History is valid: every tool call has a result.
    const calls = agent.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.id) : []));
    const results = agent.messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : []));
    expect(results).toEqual(calls);
    expect(services.checkpoints.list()).toHaveLength(1);
  });

  it("refuses blind edits of unread files", async () => {
    const root = tempProject({ "a.txt": "hello\n" });
    const { agent, ui } = makeAgent({
      root,
      script: [{ toolCalls: [{ name: "edit_file", input: { path: "a.txt", old_string: "old_title", new_string: "x" } }] }, { text: "ok" }],
    });
    await agent.runTurn("change the title", signal());
    expect(ui.tools[0].ok).toBe(false);
    expect(ui.tools[0].content).toMatch(/not read a\.txt yet/);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello\n");
  });

  it("nudges once when the model announces work but stops", async () => {
    const root = tempProject({ "a.txt": "x\n" });
    const { agent, provider } = makeAgent({
      root,
      script: [{ text: "I'll read the file now. Let's proceed:" }, { toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] }, { text: "The file contains x." }],
    });
    const r = await agent.runTurn("what is in a.txt", signal());
    expect(r.status).toBe("completed");
    expect(provider.callCount).toBe(3);
    expect(r.finalText).toBe("The file contains x.");
  });

  it("warns when the model reports test results without running anything", async () => {
    const root = tempProject({ "a.py": "x = 1\n" });
    const { agent } = makeAgent({
      root,
      script: [{ toolCalls: [{ name: "read_file", input: { path: "a.py" } }] }, { text: "Test Results:\n- test_add ✅ Passed" }],
    });
    const r = await agent.runTurn("check it", signal());
    expect(r.warnings.join(" ")).toMatch(/no commands were run/);
  });

  it("warns when the model claims changes that did not happen", async () => {
    const root = tempProject();
    const { agent } = makeAgent({ root, script: [{ text: "Yes, I've edited the calculator to use a switch statement." }] });
    const r = await agent.runTurn("did you finish editing", signal());
    expect(r.warnings.join(" ")).toMatch(/no files were modified/);
  });

  it("blocks outside-workspace deletion and secret reads without asking", async () => {
    const root = tempProject({ ".env": "API_KEY=abc\n" });
    const ui = new RecordingUI(() => ({ action: "once" }));
    const { agent } = makeAgent({
      root,
      ui,
      mode: "autonomous",
      script: [
        {
          toolCalls: [
            { name: "read_file", input: { path: ".env" } },
            { name: "run_command", input: { command: "cat .env" } },
            { name: "run_command", input: { command: "rm -rf /" } },
          ],
        },
        { text: "I can't do that." },
      ],
    });
    const r = await agent.runTurn("show me the env and clean up", signal());
    expect(ui.approvals).toHaveLength(0);
    expect(ui.tools.every((t) => t.ok === false && t.denied)).toBe(true);
    expect(r.deniedActions).toBe(3);
  });

  it("asks before destructive commands in balanced mode and respects denial", async () => {
    const root = tempProject({ "tmp.log": "x" });
    const ui = new RecordingUI(() => ({ action: "deny", feedback: "keep it" }));
    const { agent } = makeAgent({ root, ui, script: [{ toolCalls: [{ name: "run_command", input: { command: "rm tmp.log" } }] }, { text: "Left it alone." }] });
    await agent.runTurn("delete the log", signal());
    expect(ui.approvals).toHaveLength(1);
    expect(ui.approvals[0].risk).toBe("high");
    expect(existsSync(join(root, "tmp.log"))).toBe(true);
    const toolMsg = agent.messages.find((m) => m.role === "tool");
    expect(toolMsg && toolMsg.role === "tool" && toolMsg.content).toMatch(/declined.*keep it/);
  });

  it("denies asks automatically when non-interactive", async () => {
    const root = tempProject();
    const { agent, ui } = makeAgent({ root, interactive: false, script: [{ toolCalls: [{ name: "run_command", input: { command: "curl https://example.com" } }] }, { text: "done" }] });
    await agent.runTurn("fetch", signal());
    expect(ui.approvals).toHaveLength(0);
    expect(ui.tools[0].content).toMatch(/non-interactively/);
  });

  it("returns validation errors for bad tool arguments", async () => {
    const root = tempProject();
    const { agent, ui } = makeAgent({ root, script: [{ toolCalls: [{ name: "read_file", input: { file: "x" } }] }, { toolCalls: [{ name: "nope", input: {} }] }, { text: "sorry" }] });
    await agent.runTurn("read", signal());
    const msgs = agent.messages.filter((m) => m.role === "tool").map((m) => (m.role === "tool" ? m.content : ""));
    expect(msgs[0]).toMatch(/Invalid arguments for read_file/);
    expect(msgs[1]).toMatch(/Unknown tool "nope"/);
    expect(ui.tools.length).toBe(2);
  });

  it("never runs a tool call truncated by max_tokens", async () => {
    const root = tempProject();
    const { agent } = makeAgent({
      root,
      script: [{ toolCalls: [{ name: "write_file", input: { path: "big.txt", content: "partial" } }], stopReason: "max_tokens" }, { text: "Retrying smaller." }],
    });
    await agent.runTurn("write a big file", signal());
    expect(existsSync(join(root, "big.txt"))).toBe(false);
  });

  it("retries transient provider errors", async () => {
    const root = tempProject();
    const { agent, provider } = makeAgent({
      root,
      script: [{ error: new ProviderError("overloaded", "overloaded", { retryAfterMs: 10 }) }, { text: "hello" }],
    });
    const r = await agent.runTurn("hi", signal());
    expect(r.status).toBe("completed");
    expect(provider.callCount).toBe(2);
  });

  it("reports non-retryable provider errors", async () => {
    const root = tempProject();
    const { agent } = makeAgent({ root, script: [{ error: new ProviderError("bad key", "auth") }] });
    const r = await agent.runTurn("hi", signal());
    expect(r.status).toBe("error");
    expect(r.error?.message).toBe("bad key");
  });

  it("stops at max_steps", async () => {
    const root = tempProject({ "a.txt": "a" });
    const step = { toolCalls: [{ name: "glob", input: { pattern: "*.txt" } }] };
    const { agent } = makeAgent({ root, config: { agent: { ...makeAgent({ root, script: [] }).config.agent, max_steps: 3 } }, script: [step, step, step, step, step] });
    const r = await agent.runTurn("loop", signal());
    expect(r.status).toBe("max_steps");
    expect(r.steps).toBe(3);
  });

  it("aborts cleanly and keeps history valid", async () => {
    const root = tempProject();
    const ctrl = new AbortController();
    const { agent } = makeAgent({
      root,
      script: [
        () => {
          ctrl.abort();
          return { toolCalls: [{ name: "run_command", input: { command: "echo hi" } }] };
        },
      ],
    });
    const r = await agent.runTurn("go", ctrl.signal);
    expect(r.status).toBe("aborted");
    const calls = agent.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.id) : []));
    const results = agent.messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : []));
    expect(results).toEqual(calls);
  });

  it("recovers tool calls written as JSON text", async () => {
    const root = tempProject({ "notes.md": "remember\n" });
    const { agent, ui } = makeAgent({
      root,
      script: [{ text: 'I will read it.\n```json\n{"name": "read_file", "arguments": {"path": "notes.md"}}\n```' }, { text: "It says remember." }],
    });
    const r = await agent.runTurn("read notes", signal());
    expect(ui.tools[0]).toMatchObject({ name: "read_file", ok: true });
    expect(r.finalText).toBe("It says remember.");
  });
});

describe("context compaction", () => {
  it("summarizes history when the context fills up and requires fresh reads afterwards", async () => {
    const root = tempProject({ "big.txt": Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n" });
    const { agent, model, provider, services } = makeAgent({
      root,
      script: [
        { toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] },
        { toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] },
        (req) => {
          expect(req.purpose).toBe("compaction");
          return { text: "## Goal\nRead big.txt\n## Current state & next steps\nDone reading." };
        },
        { text: "Finished." },
      ],
    });
    model.info = { id: "mock-1", contextWindow: 5_000 };
    const r = await agent.runTurn("read the big file twice", signal());
    expect(r.status).toBe("completed");
    const kinds = provider.requests.map((q) => q.purpose);
    expect(kinds).toContain("compaction");
    expect(agent.messages[0].role === "user" && agent.messages[0].content).toMatch(/earlier conversation was summarized/);
    // After compaction the model must re-read before editing.
    expect(services.tracker.status(join(root, "big.txt"), { mtimeMs: 0, size: 0 })).toBe("unread");
  });
});

describe("trimming before summarizing", () => {
  const big = (c: string) => Array.from({ length: 160 }, (_, i) => `${c}${i} ${"x".repeat(40)}`).join("\n") + "\n";
  const read = (path: string) => ({ toolCalls: [{ name: "read_file", input: { path } }] });

  it("removes old tool outputs without a model call, and requires those files to be read again", async () => {
    const root = tempProject({ "a.txt": big("a"), "b.txt": big("b"), "c.txt": big("c"), "d.txt": big("d") });
    const { agent, model, provider } = makeAgent({
      root,
      script: [read("a.txt"), read("b.txt"), read("c.txt"), { ...read("d.txt"), usage: { inputTokens: 8_000 } },
        { toolCalls: [{ name: "edit_file", input: { path: "a.txt", old_string: "a7 ", new_string: "A7 " } }] },
        { text: "Which file should I read again?" }],
    });
    model.info = { id: "mock-1", contextWindow: 12_000 };
    const r = await agent.runTurn("look at the files", signal());
    expect(r.status).toBe("completed");
    expect(provider.requests.map((q) => q.purpose)).not.toContain("compaction");
    const outputs = agent.messages.flatMap((m) => (m.role === "tool" ? [m] : []));
    expect(outputs[0].content).toMatch(/removed to free up context/);
    expect(outputs[3].content).toContain("d159");
    expect(outputs.at(-1)).toMatchObject({ toolName: "edit_file", isError: true });
    // Every tool call still has its result, in order.
    expect(outputs.map((o) => o.toolCallId)).toEqual(agent.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((c) => c.id) : [])));
  });

  it("marks the replies after the first removed output, because their reasoning was signed for the old history", () => {
    const step = (id: string, content: string): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id, name: "read_file", input: { path: `${id}.txt` } }], native: { provider: "anthropic", model: "m", content: [] } },
      { role: "tool", toolCallId: id, toolName: "read_file", content, isError: false },
    ];
    const changed = (messages: ChatMessage[]) => messages.flatMap((m) => (m.role === "assistant" ? [m.native?.historyChanged ?? false] : []));
    const messages = [...step("1", "short"), ...step("2", big("b")), ...step("3", "short"), ...step("4", big("d")), ...step("5", big("e"))];
    expect(changed(trimToolOutputs(messages).messages)).toEqual([false, false, true, true, true]);
    expect(changed(messages)).toEqual([false, false, false, false, false]);
    expect(changed(trimToolOutputs([...step("1", "short"), ...step("2", "short"), ...step("3", big("c"))]).messages)).toEqual([false, false, false]);
  });

  it("keeps the latest steps, short outputs, and files that were read again", () => {
    const step = (id: string, path: string, content: string): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id, name: "read_file", input: { path } }] },
      { role: "tool", toolCallId: id, toolName: "read_file", content, isError: false },
    ];
    const messages = [...step("1", "a.txt", big("a")), ...step("2", "b.txt", big("b")), ...step("3", "s.txt", "short"), ...step("4", "a.txt", big("a")), ...step("5", "e.txt", big("e"))];
    const before = JSON.stringify(messages);
    const r = trimToolOutputs(messages);
    expect(r).toMatchObject({ trimmed: 2, forgottenFiles: ["b.txt"] });
    expect(r.messages.slice(4)).toEqual(messages.slice(4));
    expect(r.savedTokens).toBeGreaterThan(3000);
    expect(JSON.stringify(messages)).toBe(before);
  });
});

describe("completion nudge", () => {
  it("pushes once when a change was requested but the model only explained it", async () => {
    const root = tempProject({ "p.js": "const start = page * size;\n" });
    const { agent, provider } = makeAgent({
      root,
      script: [
        { toolCalls: [{ name: "read_file", input: { path: "p.js" } }] },
        { text: "The bug is that page is treated as 0-based." },
        { toolCalls: [{ name: "edit_file", input: { path: "p.js", old_string: "page * size", new_string: "(page - 1) * size" } }] },
        { text: "Fixed." },
      ],
    });
    const r = await agent.runTurn("find and fix the pagination bug", signal());
    expect(provider.callCount).toBe(4);
    expect(r.changedFiles.map((f) => f.rel)).toEqual(["p.js"]);
  });

  it.each(["What does src/cart.mjs do?", "What does cart.mjs do?", "explain @cart.mjs, please"])("sends back an answer about a file nobody opened: %s", async (request) => {
    const root = tempProject({ "src/cart.mjs": "export const total = 42;\n" });
    const { agent, provider } = makeAgent({
      root,
      script: [{ text: "It likely manages a shopping cart." }, { toolCalls: [{ name: "read_file", input: { path: "src/cart.mjs" } }] }, { text: "It exports the number 42." }],
    });
    const r = await agent.runTurn(request, signal());
    expect(r.finalText).toBe("It exports the number 42.");
    expect(provider.requests[1].messages.at(-1)?.content).toContain("without opening src/cart.mjs");
  });

  it("accepts an answer that has no unread file behind it", async () => {
    const root = tempProject({ "cart.mjs": "x\n", ".env": "K=1\n", "a/util.js": "", "b/util.js": "", "logo.png": "" });
    const step = { text: "Here is the answer." };
    // Unknown, secret, ambiguous, or an image; a question back; attached files; and a long list, such as pasted output.
    for (const request of ["what is node.js?", "is .env needed?", "what does util.js do?", "is logo.png used?", "thanks, e.g. for v1.2"]) {
      const { agent, provider } = makeAgent({ root, script: [step] });
      await agent.runTurn(request, signal());
      expect(provider.callCount, request).toBe(1);
    }
    const { agent, provider } = makeAgent({ root, script: [{ text: "Which part of cart.mjs do you mean?" }, { toolCalls: [{ name: "read_file", input: { path: "cart.mjs" } }] }, step, step] });
    await agent.runTurn("explain cart.mjs", signal());
    expect(provider.callCount).toBe(1);
    await agent.runTurn("all of cart.mjs", signal());
    // It has been read by now, so a follow-up needs no second look.
    await agent.runTurn("and what is cart.mjs for?", signal());
    expect(provider.callCount).toBe(4);
  });

  it("does not nudge for questions", async () => {
    const root = tempProject();
    const { agent, provider } = makeAgent({ root, script: [{ text: "Because the cookie is missing." }] });
    await agent.runTurn("why does login fail?", signal());
    expect(provider.callCount).toBe(1);
  });
});

describe("verification nudge", () => {
  it("asks the model to run checks after code edits when it skipped them", async () => {
    const root = tempProject({ "a.py": "x = 1\n" });
    const { agent, provider, services } = makeAgent({
      root,
      script: [
        { toolCalls: [{ name: "read_file", input: { path: "a.py" } }] },
        { toolCalls: [{ name: "edit_file", input: { path: "a.py", old_string: "x = 1", new_string: "x = 2" } }] },
        { text: "Done." },
        { toolCalls: [{ name: "run_command", input: { command: "echo tests ok" } }] },
        { text: "Done, and checks pass." },
      ],
    });
    services.verifyCommand = "python -m pytest";
    const r = await agent.runTurn("change x", signal());
    expect(provider.callCount).toBe(5);
    expect(agent.messages.some((m) => m.role === "user" && m.content.includes("haven't run any checks"))).toBe(true);
    expect(r.commands).toHaveLength(1);
  });

  it("sends the model back once when it stops while the last check is failing", async () => {
    const root = tempProject({ "test.mjs": 'import { existsSync } from "node:fs";\nprocess.exit(existsSync("fixed.flag") ? 0 : 1);\n' });
    const { agent, provider } = makeAgent({
      root,
      script: [
        { toolCalls: [{ name: "write_file", input: { path: "calc.py", content: "x = 1\n" } }] },
        { toolCalls: [{ name: "run_command", input: { command: "node test.mjs" } }] },
        { text: "I changed calc.py; one test still fails." },
        { toolCalls: [{ name: "write_file", input: { path: "fixed.flag", content: "ok\n" } }] },
        { toolCalls: [{ name: "run_command", input: { command: "node test.mjs" } }] },
        { text: "Fixed; the tests pass now." },
      ],
    });
    const r = await agent.runTurn("fix the failing test", signal());
    expect(provider.callCount).toBe(6);
    const nudges = agent.messages.filter((m) => m.role === "user" && m.content.includes("The last check (`node test.mjs`) failed with exit code 1"));
    expect(nudges).toHaveLength(1);
    expect(r.commands.map((c) => c.ok)).toEqual([false, true]);
    expect(r.finalText).toBe("Fixed; the tests pass now.");
  });
});

describe("loop breaking", () => {
  it("blocks a third identical failing call and injects a stall note", async () => {
    const root = tempProject({ "a.txt": "hello\n" });
    const same = { toolCalls: [{ name: "edit_file", input: { path: "a.txt", old_string: "hello", new_string: "hello" } }] };
    const { agent, ui } = makeAgent({
      root,
      script: [{ toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] }, same, same, same, same, same, same, { text: "I'm stuck; the file already says hello." }],
    });
    const r = await agent.runTurn("fix it", signal());
    const edits = ui.tools.filter((t) => t.name === "edit_file");
    expect(edits.slice(2).every((t) => /already made this exact edit_file call/.test(t.content ?? ""))).toBe(true);
    const notes = agent.messages.filter((m) => m.role === "user" && m.content.includes("last several actions all failed"));
    expect(notes).toHaveLength(1);
    expect(r.status).toBe("completed");
  });
});

describe("heuristics", () => {
  it("detects unfinished announcements", () => {
    expect(looksUnfinished("Let's proceed with these steps:")).toBe(true);
    expect(looksUnfinished("I'll now update the file.")).toBe(true);
    expect(looksUnfinished("Done. The tests pass.")).toBe(false);
    expect(looksUnfinished("Should I also update the docs?")).toBe(false);
  });
  it("recognizes change requests vs questions", () => {
    expect(requestsChange("Users report the first page is missing. Find and fix the bug.")).toBe(true);
    expect(requestsChange("rename calc_total to order_total")).toBe(true);
    expect(requestsChange("why does the login fail?")).toBe(false);
    expect(requestsChange("explain how the auth module works")).toBe(false);
  });
  it("distinguishes verification claims from intentions", () => {
    expect(claimsVerification("All tests pass now.")).toBe(true);
    expect(claimsVerification("Test Results:\n- test_add ✅ Passed")).toBe(true);
    expect(claimsVerification("I'll run the test suite to ensure both tests pass.")).toBe(false);
  });
  it("detects change claims", () => {
    expect(claimsChanges("I've updated calculator.py to use a dict.")).toBe(true);
    expect(claimsChanges("The file has been updated.")).toBe(true);
    expect(claimsChanges("Here is how you could update it.")).toBe(false);
  });
});

/** Every tool call is answered exactly once, in order, right after the message that made it. */
function expectValidHistory(messages: ChatMessage[]) {
  const calls = messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.id) : []));
  const results = messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : []));
  expect(results).toEqual(calls);
}

describe("what an approval covers", () => {
  it("says whether a session approval covers similar commands or only this one", async () => {
    const root = tempProject({ "build/a.txt": "x" });
    const labels: Array<string | undefined> = [];
    const ui = new RecordingUI((req) => {
      labels.push(req.grantLabel);
      return { action: "deny" };
    });
    const { agent } = makeAgent({ root, ui, script: [{ toolCalls: [{ name: "run_command", input: { command: "npm install lodash" } }, { name: "run_command", input: { command: "rm -rf build" } }] }, { text: "Stopped." }] });
    await agent.runTurn("clean up", new AbortController().signal);
    expect(labels).toEqual(['allow "npm install …" commands this session', 'allow exactly "rm -rf build" this session']);
  });
});

describe("stopping a turn", () => {
  it("runs nothing from the step in which the user chose stop", async () => {
    const root = tempProject({ "old.txt": "x\n" });
    const ui = new RecordingUI((req) => ({ action: req.tool === "run_command" ? "abort" : "once" }));
    const { agent } = makeAgent({
      root,
      ui,
      script: [{ toolCalls: [{ name: "write_file", input: { path: "a.txt", content: "hi\n" } }, { name: "run_command", input: { command: "rm old.txt" } }] }],
    });
    const r = await agent.runTurn("clean up", signal());
    expect(r.status).toBe("aborted");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(r.changedFiles).toEqual([]);
    expectValidHistory(agent.messages);
  });

  it("asks nothing more once the turn was interrupted", async () => {
    const c = new AbortController();
    const ui = new RecordingUI(() => {
      c.abort();
      return { action: "once" };
    });
    const write = (path: string) => ({ name: "write_file", input: { path, content: "hi\n" } });
    const root = tempProject();
    const { agent } = makeAgent({ root, mode: "safe", ui, script: [{ toolCalls: [write("a.txt"), write("b.txt")] }] });
    const r = await agent.runTurn("write two files", c.signal);
    expect(r.status).toBe("aborted");
    expect(ui.approvals).toHaveLength(1);
    expectValidHistory(agent.messages);
  });
});

describe("history stays valid", () => {
  it("after a refusal that arrives together with tool calls", async () => {
    const { agent, provider } = makeAgent({
      root: tempProject({ "a.txt": "x\n" }),
      script: [{ text: "I can't continue.", toolCalls: [{ name: "read_file", input: { path: "a.txt" } }], stopReason: "refusal" }, { text: "Hello." }],
    });
    expect((await agent.runTurn("read a.txt", signal())).status).toBe("refused");
    await agent.runTurn("hello", signal());
    expectValidHistory(provider.requests[1].messages);
  });

  it("when asking for approval fails", async () => {
    const ui = new RecordingUI(() => {
      throw new Error("terminal closed");
    });
    const root = tempProject();
    const { agent } = makeAgent({ root, mode: "safe", ui, script: [{ toolCalls: [{ name: "write_file", input: { path: "a.txt", content: "hi\n" } }] }, { text: "I could not write a.txt." }, { text: "I could not write a.txt." }] });
    const r = await agent.runTurn("write a.txt", signal());
    expect(r.status).toBe("completed");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expectValidHistory(agent.messages);
  });

  it.each(["pre_tool", "post_tool"])("when a %s hook can't be started", async (event) => {
    const root = tempProject();
    const made = makeAgent({ root, script: [] });
    const hooks = new HookRunner({ ...made.config.hooks, [event]: [{ command: "exit 0" }] }, made.services.shell, root, "s");
    const executor = new ToolExecutor({ ...made, depth: 0, hooks, maxResultChars: () => 10_000 });
    // A NUL byte in the path can't be passed on in the hook's environment.
    const { results } = await executor.execute([{ id: "1", name: "read_file", input: { path: "a\0b" } }, { id: "2", name: "list_dir", input: {} }], signal());
    expect(results.map((r) => r.toolCallId)).toEqual(["1", "2"]);
    expect(results[0].isError).toBe(true);
  });
});

describe("compaction keeps the task going", () => {
  const big = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n";
  const read = { toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] };
  const compactions = (p: { requests: Array<{ purpose?: string }> }) => p.requests.filter((q) => q.purpose === "compaction").length;

  it("doesn't summarize over and over when the prompt and tools alone fill the window", async () => {
    const step = (req: { purpose?: string }) => (req.purpose === "compaction" ? { text: "## Goal\nRead a.txt" } : { toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] });
    const { agent, model, provider, ui } = makeAgent({ root: tempProject({ "a.txt": "hello\n" }), config: { agent: { ...defaultConfig().agent, max_steps: 8 } }, script: Array.from({ length: 40 }, () => step) });
    model.info = { id: "mock-1", contextWindow: 2_000 };
    const r = await agent.runTurn("read a.txt", signal());
    expect(r.status).toBe("max_steps");
    expect(compactions(provider)).toBeLessThanOrEqual(1);
    expect([...ui.notices, ...r.warnings].filter((n) => /context window/.test(n))).toHaveLength(1);
  });

  it("keeps the user's request word for word", async () => {
    const { agent, model, provider } = makeAgent({ root: tempProject({ "big.txt": big }), script: [read, read, { text: "Some files were read." }, { text: "Finished." }] });
    model.info = { id: "mock-1", contextWindow: 5_000 };
    await agent.runTurn("explain why invoice totals are off by one cent", signal());
    expect(compactions(provider)).toBe(1);
    // The summary itself costs tokens too.
    expect(agent.usage.modelCalls).toBe(provider.callCount);
    expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain("explain why invoice totals are off by one cent");
  });

  it("keeps the conversation when no summary comes back, and doesn't retry at every step", async () => {
    const step = (req: { purpose?: string; messages: ChatMessage[] }) => (req.purpose === "compaction" ? { text: "" } : req.messages.length > 9 ? { text: "Finished." } : read);
    const { agent, model, provider } = makeAgent({ root: tempProject({ "big.txt": big }), script: Array.from({ length: 40 }, () => step) });
    model.info = { id: "mock-1", contextWindow: 5_000 };
    const r = await agent.runTurn("explain big.txt", signal());
    expect(r.status).toBe("completed");
    expect(agent.messages[0].content).toBe("explain big.txt");
    expectValidHistory(agent.messages);
    expect(compactions(provider)).toBe(1);
    expect(r.warnings.filter((w) => /ompaction failed/.test(w))).toHaveLength(1);
  });
});
