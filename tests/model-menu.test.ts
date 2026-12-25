// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelCatalog } from "../src/cli/model-list.js";
import { pickFrom, type Dialog } from "../src/cli/pick.js";
import { TerminalUI } from "../src/cli/render.js";
import { Repl } from "../src/cli/repl.js";
import { chooseModel, connect } from "../src/cli/setup.js";
import { searchItems, type PickItem, type SessionIO } from "../src/cli/terminal.js";
import { makeTheme } from "../src/cli/theme.js";
import { getStoredApiKeys, setStoredApiKeys } from "../src/config/credentials.js";
import { readUserConfigRaw, updateUserConfig } from "../src/config/load.js";
import { ConfigSchema, type MenditConfig } from "../src/config/schema.js";
import { createRuntime } from "../src/core/runtime.js";
import { allProviderKeyEnvNames } from "../src/models/presets.js";
import { tempProject } from "./helpers.js";

const servers: Server[] = [];
beforeEach(() => {
  vi.stubEnv("MENDIT_HOME", mkdtempSync(join(tmpdir(), "mendit-home-")));
  for (const name of allProviderKeyEnvNames()) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) s.close();
});

const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
/** Lists its models to these keys only, or to everyone. */
const provider = async (models: string[], keys?: string[]) =>
  `${await listen(
    createServer((req, res) => {
      const ok = !keys || keys.includes((req.headers.authorization ?? "").replace("Bearer ", ""));
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(ok ? { data: models.map((id) => ({ id })) } : { error: { message: "bad key" } }));
    }),
  )}/v1`;
const ollama = (models: Array<{ name: string; size: number }>) =>
  listen(createServer((req, res) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.url === "/api/tags" ? { models } : { capabilities: ["tools"], model_info: {} }))));
/** Nothing answers here. */
const NOWHERE = "http://127.0.0.1:9";

/** Never looks at the programs that really run on this computer. */
const config = (providers: Record<string, string>): MenditConfig =>
  ConfigSchema.parse({
    providers: {
      ollama: { type: "ollama", base_url: NOWHERE },
      lmstudio: { type: "openai-compatible", base_url: `${NOWHERE}/v1` },
      ...Object.fromEntries(Object.entries(providers).map(([k, base_url]) => [k, { type: k === "ollama" ? "ollama" : "openai-compatible", base_url }])),
    },
  });

const t = makeTheme(process.stdout, { color: "never", unicode: "never" });

/** Answers questions in order. `pick` answers are texts to search for, unless only lines can be read. */
function dialog(answers: Array<string | null>, o: { lines?: boolean } = {}) {
  const out: string[] = [];
  const asked: string[] = [];
  const lists: PickItem[][] = [];
  const next = (q: string) => {
    asked.push(q.trim());
    if (!answers.length) throw new Error(`Unexpected question: ${q}`);
    return answers.shift()!;
  };
  const io: Dialog["io"] = {
    isTTY: true,
    ask: async (q) => next(q),
    ...(o.lines
      ? {}
      : {
          pick: async (title, items) => {
            await Promise.allSettled([]);
            const answer = next(title);
            if (answer === null) return null;
            // Items may still be loading.
            for (let i = 0; i < 200 && !searchItems(items(), answer).some((x) => !x.always || answer.startsWith("+")); i++) await new Promise((r) => setTimeout(r, 25));
            lists.push(items());
            return searchItems(items(), answer)[0].key;
          },
        }),
  };
  return { d: { io, t, line: (s = "") => void out.push(s) }, asked, lists, text: () => out.join("\n") };
}

describe("picking from a list", () => {
  const items: PickItem[] = [
    { key: "a", label: "alpha", group: "Letters" },
    { key: "b", label: "beta", hint: "second", group: "Letters" },
    { key: "g", label: "gamma", rest: true },
    { key: "+", label: "add one", always: true },
  ];

  it("finds items by all words, also those that aren't listed at first", () => {
    const keys = (typed: string) => searchItems(items, typed).map((i) => i.key).join("");
    expect(keys("")).toBe("ab+");
    expect(keys("letters SEC")).toBe("b");
    expect(keys("gam")).toBe("g");
    // With no match, what adds something new is still offered.
    expect(keys("zzz")).toBe("+");
  });

  it.each([
    [["2"], "b"],
    [[""], "b"],
    [["Gamma"], "g"],
    [["alp"], "a"],
    [["9", "nonsense", "1"], "a"],
    [[null], null],
  ])("works with a plain terminal: %j", async (answers, expected) => {
    const { d, text } = dialog([...answers], { lines: true });
    expect(await pickFrom(d, "Which", () => items, { selected: "b" })).toBe(expected);
    expect(text()).toContain("  Letters\n   1) alpha\n   2) beta     second\n");
    expect(text().match(/number from the list/g)?.length ?? 0).toBe(answers.length - 1);
  });

  it("takes other names where they are allowed", async () => {
    expect(await pickFrom(dialog(["delta"], { lines: true }).d, "Which", () => items, { other: (s) => s })).toBe("delta");
  });
});

