// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { AnthropicProvider, toAnthropicMessages } from "../src/models/anthropic.js";
import { streamStep } from "../src/models/gateway.js";
import { collect, type ChatMessage, type StreamEvent } from "../src/models/types.js";

// A local server speaking the Anthropic Messages streaming protocol, so the
// real @anthropic-ai/sdk client code path is exercised end to end.
let server: Server;
let base = "";
const bodies: Array<Record<string, unknown>> = [];
let respond: (res: import("node:http").ServerResponse) => void = () => undefined;

const sse = (events: Array<Record<string, unknown>>) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

const TOOL_TURN = sse([
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 300, cache_read_input_tokens: 2000 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Check the file first." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-abc123" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "a.py." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_01", name: "read_file", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path": "a' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '.py"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 57 } },
  { type: "message_stop" },
]);

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        bodies.push({ ...JSON.parse(data), __url: req.url, __beta: req.headers["anthropic-beta"] });
      } catch {
        bodies.push({ __url: req.url });
      }
      respond(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const options = () => ({ ...defaultConfig().model_options, effort: "high" as const });
const provider = (model = "claude-opus-5-5") => new AnthropicProvider({ name: "anthropic", model, apiKey: "sk-ant-test", baseUrl: base, options: options() });
const tools = [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];

describe("Anthropic adapter (Messages API streaming protocol)", () => {
  it("parses thinking, text, and streamed tool input; reports cache usage", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(TOOL_TURN);
    };
    bodies.length = 0;
    const deltas: string[] = [];
    let done;
    for await (const ev of provider().stream({ system: "You are Mendit.", messages: [{ role: "user", content: "fix a.py" }], tools })) {
      if (ev.type === "text") deltas.push(ev.delta);
      if (ev.type === "done") done = ev;
    }
    expect(deltas.join("")).toBe("Reading a.py.");
    expect(done!.stopReason).toBe("tool_use");
    expect(done!.message.reasoning).toBe("Check the file first.");
    expect(done!.message.toolCalls).toEqual([{ id: "toolu_01", name: "read_file", input: { path: "a.py" } }]);
    expect(done!.usage).toMatchObject({ inputTokens: 12, outputTokens: 57, cacheReadTokens: 2000, cacheWriteTokens: 300 });
    const native = done!.message.native!.content as Array<Record<string, unknown>>;
    expect(native[0]).toMatchObject({ type: "thinking", signature: "SIG-abc123" });

    // Request shape: cached system prompt, automatic caching, adaptive thinking, effort.
    const body = bodies[0];
    expect(body.__url).toMatch(/\/v1\/messages/);
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.stream).toBe(true);
    expect(body.system).toEqual([{ type: "text", text: "You are Mendit.", cache_control: { type: "ephemeral" } }]);
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect((body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ name: "read_file", input_schema: tools[0].inputSchema });
    // Proxies/custom base URLs don't get first-party-only fields.
    expect((body.tools as Array<Record<string, unknown>>)[0].eager_input_streaming).toBeUndefined();
    expect(body.fallbacks).toBeUndefined();
    expect(body.temperature).toBeUndefined();
  });

  it("replays the previous turn byte-for-byte (thinking signature) and batches tool results", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(TOOL_TURN);
    };
    const first = await collect(provider().stream({ system: "s", messages: [{ role: "user", content: "go" }], tools }));
    bodies.length = 0;
    const history: ChatMessage[] = [
      { role: "user", content: "go" },
      first.message,
      { role: "tool", toolCallId: "toolu_01", toolName: "read_file", content: "x = 1", isError: false },
      { role: "user", content: "[Mendit] note" },
    ];
    await collect(provider().stream({ system: "s", messages: history, tools }));
    const msgs = bodies[0].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(msgs[1].content[0]).toMatchObject({ type: "thinking", thinking: "Check the file first.", signature: "SIG-abc123" });
    expect(msgs[2].content.map((b) => b.type)).toEqual(["tool_result", "text"]);
  });

  it("enables first-party features only against the real API", () => {
    const p = new AnthropicProvider({ name: "anthropic", model: "claude-opus-5-5", apiKey: "k", options: options() });
    const params = p.buildParams({ system: "s", messages: [{ role: "user", content: "hi" }], tools });
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(params.fallbacks).toBe("default");
    expect((params.tools![0] as { eager_input_streaming?: boolean }).eager_input_streaming).toBe(true);
    // Haiku 4.5: no adaptive thinking, no effort.
    const h = new AnthropicProvider({ name: "anthropic", model: "claude-haiku-4-5", apiKey: "k", options: options() }).buildParams({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
    expect(h.thinking).toBeUndefined();
    expect(h.output_config).toBeUndefined();
    expect(h.fallbacks).toBeUndefined();
  });

  it("maps refusals, rate limits, overload, and auth errors", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        sse([
          { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 0 } },
          { type: "message_stop" },
        ]),
      );
    };
    const refused = await collect(provider().stream({ system: "s", messages: [{ role: "user", content: "x" }], tools: [] }));
    expect(refused.stopReason).toBe("refusal");

    const cases: Array<[number, Record<string, string>, string]> = [
      [429, { "retry-after": "7", "retry-after-ms": "5" }, "rate_limit"],
      [529, { "retry-after-ms": "5" }, "overloaded"],
      [401, {}, "auth"],
    ];
    for (const [status, headers, kind] of cases) {
      respond = (res) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify({ type: "error", error: { type: "x", message: `status ${status}` } }));
      };
      const err = await collect(provider().stream({ system: "s", messages: [{ role: "user", content: "x" }], tools: [] })).catch((e) => e);
      expect(err.kind, `status ${status}`).toBe(kind);
      if (status === 429) expect(err.opts.retryAfterMs).toBe(7000);
    }
  });
});

