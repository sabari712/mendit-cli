// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { statSync } from "node:fs";
import { basename } from "node:path";
import { isImagePath } from "../models/images.js";
import { resolvePath } from "../policy/paths.js";
import type { ToolServices } from "../tools/types.js";
import { listFiles } from "../workspace/files.js";

/** A request that names more files than this is about something else, such as pasted output. */
const MAX_NAMED = 3;

/**
 * Files the user named in the request that the model has not been shown, by
 * path or by name alone. Secret files are left out: the model can't read them.
 */
export async function unreadNamedFiles(request: string, services: Pick<ToolServices, "ws" | "matcher" | "tracker">): Promise<string[]> {
  const typed = request.split("\n\n[Files referenced by the user]")[0];
  const names = new Set([...typed.matchAll(/[\w./\\-]*[\w-]\.[a-z]\w{0,7}\b/gi)].map((m) => m[0].replaceAll("\\", "/").replace(/^\.\//, "")));
  const unread = new Set<string>();
  let all: string[] | undefined;
  for (const name of names) {
    let p = resolvePath(name, services.ws);
    let st = statSync(p.abs, { throwIfNoEntry: false });
    if (!st) {
      all ??= (await listFiles(services.ws.root, { max: 20_000 })).files;
      const found = all.filter((f) => f.endsWith(`/${name}`));
      if (found.length !== 1) continue;
      p = resolvePath(found[0], services.ws);
      st = statSync(p.abs, { throwIfNoEntry: false });
    }
    if (!st?.isFile() || !p.inside || services.matcher.isSecret(p) || isImagePath(basename(p.abs))) continue;
    if (services.tracker.status(p.abs, st) === "unread") unread.add(p.rel);
  }
  return unread.size <= MAX_NAMED ? [...unread] : [];
}
