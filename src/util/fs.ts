// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readFile, rename, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { diffArrays } from "diff";

export type Encoding = "UTF-8" | "UTF-16" | "Windows-1252";

export interface TextFile {
  /** The text with LF line endings and without a byte order mark. */
  text: string;
  /** The line ending of most lines, used for new ones; restored on write so edits don't churn diffs. */
  eol: "\n" | "\r\n";
  /** Only for files that use both line endings: whether each line ends in CRLF. */
  crlf?: boolean[];
  bom: boolean;
  encoding: Encoding;
  /** Hash of the bytes on disk. */
  hash: string;
}

export function isProbablyBinary(buf: Buffer): boolean {
  if (isUtf16(buf)) return buf.toString("utf16le", 2, 8000).includes("\0");
  const n = Math.min(buf.length, 8000);
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  return n > 0 && suspicious / n > 0.1;
}

/** Little-endian UTF-16 with a byte order mark: what Windows PowerShell and older Windows tools write. */
const isUtf16 = (buf: Buffer) => buf.length % 2 === 0 && buf[0] === 0xff && buf[1] === 0xfe;

/** Bytes 0x80-0x9F in Windows-1252. The unassigned ones map to themselves, so every byte survives a round trip. */
const CP1252 = "\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178";

/** Decode any text file so that writing it back unchanged gives the same bytes. */
export function decodeText(buf: Buffer): Omit<TextFile, "hash"> {
  const encoding: Encoding = isUtf16(buf) ? "UTF-16" : isUtf8(buf) ? "UTF-8" : "Windows-1252";
  let text = encoding === "UTF-16" ? buf.toString("utf16le") : encoding === "UTF-8" ? buf.toString("utf8") : buf.toString("latin1").replace(/[\x80-\x9f]/g, (c) => CP1252[c.charCodeAt(0) - 0x80]);
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const windows = text.split("\r\n").length - 1;
  const all = text.split("\n").length - 1;
  const crlf = windows && windows < all ? text.split("\n").slice(0, -1).map((l) => l.endsWith("\r")) : undefined;
  return { text: text.replace(/\r\n/g, "\n"), eol: windows && windows * 2 >= all ? "\r\n" : "\n", crlf, bom, encoding };
}

export async function readTextFile(path: string): Promise<TextFile> {
  const buf = await readFile(path);
  if (isProbablyBinary(buf)) throw new BinaryFileError(path);
  return { ...decodeText(buf), hash: sha256(buf) };
}

/** The bytes for new text of an existing file: same encoding, and same line endings where lines are unchanged. */
export function encodeText(text: string, like?: Omit<TextFile, "hash">): Buffer {
  let out = text;
  if (like?.crlf) out = withLineEndings(text, like, like.crlf);
  else if (like?.eol === "\r\n") out = text.replace(/\n/g, "\r\n");
  if (like?.bom) out = "\uFEFF" + out;
  if (like?.encoding === "UTF-16") return Buffer.from(out, "utf16le");
  if (like?.encoding !== "Windows-1252") return Buffer.from(out);
  return Buffer.from(
    out.replace(/[^\x00-\x7f\xa0-\xff]/gu, (c) => {
      const i = CP1252.indexOf(c);
      if (i < 0) throw new UnencodableError(c, "Windows-1252");
      return String.fromCharCode(0x80 + i);
    }),
    "latin1",
  );
}

/** More changed lines than this are not matched up one by one; they all get the usual line ending. */
const MAX_LINE_CHANGES = 1000;

function withLineEndings(text: string, like: { text: string; eol: string }, crlf: boolean[]): string {
  const old = like.text.split("\n");
  const lines = text.split("\n");
  let from = 0;
  while (from < old.length && from < lines.length && old[from] === lines[from]) from++;
  let tail = 0;
  while (tail < old.length - from && tail < lines.length - from && old[old.length - 1 - tail] === lines[lines.length - 1 - tail]) tail++;
  const usual = like.eol === "\r\n";
  const ends = crlf.slice(0, from);
  let at = from;
  for (const part of diffArrays(old.slice(from, old.length - tail), lines.slice(from, lines.length - tail), { maxEditLength: MAX_LINE_CHANGES }) ?? [{ added: true, removed: false, count: lines.length - tail - from }]) {
    if (part.added) ends.push(...new Array<boolean>(part.count).fill(usual));
    else {
      if (!part.removed) ends.push(...crlf.slice(at, at + part.count));
      at += part.count;
    }
  }
  ends.push(...crlf.slice(old.length - tail));
  return lines.map((l, i) => (i === lines.length - 1 ? l : l + ((ends[i] ?? usual) ? "\r\n" : "\n"))).join("");
}

/** Another program (an editor, a virus scanner) can hold a file for a moment on Windows. */
const RETRY_MS = process.platform === "win32" ? [20, 50, 100, 200, 300] : [];
const inUse = (err: unknown) => ["EPERM", "EBUSY", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "");

async function patiently(run: () => Promise<void>): Promise<void> {
  for (const ms of RETRY_MS) {
    try {
      return await run();
    } catch (err) {
      if (!inUse(err)) throw err;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
  return run();
}

/**
 * Replace a file's content so that a crash, a full disk, or another program
 * leaves either the old or the new content behind, never a mix. Keeps the
 * file's permissions.
 */
export async function atomicWrite(path: string, data: string | Buffer, opts: { mode?: number } = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const existing = await statOrNull(path);
  const mode = opts.mode ?? existing?.mode;
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.mendit.tmp`);
  try {
    await writeFile(tmp, data, { mode });
    if (mode !== undefined) await chmod(tmp, mode & 0o777);
    await patiently(() => rename(tmp, path));
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    // Some programs allow writing to the files they have open, but not replacing them.
    if (!inUse(err) || !existing?.isFile()) throw err;
    await overwrite(path, Buffer.from(data));
  }
}

/** Write into the existing file, and put the old content back if that fails halfway. */
async function overwrite(path: string, data: Buffer): Promise<void> {
  const file = await open(path, "r+");
  try {
    const old = await file.readFile();
    try {
      await writeAll(file, data);
    } catch (err) {
      await writeAll(file, old).catch(() => undefined);
      throw err;
    }
  } finally {
    await file.close();
  }
}

async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
  for (let at = 0; at < data.length; ) at += (await file.write(data, at, data.length - at, at)).bytesWritten;
  await file.truncate(data.length);
}

/** Rename a file; also works between drives. The destination must not exist. */
export async function moveFile(from: string, to: string): Promise<void> {
  try {
    await patiently(() => rename(from, to));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function fileHash(path: string): Promise<string | null> {
  try {
    return sha256(await readFile(path));
  } catch {
    return null;
  }
}

export async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

export function exists(path: string): boolean {
  return existsSync(path);
}

export class BinaryFileError extends Error {
  constructor(public readonly path: string) {
    super(`"${path}" looks like a binary file; refusing to treat it as text.`);
    this.name = "BinaryFileError";
  }
}

/** The text has a character that the file's encoding has no code for. */
export class UnencodableError extends Error {
  constructor(
    readonly char: string,
    readonly encoding: Encoding,
  ) {
    super(`"${char}" can't be stored in ${encoding}.`);
    this.name = "UnencodableError";
  }
}

/** Forward-slash path for display and glob matching. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}
