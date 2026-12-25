// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Stats } from "node:fs";
import { access, constants, lstat, mkdir, readFile, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { renderDiagnostics } from "../lsp/manager.js";
import { redactKnownValues } from "../policy/secrets.js";
import type { ResolvedPath } from "../policy/paths.js";
import { atomicWrite, decodeText, encodeText, fileHash, isProbablyBinary, moveFile, readTextFile, sha256, statOrNull, UnencodableError, type TextFile } from "../util/fs.js";
import { plural, toLines } from "../util/text.js";
import { EditMatchError } from "./edit-match.js";
import { checkSyntax, unifiedDiff } from "./helpers.js";
import { fail, type ToolContext, type ToolResult, type ToolServices } from "./types.js";

/**
 * The one way Mendit's file tools change files. A tool loads the files, works
 * out the new content in memory, and hands over a list of changes; they are
 * applied completely or not at all, saved for undo, and checked afterwards.
 */

export interface LoadedFile {
  /** Undefined for a binary file, which can only be moved or deleted. */
  text?: TextFile;
  bytes: Buffer;
  hash: string;
  stat: Stats;
}

export interface Change {
  /** Where the file is now. */
  p: ResolvedPath;
  /** What is there now, or null if the file is new. */
  before: LoadedFile | null;
  /** The new text; null deletes the file, undefined keeps its content (when it is moved). */
  after?: string | null;
  /** New place, if it is moved. */
  to?: ResolvedPath;
  /** Only the case of the name changes, on a disk where both names are the same file. */
  recase?: boolean;
}

/** What a change did, after formatting and checks. */
export interface Applied {
  change: Change;
  p: ResolvedPath;
  diff: string;
  added: number;
  removed: number;
  /** The text on disk, which a formatter may have changed. */
  final: string;
  lspErrors: number;
  /** Problems and remarks for the model, starting on a new line. */
  note: string;
}

/** A change that can't be made; the message tells the model why, and what to do instead. */
export class ChangeError extends Error {}

/** Run a file tool, turning expected problems into tool results. */
export async function reportProblems(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ChangeError || err instanceof EditMatchError) return fail(err.message);
    throw err;
  }
}

/** Read a file that is about to change. Null if it doesn't exist. */
export async function loadFile(p: ResolvedPath): Promise<LoadedFile | null> {
  const stat = await statOrNull(p.abs);
  if (!stat) return null;
  if (!stat.isFile()) throw new ChangeError(`${p.rel} is ${stat.isDirectory() ? "a directory" : "not a regular file"}; this tool only works on files.`);
  try {
    const bytes = await readFile(p.abs);
    const hash = sha256(bytes);
    return { bytes, hash, stat, text: isProbablyBinary(bytes) ? undefined : { ...decodeText(bytes), hash } };
  } catch (err) {
    throw new ChangeError(`${p.rel} can't be read: ${reason(err)}.`);
  }
}

/** The text of a file that is about to be edited. */
export function textOf(p: ResolvedPath, file: LoadedFile): string {
  if (!file.text) throw new ChangeError(`${p.rel} is a binary file and can't be changed as text.`);
  return file.text.text;
}

/** The model must have seen the current content of a file before it edits it. */
export function requireFreshRead(services: ToolServices, p: ResolvedPath, file: LoadedFile): void {
  const s = services.tracker.status(p.abs, file.stat, file.hash);
  if (s === "unread") throw new ChangeError(`You have not read ${p.rel} yet. Read it with read_file before modifying it, so the change is based on its actual content.`);
  if (s === "stale") throw new ChangeError(`${p.rel} changed on disk since you last read it. Read it again before modifying it.`);
}

/**
 * Secrets are shown to the model as [REDACTED]. If it copies that into the
 * file, the real value would be lost.
 */
function requireNoPlaceholder(services: ToolServices, c: Change): void {
  if (!c.before?.text || typeof c.after !== "string") return;
  const count = (s: string) => s.split("[REDACTED]").length;
  const { text } = c.before.text;
  if (count(c.after) > count(text) && redactKnownValues(text, services.secretValues()) !== text) {
    throw new ChangeError(
      `${c.p.rel} was not changed: "[REDACTED]" stands for a secret value that is hidden from you, and writing it would destroy the real one. Use edit_file on the other lines and leave the line with the secret out.`,
    );
  }
}

