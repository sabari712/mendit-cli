// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { projectSessionsDir } from "../config/paths.js";
import type { ChatMessage, Usage } from "../models/types.js";

/**
 * Sessions are append-only JSONL files: one header line, then entries.
 * Appends are synchronous so a crash or closed terminal loses at most the
 * in-flight line (which is skipped on load). The file doubles as the
 * trajectory record for debugging the harness.
 */
export interface SessionHeader {
  type: "session";
  version: 1;
  id: string;
  createdAt: string;
  root: string;
  cwd: string;
  provider: string;
  model: string;
  systemPrompt: string;
  menditVersion: string;
}

export type SessionEntry =
  | { type: "message"; ts: number; message: ChatMessage }
  | { type: "usage"; ts: number; model: string; usage: Usage; costUsd?: number; latencyMs: number }
  | { type: "event"; ts: number; event: string; data?: Record<string, unknown> }
  | { type: "compaction"; ts: number; summary: string; replacedMessages: number }
  | { type: "meta"; ts: number; key: string; value: unknown };

export interface SessionSummary {
  id: string;
  path: string;
  createdAt: string;
  updatedAt: number;
  title: string;
  model: string;
  turns: number;
}

export function newSessionId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
}

export class SessionFile {
  readonly path: string;
  readonly artifactsDir: string;
  /** Observer for debug output / event streaming. */
  onAppend?: (entry: SessionEntry) => void;

  constructor(
    readonly dir: string,
    readonly header: SessionHeader,
    create: boolean,
  ) {
    this.path = join(dir, `${header.id}.jsonl`);
    this.artifactsDir = join(dir, header.id);
    if (create) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(this.path, JSON.stringify(header) + "\n");
    }
  }

  get id(): string {
    return this.header.id;
  }

  append(entry: SessionEntry): void {
    this.write(JSON.stringify(entry));
    this.onAppend?.(entry);
  }

  newline(): void {
    this.write("");
  }

  private write(line: string): void {
    try {
      appendFileSync(this.path, line + "\n");
    } catch {
      /* persistence must never crash the agent */
    }
  }

  message(message: ChatMessage): void {
    this.append({ type: "message", ts: Date.now(), message });
  }

  event(event: string, data?: Record<string, unknown>): void {
    this.append({ type: "event", ts: Date.now(), event, data });
  }

  meta(key: string, value: unknown): void {
    this.append({ type: "meta", ts: Date.now(), key, value });
  }
}

export function createSession(root: string, header: Omit<SessionHeader, "type" | "version" | "id" | "createdAt">): SessionFile {
  const full: SessionHeader = { type: "session", version: 1, id: newSessionId(), createdAt: new Date().toISOString(), ...header };
  return new SessionFile(projectSessionsDir(root), full, true);
}

export interface LoadedSession {
  file: SessionFile;
  messages: ChatMessage[];
  entries: SessionEntry[];
  title?: string;
  /** Steps of the last successful update_plan call. */
  plan: SavedPlanStep[];
}

export interface SavedPlanStep {
  text: string;
  status: "pending" | "in_progress" | "done";
}

/** Damage can leave valid JSON of the wrong shape, which must not reach the message history. */
function isEntry(o: { type?: unknown; message?: Partial<ChatMessage> & { toolCalls?: unknown } }): boolean {
  if (o.type !== "message") return typeof o.type === "string";
  const m = o.message;
  if (typeof m?.content !== "string") return false;
  return m.role === "user" || m.role === "tool" || (m.role === "assistant" && Array.isArray(m.toolCalls));
}

function parseLines(path: string): { header?: SessionHeader; entries: SessionEntry[]; torn: boolean } {
  const lines = readFileSync(path, "utf8").split("\n");
  let header: SessionHeader | undefined;
  const entries: SessionEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // truncated last line after a crash
    }
    if (!obj || typeof obj !== "object") continue;
    if ((obj as SessionHeader).type === "session") header ??= obj as SessionHeader;
    else if (isEntry(obj)) entries.push(obj as SessionEntry);
  }
  return { header, entries, torn: lines.at(-1) !== "" };
}

