// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { getStoredApiKeys, listStoredProviders, setStoredApiKey, setStoredApiKeys } from "../config/credentials.js";
import { readUserConfigRaw, updateUserConfig } from "../config/load.js";
import { legacyConfigPath, userConfigPath } from "../config/paths.js";
import { ConfigSchema, defaultConfig, type MenditConfig } from "../config/schema.js";
import { detectHardware, recommendLocalModels } from "../doctor/doctor.js";
import { checkKey } from "../models/check-key.js";
import { createProvider } from "../models/gateway.js";
import { apiKeysFor } from "../models/keys.js";
import { PRESETS } from "../models/presets.js";
import { providerLabel } from "../models/route.js";
import { ProviderError, type ModelInfo } from "../models/types.js";
import { describeKey, enterKey, selectionFor, UsageError } from "./keys.js";
import { ModelCatalog, pickModel, type ModelChoice } from "./model-list.js";
import { pickFrom, type Dialog } from "./pick.js";
import type { PickItem } from "./terminal.js";

const LOCAL = ["ollama", "lmstudio"];
const CLOUD = ["anthropic", "openai", "gemini", "openrouter", "groq", "deepseek", "mistral", "xai", "qwen", "together"];

export const noTools = (model: string) => `${model} has no native tool calling; Mendit will use a text fallback, which is less reliable. Prefer a model with tools, such as qwen3.`;

type Setup = Dialog & { config: MenditConfig };

/** The models of a local program, or undefined when it isn't running. */
async function running(provider: string, config: MenditConfig): Promise<ModelInfo[] | undefined> {
  try {
    return await createProvider(selectionFor(provider, undefined, config), config).listModels(AbortSignal.timeout(1500));
  } catch {
    return undefined;
  }
}

/** One-time import of API keys from the pre-1.0 config (~/.config/mendit/config.yaml). */
async function offerLegacyImport({ io, t, line }: Dialog): Promise<void> {
  const path = legacyConfigPath();
  if (!existsSync(path) || existsSync(userConfigPath()) || listStoredProviders().length) return;
  let legacy: { providers?: Record<string, { apiKey?: string }> };
  try {
    legacy = parseYaml(readFileSync(path, "utf8")) ?? {};
  } catch {
    return;
  }
  const keys = Object.entries(legacy.providers ?? {}).filter(([id, v]) => PRESETS[id] && typeof v?.apiKey === "string" && v.apiKey.length > 8);
  if (!keys.length) return;
  line(t.cyan(`${t.sym.info} Found API keys from an earlier Mendit version (${keys.map(([id]) => id).join(", ")}).`));
  const a = await io.ask(`  Import them into ~/.mendit/credentials.json? ${t.dim("[Y/n]")} `);
  if (a === null || /^n/i.test(a.trim())) return;
  for (const [id, v] of keys) await setStoredApiKey(id, v.apiKey);
  line(t.green(`  ${t.sym.ok} Imported ${keys.length} key(s).`));
}

/** First-time setup and `mendit setup`: connect to a model and make it the default. */
export async function runSetup(d: Dialog, opts: { reason?: string } = {}): Promise<ModelChoice | undefined> {
  const { t, line } = d;
  line(t.accentBold("Connect Mendit to a model"));
  if (opts.reason) line(t.dim(opts.reason));
  await offerLegacyImport(d);
  const saved = ConfigSchema.safeParse(readUserConfigRaw());
  const config = saved.success ? saved.data : defaultConfig();
  const choice = await connect({ ...d, config });
  if (!choice) return undefined;
  await updateUserConfig({ ...choice });
  // The most common trouble with local models, so it is said right away.
  if (choice.provider === "ollama") {
    const info = await createProvider(selectionFor("ollama", undefined, config, choice.model), config).modelInfo().catch((err: Error) => line(t.yellow(`  ${t.sym.warn} ${err.message}`)));
    if (info?.supportsTools === false) line(t.yellow(`  ${t.sym.warn} ${noTools(choice.model)}`));
  }
  line(t.green(`${t.sym.ok} Ready: ${providerLabel(choice.provider)} · ${choice.model}`));
  return choice;
}

/** Choose from every model that can be used now. Connecting something new is part of the same menu. */
export async function chooseModel(s: Setup, catalog: ModelCatalog, current: ModelChoice): Promise<ModelChoice | undefined> {
  for (;;) {
    const key = await pickFrom(s, "Choose a model", () => catalog.items(s.config, current), { selected: `${current.provider}:${current.model}`, loading: catalog.refresh(s.config, current) });
    if (key === null) return undefined;
    if (!key.startsWith("+")) return { provider: key.slice(0, key.indexOf(":")), model: key.slice(key.indexOf(":") + 1) };
    const choice = await connect(s, key.split(":")[1]);
    if (choice) return choice;
  }
}

