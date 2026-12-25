// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { getStoredApiKeys, listStoredProviders, setStoredApiKeys, type StoredKey } from "../config/credentials.js";
import { updateUserConfig } from "../config/load.js";
import type { MenditConfig } from "../config/schema.js";
import { checkKey } from "../models/check-key.js";
import { createProvider, selectProvider, SetupRequiredError, type ProviderSelection } from "../models/gateway.js";
import { apiKeysFor, keyEnvNames, type ApiKey } from "../models/keys.js";
import { PRESETS } from "../models/presets.js";
import { failurePhrase, parseModelRef, providerLabel, type ModelRoute } from "../models/route.js";
import { ProviderError, type ModelInfo } from "../models/types.js";
import { detectSecrets, maskSecret } from "../policy/secrets.js";
import { closestMatches, formatDuration, plural } from "../util/text.js";
import type { Dialog } from "./pick.js";

/** What the key and fallback commands need, inside a session and from the shell. */
export interface KeyCommandContext extends Dialog {
  config: MenditConfig;
  /** The running session's route, to show what is in use and what is resting. */
  route?: ModelRoute;
  /** How commands are typed here: "/" in a session, "mendit " in a shell. */
  prefix: "/" | "mendit ";
  /** Called after a change, so a running session uses it at once. */
  changed(): void;
}

export class UsageError extends Error {}

const KEYS_ACTIONS = ["list", "add <provider> [name]", "remove <provider> <number|name>", "first <provider> <number|name>", "test [provider]"];
const FALLBACK_ACTIONS = ["list", "add <provider:model>", "remove <number>", "move <from> <to>", "test", "on", "off"];
const usage = (c: KeyCommandContext, command: string, actions: string[]) => new UsageError(`Usage: ${actions.map((a) => `${c.prefix}${command} ${a}`).join(" · ")}`);

/** Whether the words after `mendit keys` or `mendit fallback` are a command, and not the start of a task. */
export const isKeyAction = (word: string | undefined) => word === undefined || word === "rm" || [...KEYS_ACTIONS, ...FALLBACK_ACTIONS].some((a) => a.split(" ")[0] === word);

const words = (args: string) => args.split(/\s+/).filter(Boolean);
export const isLocal = (name: string, config: MenditConfig) => !!PRESETS[name]?.local || /^https?:\/\/(localhost|127\.|\[::1\])/.test(config.providers[name]?.base_url ?? "");

function knownProvider(name: string | undefined, config: MenditConfig): string {
  const known = [...new Set([...Object.keys(PRESETS).filter((p) => p !== "mock"), ...Object.keys(config.providers)])];
  if (name && (known.includes(name) || name === "mock")) return name;
  if (!name) throw new UsageError(`Which provider? One of: ${known.join(", ")}.`);
  const guess = closestMatches(name, known, 1)[0];
  throw new UsageError(`Unknown provider "${name}".${guess ? ` Did you mean ${guess}?` : ` Use one of: ${known.join(", ")}.`}`);
}

/** The provider with one particular key. The model only matters for local runtimes. */
export function selectionFor(provider: string, key: string | undefined, config: MenditConfig, model = "(none)"): ProviderSelection {
  const preset = PRESETS[provider];
  const own = config.providers[provider];
  return {
    name: provider,
    kind: own?.type ?? preset?.kind ?? "openai-compatible",
    model,
    baseUrl: own?.base_url ?? preset?.baseUrl,
    apiKey: key,
    keySource: key ? "credentials" : "none",
    keyEnvNames: keyEnvNames(provider, config),
    preset,
    headers: { ...preset?.headers, ...own?.headers },
  };
}

export const describeKey = (k: ApiKey | StoredKey) => `${maskSecret(k.value)}${k.name ? ` ${"source" in k && k.source === "env" ? `from ${k.name}` : `"${k.name}"`}` : ""}`;

// --- keys ------------------------------------------------------------------