/** Rebuild the live message list: everything after the last compaction, prefixed by its summary. */
export function replayMessages(entries: SessionEntry[]): ChatMessage[] {
  let messages: ChatMessage[] = [];
  for (const e of entries) {
    if (e.type === "compaction") messages = [{ role: "user", content: e.summary }];
    else if (e.type === "message") messages.push(e.message);
  }
  // Drop a dangling assistant tool call with no results (crash mid-step), keeping history valid.
  const last = messages.at(-1);
  if (last?.role === "assistant" && last.toolCalls.length) messages.pop();
  // Ensure every tool call has a result, placed after the real results that exist. A result
  // whose call was lost to a damaged line is dropped, because providers reject it.
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") continue;
    out.push(m);
    if (m.role !== "assistant" || !m.toolCalls.length) continue;
    const results = new Set<string>();
    let j = i + 1;
    for (; j < messages.length && messages[j].role === "tool"; j++) {
      const id = (messages[j] as { toolCallId: string }).toolCallId;
      if (results.has(id) || !m.toolCalls.some((tc) => tc.id === id)) continue;
      out.push(messages[j]);
      results.add(id);
    }
    for (const tc of m.toolCalls) {
      if (!results.has(tc.id)) {
        out.push({ role: "tool", toolCallId: tc.id, toolName: tc.name, content: "Interrupted: this tool call did not complete (the session ended).", isError: true });
      }
    }
    i = j - 1;
  }
  return out;
}

/** The plan lives in the update_plan calls, including ones that were compacted away since. */
function lastPlan(entries: SessionEntry[]): SavedPlanStep[] {
  const calls = new Map<string, unknown>();
  let plan: SavedPlanStep[] = [];
  for (const e of entries) {
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "assistant") for (const tc of m.toolCalls) if (tc.name === "update_plan") calls.set(tc.id, tc.input);
    if (m.role !== "tool" || m.isError) continue;
    const steps = (calls.get(m.toolCallId) as { steps?: SavedPlanStep[] } | undefined)?.steps;
    if (Array.isArray(steps)) plan = steps;
  }
  return plan;
}

export function loadSession(root: string, id: string): LoadedSession {
  const dir = projectSessionsDir(root);
  const candidates = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f.startsWith(id)) : [];
  if (!candidates.length) throw new Error(`No session "${id}" found for this project. Run \`mendit sessions\` to list them.`);
  if (candidates.length > 1) throw new Error(`"${id}" matches several sessions: ${candidates.map((c) => c.replace(".jsonl", "")).join(", ")}`);
  const path = join(dir, candidates[0]);
  const { header, entries, torn } = parseLines(path);
  if (!header) throw new Error(`Session file ${candidates[0]} is corrupt (no header).`);
  const title = entries.find((e): e is Extract<SessionEntry, { type: "meta" }> => e.type === "meta" && e.key === "title")?.value as string | undefined;
  const file = new SessionFile(dir, header, false);
  // Finish the line a crash cut off, or the next entry would be glued to it and lost.
  if (torn) file.newline();
  return { file, messages: replayMessages(entries), entries, title, plan: lastPlan(entries) };
}

export function listSessions(root: string, limit = 30): SessionSummary[] {
  const dir = projectSessionsDir(root);
  if (!existsSync(dir)) return [];
  const out: SessionSummary[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    const path = join(dir, f);
    try {
      const { header, entries } = parseLines(path);
      if (!header) continue;
      const title =
        (entries.find((e) => e.type === "meta" && e.key === "title") as { value?: string } | undefined)?.value ??
        (entries.find((e) => e.type === "message" && e.message.role === "user") as { message?: { content: string } } | undefined)?.message?.content ??
        "(empty)";
      const turns = entries.filter((e) => e.type === "event" && e.event === "turn_started").length;
      out.push({ id: header.id, path, createdAt: header.createdAt, updatedAt: statSync(path).mtimeMs, title: title.replace(/\s+/g, " ").slice(0, 80), model: header.model, turns });
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

/** The most recent session with at least one request; opening and closing Mendit also leaves a file. */
export function latestSession(root: string, exceptId?: string): SessionSummary | undefined {
  return listSessions(root, Infinity).find((s) => s.turns > 0 && s.id !== exceptId);
}
