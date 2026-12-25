// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { statSync } from "node:fs";
import type { Runtime } from "../core/runtime.js";
import { isImagePath, loadImage } from "../models/images.js";
import type { ImagePart } from "../models/types.js";
import { resolvePath } from "../policy/paths.js";
import { showLines } from "../tools/helpers.js";
import { readTextFile } from "../util/fs.js";
import { toLines } from "../util/text.js";

const MAX_FILES = 10;
const MAX_BYTES = 200_000;
const MAX_CHARS = 40_000;

export interface Attached {
  text: string;
  images: ImagePart[];
}

/**
 * Attach the files and images named as @path in a request, and mark them as
 * read. Secret files and files outside the project are left out, and words
 * that merely start with "@" stay as they are.
 */
export async function attachMentions(rt: Pick<Runtime, "services" | "selection">, text: string, say: { info(s: string): void; warn(s: string): void }): Promise<Attached> {
  const { services } = rt;
  const mentions = [...new Set([...text.matchAll(/(?:^|\s)@([^\s]+)/g)].map((m) => m[1].replace(/[.,;:!?)]+$/, "")))];
  const blocks: string[] = [];
  const images: ImagePart[] = [];
  for (const m of mentions.slice(0, MAX_FILES)) {
    const p = resolvePath(m, services.ws);
    if (!p.inside || services.matcher.isSecret(p)) continue;
    if (isImagePath(p.abs)) {
      if (services.vision?.() === false) {
        say.warn(`${rt.selection.model} can't view images; ${p.rel} was not attached. Switch to a model that can, with /model or --model.`);
        continue;
      }
      try {
        images.push(await loadImage(p.abs, p.rel));
        say.info(`attached image ${p.rel}`);
      } catch (err) {
        say.warn((err as Error).message);
      }
      continue;
    }
    try {
      const st = statSync(p.abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_BYTES) {
        say.info(`${p.rel} is too large to attach; Mendit can read it in parts`);
        continue;
      }
      const { text: content, hash } = await readTextFile(p.abs);
      const lines = toLines(content);
      const { shown, end, complete } = showLines(lines, 1, lines.length, MAX_CHARS, services.secretValues());
      for (const [from, to] of [[1, 0], ...complete]) services.tracker.markSeen(p.abs, st, { hash, from, to, total: lines.length });
      const more = end < lines.length ? `\n… ${lines.length - end} more lines. Continue with read_file, offset=${end + 1}.` : "";
      blocks.push(`<file path="${p.rel}">\n${shown.join("\n")}${more}\n</file>`);
      say.info(`attached ${p.rel}${more ? ` (the first ${end} of ${lines.length} lines)` : ""}`);
    } catch {
      /* not a file */
    }
  }
  return { text: blocks.length ? `${text}\n\n[Files referenced by the user]\n${blocks.join("\n")}` : text, images };
}