function reason(err: unknown): string {
  const { code, message } = err as NodeJS.ErrnoException;
  if (code === "EPERM" || code === "EACCES") return "access was denied; it may be protected, or in use by another program";
  if (code === "EBUSY") return "another program is using it";
  if (code === "ENOSPC") return "the disk is full";
  if (code === "EROFS") return "the disk is read-only";
  if (code === "ENOTDIR" || code === "EEXIST") return "a part of its path is a file, not a folder";
  if (code === "ENAMETOOLONG") return "the path is too long";
  if (code === "ENOENT") return "the system doesn't accept this path";
  return message;
}

/** The new bytes of a change, or undefined if the content stays as it is. */
function encode(c: Change): Buffer | undefined {
  if (typeof c.after !== "string" || c.after === c.before?.text?.text) return undefined;
  try {
    return encodeText(c.after, c.before?.text);
  } catch (err) {
    if (!(err instanceof UnencodableError)) throw err;
    throw new ChangeError(
      `No files were changed: the new text contains "${err.char}", but ${c.p.rel} is saved as ${err.encoding}, which has no such character. Write it in plain ASCII or as an escape sequence, or ask the user to convert the file to UTF-8.`,
    );
  }
}

/** The file must still be what the change was worked out from, and writable. */
async function requireUnchanged(c: Change): Promise<void> {
  const now = await fileHash(c.p.abs);
  if (now !== (c.before?.hash ?? null)) throw new ChangeError(`No files were changed: ${c.p.rel} was changed by another program just now. Read it again first.`);
  if (c.to && !c.recase && (await statOrNull(c.to.abs))) throw new ChangeError(`No files were changed: ${c.to.rel} already exists. Delete it first or choose another name.`);
  if (c.before && c.after !== null) {
    await access(c.p.abs, constants.W_OK).catch(() => {
      throw new ChangeError(`No files were changed: ${c.p.rel} is read-only. That is often on purpose (generated or locked files): change its source instead, or ask the user.`);
    });
  }
}

/** Where a move goes. Resolving "README.md" finds an existing "readme.md", which is not what this rename means. */
export function moveTo(from: ResolvedPath, to: ResolvedPath): Pick<Change, "to" | "recase"> {
  const name = basename(to.input.trim());
  if (to.abs !== from.abs || name === basename(from.abs) || name.toLowerCase() !== basename(from.abs).toLowerCase()) return { to };
  return { to: { ...to, abs: join(dirname(to.abs), name), rel: to.rel.slice(0, -name.length) + name }, recase: true };
}

/** Paths are followed through links, so removing or moving a link would hit the file it points to. */
async function requireNoLink(p: ResolvedPath): Promise<void> {
  const st = p.named ? await lstat(p.named).catch(() => null) : null;
  if (st?.isSymbolicLink()) throw new ChangeError(`${p.input} is a link to ${p.rel}. Name ${p.rel} to change that file, or use run_command to remove or move the link itself.`);
}

export async function applyChanges(ctx: ToolContext, changes: Change[]): Promise<Applied[]> {
  const { checkpoints } = ctx.services;
  // Everything that can be checked is checked before the first write.
  const data = changes.map(encode);
  for (const c of changes) {
    requireNoPlaceholder(ctx.services, c);
    if (c.after === null || c.to) await requireNoLink(c.p);
    await requireUnchanged(c);
  }

  const places = changes.flatMap((c) => (c.to && !c.recase ? [c.p, c.to] : [c.p]));
  const undo: Array<() => Promise<unknown>> = [];
  let current = places[0];
  try {
    for (const p of places) await checkpoints.snapshot(p.abs, p.rel);
    for (const [i, c] of changes.entries()) {
      current = c.to ?? c.p;
      await apply(c, data[i], undo);
    }
  } catch (err) {
    for (const back of undo.reverse()) await back().catch(() => undefined); // checked below
    const stuck: string[] = [];
    for (const p of places) {
      const original = changes.find((c) => c.p.abs === p.abs)?.before?.hash ?? null;
      if ((await fileHash(p.abs)) === original) await checkpoints.discard(p.abs);
      else {
        stuck.push(p.rel);
        await checkpoints.recordAfter(p.abs);
      }
    }
    throw new ChangeError(
      stuck.length
        ? `${current.rel} could not be written: ${reason(err)}. ${stuck.join(", ")} could not be put back; tell the user, who can restore ${stuck.length > 1 ? "them" : "it"} with /undo.`
        : `No files were changed: ${current.rel} could not be written, because ${reason(err)}.`,
    );
  }

  const applied: Applied[] = [];
  for (const c of changes) applied.push(await settle(ctx, c));
  ctx.services.onFilesChanged?.();
  return applied;
}

