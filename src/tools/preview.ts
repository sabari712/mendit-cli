// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { resolvePath } from "../policy/paths.js";
import type { Change } from "./change.js";
import { planEdit, planWrite, type EditInput, type WriteInput } from "./edit.js";
import { unifiedDiff } from "./helpers.js";
import { parsePatch, planPatch } from "./patch.js";
import type { ToolServices } from "./types.js";

/** Compute the diff an edit would make, for approval prompts. Never writes. */
export async function previewEdit(tool: string, input: unknown, services: ToolServices): Promise<string | undefined> {
  if (tool === "write_file") return describe(await planWrite(input as WriteInput, services));
  if (tool === "edit_file") return describe((await planEdit(input as EditInput, services, () => undefined)).change);
  if (tool === "apply_patch") {
    const { patch } = input as { patch: string };
    try {
      return (await planPatch(parsePatch(patch), services)).map(describe).join("\n");
    } catch {
      return patch; // it will be refused, but nobody should approve something unseen
    }
  }
  if (tool === "delete_file") return `delete ${resolvePath((input as { path: string }).path, services.ws).rel}`;
  return undefined;
}

function describe({ p, before, after, to }: Change): string {
  if (after === null) return `delete ${p.rel}`;
  const text = before?.text?.text ?? "";
  const diff = after === undefined ? "" : unifiedDiff((to ?? p).rel, text, after).diff;
  return [to ? `move ${p.rel} → ${to.rel}` : "", diff].filter(Boolean).join("\n");
}
