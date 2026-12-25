// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { getStoredApiKeys } from "../config/credentials.js";
import type { MenditConfig } from "../config/schema.js";
import { numberedEnvNames, PRESETS } from "./presets.js";

export interface ApiKey {
  value: string;
  source: "env" | "credentials";
  /** The variable it comes from, or the name the user gave it. */
  name?: string;
}

/** The environment variables that may hold a provider's keys, in the order they are used. */
export function keyEnvNames(provider: string, config: MenditConfig): string[] {
  const own = Object.hasOwn(config.providers, provider) ? config.providers[provider].api_key_env : undefined;
  return [...(own ? [own] : []), ...(PRESETS[provider]?.apiKeyEnv ?? [])];
}

/** Every key Mendit has for a provider, best first: environment variables, then saved keys. */
export function apiKeysFor(provider: string, config: MenditConfig, env: NodeJS.ProcessEnv = process.env): ApiKey[] {
  const names = [...new Set(keyEnvNames(provider, config).flatMap(numberedEnvNames))];
  const all: ApiKey[] = [
    ...names.flatMap((name) => (env[name]?.trim() ? [{ value: env[name].trim(), source: "env" as const, name }] : [])),
    ...getStoredApiKeys(provider).map((k) => ({ ...k, source: "credentials" as const })),
  ];
  return all.filter((k, i) => all.findIndex((o) => o.value === k.value) === i);
}