describe("Anthropic streams that fail or stop early", () => {
  const start = (model = "claude-opus-5-5") => ({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 0 } } });
  const textBlock = (text: string) => [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
  ];
  const stop = (reason: string) => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 3 } }, { type: "message_stop" }];
  const halfCall = [
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "write_file", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path": "a.ts", "content": "export cons' } },
    { type: "content_block_stop", index: 0 },
  ];
  const OK = sse([start(), ...textBlock("ok"), ...stop("end_turn")]);
  /** Answer each request with the next reply; count the requests. */
  const script = (...replies: Array<(res: import("node:http").ServerResponse) => void>) => {
    bodies.length = 0;
    respond = (res) => replies[Math.min(bodies.length, replies.length) - 1](res);
  };
  const events = (body: string) => (res: import("node:http").ServerResponse) => void res.writeHead(200, { "content-type": "text/event-stream" }).end(body);
  const run = async (attempts?: number) => {
    const out: StreamEvent[] = [];
    let error: unknown;
    try {
      for await (const ev of streamStep(provider(), { system: "s", messages: [{ role: "user", content: "x" }], tools }, new Set(["write_file"]), { maxAttempts: attempts })) out.push(ev);
    } catch (err) {
      error = err;
    }
    const done = out.find((e) => e.type === "done");
    return { error, shown: out.map((e) => (e.type === "text" ? e.delta : "")).join(""), done: done?.type === "done" ? done : undefined };
  };

  it("repeats a request that was refused as overloaded inside the stream", async () => {
    script(events(sse([start()]) + `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`), events(OK));
    const r = await run();
    expect([r.error, r.done?.message.content]).toEqual([undefined, "ok"]);
    expect(bodies).toHaveLength(2);
  });

  it("does not run a tool call that was cut off by the context window", async () => {
    script(events(sse([start(), ...halfCall, ...stop("model_context_window_exceeded")])));
    expect((await run()).done?.stopReason).toBe("max_tokens");
  });

  it("leaves no unanswered tool call in the history after a refusal", async () => {
    script(events(sse([start(), ...halfCall, ...stop("refusal")])));
    const message = (await run()).done!.message;
    expect(message.toolCalls).toEqual([]);
    expect(JSON.stringify(toAnthropicMessages([{ role: "user", content: "x" }, message, { role: "user", content: "y" }], "claude-opus-5-5"))).not.toContain("tool_use");
  });

  it("stops the request when the reply goes in circles", async () => {
    let closedEarly = false;
    script((res) => {
      let n = 0;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse([start(), ...textBlock("I found it. ").slice(0, 2)]));
      const timer = setInterval(() => {
        res.write(sse([textBlock("Let me check the file again to make sure that everything is correct. ".repeat(5))[1]]));
        if (++n > 100) res.end();
      }, 5);
      res.on("close", () => {
        closedEarly = n <= 100;
        clearInterval(timer);
      });
    });
    expect((await run()).done).toMatchObject({ stopReason: "repetition", message: { toolCalls: [], content: expect.stringMatching(/^I found it\. .{0,200}correct\.$/) } });
    await vi.waitFor(() => expect(closedEarly).toBe(true));
    expect(bodies).toHaveLength(1);
  });

  it("does not print the same text again when the connection drops half way", async () => {
    script((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse([start(), ...textBlock("The bug is in ").slice(0, 2)]));
      setTimeout(() => res.destroy(), 30);
    });
    const r = await run();
    expect(r).toMatchObject({ shown: "The bug is in ", done: { stopReason: "interrupted" } });
    expect(bodies).toHaveLength(1);
  });

  it("leaves all retries to the gateway, which knows what was shown and what the user cancelled", async () => {
    script((res) => void res.writeHead(500, { "retry-after-ms": "5" }).end("{}"));
    expect((await run(1)).error).toMatchObject({ kind: "server" });
    expect(bodies).toHaveLength(1);
  });

  it("replays thinking when the model was chosen by its undated alias", async () => {
    script(events(TOOL_TURN.replaceAll("claude-opus-5-5", "claude-haiku-4-5-20251001")));
    const first = await collect(provider("claude-haiku-4-5").stream({ system: "s", messages: [{ role: "user", content: "go" }], tools }));
    expect(toAnthropicMessages([{ role: "user", content: "go" }, first.message], "claude-haiku-4-5")[1].content).toMatchObject([{ type: "thinking", signature: "SIG-abc123" }, {}, {}]);
  });
});

