// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { compactConversation } from "../src/core/compaction.js";
import { createProvider, streamStep } from "../src/models/gateway.js";
import { repairJson } from "../src/models/json-repair.js";
import { MockProvider } from "../src/models/mock.js";
import { OllamaProvider } from "../src/models/ollama.js";
import { conciseApiMessage } from "../src/models/errors.js";
import { OpenAICompatProvider, ToolCallAccumulator } from "../src/models/openai-compat.js";
import { extractTextToolCalls } from "../src/models/text-tools.js";
import { separateThinking } from "../src/models/thinking.js";
import { collect, ProviderError, type AssistantMessage, type ModelRequest, type Provider, type StreamEvent } from "../src/models/types.js";
import { makeAgent, tempProject } from "./helpers.js";

const TOOLS = new Set(["read_file", "glob"]);

describe("ToolCallAccumulator", () => {
  it("handles standard OpenAI streaming (name once, args in pieces)", () => {
    const a = new ToolCallAccumulator(TOOLS);
    a.push({ index: 0, id: "c1", name: "read_file", args: "" });
    a.push({ index: 0, args: '{"pa' });
    a.push({ index: 0, args: 'th":"a"}' });
    expect(a.list()).toMatchObject([{ id: "c1", name: "read_file", args: '{"path":"a"}' }]);
  });

  it("separates parallel calls that omit index (Gemini)", () => {
    const a = new ToolCallAccumulator(TOOLS);
    a.push({ id: "g1", name: "read_file", args: '{"path":"a"}' });
    a.push({ id: "g2", name: "read_file", args: '{"path":"b"}' });
    expect(a.list().map((c) => [c.id, c.name, c.args])).toEqual([
      ["g1", "read_file", '{"path":"a"}'],
      ["g2", "read_file", '{"path":"b"}'],
    ]);
  });

  it("separates parallel calls that reuse index 0 with different ids", () => {
    const a = new ToolCallAccumulator(TOOLS);
    a.push({ index: 0, id: "x", name: "glob", args: "{}" });
    a.push({ index: 0, id: "y", name: "read_file", args: '{"path":"z"}' });
    expect(a.list().map((c) => c.name)).toEqual(["glob", "read_file"]);
  });

  it("does not duplicate a repeated complete name", () => {
    const a = new ToolCallAccumulator(TOOLS);
    a.push({ index: 0, id: "c", name: "read_file" });
    a.push({ index: 0, name: "read_file", args: "{}" });
    expect(a.list()[0].name).toBe("read_file");
  });

  it("assembles names streamed in fragments", () => {
    const a = new ToolCallAccumulator(TOOLS);
    a.push({ index: 0, id: "c", name: "read_" });
    a.push({ index: 0, name: "file", args: "{}" });
    expect(a.list()[0].name).toBe("read_file");
  });
});

describe("error messages", () => {
  it("extracts a readable sentence from nested JSON errors", () => {
    const raw = '429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan. More text here.","status":"RESOURCE_EXHAUSTED"}}]';
    expect(conciseApiMessage(raw)).toBe("You exceeded your current quota, please check your plan.");
  });
});

// A minimal OpenAI-compatible SSE server exercising the real SDK parsing path.
let server: Server;
let base = "";
let script: Array<{ status?: number; body: string; headers?: Record<string, string> }> = [];
let hits = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "m1", object: "model", context_length: 32000, pricing: { prompt: "0.000001", completion: "0.000002" } }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      const s = script[hits++] ?? script[script.length - 1];
      res.writeHead(s.status ?? 200, { "content-type": s.status && s.status >= 400 ? "application/json" : "text/event-stream", ...s.headers });
      res.end(s.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => server.close());

const sse = (...chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const chunk = (delta: object, finish: string | null = null, usage?: object) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) });

function provider() {
  return new OpenAICompatProvider({ name: "gemini", model: "m1", baseUrl: base, apiKey: "k", options: defaultConfig().model_options });
}
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [{ name: "read_file", description: "d", inputSchema: { type: "object" } }] };

