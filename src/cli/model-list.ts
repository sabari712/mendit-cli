// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { detectHardware, type HardwareInfo } from "../doctor/doctor.js";
import { checkKey } from "../models/check-key.js";
import { createProvider } from "../models/gateway.js";
import { apiKeysFor } from "../models/keys.js";
import { PRESETS } from "../models/presets.js";
import { providerLabel } from "../models/route.js";
import { ProviderError, type ModelInfo } from "../models/types.js";
import { oneLine } from "../util/text.js";
import { isLocal, providersWithKeys, selectionFor } from "./keys.js";
import { pickFrom, type Dialog } from "./pick.js";
import type { PickItem } from "./terminal.js";
import type { Theme } from "./theme.js";

export interface ModelChoice {
  provider: string;
  model: string;
}

/** How many models of a provider are listed before something is typed. */
const SHOWN = 8;
const NOT_FOR_CHAT = /embed|whisper|tts|dall-e|image|audio|moderation|realtime|transcribe|search|vision-preview|guard|rerank|banana|veo|imagen|lyria|live/i;

const inCloud = (model: string) => /[-:]cloud$/.test(model);

/** Whether a local model fits in the GPU's memory together with the conversation. Undefined when that can't be told. */
function fits(m: ModelInfo, hw?: HardwareInfo): boolean | undefined {
  if (!hw?.gpu || !m.sizeBytes || inCloud(m.id)) return undefined;
  const memory = hw.gpu.vramMiB * 1024 * 1024 * (hw.gpu.vendor === "apple" ? 0.65 : 1);
  return m.sizeBytes * 1.2 <= memory;
}

/** Usefulness for coding, best first. Below zero it can't be used for it at all. */
function score(provider: string, m: ModelInfo, hw?: HardwareInfo): number {
  const preset = PRESETS[provider];
  let s = 1;
  if (m.id === preset?.defaultModel) s += 100;
  if (preset?.preferModel?.test(m.id)) s += 50;
  if (NOT_FOR_CHAT.test(m.id)) s -= 300;
  if (m.supportsTools === false) s -= 100;
  if (fits(m, hw)) s += 20;
  if (/coder|code|devstral|gpt-oss|qwen3/i.test(m.id)) s += 5;
  return s;
}

function describe(m: ModelInfo, hw?: HardwareInfo): string {
  const fit = fits(m, hw);
  const price = m.pricing && (m.pricing.input === 0 && m.pricing.output === 0 ? "free" : `$${m.pricing.input.toFixed(2)}/$${m.pricing.output.toFixed(2)} per M`);
  const about = m.sizeBytes ? `${(m.sizeBytes / 1e9).toFixed(1)} GB` : m.description;
  const parts = [m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k context` : "", price, inCloud(m.id) ? "runs at ollama.com, not here" : about, fit === undefined ? "" : fit ? "fits your GPU" : "too big for your GPU, slow"];
  return parts.filter(Boolean).join(" · ");
}

/** A provider's models as items to pick from, the most useful ones first. */
export function modelItems(provider: string, models: ModelInfo[], o: { group?: string; from?: string; current?: ModelChoice; hw?: HardwareInfo; t: Theme }): PickItem[] {
  const isUsed = (m: ModelInfo) => o.current?.provider === provider && o.current.model === m.id;
  const ranked = models.map((m) => ({ m, s: isUsed(m) ? 1000 : score(provider, m, o.hw) })).sort((a, b) => b.s - a.s || b.m.id.localeCompare(a.m.id, undefined, { numeric: true }));
  return ranked.map(({ m, s }, i) => {
    const used = isUsed(m);
    const hint = [used ? `${o.t.sym.doing} in use` : "", o.from ?? "", describe(m, o.hw)].filter(Boolean).join(" · ");
    return { key: `${provider}:${m.id}`, label: m.id, hint: oneLine(hint, 90), group: o.group, rest: !used && (s < 0 || i >= SHOWN) };
  });
}

/** Choose one of a provider's models, or type a name. */
export async function pickModel(d: Dialog, provider: string, models: ModelInfo[], hw?: HardwareInfo): Promise<string | undefined> {
  const suggested = PRESETS[provider]?.defaultModel;
  const known = models.length || !suggested ? models : [{ id: suggested }];
  const items = modelItems(provider, known, { t: d.t, hw }).map((i) => ({ ...i, key: i.label }));
  // With nothing but unusual names there is still something to choose from.
  if (items.every((i) => i.rest)) for (const i of items.slice(0, SHOWN)) i.rest = false;
  if (!items.length) return (await d.io.ask("  Model name: "))?.trim() || undefined;
  return (await pickFrom(d, "Choose a model", () => items, { other: (typed) => `Use "${typed}"` })) ?? undefined;
}

interface Source {
  models: ModelInfo[];
  /** Why there are none. */
  error?: { message: string; badKey: boolean };
}

/** The models of every provider that is set up. What was loaded before is shown at once, and loaded again. */
export class ModelCatalog {
  private readonly sources = new Map<string, Source>();
  private hw?: HardwareInfo;

  constructor(private readonly t: Theme) {}

  private providers(config: MenditConfig, current: ModelChoice): string[] {
    const cloud = [...new Set([current.provider, ...providersWithKeys(config), ...Object.keys(config.providers)])];
    return [...new Set(["ollama", "lmstudio", ...cloud.filter((p) => isLocal(p, config)), ...cloud])];
  }

  /** Load the lists again. Each promise is done when its part can be shown. */
  refresh(config: MenditConfig, current: ModelChoice): Array<Promise<void>> {
    const load = async (provider: string) => {
      try {
        const selection = selectionFor(provider, apiKeysFor(provider, config)[0]?.value, config);
        this.sources.set(provider, { models: await checkKey(selection, createProvider(selection, config)) });
      } catch (err) {
        this.sources.set(provider, { models: [], error: { message: (err as Error).message, badKey: err instanceof ProviderError && err.kind === "auth" } });
      }
    };
    const hardware = async () => void (this.hw ??= await detectHardware());
    return [hardware(), ...this.providers(config, current).map(load)];
  }

  items(config: MenditConfig, current: ModelChoice): PickItem[] {
    const { t, hw } = this;
    const local: PickItem[] = [];
    const cloud: PickItem[] = [];
    for (const p of this.providers(config, current)) {
      const source = this.sources.get(p);
      if (!source) continue;
      const here = isLocal(p, config);
      const group = here ? "On this computer" : providerLabel(p);
      const list = here ? local : cloud;
      const inUse = current.provider === p && !source.models.some((m) => m.id === current.model);
      if (inUse) list.push({ key: `${p}:${current.model}`, label: current.model, hint: `${t.sym.doing} in use`, group });
      if (p === "ollama" && !source.models.length) {
        list.push({ key: "+connect:ollama", label: "Ollama", hint: source.error ? "not running · Enter starts it" : "no models yet · Enter downloads one", group });
      } else if (source.error) {
        // LM Studio is only mentioned when it is there.
        const { message, badKey } = source.error;
        if (p !== "lmstudio") list.push({ key: `+connect:${p}`, label: badKey ? "API key rejected" : "Not available", hint: badKey ? "Enter changes the key" : oneLine(here ? `${providerLabel(p)}: ${message}` : message, 90), group });
      } else list.push(...modelItems(p, source.models, { group, from: here ? providerLabel(p) : undefined, current, hw, t }));
    }
    return [...local, ...cloud, { key: "+connect", label: "+ Add an API key, or connect something else", always: true }];
  }
}
