// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { MenditConfig } from "../config/schema.js";
import { createProvider, selectProvider, type ProviderSelection } from "./gateway.js";
import { apiKeysFor, type ApiKey } from "./keys.js";
import { PRESETS } from "./presets.js";
import type { ModelInfo, Provider, ProviderError, ProviderErrorKind } from "./types.js";

/** One way to reach a model: a provider, a model, and one key. */
export interface Stop {
  selection: ProviderSelection;
  key?: ApiKey;
  /** 0 for the model the user chose, then the position in `fallback.models`. */
  rank: number;
}

/** The model an agent talks to. A ModelRoute can move on to another one; a plain object always stays the same. */
export interface ModelSource {
  readonly provider: Provider;
  readonly info: ModelInfo;
  canLeave?(error: ProviderError): boolean;
  next?(failed: Provider, error: ProviderError): Promise<Switch | undefined>;
  restart?(): Promise<Switch | undefined>;
  overview?(): StopView[];
}

export type StopView = Stop & { current: boolean; resting?: { kind: ProviderErrorKind; ms: number } };

export interface Switch {
  from: Stop;
  to: Stop;
  /** Why the first one was left; absent when going back to a better one. */
  error?: ProviderError;
}

interface Rest {
  until: number;
  kind: ProviderErrorKind;
}

const MINUTE = 60_000;
/** How long something that failed isn't used, when the provider doesn't say. */
const REST_MS: Partial<Record<ProviderErrorKind, number>> = {
  auth: Infinity,
  not_found: Infinity,
  quota: 60 * MINUTE,
  network: 2 * MINUTE,
};

/** "provider:model". Model names may contain colons themselves ("ollama:qwen3:8b"). */
export function parseModelRef(ref: string): { provider: string; model: string } | undefined {
  const m = ref.trim().match(/^([^:\s]+):(\S+)$/);
  return m ? { provider: m[1], model: m[2] } : undefined;
}

/** A key as the user knows it: its name, its variable, or its last characters. */
export const keyLabel = (k: ApiKey | undefined): string => (!k ? "no key" : (k.name ?? (k.value.length >= 12 ? `…${k.value.slice(-4)}` : "saved key")));

const FAILURES: Partial<Record<ProviderErrorKind, string>> = {
  auth: "key was rejected",
  rate_limit: "rate limit reached",
  quota: "out of quota",
  overloaded: "overloaded",
  network: "can't be reached",
  timeout: "didn't answer",
  not_found: "model not found",
  server: "server error",
  bad_request: "refused the request",
};
export const failurePhrase = (kind: ProviderErrorKind): string => FAILURES[kind] ?? "failed";

export const stopName = (s: Stop): string => `${providerLabel(s.selection.name)} · ${s.selection.model}`;

/** One sentence for the user on what changed and why. */
export function describeSwitch({ from, to, error }: Switch): string {
  const sameModel = from.selection.name === to.selection.name && from.selection.model === to.selection.model;
  const target = sameModel ? `the key ${keyLabel(to.key)}` : stopName(to);
  if (!error) return `Back to ${target}.`;
  const what = sameModel || error.kind === "auth" ? `${providerLabel(from.selection.name)} key ${keyLabel(from.key)}` : stopName(from);
  return `${what}: ${failurePhrase(error.kind)}. Continuing with ${target}.`;
}

export const providerLabel = (name: string): string => PRESETS[name]?.label.split(" (")[0] ?? name;

/**
 * The model in use, and what to use instead when it fails: first the other keys
 * of the same provider, then the models in `fallback.models`. Whatever failed
 * rests for a while. The next request goes back to the best one that works.
 */
export class ModelRoute implements ModelSource {
  private stops: Stop[];
  private index = 0;
  private rests = new Map<string, Rest>();
  private connections = new Map<string, { provider: Provider; info?: ModelInfo }>();
  /** Entries of `fallback.models` that can't be used, and why. */
  unusable: Array<{ ref: string; why: string }> = [];
  readonly switches: Switch[] = [];

  private constructor(
    private config: MenditConfig,
    private primary: ProviderSelection,
    private readonly now: () => number,
  ) {
    this.stops = this.list();
  }

  static async open(config: MenditConfig, primary: ProviderSelection, now: () => number = Date.now): Promise<ModelRoute> {
    const route = new ModelRoute(config, primary, now);
    await route.connect();
    return route;
  }

  get current(): Stop {
    return this.stops[this.index];
  }
  get selection(): ProviderSelection {
    return this.current.selection;
  }
  get provider(): Provider {
    return this.connection(this.current).provider;
  }
  get info(): ModelInfo {
    return this.connection(this.current).info ?? { id: this.selection.model };
  }
  /** Whether a different model than the chosen one is in use. */
  get onFallback(): boolean {
    return this.current.rank > 0;
  }

  /** Every stop with what it is waiting for, for lists. */
  overview(): StopView[] {
    return this.stops.map((s, i) => {
      const rest = this.restOf(s);
      return { ...s, current: i === this.index, ...(rest ? { resting: { kind: rest.kind, ms: rest.until - this.now() } } : {}) };
    });
  }

  /** Choose another model. What is known about failures stays. */
  async use(primary: ProviderSelection): Promise<void> {
    const before = { primary: this.primary, stops: this.stops, index: this.index, unusable: this.unusable };
    this.primary = primary;
    this.stops = this.list();
    this.index = 0;
    try {
      await this.connect();
    } catch (err) {
      Object.assign(this, before);
      throw err;
    }
  }