describe("OpenAI-compatible adapter against a live SSE server", () => {
  it("streams text, parallel tool calls without index, reasoning, and usage", async () => {
    hits = 0;
    script = [
      {
        body: sse(
          chunk({ role: "assistant", reasoning_content: "thinking…" }),
          chunk({ content: "Reading both." }),
          chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: '{"path":"x.py"}' }, extra_content: { google: { thought_signature: "sig" } } }] }),
          chunk({ tool_calls: [{ id: "b", type: "function", function: { name: "read_file", arguments: '{"path":"y.py"}' } }] }),
          chunk({}, "tool_calls", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.0004 }),
        ),
      },
    ];
    const done = await collect(provider().stream(req));
    expect(done.message.content).toBe("Reading both.");
    expect(done.message.reasoning).toBe("thinking…");
    expect(done.message.toolCalls.map((t) => t.input)).toEqual([{ path: "x.py" }, { path: "y.py" }]);
    expect(done.message.toolCalls[0].providerMeta).toMatchObject({ provider: "gemini" });
    expect(done.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, reportedCostUsd: 0.0004 });
    expect(done.stopReason).toBe("tool_use");
  });

  it("honors retry delays from rate-limit bodies, then succeeds", async () => {
    hits = 0;
    script = [
      { status: 429, body: JSON.stringify({ error: { message: "Quota exceeded. Please retry in 0.2s.", code: 429 } }) },
      { body: sse(chunk({ content: "ok" }, "stop")) },
    ];
    const retries: number[] = [];
    const events = [];
    for await (const ev of streamStep(provider(), req, new Set(["read_file"]), { onRetry: (i) => retries.push(i.delayMs) })) events.push(ev);
    expect(retries).toEqual([200]);
    expect(hits).toBe(2);
    const done = events.find((e) => e.type === "done");
    expect(done && done.type === "done" && done.message.content).toBe("ok");
  });

  it("fails fast on daily quota exhaustion", async () => {
    hits = 0;
    script = [{ status: 429, body: JSON.stringify({ error: { message: "Quota exceeded. Please retry in 30s.", details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] } }) }];
    await expect(collect(streamStep(provider(), req, new Set(), {}))).rejects.toMatchObject({ kind: "quota" });
    expect(hits).toBe(1);
  });

  it("maps auth errors without retrying", async () => {
    hits = 0;
    script = [{ status: 401, body: JSON.stringify({ error: { message: "bad key" } }) }];
    await expect(collect(streamStep(provider(), req, new Set(), {}))).rejects.toMatchObject({ kind: "auth" });
    expect(hits).toBe(1);
  });

  it("lists models with context and pricing", async () => {
    const models = await provider().listModels();
    expect(models[0]).toMatchObject({ id: "m1", contextWindow: 32000, pricing: { input: 1, output: 2 } });
  });
});

describe("Ollama adapter", () => {
  it("reports a friendly error when Ollama is not running", async () => {
    const p = new OllamaProvider({ name: "ollama", model: "qwen3:8b", baseUrl: "http://127.0.0.1:9", options: defaultConfig().model_options });
    const err = await p.modelInfo().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toMatch(/ollama serve/);
  });

  it("times out a generation that never finishes instead of hanging", async () => {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/api/show") return void res.end(JSON.stringify({ capabilities: ["completion", "tools"] }));
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { role: "assistant", content: "Let me" }, done: false }) + "\n");
        // …and never finish, like a model stuck in a repetition loop.
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const options = { ...defaultConfig().model_options, request_timeout_ms: 300 };
      const p = new OllamaProvider({ name: "ollama", model: "qwen3:8b", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, options });
      const started = Date.now();
      const err = await collect(p.stream({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] })).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.kind).toBe("timeout");
      expect(err.message).toMatch(/request_timeout_ms/);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("recovers a tool call that Ollama's parser swallowed by re-asking in text mode", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        if (req.url === "/api/show") {
          res.end(JSON.stringify({ capabilities: ["completion", "tools"], model_info: { "qwen3.context_length": 40960 } }));
          return;
        }
        const body = JSON.parse(raw);
        bodies.push(body);
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        if (body.tools) {
          // What qwen3 + Ollama really returned: 81 tokens generated, nothing delivered.
          res.end(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 3820, eval_count: 81 }) + "\n");
        } else {
          const call = '<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>';
          res.write(JSON.stringify({ message: { role: "assistant", content: call.slice(0, 20) }, done: false }) + "\n");
          res.end(JSON.stringify({ message: { role: "assistant", content: call.slice(20) }, done: true, done_reason: "stop", prompt_eval_count: 5000, eval_count: 40 }) + "\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const p = new OllamaProvider({ name: "ollama", model: "qwen3:8b", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, options: defaultConfig().model_options });
      const tools = [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
      const events = [];
      for await (const ev of streamStep(p, { system: "sys", messages: [{ role: "user", content: "read a.txt" }], tools }, TOOLS)) events.push(ev);
      const done = events.find((e) => e.type === "done");
      expect(done?.type === "done" && done.message.toolCalls.map((c) => [c.name, c.input])).toEqual([["read_file", { path: "a.txt" }]]);
      expect(done?.type === "done" && done.usage).toEqual({ inputTokens: 8820, outputTokens: 121 });
      // The raw <tool_call> text is never shown as an answer.
      expect(events.filter((e) => e.type === "text")).toEqual([]);
      expect(bodies).toHaveLength(2);
      expect((bodies[0].options as Record<string, unknown>).num_predict).toBe(8192);
      expect(bodies[1].tools).toBeUndefined();
      expect(JSON.stringify(bodies[1].messages)).toContain("Tool calling protocol");
    } finally {
      server.close();
    }
  });
});

