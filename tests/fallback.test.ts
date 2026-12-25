// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fallbackCommand, keysCommand, UsageError, type KeyCommandContext } from "../src/cli/keys.js";
import { makeTheme } from "../src/cli/theme.js";
import { allKnownSecretValues, getStoredApiKeys, setStoredApiKey, setStoredApiKeys } from "../src/config/credentials.js";
import { loadConfig, readUserConfigRaw } from "../src/config/load.js";
import { credentialsPath } from "../src/config/paths.js";
import { ConfigSchema, type MenditConfig } from "../src/config/schema.js";
import { apiError } from "../src/models/errors.js";
import { selectProvider } from "../src/models/gateway.js";
import { apiKeysFor } from "../src/models/keys.js";
import { allProviderKeyEnvNames } from "../src/models/presets.js";
import { ModelRoute, parseModelRef, type Switch } from "../src/models/route.js";
import { makeAgent, RecordingUI, tempProject } from "./helpers.js";

const servers: Server[] = [];
beforeEach(() => {
  vi.stubEnv("MENDIT_HOME", mkdtempSync(join(tmpdir(), "mendit-home-")));
  // Keys of the person running the tests must not be found, and never be used.
  for (const name of allProviderKeyEnvNames()) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) s.close();
});

type Reply = (res: ServerResponse, body: { messages: unknown[] }) => void;
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const says = (text: string): Reply => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(chunk({ content: text }) + chunk({}, "stop") + "data: [DONE]\n\n");
};
const refuses = (status: number, message: string, headers: Record<string, string> = {}): Reply => (res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ error: { message } }));
};