/** Runs a `keys` command. False when something it checked isn't working. */
export async function keysCommand(args: string, c: KeyCommandContext): Promise<boolean> {
  const [action = "list", provider, ...rest] = words(args);
  switch (action) {
    case "list":
      return listKeys(c);
    case "add":
      return addKey(knownProvider(provider, c.config), rest.join(" "), c);
    case "remove":
    case "rm":
      return removeKey(knownProvider(provider, c.config), rest.join(" "), c);
    case "first":
      return firstKey(knownProvider(provider, c.config), rest.join(" "), c);
    case "test":
      return testKeys(provider ? knownProvider(provider, c.config) : undefined, c);
    default:
      throw usage(c, "keys", KEYS_ACTIONS);
  }
}

export function providersWithKeys(config: MenditConfig): string[] {
  const names = [...Object.keys(PRESETS), ...Object.keys(config.providers), ...listStoredProviders()];
  return [...new Set(names)].filter((p) => apiKeysFor(p, config).length);
}

function listKeys({ t, line, config, route, prefix }: KeyCommandContext): boolean {
  const providers = providersWithKeys(config);
  if (!providers.length) {
    line(t.dim(`No API keys yet. Add one with: ${prefix}keys add <provider>, for example ${prefix}keys add groq`));
    return true;
  }
  const stops = route?.overview() ?? [];
  for (const p of providers) {
    line(t.bold(providerLabel(p)) + (providerLabel(p) === p ? "" : t.dim(` ${p}`)));
    apiKeysFor(p, config).forEach((k, i) => {
      const mine = stops.filter((s) => s.selection.name === p && s.key?.value === k.value);
      const resting = mine.find((s) => s.resting)?.resting;
      const state = mine.some((s) => s.current) ? t.accent(`${t.sym.doing} in use`) : resting ? t.yellow(`${failurePhrase(resting.kind)}${Number.isFinite(resting.ms) ? `, back in ${formatDuration(resting.ms)}` : ""}`) : "";
      line(`  ${t.bold(String(i + 1))} ${describeKey(k)} ${state}`.trimEnd());
    });
  }
  line(t.dim("Keys of a provider are used in this order. When one is refused or used up, the next one takes over."));
  return true;
}

async function addKey(provider: string, name: string, c: KeyCommandContext): Promise<boolean> {
  if (name && (!/^[\w.-]{1,24}$/.test(name) || detectSecrets(name).length)) {
    throw new UsageError(`Give the key a short name, or none. Don't type the key itself into the command: Mendit asks for it, and doesn't show it.`);
  }
  if (PRESETS[provider] && !PRESETS[provider].keyRequired && !c.config.providers[provider]) throw new UsageError(`${providerLabel(provider)} doesn't use API keys.`);
  const entered = await enterKey(provider, c, { name });
  if (typeof entered !== "object") return false;
  c.changed();
  return true;
}

/**
 * Ask for a key, check it, and save it: after the ones that are there, or before them.
 * Returns the models it gives access to, "refused" when the provider doesn't accept it, or undefined when nothing was entered.
 */
