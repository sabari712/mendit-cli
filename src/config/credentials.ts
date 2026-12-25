// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { atomicWrite } from "../util/fs.js";
import { credentialsPath } from "./paths.js";

/**
 * API keys live in a separate file from config.yaml so the config can be
 * shared, printed, or committed without leaking secrets. Env vars win.
 */
type Store = Record<string, { api_key?: string; name?: string; /** Used when the first one is refused or used up. */ more_keys?: Array<{ api_key?: string; name?: string }> }>;

export interface StoredKey {
  value: string;
  /** The name the user gave it, e.g. "work". */
  name?: string;
}

/** Undefined when the file exists but can't be read as credentials. */
function parseStore(): Store | undefined {
  const p = credentialsPath();
  if (!existsSync(p)) return {};
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Store) : undefined;
  } catch {
    return undefined;
  }
}

const readStore = (): Store => parseStore() ?? {};

/** The saved keys of a provider, in the order they are used. */
export function getStoredApiKeys(provider: string): StoredKey[] {
  const store = readStore();
  return Object.hasOwn(store, provider) ? keysOf(store[provider]) : [];
}

function keysOf(entry: Store[string] | undefined): StoredKey[] {
  const all = [entry, ...(Array.isArray(entry?.more_keys) ? entry.more_keys : [])];
  return all.flatMap((k) => (typeof k?.api_key === "string" && k.api_key.trim() ? [{ value: k.api_key.trim(), ...(k.name ? { name: k.name } : {}) }] : []));
}

export function getStoredApiKey(provider: string): string | undefined {
  return getStoredApiKeys(provider)[0]?.value;
}

/** Save a provider's first key and keep the others. Undefined removes the provider. */
export async function setStoredApiKey(provider: string, apiKey: string | undefined): Promise<void> {
  const value = apiKey?.trim();
  if (!value) return setStoredApiKeys(provider, []);
  const saved = getStoredApiKeys(provider);
  // A key that is already saved moves to the front; a new one replaces the first.
  const known = saved.find((k) => k.value === value);
  await setStoredApiKeys(provider, [known ?? { value }, ...(known ? saved.filter((k) => k !== known) : saved.slice(1))]);
}

/** Replace all saved keys of a provider. */
export async function setStoredApiKeys(provider: string, keys: StoredKey[]): Promise<void> {
  // Saving replaces the file. If it is damaged, keep a copy so its other keys can still be rescued.
  const intact = parseStore();
  if (!intact) copyFileSync(credentialsPath(), `${credentialsPath()}.damaged`);
  const store = intact ?? {};
  const [first, ...more] = keys.map((k) => ({ api_key: k.value.trim(), ...(k.name ? { name: k.name } : {}) }));
  if (first) store[provider] = { ...first, ...(more.length ? { more_keys: more } : {}) };
  else delete store[provider];
  const p = credentialsPath();
  await atomicWrite(p, JSON.stringify(store, null, 2) + "\n");
  try {
    chmodSync(p, 0o600);
  } catch {
    /* Windows: file lives in the user profile, protected by ACLs */
  }
}

export function listStoredProviders(): string[] {
  return Object.entries(readStore())
    .filter(([, v]) => keysOf(v).length)
    .map(([k]) => k);
}

/** Every secret value Mendit knows about; used to scrub tool output and logs. */
export function allKnownSecretValues(envNames: string[]): string[] {
  const values = new Set<string>();
  for (const entry of Object.values(readStore())) for (const k of keysOf(entry)) if (k.value.length >= 8) values.add(k.value);
  for (const name of envNames) {
    const v = process.env[name];
    if (v && v.length >= 8) values.add(v);
  }
  return [...values];
}