describe("thinking and a history that changed", () => {
  const REFUSAL = "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block.";
  const refuse = (res: import("node:http").ServerResponse, message = REFUSAL) => void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
  const answer = (res: import("node:http").ServerResponse, model: string) => void res.writeHead(200, { "content-type": "text/event-stream" }).end(TOOL_TURN.replaceAll("claude-opus-5-5", model));
  const thinkingIn = (body: Record<string, unknown>) => (body.messages as Array<{ content: unknown }>).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "thinking").length;
  const reply = (model: string, id = "toolu_01"): ChatMessage[] => [
    {
      role: "assistant",
      content: "Reading a.py.",
      toolCalls: [{ id, name: "read_file", input: { path: "a.py" } }],
      native: { provider: "anthropic", model, content: [{ type: "thinking", thinking: "", signature: "SIG" }, { type: "text", text: "Reading a.py." }, { type: "tool_use", id, name: "read_file", input: { path: "a.py" } }] },
    },
    { role: "tool", toolCallId: id, toolName: "read_file", content: "x = 1", isError: false },
  ];
  const history = (model: string): ChatMessage[] => [{ role: "user", content: "fix a.py" }, ...reply(model)];

  it("leaves out thinking that was written for the old history, and nothing else", () => {
    const messages = history("claude-opus-5-6");
    const changed = messages.map((m) => (m.role === "assistant" ? { ...m, native: { ...m.native!, historyChanged: true } } : m));
    expect(toAnthropicMessages(messages, "claude-opus-5-6")[1].content).toMatchObject([{ type: "thinking" }, { type: "text" }, { type: "tool_use" }]);
    expect(toAnthropicMessages(changed, "claude-opus-5-6")[1].content).toEqual([{ type: "text", text: "Reading a.py." }, { type: "tool_use", id: "toolu_01", name: "read_file", input: { path: "a.py" } }]);
    // A model with a fixed thinking budget doesn't check the history, and wants the thinking next to its tool call.
    const older = changed.map((m) => (m.role === "assistant" ? { ...m, native: { ...m.native!, model: "claude-haiku-4-5" } } : m));
    expect(toAnthropicMessages(older, "claude-haiku-4-5")[1].content).toMatchObject([{ type: "thinking" }, {}, {}]);
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"])("%s: sends a refused request once more without thinking, and keeps it out afterwards", async (model) => {
    const p = provider(model);
    const messages = history(model);
    bodies.length = 0;
    // The real rule: thinking from before the change is refused every time.
    respond = (res) => (JSON.stringify(bodies.at(-1)!.messages).includes('"SIG"') ? refuse(res) : answer(res, model));
    const first = await collect(p.stream({ system: "s", messages, tools }));
    expect(first.stopReason).toBe("tool_use");
    expect(bodies.map(thinkingIn)).toEqual([1, 0]);

    // The next step replays only the thinking that came with the new reply.
    const next: ChatMessage[] = [...messages, first.message, { role: "tool", toolCallId: "toolu_01", toolName: "read_file", content: "x = 1", isError: false }];
    await collect(p.stream({ system: "s", messages: next, tools }));
    expect(bodies.map(thinkingIn)).toEqual([1, 0, 1]);
    expect(JSON.stringify(bodies[2].messages)).toContain("SIG-abc123");
  });

  it.each([
    ["the second request is refused as well", "claude-opus-5-6", history("claude-opus-5-6"), REFUSAL, 2],
    ["no thinking was sent", "claude-opus-5-6", history("another-model"), REFUSAL, 1],
    ["the request is wrong for another reason", "claude-opus-5-6", history("claude-opus-5-6"), "max_tokens: must be at least 1", 1],
    ["the model needs its thinking", "claude-haiku-4-5", history("claude-haiku-4-5"), REFUSAL, 1],
  ])("reports the error when %s", async (_why, model, messages, message, requests) => {
    bodies.length = 0;
    respond = (res) => refuse(res, message);
    await expect(collect(provider(model).stream({ system: "s", messages, tools }))).rejects.toMatchObject({ kind: "bad_request" });
    expect(bodies).toHaveLength(requests);
  });

  it("uses adaptive thinking, effort, and no temperature for the current models", () => {
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"]) {
      const p = new AnthropicProvider({ name: "anthropic", model, apiKey: "k", options: { ...options(), temperature: 0.2 } });
      const params = p.buildParams({ system: "s", messages: [{ role: "user", content: "hi" }], tools });
      expect(params).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
      expect(params.temperature).toBeUndefined();
      // Haiku has no fallback model on the server.
      expect(params.fallbacks).toBe(model.includes("haiku") ? undefined : "default");
    }
  });
});