  /** Read the keys and the fallback list again. The model in use stays if it is still there. */
  reload(config: MenditConfig): void {
    const id = stopId(this.current);
    this.config = config;
    const [key] = apiKeysFor(this.primary.name, config);
    this.primary = { ...this.primary, apiKey: key?.value, keySource: key?.source ?? "none" };
    this.stops = this.list();
    this.index = Math.max(0, this.stops.findIndex((s) => stopId(s) === id));
  }

  /** Whether there is somewhere else to go after this error. */
  canLeave(error: ProviderError): boolean {
    return movesOn(error) && this.stops.some((s, i) => i !== this.index && !this.restOf(s) && !this.sameTrouble(s, this.current, error));
  }

  /**
   * Go on elsewhere after `failed` gave up with `error`. Undefined when there is
   * nowhere to go. When someone else already moved on (subagents share the
   * route), that choice is kept.
   */
  async next(failed: Provider, error: ProviderError): Promise<Switch | undefined> {
    if (!movesOn(error)) return undefined;
    const from = this.stops.find((s) => this.connections.get(stopId(s))?.provider === failed);
    if (!from) return undefined;
    this.rest(from, error);
    if (from !== this.current && !this.restOf(this.current)) return { from, to: this.current, error };
    for (const [i, to] of this.stops.entries()) {
      if (this.restOf(to)) continue;
      const index = this.index;
      this.index = i;
      try {
        await this.connect();
      } catch (err) {
        this.index = index;
        this.rest(to, err as ProviderError);
        continue;
      }
      const change = { from, to, error };
      this.switches.push(change);
      return change;
    }
    return undefined;
  }

  /** Before a new request: go back to the best stop that isn't resting. */
  async restart(): Promise<Switch | undefined> {
    const best = this.stops.findIndex((s) => !this.restOf(s));
    if (best < 0 || best >= this.index) return undefined;
    const index = this.index;
    this.index = best;
    try {
      await this.connect();
    } catch {
      this.index = index;
      return undefined;
    }
    const change = { from: this.stops[index], to: this.current };
    this.switches.push(change);
    return change;
  }

  private list(): Stop[] {
    const stops: Stop[] = [];
    this.unusable = [];
    const add = (selection: ProviderSelection, rank: number) => {
      const keys = apiKeysFor(selection.name, this.config);
      // The chosen key first, in case it isn't one of the known ones.
      const all: Array<ApiKey | undefined> = selection.apiKey && !keys.some((k) => k.value === selection.apiKey) ? [{ value: selection.apiKey, source: "credentials" }, ...keys] : keys;
      for (const key of all.length ? all : [undefined]) {
        const stop: Stop = { rank, key, selection: { ...selection, apiKey: key?.value, keySource: key?.source ?? "none" } };
        if (!stops.some((s) => stopId(s) === stopId(stop))) stops.push(stop);
      }
    };
    add(this.primary, 0);
    if (!this.config.fallback.enabled) return stops;
    this.config.fallback.models.forEach((ref, i) => {
      const parsed = parseModelRef(ref);
      try {
        if (!parsed) throw new Error('use "provider:model"');
        add(selectProvider(this.config, parsed), i + 1);
      } catch (err) {
        this.unusable.push({ ref, why: (err as Error).message });
      }
    });
    return stops;
  }

  private connection(stop: Stop): { provider: Provider; info?: ModelInfo } {
    const id = stopId(stop);
    let c = this.connections.get(id);
    if (!c) this.connections.set(id, (c = { provider: createProvider(stop.selection, this.config) }));
    return c;
  }

  private async connect(): Promise<void> {
    const c = this.connection(this.current);
    c.info ??= await c.provider.modelInfo();
  }

  private rest(stop: Stop, error: ProviderError): void {
    const ms = error.opts?.retryAfterMs ?? REST_MS[error.kind] ?? MINUTE;
    this.rests.set(scopeId(stop, error.kind), { until: this.now() + ms, kind: error.kind });
  }

  private restOf(stop: Stop): Rest | undefined {
    const kinds: ProviderErrorKind[] = ["auth", "network", "not_found", "rate_limit"];
    const found = kinds.map((k) => this.rests.get(scopeId(stop, k))).filter((r) => r && r.until > this.now()) as Rest[];
    return found.sort((a, b) => b.until - a.until)[0];
  }

  private sameTrouble(a: Stop, b: Stop, error: ProviderError): boolean {
    return scopeId(a, error.kind) === scopeId(b, error.kind);
  }
}

/** Another model can't help with a request the user cancelled, and a conversation that is too long is made shorter instead. */
const movesOn = (error: ProviderError) => error.kind !== "aborted" && error.kind !== "context_length";

const stopId = ({ selection: s }: Stop) => JSON.stringify([s.name, s.baseUrl, s.model, s.apiKey]);

/** What an error is about: the key, the connection to the provider, the model, or the model with this key. */
function scopeId({ selection: s }: Stop, kind: ProviderErrorKind): string {
  switch (kind) {
    case "auth":
      return JSON.stringify(["key", s.name, s.apiKey]);
    case "network":
      return JSON.stringify(["provider", s.name, s.baseUrl]);
    case "rate_limit":
    case "quota":
      return JSON.stringify(["limit", s.name, s.model, s.apiKey]);
    default:
      return JSON.stringify(["model", s.name, s.model]);
  }
}