describe("reasoning that arrives as text", () => {
  const steps = (...deltas: string[]) => async function* (): AsyncGenerator<StreamEvent> {
    for (const delta of deltas) yield { type: "text", delta };
    yield { type: "done", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, message: { role: "assistant", content: deltas.join(""), toolCalls: [], native: { provider: "x", model: "m", data: "raw" } as never } };
  };
  const read = async (...deltas: string[]) => {
    let text = "";
    let reasoning = "";
    let message: AssistantMessage | undefined;
    for await (const ev of separateThinking(steps(...deltas)())) {
      if (ev.type === "text") text += ev.delta;
      else if (ev.type === "reasoning") reasoning += ev.delta;
      else if (ev.type === "done") message = ev.message;
    }
    return { text, reasoning, message: message! };
  };

  it("is kept out of the answer, however it is cut into pieces", async () => {
    const whole = "<think>\nIs a < b?\n</think>\n\nYes, <b>it</b> is.";
    for (const size of [1, 3, 7, 100]) {
      const r = await read(...whole.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!);
      expect(r.text).toBe("Yes, <b>it</b> is.");
      expect(r.reasoning.trim()).toBe("Is a < b?");
      expect(r.message).toMatchObject({ content: "Yes, <b>it</b> is.", reasoning: "Is a < b?" });
      expect(r.message.native).toBeUndefined();
    }
    expect((await read("<think>cut off")).message).toMatchObject({ content: "", reasoning: "cut off" });
  });

  it("is removed from the history when only the closing tag was sent", async () => {
    expect((await read("Let me see.\nDone.\n</think>\n\nThe answer.")).message).toMatchObject({ content: "The answer.", reasoning: "Let me see.\nDone." });
  });

  it("leaves every other answer alone", async () => {
    for (const s of ["", "  hi", "<", "<table>", "Use `</think>` to close it.", "Like this:\n```\n</think>\n```\nDone."]) {
      const r = await read(s);
      expect(r).toMatchObject({ text: s, reasoning: "", message: { content: s, native: { data: "raw" } } });
    }
  });

  it("is asked for separately when an Ollama model can't do without", async () => {
    const start = '{{- if and (ne .Role "assistant") $last }}<|im_start|>assistant\n';
    for (const [template, think] of [[`${start}<think>\n{{ end }}\n{{- end }}`, true], [`${start}{{ if and $.IsThinkSet (not $.Think) -}}\n<think>\n\n</think>\n\n{{ end -}}\n{{ end }}\n{{- end }}`, false]] as const) {
      let body: { think?: boolean } = {};
      const url = await serve((q, res) => {
        let raw = "";
        q.on("data", (d) => (raw += d));
        q.on("end", () => {
          if (q.url === "/api/show") return void res.end(JSON.stringify({ capabilities: ["tools", "thinking"], template }));
          body = JSON.parse(raw);
          res.end(line("ok", END));
        });
      });
      await runStep(new OllamaProvider({ name: "ollama", model: "m", baseUrl: url, options: defaultConfig().model_options }));
      expect(body.think).toBe(think);
    }
  });
});

/** A server for one test, closed when the test ends. */
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fake Ollama that answers each /api/chat with the next handler (the last one repeats). */
async function fakeOllama(...replies: Array<(res: ServerResponse) => void>) {
  const bodies: Array<Record<string, unknown>> = [];
  const url = await serve((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url === "/api/show") return void res.end(JSON.stringify({ capabilities: ["completion", "tools"] }));
      bodies.push(JSON.parse(raw));
      replies[Math.min(bodies.length, replies.length) - 1](res);
    });
  });
  const make = (options = {}) => new OllamaProvider({ name: "ollama", model: "qwen3:8b", baseUrl: url, options: { ...defaultConfig().model_options, ...options } });
  return { bodies, make };
}

/** A fake OpenAI-compatible server, scripted the same way. */
async function fakeOpenAI(...replies: Array<(res: ServerResponse) => void>) {
  const bodies: Array<Record<string, unknown>> = [];
  const url = await serve((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url?.endsWith("/models"))
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "m1", supported_parameters: ["temperature"] }] }));
      bodies.push(JSON.parse(raw));
      replies[Math.min(bodies.length, replies.length) - 1](res);
    });
  });
  const make = (options = {}) => new OpenAICompatProvider({ name: "x", model: "m1", baseUrl: `${url}/v1`, options: { ...defaultConfig().model_options, ...options } });
  return { bodies, make };
}