/** Connect to a provider: a key, a program on this computer, or an address. Returns the model to use. */
export async function connect(s: Setup, provider?: string): Promise<ModelChoice | undefined> {
  const id = provider ?? (await pickProvider(s));
  if (!id) return undefined;
  if (id === "+custom") return connectCustom(s);
  if (id === "ollama") return connectOllama(s);
  const keyless = !PRESETS[id]?.keyRequired && !apiKeysFor(id, s.config).length;
  let models = keyless ? await modelsWithoutKey(s, id) : "refused";
  if (models === "refused") models = await modelsWithKey(s, id);
  const model = models && (await pickModel(s, id, models));
  return model ? { provider: id, model } : undefined;
}

async function pickProvider(s: Setup): Promise<string | null> {
  const [ollama, lmstudio] = await Promise.all(LOCAL.map((p) => running(p, s.config)));
  const status = (id: string): string => {
    if (id === "ollama") return ollama ? `running · ${ollama.length} model${ollama.length === 1 ? "" : "s"}` : "not running";
    if (id === "lmstudio") return lmstudio ? "running" : "not running";
    const [key] = apiKeysFor(id, s.config);
    return !key ? "" : key.source === "env" ? `key found in ${key.name}` : `key saved: ${describeKey(key)}`;
  };
  const item = (group: string) => (id: string): PickItem => ({ key: id, label: PRESETS[id].label, hint: status(id), group });
  const items = [...LOCAL.map(item("On this computer")), ...CLOUD.map(item("With an API key")), { key: "+custom", label: "Other OpenAI-compatible address (custom URL)", group: "Something else" }];
  const selected = CLOUD.find((id) => apiKeysFor(id, s.config).length) ?? (ollama?.length ? "ollama" : "anthropic");
  return pickFrom(s, "Choose a provider", () => items, { selected });
}

/** "refused" when it turns out that a key is needed. */
async function modelsWithoutKey({ t, line, config }: Setup, id: string): Promise<ModelInfo[] | "refused" | undefined> {
  try {
    const selection = selectionFor(id, undefined, config);
    return await checkKey(selection, createProvider(selection, config));
  } catch (err) {
    if (err instanceof ProviderError && err.kind === "auth") return "refused";
    line(t.red(`  ${t.sym.fail} ${(err as Error).message}`));
    return undefined;
  }
}

/** The models a provider offers, with the key that is there or with a new one. */
async function modelsWithKey(s: Setup, id: string): Promise<ModelInfo[] | undefined> {
  const { t, line, config } = s;
  const [key] = apiKeysFor(id, config);
  if (key) {
    const items = [
      { key: "keep", label: `Use the key that is there: ${describeKey(key)}` },
      { key: "new", label: "Enter another key", hint: key.source === "env" ? `used after ${key.name}` : "used first; the old one stays as a backup" },
    ];
    const answer = await pickFrom(s, `${providerLabel(id)} API key`, () => items);
    if (answer === null) return undefined;
    if (answer === "keep") {
      line(t.dim("  Checking the key and loading models…"));
      try {
        const selection = selectionFor(id, key.value, config);
        const models = await checkKey(selection, createProvider(selection, config));
        line(t.green(`  ${t.sym.ok} Connected (${models.length} models available).`));
        return models;
      } catch (err) {
        line(t.red(`  ${t.sym.fail} ${(err as Error).message}`));
        if (!(err instanceof ProviderError && err.kind === "auth")) return undefined;
        if (key.source === "env") {
          line(t.dim(`  The key comes from ${key.name}; fix or unset that variable and try again.`));
          return undefined;
        }
      }
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const entered = await enterKey(id, s, { first: true });
      if (entered !== "refused") return entered;
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      line(t.yellow(`  ${err.message}`));
    }
  }
  return undefined;
}