describe("the model menu", () => {
  it("lists local models first, then each provider, and what can't be used only as a way to fix it", async () => {
    const cfg = config({
      ollama: await ollama([{ name: "tiny:1b", size: 1e9 }, { name: "nomic-embed-text", size: 3e8 }, { name: "giant:cloud", size: 400 }]),
    });
    // A provider elsewhere can't be reached in a test, so its list is a failure.
    cfg.providers.away = { type: "openai-compatible", base_url: "http://provider.invalid/v1" };
    const catalog = new ModelCatalog(t);
    const current = { provider: "ollama", model: "tiny:1b" };
    expect(catalog.items(cfg, current).map((i) => i.key)).toEqual(["+connect"]);
    await Promise.all(catalog.refresh(cfg, current));
    const items = catalog.items(cfg, current);
    expect(items.map((i) => [i.group, i.key, !!i.rest])).toEqual([
      ["On this computer", "ollama:tiny:1b", false],
      ["On this computer", "ollama:giant:cloud", false],
      ["On this computer", "ollama:nomic-embed-text", true],
      ["away", "+connect:away", false],
      [undefined, "+connect", false],
    ]);
    expect(items[0].hint).toMatch(/in use · Ollama · 1\.0 GB/);
    expect(items[1].hint).toMatch(/runs at ollama\.com, not here/);
  });

  it("offers to start Ollama, and keeps the model in use visible when its provider is down", async () => {
    const cfg = config({ mine: `${NOWHERE}/v1` });
    const catalog = new ModelCatalog(t);
    const current = { provider: "mine", model: "m1" };
    await Promise.all(catalog.refresh(cfg, current));
    const items = catalog.items(cfg, current);
    expect(items.map((i) => i.key)).toEqual(["+connect:ollama", "mine:m1", "+connect:mine", "+connect"]);
    expect(items[0].hint).toMatch(/not running/);
  });

  it("shows a few models of a long list, the rest when searching", async () => {
    const cfg = config({ many: await provider(Array.from({ length: 30 }, (_, i) => `model-${i}`)) });
    const catalog = new ModelCatalog(t);
    const current = { provider: "many", model: "model-3" };
    await Promise.all(catalog.refresh(cfg, current));
    const items = catalog.items(cfg, current).filter((i) => i.key.startsWith("many:"));
    expect(items[0].key).toBe("many:model-3");
    expect(searchItems(items, "").length).toBe(8);
    expect(searchItems(items, "model-11").map((i) => i.label)).toEqual(["model-11"]);
  });

  it("connects a new address from the menu, and goes back to the menu when that is cancelled", async () => {
    const url = await provider(["fresh-model"], ["key-for-new-1"]);
    const cfg = config({ one: await provider(["m1"]) });
    const { d, asked, text } = dialog(["+ add", null, "+ add", "custom url", url, "new one", "openai", "newone", "key-for-new-1", "fresh"]);
    expect(await chooseModel({ ...d, config: cfg }, new ModelCatalog(t), { provider: "one", model: "m1" })).toEqual({ provider: "newone", model: "fresh-model" });
    expect(asked.slice(0, 4)).toEqual(["Choose a model", "Choose a provider", "Choose a model", "Choose a provider"]);
    expect(text()).toMatch(/Use letters, digits/);
    expect(text()).toMatch(/openai is the name of a provider Mendit knows/);
    expect(readUserConfigRaw().providers).toEqual({ newone: { type: "openai-compatible", base_url: url } });
    expect(getStoredApiKeys("newone")).toEqual([{ value: "key-for-new-1" }]);
    expect(text()).not.toContain("key-for-new-1");
  });

  it("doesn't send a saved key to another address under the same name", async () => {
    await updateUserConfig({ providers: { work: { type: "openai-compatible", base_url: "https://old.example/v1" } } });
    await setStoredApiKeys("work", [{ value: "old-key-123456" }]);
    const url = await provider(["m"]);
    const { d, text } = dialog(["custom url", url, "work", "other", "", "m"]);
    expect(await connect({ ...d, config: config({}) })).toEqual({ provider: "other", model: "m" });
    expect(text()).toMatch(/work is already used for another address/);
    expect(getStoredApiKeys("work")).toEqual([{ value: "old-key-123456" }]);
  });

  it("asks for a key when a server turns out to need one", async () => {
    const cfg = config({ mine: await provider(["m1"], ["the-right-key-1"]) });
    const catalog = new ModelCatalog(t);
    const current = { provider: "mine", model: "m1" };
    const { d, lists } = dialog(["rejected", "the-right-key-1", "m1"]);
    expect(await chooseModel({ ...d, config: cfg }, catalog, current)).toEqual(current);
    expect(lists[0].find((i) => i.label === "API key rejected")).toMatchObject({ key: "+connect:mine", hint: "Enter changes the key" });
    expect(getStoredApiKeys("mine")).toEqual([{ value: "the-right-key-1" }]);
  });

  it("puts a changed key first and keeps the old one as a backup", async () => {
    const cfg = config({ one: await provider(["m1"], ["old-key-123456", "new-key-123456"]) });
    await setStoredApiKeys("one", [{ value: "old-key-123456" }]);
    const { d, text } = dialog(["another key", "wrong-key-1234", "has a space", "new-key-123456", "m1"]);
    expect(await connect({ ...d, config: cfg }, "one")).toEqual({ provider: "one", model: "m1" });
    expect(text()).toMatch(/Nothing was saved/);
    expect(text()).toMatch(/contains a space/);
    expect(text()).toMatch(/used first; the others stay as a backup/);
    expect(getStoredApiKeys("one").map((k) => k.value)).toEqual(["new-key-123456", "old-key-123456"]);
    expect(text()).not.toMatch(/new-key-123456|old-key-123456|wrong-key-1234/);
  });
});