export async function enterKey(provider: string, c: Dialog & { config: MenditConfig }, o: { name?: string; first?: boolean } = {}): Promise<ModelInfo[] | "refused" | undefined> {
  const { t, line, io, config } = c;
  const preset = PRESETS[provider];
  if (preset?.keyUrl) line(t.dim(`  Get a key at ${preset.keyUrl}`));
  const value = (await io.ask(`  Paste the ${providerLabel(provider)} API key: `, { mask: true }))?.trim();
  if (!value) {
    line(t.dim("  Nothing was saved."));
    return undefined;
  }
  if (/\s/.test(value)) throw new UsageError("That doesn't look like an API key: it contains a space or a line break. Nothing was saved.");
  const known = apiKeysFor(provider, config).find((k) => k.value === value);
  if (known && !o.first) {
    line(t.yellow(`  ${t.sym.warn} This key is already there: ${describeKey(known)}.`));
    return [];
  }
  line(t.dim("  Checking the key…"));
  let models: ModelInfo[] = [];
  try {
    const selection = selectionFor(provider, value, config);
    models = await checkKey(selection, createProvider(selection, config));
    line(t.green(`  ${t.sym.ok} ${providerLabel(provider)} accepts it.`));
  } catch (err) {
    line(t.red(`  ${t.sym.fail} ${(err as Error).message}`));
    if (err instanceof ProviderError && err.kind === "auth") {
      line(t.dim("  Nothing was saved."));
      return "refused";
    }
    const a = await io.ask(`  The key could not be checked. Save it anyway? ${t.dim("[y/N]")} `);
    if (!a || !/^y/i.test(a.trim())) return undefined;
  }
  const saved = getStoredApiKeys(provider);
  const key: StoredKey = saved.find((k) => k.value === value) ?? { value, ...(o.name ? { name: o.name } : {}) };
  const others = saved.filter((k) => k !== key);
  await setStoredApiKeys(provider, o.first ? [key, ...others] : [...others, key]);
  const all = apiKeysFor(provider, config);
  const place = all.findIndex((k) => k.value === value);
  const order = place > 0 ? ` It is number ${place + 1} and takes over when the ones before it fail.` : all.length > 1 ? " It is used first; the others stay as a backup." : "";
  line(t.green(`${t.sym.ok} Saved ${maskSecret(value)} for ${providerLabel(provider)}.`) + t.dim(order));
  return models;
}

/** The saved key the user means, by its number in the list or its name. */
function pickKey(provider: string, which: string, config: MenditConfig): StoredKey {
  const all = apiKeysFor(provider, config);
  if (!all.length) throw new UsageError(`There is no key for ${providerLabel(provider)}.`);
  const key = /^\d+$/.test(which) ? all[Number(which) - 1] : which ? all.find((k) => k.name === which) : all.length === 1 ? all[0] : undefined;
  if (!key) throw new UsageError(`${which ? `There is no key "${which}"` : "Which key"} for ${providerLabel(provider)}? ${all.map((k, i) => `${i + 1}: ${describeKey(k)}`).join(" · ")}`);
  if (key.source === "env") throw new UsageError(`This key comes from the environment variable ${key.name}. Change it there.`);
  return key;
}

async function removeKey(provider: string, which: string, c: KeyCommandContext): Promise<boolean> {
  const { t, line, io, config } = c;
  const key = pickKey(provider, which, config);
  const a = await io.ask(`  Remove ${describeKey(key)} for ${providerLabel(provider)} from Mendit? ${t.dim("[y/N]")} `);
  if (!a || !/^y/i.test(a.trim())) return false;
  await setStoredApiKeys(provider, getStoredApiKeys(provider).filter((k) => k.value !== key.value));
  c.changed();
  line(t.green(`${t.sym.ok} Removed.`) + t.dim(" It still works at the provider; delete it there too if it leaked."));
  return true;
}

async function firstKey(provider: string, which: string, c: KeyCommandContext): Promise<boolean> {
  const key = pickKey(provider, which, c.config);
  const saved = getStoredApiKeys(provider);
  await setStoredApiKeys(provider, [saved.find((k) => k.value === key.value)!, ...saved.filter((k) => k.value !== key.value)]);
  c.changed();
  c.line(c.t.green(`${c.t.sym.ok} ${describeKey(key)} is now used first.`));
  const env = apiKeysFor(provider, c.config).find((k) => k.source === "env");
  if (env) c.line(c.t.dim(`  Except that ${env.name} is set, and environment variables come before saved keys.`));
  return true;
}

async function testKeys(only: string | undefined, c: KeyCommandContext): Promise<boolean> {
  const { t, line, config } = c;
  const providers = only ? [only] : providersWithKeys(config);
  const all = providers.flatMap((p) => apiKeysFor(p, config).map((k) => ({ p, k })));
  if (!all.length) {
    line(t.dim("No API keys to test."));
    return true;
  }
  const results = await Promise.all(
    all.map(async ({ p, k }) => {
      try {
        const s = selectionFor(p, k.value, config);
        const models = await checkKey(s, createProvider(s, config));
        return { ok: true, text: `accepted · ${plural(models.length, "model")}` };
      } catch (err) {
        return { ok: false, text: (err as Error).message };
      }
    }),
  );
  results.forEach((r, i) => line(`${r.ok ? t.green(t.sym.ok) : t.red(t.sym.fail)} ${t.bold(providerLabel(all[i].p))} ${describeKey(all[i].k)} ${t.dim(r.text)}`));
  return results.every((r) => r.ok);
}