async function connectOllama(s: Setup): Promise<ModelChoice | undefined> {
  const { io, t, line, config } = s;
  const hw = await detectHardware();
  const rec = recommendLocalModels(hw);
  let models = await running("ollama", config);
  if (!models) {
    line(t.yellow(`  Ollama is not running. It is free: install it from https://ollama.com, then start it.`));
    const a = await io.ask(`  Try to start it now with \`ollama serve\`? ${t.dim("[Y/n]")} `);
    if (a === null || /^n/i.test(a.trim())) return undefined;
    const child = spawn("ollama", ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
    let failed = false;
    child.on("error", () => (failed = true));
    child.unref();
    for (let i = 0; i < 20 && !models && !failed; i++) {
      await new Promise((r) => setTimeout(r, 500));
      models = await running("ollama", config);
    }
    if (!models) {
      line(t.red(`  ${t.sym.fail} Could not start Ollama. ${failed ? "Is it installed?" : "Start the Ollama app and try again."}`));
      return undefined;
    }
    line(t.green(`  ${t.sym.ok} Ollama is running.`));
  }
  line(t.dim(`  ${hw.gpu ? `${hw.gpu.name}, ${(hw.gpu.vramMiB / 1024).toFixed(0)} GB` : "No GPU detected"}. ${rec.note}`));
  let model: string | undefined;
  if (models.length) model = await pickModel(s, "ollama", models, hw);
  else {
    const [name] = rec.fit;
    const a = await io.ask(`  No models installed. Download ${name} now (several GB)? ${t.dim("[y/N]")} `);
    if (a && /^y/i.test(a.trim())) model = name;
    else line(t.dim(`  Run \`ollama pull ${name}\` yourself, then come back.`));
  }
  if (!model) return undefined;
  if (!models.some((m) => m.id === model || m.id === `${model}:latest`)) {
    if (models.length) {
      const a = await io.ask(`  ${model} isn't installed. Download it now (several GB)? ${t.dim("[y/N]")} `);
      if (!a || !/^y/i.test(a.trim())) return undefined;
    }
    if (!(await pull(s, model))) return undefined;
  }
  return { provider: "ollama", model };
}

async function pull({ io, t, line }: Dialog, model: string): Promise<boolean> {
  if (!/^[\w][\w./:-]*$/.test(model)) {
    line(t.red(`  ${t.sym.fail} "${model}" isn't the name of a model.`));
    return false;
  }
  const run = () =>
    new Promise<number | null>((resolve) => {
      const child = spawn("ollama", ["pull", model], { stdio: "inherit" });
      child.on("error", () => resolve(1));
      child.on("close", resolve);
    });
  const code = await (io.suspend ? io.suspend(run) : run());
  if (code !== 0) line(t.red(`  ${t.sym.fail} ${model} could not be downloaded.`));
  return code === 0;
}

async function connectCustom(s: Setup): Promise<ModelChoice | undefined> {
  const { io, t, line, config } = s;
  const url = (await io.ask("  Base URL (OpenAI-compatible, e.g. https://host/v1): "))?.trim();
  if (!url) return undefined;
  if (!/^https?:$/.test(URL.parse(url)?.protocol ?? "")) {
    line(t.red(`  ${t.sym.fail} That isn't a web address. It starts with https:// or http://.`));
    return undefined;
  }
  const known = readUserConfigRaw().providers as Record<string, { base_url?: string }> | undefined;
  let name: string | undefined;
  while (!name) {
    const typed = await io.ask(`  Name for this provider ${t.dim("[custom]")}: `);
    if (typed === null) return undefined;
    const wanted = typed.trim() || "custom";
    if (!/^[\w.-]+$/.test(wanted)) line(t.yellow("  Use letters, digits, dots, and dashes only."));
    else if (PRESETS[wanted]) line(t.yellow(`  ${wanted} is the name of a provider Mendit knows already. Choose another one.`));
    // Its saved keys must not be sent to a different address.
    else if (known?.[wanted] ? known[wanted].base_url !== url : listStoredProviders().includes(wanted)) line(t.yellow(`  ${wanted} is already used for another address. Choose another name.`));
    else name = wanted;
  }
  const key = (await io.ask(`  API key ${t.dim("(Enter if none)")}: `, { mask: true }))?.trim();
  if (key === undefined) return undefined;
  const providers = { [name]: { type: "openai-compatible" as const, base_url: url } };
  let models: ModelInfo[] = [];
  try {
    const selection = { name, kind: "openai-compatible" as const, model: "(none)", baseUrl: url, apiKey: key || undefined, keySource: key ? ("credentials" as const) : ("none" as const), keyEnvNames: [] };
    models = await checkKey(selection, createProvider(selection, config));
    line(t.green(`  ${t.sym.ok} Connected (${models.length} models).`));
  } catch (err) {
    line(t.yellow(`  ${t.sym.warn} Could not list models (${(err as Error).message}); continuing.`));
  }
  const model = await pickModel(s, name, models);
  if (!model) return undefined;
  if (key) await setStoredApiKeys(name, [{ value: key }, ...getStoredApiKeys(name).filter((k) => k.value !== key)]);
  await updateUserConfig({ providers });
  return { provider: name, model };
}