/** Make one change on disk. Every completed step adds how to reverse it to `undo`. */
async function apply(c: Change, data: Buffer | undefined, undo: Array<() => Promise<unknown>>): Promise<void> {
  const { p, before } = c;
  const target = (c.to ?? p).abs;
  const mode = before?.stat.mode;
  const made = await mkdir(dirname(target), { recursive: true });
  if (made) undo.push(() => removeDirs(dirname(target), made));
  if (c.to) {
    await moveFile(p.abs, target);
    undo.push(() => moveFile(target, p.abs));
  }
  if (c.after === null) {
    await unlink(p.abs);
    undo.push(() => atomicWrite(p.abs, before!.bytes, { mode }));
  } else if (data) {
    await atomicWrite(target, data);
    undo.push(() => (before ? atomicWrite(target, before.bytes) : unlink(target)));
  }
}

async function removeDirs(dir: string, top: string): Promise<void> {
  for (;;) {
    await rmdir(dir);
    if (dir === top || dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

/**
 * After every write: run the project's formatter, record evidence, check
 * syntax, and ask the language server for errors — so the model learns about
 * a type error in the same step that introduced it.
 */
async function settle(ctx: ToolContext, c: Change): Promise<Applied> {
  const { services } = ctx;
  const p = c.to ?? c.p;
  const old = c.before?.text?.text ?? "";
  if (c.after === null) {
    services.tracker.forget(p.abs);
    await services.checkpoints.recordAfter(p.abs);
    const removed = toLines(old).length;
    services.ledger.recordFile({ rel: p.rel, added: 0, removed, kind: "deleted" });
    return { change: c, p, diff: "", added: 0, removed, final: "", lspErrors: 0, note: "" };
  }

  const notes: string[] = [];
  let final = c.after ?? old;
  if (c.after !== undefined && services.format) {
    const f = await services.format.format(p.abs);
    if (f.formatter) {
      const now = await readTextFile(p.abs).catch(() => undefined);
      if (now && now.text !== final) {
        final = now.text;
        notes.push(`Formatted with ${f.formatter} (the file on disk may differ slightly from what you wrote; re-read before further exact edits).`);
      }
    } else if (f.error) notes.push(`Formatter: ${f.error}`);
  }

  if (c.to) {
    services.tracker.forget(c.p.abs);
    await services.checkpoints.recordAfter(c.p.abs);
  }
  if (!c.recase) await services.checkpoints.recordAfter(p.abs);
  const st = await statOrNull(p.abs);
  const hash = await fileHash(p.abs);
  if (st && hash && !c.to) {
    const lines = toLines(final);
    if (c.before) services.tracker.markEdited(p.abs, st, { hash: c.before.hash, lines: toLines(old) }, { hash, lines });
    else services.tracker.markSeen(p.abs, st, { hash, from: 1, to: lines.length, total: lines.length });
  }

  const d = unifiedDiff(p.rel, old, final);
  services.ledger.recordFile(c.to ? { rel: `${c.p.rel} → ${p.rel}`, added: d.added, removed: d.removed, kind: "moved" } : { rel: p.rel, added: d.added, removed: d.removed, kind: c.before ? "modified" : "created" });
  if (c.after === undefined) return { change: c, p, ...d, final, lspErrors: 0, note: "" };

  const syntax = await checkSyntax(p.abs, final);
  if (syntax) notes.unshift(`⚠ Syntax check failed: ${syntax}. Fix this before continuing.`);
  let lspErrors = 0;
  if (services.lsp?.spec(p.abs)) {
    const errors = (await services.lsp.diagnostics(p.abs, final))?.filter((x) => x.severity === "error");
    lspErrors = errors?.length ?? 0;
    if (errors) {
      notes.push(
        errors.length
          ? `Language server reports ${plural(errors.length, "error")} in ${p.rel} after this change:\n${renderDiagnostics(p.rel, errors)}\nFix these before moving on (they may be caused by this edit or pre-existing).`
          : `Language server: no errors in ${p.rel}.`,
      );
    }
  }
  return { change: c, p, ...d, final, lspErrors, note: notes.length ? `\n${notes.join("\n")}` : "" };
}