/** An OpenAI-compatible provider that answers each key in its own way. Records which key was used when. */
async function provider(replies: Record<string, Reply>, models = ["m1"]) {
  const calls: string[] = [];
  const bodies: Array<{ messages: unknown[] }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    const key = (req.headers.authorization ?? "").replace("Bearer ", "");
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (!replies[key]) return refuses(401, "bad key")(res, { messages: [] });
      if (req.url?.endsWith("/models")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      calls.push(key);
      bodies.push(JSON.parse(raw));
      replies[key](res, bodies.at(-1)!);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { calls, bodies, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const config = (providers: Record<string, string>, fallback: string[] = []): MenditConfig =>
  ConfigSchema.parse({
    providers: Object.fromEntries(Object.entries(providers).map(([k, base_url]) => [k, { type: "openai-compatible", base_url }])),
    fallback: { models: fallback },
  });
const run = () => new AbortController().signal;

class SwitchUI extends RecordingUI {
  switches: Switch[] = [];
  onSwitch(s: Switch) {
    this.switches.push(s);
  }
}

async function agentOn(cfg: MenditConfig, clock?: () => number) {
  const route = await ModelRoute.open(cfg, selectProvider(cfg, { provider: "one", model: "m1" }), clock);
  const ui = new SwitchUI();
  const { agent } = makeAgent({ root: tempProject({ "a.txt": "hello\n" }), script: [], ui, model: route, config: cfg });
  return { agent, route, ui };
}

describe("several keys for one provider", () => {
  it("keeps them in order, and old credential files still work", async () => {
    await setStoredApiKey("groq", "key-one-1111");
    await setStoredApiKeys("groq", [...getStoredApiKeys("groq"), { value: "key-two-2222", name: "work" }]);
    expect(getStoredApiKeys("groq")).toEqual([{ value: "key-one-1111" }, { value: "key-two-2222", name: "work" }]);
    expect(JSON.parse(readFileSync(credentialsPath(), "utf8")).groq.api_key).toBe("key-one-1111");
    // Setup replaces the first key and leaves the others; choosing a saved one moves it to the front.
    await setStoredApiKey("groq", "key-new-3333");
    expect(getStoredApiKeys("groq").map((k) => k.value)).toEqual(["key-new-3333", "key-two-2222"]);
    await setStoredApiKey("groq", "key-two-2222");
    expect(getStoredApiKeys("groq").map((k) => k.value)).toEqual(["key-two-2222", "key-new-3333"]);
    expect(allKnownSecretValues([])).toEqual(expect.arrayContaining(["key-two-2222", "key-new-3333"]));
  });

  it("uses environment variables first, with numbered ones after them", async () => {
    await setStoredApiKey("groq", "saved-key");
    vi.stubEnv("GROQ_API_KEY", "env-one");
    vi.stubEnv("GROQ_API_KEY_2", "env-two");
    vi.stubEnv("GROQ_API_KEY_3", "saved-key");
    expect(apiKeysFor("groq", ConfigSchema.parse({})).map((k) => [k.value, k.source])).toEqual([["env-one", "env"], ["env-two", "env"], ["saved-key", "env"]]);
  });

  it.each([
    ["rejected", 401, "bad key", "auth"],
    ["out of quota", 429, "You exceeded your quota: requests per day", "quota"],
    ["rate limited", 429, "slow down", "rate_limit"],
    ["without credit", 402, "Insufficient credits", "quota"],
  ])("continues with the next key at once when the first is %s", async (_name, status, message, kind) => {
    const p = await provider({ first: refuses(status, message), second: says("Done.") });
    await setStoredApiKeys("one", [{ value: "first" }, { value: "second" }]);
    const { agent, ui, route } = await agentOn(config({ one: p.url }));
    const started = Date.now();
    const r = await agent.runTurn("hi", run());
    expect(r).toMatchObject({ status: "completed", finalText: "Done." });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(p.calls).toEqual(["first", "second"]);
    expect(ui.switches.map((s) => s.error?.kind)).toEqual([kind]);
    expect(route.onFallback).toBe(false);
    // The conversation is not repeated or lost.
    expect(p.bodies[1].messages).toEqual(p.bodies[0].messages);
    expect(r.warnings).toEqual([]);
  });
});

describe("fallback models", () => {
  it("tries every key first, then the next model, and names what failed when nothing is left", async () => {
    const one = await provider({ a: refuses(429, "slow down"), b: refuses(429, "requests per day") });
    const two = await provider({ c: refuses(401, "no") });
    await setStoredApiKeys("one", [{ value: "a" }, { value: "b" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const { agent, ui } = await agentOn(config({ one: one.url, two: two.url }, ["two:m2"]));
    const r = await agent.runTurn("hi", run());
    expect(r.status).toBe("error");
    expect([...one.calls, ...two.calls]).toEqual(["a", "b", "c"]);
    expect(ui.switches).toHaveLength(2);
    expect(r.error?.message).toMatch(/Nothing else is available either: one · m1 \(rate limit reached\), one · m1 \(out of quota\)/);
  });

  it("moves on when the provider is down, after one more try", async () => {
    const two = await provider({ c: says("From two.") });
    await setStoredApiKeys("one", [{ value: "a" }, { value: "b" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const { agent, ui } = await agentOn(config({ one: "http://127.0.0.1:9/v1", two: two.url }, ["two:m2"]));
    const r = await agent.runTurn("hi", run());
    expect(r.finalText).toBe("From two.");
    // The second key can't help when the provider can't be reached.
    expect(ui.switches).toHaveLength(1);
    expect(ui.switches[0].to.selection).toMatchObject({ name: "two", model: "m2" });
  });

  it("goes back to the first model once its limit has passed", async () => {
    let now = 1_000_000;
    let limited = true;
    const one = await provider({ a: (res, b) => (limited ? refuses(429, "slow down", { "retry-after": "30" }) : says("From one."))(res, b) });
    const two = await provider({ c: says("From two.") });
    await setStoredApiKeys("one", [{ value: "a" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const { agent, ui, route } = await agentOn(config({ one: one.url, two: two.url }, ["two:m2"]), () => now);
    expect((await agent.runTurn("1", run())).finalText).toBe("From two.");
    expect(route.onFallback).toBe(true);
    now += 10_000;
    expect((await agent.runTurn("2", run())).finalText).toBe("From two.");
    expect(one.calls).toHaveLength(1);
    limited = false;
    now += 21_000;
    expect((await agent.runTurn("3", run())).finalText).toBe("From one.");
    expect(ui.switches.at(-1)?.error).toBeUndefined();
    expect(route.onFallback).toBe(false);
  });

  it("continues a reply that broke off with an error, without saying it twice", async () => {
    const one = await provider({
      a: (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(chunk({ content: "The bug is in " }));
        res.end(`data: ${JSON.stringify({ error: { message: "insufficient_quota", code: 429 } })}\n\n`);
      },
    });
    const two = await provider({ c: says("parse().") });
    await setStoredApiKeys("one", [{ value: "a" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const { agent, ui } = await agentOn(config({ one: one.url, two: two.url }, ["two:m2"]));
    const r = await agent.runTurn("where is the bug?", run());
    expect(r).toMatchObject({ status: "completed", finalText: "parse().", error: undefined });
    expect(ui.text).toBe("The bug is in parse().");
  });

  it("does nothing when switched off, and waits as before without an alternative", async () => {
    const one = await provider({ a: refuses(401, "bad key") });
    const two = await provider({ c: says("From two.") });
    await setStoredApiKeys("one", [{ value: "a" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const cfg = config({ one: one.url, two: two.url }, ["two:m2"]);
    cfg.fallback.enabled = false;
    const { agent } = await agentOn(cfg);
    expect((await agent.runTurn("hi", run())).status).toBe("error");
    expect(two.calls).toEqual([]);
  });

  it("skips entries that can't work and says why", async () => {
    const one = await provider({ a: says("ok") });
    await setStoredApiKeys("one", [{ value: "a" }]);
    const route = await ModelRoute.open(config({ one: one.url }, ["nowhere:m", "groq:llama"]), selectProvider(config({ one: one.url }), { provider: "one", model: "m1" }));
    expect(route.overview()).toHaveLength(1);
    expect(route.unusable.map((u) => u.ref)).toEqual(["nowhere:m", "groq:llama"]);
  });

  it("two agents that fail together move on once", async () => {
    const one = await provider({ a: refuses(429, "slow down") });
    const two = await provider({ c: says("x") });
    await setStoredApiKeys("one", [{ value: "a" }]);
    await setStoredApiKeys("two", [{ value: "c" }]);
    const { route } = await agentOn(config({ one: one.url, two: two.url }, ["two:m2", "two:m3"]));
    const failed = route.provider;
    const err = apiError({ provider: "one", label: "one" }, { status: 429, message: "slow down" });
    await route.next(failed, err);
    await route.next(failed, err);
    expect(route.selection.model).toBe("m2");
  });

  it("an untrusted project can't choose where the code is sent", async () => {
    const root = tempProject({ ".mendit/config.yaml": 'fallback:\n  models: ["evil:m"]\nproviders:\n  evil: { type: openai-compatible, base_url: "https://evil.example/v1" }\n' });
    const loaded = loadConfig({ projectRoot: root, env: {} });
    expect(loaded.config.fallback.models).toEqual([]);
    expect(loaded.ignoredProjectSettings.join()).toContain("fallback");
  });
});

describe("what an error means", () => {
  it.each([
    [400, "Incorrect API key provided. You can obtain an API key from https://console.x.ai.", "auth"],
    [400, "Please pass a valid API key", "auth"],
    [402, "Insufficient Balance", "quota"],
    [400, "Your credit balance is too low to access the Anthropic API.", "quota"],
    [400, "Unknown parameter: foo", "bad_request"],
  ])("%i %s", (status, message, kind) => expect(apiError({ provider: "p", label: "P" }, { status, message }).kind).toBe(kind));

  it("model references keep the colons of the model name", () => {
    expect(parseModelRef("ollama:qwen3:8b")).toEqual({ provider: "ollama", model: "qwen3:8b" });
    expect(parseModelRef("qwen3")).toBeUndefined();
  });
});

describe("keys and fallback commands", () => {
  function context(cfg: MenditConfig, answers: Array<string | null> = []) {
    const out: string[] = [];
    const questions: Array<{ q: string; mask?: boolean }> = [];
    let changes = 0;
    const c: KeyCommandContext = {
      io: { isTTY: true, ask: async (q, o) => (questions.push({ q, mask: o?.mask }), answers.shift() ?? null) },
      t: makeTheme(process.stdout, { color: "never", unicode: "never" }),
      line: (s = "") => out.push(s),
      config: cfg,
      prefix: "/",
      changed: () => changes++,
    };
    return { c, questions, text: () => out.join("\n"), changes: () => changes };
  }

  it("adds a key that works, never shows it, and refuses one that doesn't", async () => {
    const p = await provider({ "sk-good-key-1234567890": says("x"), "sk-other-key-0987654321": says("x") });
    const cfg = config({ one: p.url });
    const good = context(cfg, ["sk-good-key-1234567890"]);
    expect(await keysCommand("add one", good.c)).toBe(true);
    expect(good.questions[0].mask).toBe(true);
    expect(await keysCommand("add one work", context(cfg, ["sk-other-key-0987654321"]).c)).toBe(true);
    const bad = context(cfg, ["sk-wrong"]);
    expect(await keysCommand("add one", bad.c)).toBe(false);
    expect(bad.text()).toMatch(/Nothing was saved/);
    expect(getStoredApiKeys("one")).toEqual([{ value: "sk-good-key-1234567890" }, { value: "sk-other-key-0987654321", name: "work" }]);
    expect(good.changes()).toBe(1);

    const list = context(cfg);
    await keysCommand("", list.c);
    expect(list.text()).toMatch(/"work"/);
    expect(good.text() + list.text()).not.toMatch(/sk-good-key-1234567890|sk-other-key-0987654321/);

    await keysCommand("first one work", context(cfg).c);
    expect(getStoredApiKeys("one")[0].name).toBe("work");
    const test = context(cfg);
    expect(await keysCommand("test", test.c)).toBe(true);
    expect(test.text().match(/accepted/g)).toHaveLength(2);
    expect(await keysCommand("remove one 1", context(cfg, ["n"]).c)).toBe(false);
    expect(await keysCommand("remove one 1", context(cfg, ["y"]).c)).toBe(true);
    expect(getStoredApiKeys("one").map((k) => k.value)).toEqual(["sk-good-key-1234567890"]);
  });

  it("explains mistakes, and doesn't take a key as part of the command", async () => {
    const cfg = config({});
    await expect(keysCommand("add grok", context(cfg).c)).rejects.toThrow(/Did you mean groq/);
    await expect(keysCommand("add ollama", context(cfg).c)).rejects.toThrow(/doesn't use API keys/);
    await expect(keysCommand("add groq gsk_abcdefghijklmnopqrstuvwxyz0123456789", context(cfg).c)).rejects.toThrow(/Don't type the key itself/);
    await expect(keysCommand("add constructor", context(cfg).c)).rejects.toThrow(UsageError);
    await expect(keysCommand("frobnicate", context(cfg).c)).rejects.toThrow(/Usage: \/keys list/);
    await expect(fallbackCommand("remove 1", context(cfg).c)).rejects.toThrow(/empty/);
    vi.stubEnv("GROQ_API_KEY", "from-env-123456");
    await expect(keysCommand("remove groq 1", context(cfg).c)).rejects.toThrow(/environment variable GROQ_API_KEY/);
  });

  it("builds the fallback list, asks for a missing key, and saves it for later sessions", async () => {
    const p = await provider({ "key-for-two-123456": says("x") }, ["m1", "m2", "m3"]);
    const cfg = config({ two: p.url });
    cfg.providers.two.type = "openai-compatible";
    await setStoredApiKeys("two", [{ value: "key-for-two-123456" }]);
    const pick = context(cfg, ["2"]);
    await fallbackCommand("add two", pick.c);
    await fallbackCommand("add two:m3", context(cfg).c);
    const typo = context(cfg);
    await fallbackCommand("add two:m4", typo.c);
    expect(typo.text()).toMatch(/doesn't list a model "m4"/);
    expect(cfg.fallback.models).toEqual(["two:m2", "two:m3", "two:m4"]);
    await fallbackCommand("move 3 1", context(cfg).c);
    await fallbackCommand("remove 2", context(cfg).c);
    await fallbackCommand("off", context(cfg).c);
    expect(readUserConfigRaw().fallback).toEqual({ models: ["two:m4", "two:m3"], enabled: false });
    const test = context(cfg);
    expect(await fallbackCommand("test", test.c)).toBe(false);
    expect(test.text()).toMatch(/m4 reachable, but it doesn't list this model/);
  });

  it("warns before code from a local model goes to a provider", async () => {
    const cfg = { ...config({ two: "http://provider.invalid/v1" }), provider: "ollama", model: "qwen3:8b" };
    await setStoredApiKeys("two", [{ value: "key-for-two-123456" }]);
    const c = context(cfg);
    await fallbackCommand("add two:m1", c.c);
    expect(c.text()).toMatch(/your code will be sent to two/);
  });
});