const line = (content: string, rest: object = {}) => JSON.stringify({ message: { role: "assistant", content }, done: false, ...rest }) + "\n";
const END = { done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 };
const data = (...chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
/** Write, let it arrive, then cut the connection as a crash or a lost network would. */
const thenDrop = (text: string) => (res: ServerResponse) => {
  res.write(text);
  setTimeout(() => res.destroy(), 30);
};
const NAMES = new Set(["read_file", "write_file", "glob"]);

/** Run a step the way the agent does, and report everything that came out of it. */
async function runStep(p: Provider, over: Partial<ModelRequest> = {}, hooks: Parameters<typeof streamStep>[3] = {}) {
  const events: StreamEvent[] = [];
  let error: ProviderError | undefined;
  try {
    for await (const ev of streamStep(p, { ...req, ...over }, NAMES, hooks)) events.push(ev);
  } catch (err) {
    error = err as ProviderError;
  }
  const done = events.find((e) => e.type === "done");
  return {
    error,
    shown: events.map((e) => (e.type === "text" ? e.delta : "")).join(""),
    stop: done?.type === "done" ? done.stopReason : undefined,
    message: done?.type === "done" ? done.message : undefined,
  };
}

const times = (n: number, f: (i: number) => string, sep = "\n") => Array.from({ length: n }, (_, i) => f(i)).join(sep);
const WORDS = "alpha bravo cargo delta ember falcon garnet harbor indigo jasper kernel lumen marble nickel opal pepper quartz raven saffron timber".split(" ");
/** A fixed pseudo-random word, so samples vary but tests don't. */
const word = (i: number, salt = 0) => WORDS[(Math.imul(i * 31 + salt * 977 + 1, 0x9e3779b1) >>> 16) % WORDS.length];

describe("replies that go in circles", () => {
  const intro = "I'll look at the failing test first. The parser treats an empty line as the end of the block, which is why the last row is dropped.\n\n";
  const LOOPS: Record<string, string> = {
    "one sentence": times(300, () => "Let me check the file again to make sure that everything is correct.", " "),
    "a paragraph": times(
      60,
      () =>
        "Wait, but the user said that the function should return an empty list when there is no input. So the current code returns None, which is wrong. However, looking at the test, it expects None. Hmm, that means the user wants something else.",
      "\n\n",
    ),
    "a code block": times(60, () => "```python\ndef parse(lines):\n    rows = []\n    for line in lines:\n        if not line.strip():\n            continue\n        rows.append(line)\n    return rows\n```\nThis version skips blank lines instead of stopping.", "\n\n"),
    "the same sentences with small changes": times(
      500,
      (i) =>
        `${["Wait", "Hmm", "But", "So"][word(i).length % 4]}, ${["the function", "the parser", "this code"][word(i, 1).length % 3]} ${["should handle", "needs to handle"][word(i, 2).length % 2]} ${["the empty case", "empty input"][i % 2]}. Let me check ${["the return value", "the condition", "the test again"][word(i, 3).length % 3]}.`,
      " ",
    ),
    "a counter": times(300, (i) => `Attempt ${i + 1}: I will read the file again, look for the function that causes the problem, and then edit the file so that the test passes.`),
    "one character": "!".repeat(20_000),
    "blank lines": "\n".repeat(20_000),
    "Chinese text": times(300, () => "让我再检查一下这个文件，确保所有内容都是正确的。", ""),
  };
  // What a model really writes when an answer is long: similar lines, but each says something new.
  const LONG_ANSWERS: Record<string, string> = {
    table: "| Function | File | Status | Notes |\n|---|---|---|---|\n" + times(150, (i) => `| \`${word(i)}_${word(i, 1)}\` | src/${word(i, 2)}/${word(i, 3)}.ts | Passed | No issues found |`),
    "JSON array": "[\n" + times(150, (i) => `  {\n    "id": ${i},\n    "name": "${word(i)} ${word(i, 1)}",\n    "email": "${word(i, 2)}${i}@example.com",\n    "active": true,\n    "roles": ["user"]\n  }`, ",\n") + "\n]",
    "numbered tests": times(150, (i) => `test("adds case ${i}", () => {\n  expect(add(${i}, ${i * 3})).toBe(${i * 4});\n});`, "\n\n"),
    "similar routes": times(70, (i) => `app.get("/api/${word(i)}${i}/:id", requireAuth, async (req, res) => {\n  const item = await db.${word(i)}${i}.findById(req.params.id);\n  if (!item) return res.status(404).json({ error: "Not found" });\n  res.json(item);\n});`, "\n\n"),
    "HTML rows": "<table>\n" + times(100, (i) => `  <tr>\n    <td class="cell">${i}</td>\n    <td class="cell">${word(i)}</td>\n    <td class="cell">${word(i, 1)}</td>\n  </tr>`) + "\n</table>",
    "rows of markup with one new word each": times(25, (i) => `<a href="#" class="block px-4 py-2 text-sm font-medium text-gray-700 rounded-md hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 transition duration-150">${word(i)}</a>`),
    "a grid of zeros": "[\n" + times(25, () => `  [${times(25, () => "0", ", ")}]`, ",\n") + "\n]",
    separators: times(14, (i) => `// ${"=".repeat(76)}\n// Section ${i}: ${word(i)} ${word(i, 1)}\n// ${"=".repeat(76)}\nexport const ${word(i)}${i} = ${i};\n`),
    "SQL inserts": times(120, (i) => `INSERT INTO products (id, name, category, price, in_stock) VALUES (${i}, '${word(i)} ${word(i, 1)}', 'general', ${i}.99, TRUE);`),
    "the same function three times, edited": times(3, (n) => `Version ${n}:\n\`\`\`ts\n${times(50, (i) => `  const ${word(i)}${i} = ${n % 2 ? "" : "await "}load("${word(i, 1)}/${i}.json"); // ${word(i, 2)} for ${word(i, 3)}`)}\n\`\`\``, "\n\n"),
  };
  const speaking = (text: string, kind: "text" | "reasoning" = "text") => {
    let sent = 0;
    const provider = {
      name: "fake",
      kind: "mock",
      model: "m",
      async *stream(): AsyncIterable<StreamEvent> {
        for (const delta of text.match(/[\s\S]{1,7}/g) ?? []) {
          sent += delta.length;
          yield { type: kind, delta };
        }
        yield { type: "done", message: { role: "assistant", content: kind === "text" ? text : "", toolCalls: [] }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    } as unknown as Provider;
    return { provider, sent: () => sent };
  };

  it.each(Object.entries(LOOPS))("stops on %s and keeps the useful part", async (name, loop) => {
    const s = speaking(intro + loop);
    const r = await runStep(s.provider);
    expect(r.stop).toBe("repetition");
    // Exact repetition is certain sooner than sentences that keep changing a little.
    expect(s.sent()).toBeLessThan(/changes|counter/.test(name) ? 20_000 : 5000);
    expect(r.message!.content.startsWith(intro.trim())).toBe(true);
    expect(r.message!.content.length).toBeLessThan(intro.length + 1500);
    expect(r.message!.toolCalls).toEqual([]);
  });

  it("stops on repeated reasoning too", async () => {
    const r = await runStep(speaking(intro + LOOPS["a paragraph"], "reasoning").provider);
    expect(r.stop).toBe("repetition");
    expect(r.message!.content).toBe("");
  });

  it.each(Object.entries(LONG_ANSWERS))("leaves a long answer alone: %s", async (_name, text) => {
    const r = await runStep(speaking(text).provider);
    expect(r.stop).toBe("end_turn");
    expect(r.message!.content).toBe(text);
  });

  it("really stops the request, so a local GPU is freed", async () => {
    let closed = 0;
    /** Repeat until the client hangs up, and count it if that happens before the end. */
    const babble = (part: string, end: string) => (res: ServerResponse) => {
      let n = 0;
      const timer = setInterval(() => {
        res.write(part);
        if (++n > 100) res.end(end);
      }, 5);
      res.on("close", () => {
        if (n <= 100) closed++;
        clearInterval(timer);
      });
    };
    const text = LOOPS["one sentence"].slice(0, 700);
    const ollama = await fakeOllama(babble(line(text), line("", END)));
    const openai = await fakeOpenAI(babble(data(chunk({ content: text })), data(chunk({}, "stop"))));
    for (const { bodies, make } of [ollama, openai]) {
      expect((await runStep(make())).stop).toBe("repetition");
      expect(bodies).toHaveLength(1);
    }
    await vi.waitFor(() => expect(closed).toBe(2));
  });

  it("asks the model to move on, and the turn can still succeed", async () => {
    const { agent, provider, ui } = makeAgent({ root: tempProject(), script: [{ text: intro + LOOPS["one sentence"] }, { text: "The parser stops at the first blank line." }] });
    const r = await agent.runTurn("why does parse drop rows?", new AbortController().signal);
    expect(r.status).toBe("completed");
    expect(r.finalText).toBe("The parser stops at the first blank line.");
    expect(ui.notices.join("\n")).toMatch(/repeating itself/);
    const [, cut, note] = provider.requests[1].messages;
    expect(cut).toMatchObject({ role: "assistant", content: expect.stringContaining("the last row is dropped.") });
    expect(cut.content.length).toBeLessThan(500);
    expect(note).toMatchObject({ role: "user", content: expect.stringMatching(/repeating itself/) });
  });

  it("gives up after a few such replies instead of trying forever", async () => {
    const { agent, provider } = makeAgent({ root: tempProject(), script: Array.from({ length: 10 }, () => ({ text: LOOPS["one sentence"] })) });
    const r = await agent.runTurn("go", new AbortController().signal);
    expect(r.status).toBe("error");
    expect(r.error?.message).toMatch(/repeating itself/);
    expect(provider.callCount).toBe(3);
  });
});

describe("replies that end before they are complete", () => {
  const half = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.ts","content":"export const a = 1;\\nexport cons' } }] };
  const whole = data(chunk({ tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "write_file", arguments: '{"path":"a.ts","content":"whole"}' } }] }), chunk({}, "tool_calls"));

  it.each([
    ["the stream just ends", (res: ServerResponse) => void res.end(data(chunk(half)))],
    ["the provider reports an error as the finish reason", (res: ServerResponse) => void res.end(data(chunk(half), chunk({}, "error")))],
    ["the connection drops", thenDrop(data(chunk(half)))],
  ])("never runs a half-written tool call when %s", async (_name, reply) => {
    const { bodies, make } = await fakeOpenAI(reply, (res) => res.end(whole));
    const r = await runStep(make());
    expect(r.message?.toolCalls.map((c) => c.input)).toEqual([{ path: "a.ts", content: "whole" }]);
    expect(bodies).toHaveLength(2);
  });

  it("accepts a complete call from a server that never sends a finish reason", async () => {
    const { bodies, make } = await fakeOpenAI((res) => res.end(data(chunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "glob", arguments: '{"pattern":"*"}' } }] }))));
    expect((await runStep(make())).message?.toolCalls).toHaveLength(1);
    expect(bodies).toHaveLength(1);
  });

  it("repeats a request whose stream failed before anything was shown", async () => {
    const overloaded = data({ error: { message: "Provider overloaded", code: 503 } });
    for (const failure of [thenDrop(data(chunk({ role: "assistant", content: "" }))), (res: ServerResponse) => void res.end(overloaded)]) {
      const { bodies, make } = await fakeOpenAI(failure, (res) => res.end(data(chunk({ content: "ok" }, "stop"))));
      const r = await runStep(make());
      expect([r.error?.message, r.message?.content]).toEqual([undefined, "ok"]);
      expect(bodies).toHaveLength(2);
    }
  });

  it("does not print the same text again when the connection drops half way", async () => {
    const ollama = await fakeOllama(thenDrop(line("The bug is in ")));
    const openai = await fakeOpenAI(thenDrop(data(chunk({ content: "The bug is in " }))));
    for (const { bodies, make } of [ollama, openai]) {
      const r = await runStep(make());
      expect(r).toMatchObject({ shown: "The bug is in ", stop: "interrupted", message: { content: "The bug is in ", toolCalls: [] } });
      expect(bodies).toHaveLength(1);
    }
  });

  it("asks again for a summary that broke off, because nobody has seen it", async () => {
    const { bodies, make } = await fakeOpenAI(thenDrop(data(chunk({ content: "Half a summ" }))), (res) => res.end(data(chunk({ content: "Summary." }, "stop"))));
    expect(await runStep(make(), { purpose: "compaction" })).toMatchObject({ stop: "end_turn", message: { content: "Summary." } });
    expect(bodies).toHaveLength(2);
  });

  it("notices when Ollama stops without finishing, and accepts a last line without a newline", async () => {
    const cut = await fakeOllama((res) => res.end(line("Half an ans")));
    expect(await runStep(cut.make())).toMatchObject({ stop: "interrupted" });
    const full = await fakeOllama((res) => res.end(line("The answer.", END).trimEnd()));
    expect(await runStep(full.make())).toMatchObject({ stop: "end_turn", message: { content: "The answer." } });
  });

  it("does not present a cancelled reply as a finished one", async () => {
    const { make } = await fakeOpenAI((res) => void res.write(data(chunk({ content: "Working on it" }))));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const r = await runStep(make(), { signal: controller.signal });
    expect(r.stop).toBeUndefined();
    expect(r.error).toMatchObject({ kind: "aborted" });
  });

  it("does not generate again when the output limit was used up silently", async () => {
    const { bodies, make } = await fakeOllama((res) => res.end(line("", { ...END, done_reason: "length", eval_count: 8192 })));
    expect(await runStep(make())).toMatchObject({ stop: "max_tokens" });
    expect(bodies).toHaveLength(1);
  });

  it("the agent continues after an interruption or an empty truncated reply", async () => {
    const script = [{ text: "The bug is in ", stopReason: "interrupted" as never }, { text: "", stopReason: "max_tokens" as const }, { text: "The bug is in parse()." }];
    const { agent, provider } = makeAgent({ root: tempProject(), script });
    const r = await agent.runTurn("where is the bug?", new AbortController().signal);
    expect(r).toMatchObject({ status: "completed", finalText: "The bug is in parse()." });
    const notes = provider.requests[2].messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(notes[1]).toMatch(/connection/);
    expect(notes[2]).toMatch(/token limit/);
  });

  it("says so when a provider ends an answer without a finish reason", async () => {
    const { make } = await fakeOpenAI((res) => res.end(data(chunk({ content: "The bug is in parse()." }))));
    const { agent, model } = makeAgent({ root: tempProject(), script: [] });
    Object.assign(model, { provider: make(), info: { id: "m1", contextWindow: 128_000 } });
    const r = await agent.runTurn("where is the bug?", new AbortController().signal);
    expect(r).toMatchObject({ status: "completed", finalText: "The bug is in parse()." });
    expect(r.warnings.join()).toMatch(/without saying that it was complete/);
  });

  it("keeps the last known context size when a reply has no token counts", async () => {
    const script = [{ text: "one", usage: { inputTokens: 5000, outputTokens: 10 } }, { text: "two", usage: { inputTokens: 0, outputTokens: 10 } }];
    const { agent } = makeAgent({ root: tempProject(), script });
    for (const input of ["a", "b"]) await agent.runTurn(input, new AbortController().signal);
    expect(agent.currentContextTokens()).toBeGreaterThan(5000);
    expect(agent.usage.costComplete).toBe(false);
  });

  it("compacts even when the provider is briefly overloaded", async () => {
    const p = new MockProvider("mock", "m", [{ error: new ProviderError("busy", "overloaded", { retryAfterMs: 1 }) }, { text: "What was done." }]);
    const r = await compactConversation({ provider: p, messages: [{ role: "user", content: "hi" }], info: await p.modelInfo(), request: "", plan: "" });
    expect(r.summary).toContain("What was done.");
  });

  it("does not print parser errors to the terminal", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => spy.mockRestore());
    const { bodies, make } = await fakeOpenAI((res) => res.end('data: {"broken\n\n'), (res) => res.end(data(chunk({ content: "ok" }, "stop"))));
    expect((await runStep(make())).message?.content).toBe("ok");
    expect(bodies).toHaveLength(2);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("waiting for slow and busy models", () => {
  it("does not repeat a request that timed out", async () => {
    const { bodies, make } = await fakeOllama((res) => void res.write(line("")));
    const r = await runStep(make({ request_timeout_ms: 200 }), {}, { onRetry: () => expect.unreachable() });
    expect(r.error).toMatchObject({ kind: "timeout" });
    expect(bodies).toHaveLength(1);
  });

  it("limits silence, not the length of a reply that keeps coming", async () => {
    const { make } = await fakeOllama((res) => {
      let n = 0;
      const timer = setInterval(() => {
        if (++n <= 10) return void res.write(line(`${WORDS[n]} `));
        clearInterval(timer);
        res.end(line("", END));
      }, 100);
    });
    const r = await runStep(make({ request_timeout_ms: 500 }));
    expect([r.error?.message, r.stop]).toEqual([undefined, "end_turn"]);
  });

  it("waits longer than Node's built-in fetch would", async () => {
    // Node's fetch gives up after five minutes of silence. Shorten that limit instead of waiting for it.
    const key = Symbol.for("undici.globalDispatcher.1");
    const store = globalThis as unknown as Record<symbol, { constructor: new (o: object) => never }>;
    await fetch("data:,").catch(() => undefined);
    const original = store[key];
    store[key] = new original.constructor({ headersTimeout: 500, bodyTimeout: 500 });
    onTestFinished(() => void (store[key] = original));
    const silent = (answer: string) => (res: ServerResponse) => void setTimeout(() => res.end(answer), 2500);
    const ollama = await fakeOllama(silent(line("done", END)));
    const openai = await fakeOpenAI(silent(data(chunk({ content: "done" }, "stop"))));
    const results = await Promise.all([ollama, openai].map((s) => runStep(s.make())));
    expect(results.map((r) => r.message?.content)).toEqual(["done", "done"]);
    expect([ollama.bodies.length, openai.bodies.length]).toEqual([1, 1]);
  }, 15_000);

  it("fails at once when the provider asks for a longer wait than a turn can take", async () => {
    const { bodies, make } = await fakeOpenAI((res) => void res.writeHead(429, { "retry-after": "300" }).end('{"error":{"message":"Too many requests"}}'));
    const retries: number[] = [];
    const r = await Promise.race([runStep(make(), {}, { onRetry: (i) => retries.push(i.delayMs) }), new Promise<undefined>((f) => setTimeout(() => f(undefined), 1500))]);
    expect(retries).toEqual([]);
    expect(r?.error).toMatchObject({ kind: "rate_limit", message: expect.stringMatching(/5m/) });
    expect(bodies).toHaveLength(1);
  });

  it.each([
    ["Rate limit reached. Please try again in 120ms.", 120],
    ["Rate limit reached. Please try again in 0m0.15s.", 150],
  ])("understands %j", async (message, ms) => {
    const { make } = await fakeOpenAI((res) => void res.writeHead(429).end(JSON.stringify({ error: { message } })), (res) => res.end(data(chunk({ content: "ok" }, "stop"))));
    const retries: number[] = [];
    await Promise.race([runStep(make(), {}, { onRetry: (i) => retries.push(i.delayMs) }), new Promise<void>((f) => setTimeout(f, 1000))]);
    expect(retries).toEqual([ms]);
  });

  it("ends a wait at once when the user cancels", async () => {
    const controller = new AbortController();
    const p = new MockProvider("mock", "m", [{ error: new ProviderError("busy", "overloaded", { retryAfterMs: 1500 }) }, { text: "late" }]);
    const started = Date.now();
    const r = await runStep(p, { signal: controller.signal }, { onRetry: () => controller.abort() });
    expect(r.error).toMatchObject({ kind: "aborted" });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("tool calls written as text", () => {
  const call = '```json\n{"tool": "glob", "arguments": {"pattern": "*.ts"}}\n```';
  it("does not take data or an example for a call", () => {
    const found = (text: string) => extractTextToolCalls(text, NAMES).calls.filter((c) => !c.parseError).length;
    expect(found('Your package.json:\n```json\n{"name": "glob", "version": "10.3.10"}\n```')).toBe(0);
    expect(found(`A call looks like this:\n${call}\nReplace the pattern with your own.`)).toBe(0);
    expect(found(`I'll list the files.\n${call}`)).toBe(1);
    expect(found(`${call}\n${call}`)).toBe(2);
  });

  it("does not run a call from a reply that was cut off", async () => {
    const p = new MockProvider("mock", "m", [{ text: '<tool_call>{"name": "write_file", "arguments": {"path": "a", "content": "x"}}</tool_call>', stopReason: "max_tokens" }]);
    expect(await runStep(p)).toMatchObject({ stop: "max_tokens", message: { toolCalls: [] } });
  });

  it("repairs syntax but never content", () => {
    expect(repairJson('{"path": "a.ts", "content": "const list = [1, 2, ]; f(a, )", }')).toEqual({ path: "a.ts", content: "const list = [1, 2, ]; f(a, )" });
    expect(repairJson(String.raw`{'content': 'a "b" c\nd'}`)).toEqual({ content: 'a "b" c\nd' });
    // Closing this string would write half a file.
    expect(repairJson('{"path": "a.ts", "content": "export const a = 1;\\nexport cons')).toBeUndefined();
  });

  it("offers tools as text to a model without native tool calling, on any provider", async () => {
    const { bodies, make } = await fakeOpenAI((res) => res.end(data(chunk({ content: call.replaceAll("*.ts", "*.md") }, "stop"))));
    const p = make();
    expect((await p.modelInfo()).supportsTools).toBe(false);
    const history: ModelRequest["messages"] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "1", name: "glob", input: { pattern: "*" } }] },
      { role: "tool", toolCallId: "1", toolName: "glob", content: "a.ts", isError: false },
    ];
    const r = await runStep(p, { messages: history });
    expect(r.message?.toolCalls).toMatchObject([{ name: "glob", input: { pattern: "*.md" } }]);
    expect(bodies[0].tools).toBeUndefined();
    expect(JSON.stringify(bodies[0].messages)).toContain("Tool calling protocol");
    expect((bodies[0].messages as Array<{ role: string }>).map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
  });
});

describe("provider settings", () => {
  it("uses the configured context window when the provider doesn't report one", async () => {
    const { make } = await fakeOpenAI(() => undefined);
    expect((await make({ context_window: 8192 }).modelInfo()).contextWindow).toBe(8192);
  });

  it("treats an endpoint by its address, whatever name it was given", () => {
    const custom = (baseUrl: string) =>
      createProvider({ name: "work", kind: "openai-compatible", model: "m1", baseUrl, keySource: "none", keyEnvNames: [] }, defaultConfig()) as OpenAICompatProvider;
    // OpenAI's current models reject max_tokens.
    expect(custom("https://api.openai.com/v1").buildBody({ ...req, maxTokens: 100 })).toMatchObject({ max_completion_tokens: 100 });
    expect(custom("http://localhost:1234/v1").buildBody({ ...req, maxTokens: 100 })).toMatchObject({ max_tokens: 100 });
  });

  it("sends the configured key and headers to a remote Ollama", async () => {
    const seen: Array<string | string[] | undefined> = [];
    const url = await serve((req, res) => {
      seen.push(req.headers.authorization, req.headers["x-team"]);
      res.end(JSON.stringify({ capabilities: ["tools"] }));
    });
    const p = createProvider({ name: "gpu-box", kind: "ollama", model: "qwen3:8b", baseUrl: url, apiKey: "test-key", keySource: "env", keyEnvNames: [], headers: { "X-Team": "a" } }, defaultConfig());
    await p.modelInfo();
    expect(seen).toEqual(["Bearer test-key", "a"]);
  });
});