// --- fallback --------------------------------------------------------------

/** Runs a `fallback` command. False when something it checked isn't working. */
export async function fallbackCommand(args: string, c: KeyCommandContext): Promise<boolean> {
  const [action = "list", ...rest] = words(args);
  const { models } = c.config.fallback;
  const position = (s: string | undefined) => {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > models.length) throw new UsageError(models.length ? `Give a number from 1 to ${models.length}; ${c.prefix}fallback shows the list.` : "The fallback list is empty.");
    return n - 1;
  };
  switch (action) {
    case "list":
      return listFallback(c);
    case "add":
      return addFallback(rest[0], c);
    case "remove":
    case "rm": {
      const i = position(rest[0]);
      await saveModels(models.filter((_, n) => n !== i), c);
      return listFallback(c);
    }
    case "move": {
      const next = [...models];
      const [from, to] = [position(rest[0]), position(rest[1])];
      next.splice(to, 0, ...next.splice(from, 1));
      await saveModels(next, c);
      return listFallback(c);
    }
    case "on":
    case "off":
      await updateUserConfig({ fallback: { enabled: action === "on" } });
      c.config.fallback.enabled = action === "on";
      c.changed();
      return listFallback(c);
    case "test":
      return testFallback(c);
    default:
      throw usage(c, "fallback", FALLBACK_ACTIONS);
  }
}

async function saveModels(models: string[], c: KeyCommandContext): Promise<void> {
  await updateUserConfig({ fallback: { models } });
  c.config.fallback.models = models;
  c.changed();
}

/** The chosen model, when there is one. */
function primary(config: MenditConfig): ProviderSelection | undefined {
  try {
    return selectProvider(config);
  } catch (err) {
    if (err instanceof SetupRequiredError) return undefined;
    throw err;
  }
}

function listFallback({ t, line, config, route, prefix }: KeyCommandContext): boolean {
  const { enabled, models } = config.fallback;
  const first = route ? route.overview().find((s) => s.rank === 0)?.selection : primary(config);
  const stops = route?.overview() ?? [];
  const row = (rank: number, name: string, provider: string) => {
    const mine = stops.filter((s) => s.rank === rank);
    const keys = apiKeysFor(provider, config).length;
    const resting = mine.length && mine.every((s) => s.resting) ? mine[0].resting! : undefined;
    const missing = !keys && PRESETS[provider]?.keyRequired;
    const state = mine.some((s) => s.current)
      ? t.accent(`${t.sym.doing} in use`)
      : missing
        ? t.red(`${t.sym.fail} no key: ${prefix}keys add ${provider}`)
        : resting
          ? t.yellow(`${failurePhrase(resting.kind)}${Number.isFinite(resting.ms) ? `, back in ${formatDuration(resting.ms)}` : ""}`)
          : "";
    const about = isLocal(provider, config) ? "on this computer" : keys ? plural(keys, "key") : "";
    line(`  ${t.bold(rank ? String(rank) : t.sym.bullet)} ${name} ${t.dim(about)} ${state}`.trimEnd());
  };
  line(t.bold("Your model"));
  if (first) row(0, `${providerLabel(first.name)} · ${first.model}`, first.name);
  else line(t.dim(`  not set up yet: ${prefix}setup`));
  line(t.bold("When it fails") + (enabled ? "" : t.yellow(` (switched off: ${prefix}fallback on)`)));
  if (!models.length) line(t.dim(`  nothing yet. Add one with: ${prefix}fallback add <provider:model>, for example ${prefix}fallback add ollama:qwen3:8b`));
  models.forEach((ref, i) => {
    const parsed = parseModelRef(ref);
    if (parsed) row(i + 1, `${providerLabel(parsed.provider)} · ${parsed.model}`, parsed.provider);
  });
  line(t.dim("All keys of a provider are tried first, then the next model. Each new request goes back to the first one that works."));
  return true;
}

