// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { ChatMessage, ImagePart } from "./types.js";

/** Image formats every vision-capable provider accepts. */
const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** 3.75 MB of bytes is 5 MB base64, the strictest common provider limit. */
export const MAX_IMAGE_BYTES = 3_750_000;

/** Rough token cost of one image (Claude/GPT bill ~1-1.6k tokens for a typical screenshot). */
export const IMAGE_TOKENS = 1600;

export function isImagePath(path: string): boolean {
  return extname(path).toLowerCase() in TYPES;
}

function sniff(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

export class ImageError extends Error {}

/** Load an image for a vision model; the type is taken from the bytes, not the extension. */
export async function loadImage(abs: string, name: string): Promise<ImagePart> {
  const st = await stat(abs);
  if (st.size > MAX_IMAGE_BYTES) {
    throw new ImageError(`${name} is ${(st.size / 1e6).toFixed(1)} MB; images must be under ${(MAX_IMAGE_BYTES / 1e6).toFixed(2)} MB. Resize or crop it first.`);
  }
  const buf = await readFile(abs);
  const mediaType = sniff(buf);
  if (!mediaType) throw new ImageError(`${name} is not a PNG, JPEG, GIF, or WebP image.`);
  return { mediaType, data: buf.toString("base64"), name };
}

/**
 * Best guess for models whose provider does not report capabilities.
 * Unknown models are treated as text-only: sending an image to a model that
 * can't take one fails the whole request.
 */
export function guessVision(model: string): boolean {
  return /claude|gpt-4o|gpt-4\.1|gpt-5|(^|\/)o[34]|gemini|gemma-?3|llama-?4|pixtral|mistral-(small|medium)|grok-(4|2-vision)|vision|[-_]vl\b|vl[-_]|llava|minicpm-v|qwen\d?(\.\d)?-?vl|kimi-k2\.5|glm-4\.\dv/i.test(model);
}

export function countImages(messages: ChatMessage[]): number {
  return messages.reduce((n, m) => n + (m.role === "user" ? (m.images?.length ?? 0) : 0), 0);
}
