// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { apiError } from "./errors.js";
import type { ProviderSelection } from "./gateway.js";
import { presetForUrl } from "./presets.js";
import type { ModelInfo, Provider } from "./types.js";

const LIMIT_MS = 15_000;

/**
 * Check that a provider accepts a key, and return its models. Costs nothing.
 * Listing the models isn't enough where that works with any key.
 */
export async function checkKey(selection: ProviderSelection, provider: Provider): Promise<ModelInfo[]> {
  const url = (selection.preset ?? presetForUrl(selection.baseUrl))?.keyCheckUrl;
  if (url && selection.apiKey) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${selection.apiKey}` }, signal: AbortSignal.timeout(LIMIT_MS) });
    const text = await res.text();
    if (!res.ok) throw apiError({ provider: selection.name, label: selection.preset?.label.split(" (")[0] ?? selection.name }, { status: res.status, message: text, headers: res.headers });
  }
  return provider.listModels(AbortSignal.timeout(LIMIT_MS));
}