async function addFallback(ref: string | undefined, c: KeyCommandContext): Promise<boolean> {
  const { t, line, io, config } = c;
  const parsed = ref ? parseModelRef(ref) : undefined;
  const provider = knownProvider(parsed?.provider ?? ref, config);
  let model = parsed?.model;
  if (PRESETS[provider]?.keyRequired && !apiKeysFor(provider, config).length) {
    line(t.dim(`  ${providerLabel(provider)} needs a key first.`));
    if (!(await addKey(provider, "", c))) return false;
  }
  const [key] = apiKeysFor(provider, config);
  try {
    const s = selectionFor(provider, key?.value, config);
    const names = (await checkKey(s, createProvider(s, config))).map((m) => m.id);
    if (!model) {
      const suggested = PRESETS[provider]?.defaultModel;
      const shown = [...names].sort((a, b) => Number(b === suggested) - Number(a === suggested)).slice(0, 20);
      shown.forEach((n, i) => line(`  ${t.bold(String(i + 1).padStart(2))}) ${n}`));
      if (names.length > shown.length) line(t.dim(`  … and ${names.length - shown.length} more; type the name of any of them`));
      const answer = (await io.ask(`  Which model (number or name)? ${t.dim("[1]")} `))?.trim();
      if (answer === undefined) return false;
      model = /^\d+$/.test(answer || "1") ? shown[Number(answer || "1") - 1] : answer;
      if (!model) throw new UsageError("There is no model with that number.");
    }
    if (names.length && !names.includes(model) && !names.includes(`${model}:latest`)) {
      const close = closestMatches(model, names, 3);
      line(t.yellow(`  ${t.sym.warn} ${providerLabel(provider)} doesn't list a model "${model}".${close.length ? ` Close: ${close.join(", ")}.` : ""} Added anyway; check the name.`));
    }
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    if (!model) throw err;
    line(t.yellow(`  ${t.sym.warn} Could not check it now: ${err.message}`));
  }
  const entry = `${provider}:${model}`;
  const first = primary(config);
  if (config.fallback.models.includes(entry) || (first && first.name === provider && first.model === model)) {
    line(t.yellow(`  ${t.sym.warn} ${entry} is already there.`));
    return true;
  }
  if (first && isLocal(first.name, config) && !isLocal(provider, config)) {
    line(t.yellow(`  ${t.sym.warn} Your model runs on this computer. When it fails, your code will be sent to ${providerLabel(provider)}.`));
  }
  await saveModels([...config.fallback.models, entry], c);
  return listFallback(c);
}

async function testFallback(c: KeyCommandContext): Promise<boolean> {
  const { t, line, config } = c;
  const first = primary(config);
  const refs = [...(first ? [{ provider: first.name, model: first.model }] : []), ...config.fallback.models.flatMap((m) => parseModelRef(m) ?? [])];
  const results = await Promise.all(
    refs.map(async ({ provider, model }) => {
      try {
        const s = selectProvider(config, { provider, model });
        const names = (await checkKey(s, createProvider(s, config))).map((m) => m.id);
        const found = !names.length || names.some((n) => n === model || n === `${model}:latest`);
        return { ok: found, text: found ? "ready" : "reachable, but it doesn't list this model" };
      } catch (err) {
        return { ok: false, text: (err as Error).message };
      }
    }),
  );
  results.forEach((r, i) => line(`${r.ok ? t.green(t.sym.ok) : t.red(t.sym.fail)} ${t.bold(`${providerLabel(refs[i].provider)} · ${refs[i].model}`)} ${t.dim(r.text)}`));
  if (!refs.length) line(t.dim("Nothing to test yet."));
  return results.every((r) => r.ok);
}