describe("changing the model in a session", () => {
  const start = async (answers: Array<string | null>) => {
    const cfg = config({ one: await provider(["m1", "m2"]), two: await provider(["other"]) });
    await updateUserConfig({ provider: "one", model: "m1", providers: cfg.providers });
    const { d, asked, text } = dialog(answers);
    const io = { ...d.io, readPrompt: async () => ({ kind: "eof" as const }), watchInterrupt: () => () => undefined } as SessionIO;
    const out = { write: (s: string) => d.line(s), width: () => 100, busy: () => undefined };
    const ui = new TerminalUI(t, io, out);
    const rt = await createRuntime({ cwd: tempProject({ "a.txt": "x\n" }), interactive: true, ui, noMcp: true });
    return { rt, asked, text, repl: new Repl(rt, ui, io, t) };
  };

  it("goes on with the chosen model in the same conversation, and from then on", async () => {
    const { rt, repl, text, asked } = await start(["other"]);
    const { session, agent } = rt;
    // Pressing the key twice doesn't open two menus.
    await Promise.all([repl.changeModel(), repl.changeModel()]);
    expect(asked).toEqual(["Choose a model"]);
    expect(rt.selection).toMatchObject({ name: "two", model: "other" });
    expect([rt.session, rt.agent]).toEqual([session, agent]);
    expect(readUserConfigRaw()).toMatchObject({ provider: "two", model: "other" });
    expect(repl.chosen).toEqual({ provider: "two", model: "other" });
    expect(text()).toMatch(/Now using other · two\n?$/m);
    await rt.dispose();
  });

  it("changes nothing when it is cancelled, and can use an address that was just added", async () => {
    const url = await provider(["brand-new"]);
    const { rt, repl } = await start([null, "custom url", url, "added", "", "brand"]);
    await repl.changeModel();
    expect(rt.selection).toMatchObject({ name: "one", model: "m1" });
    await repl.changeModel("connect");
    expect(rt.selection).toMatchObject({ name: "added", model: "brand-new", baseUrl: url });
    await rt.dispose();
  });

  it("knows which commands only open the menu", async () => {
    const { rt, repl } = await start([]);
    expect(["/model", "/connect", "/setup", "/model x", "/help", "hello", "/"].map((s) => repl.opensMenu(s))).toEqual([true, true, true, false, false, false, false]);
    await rt.dispose();
  });
});
