// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { extname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MenditConfig } from "../config/schema.js";
import { sanitizeEnv } from "../policy/secrets.js";
import { toPosix } from "../util/fs.js";
import { LspClient, normalizeUri, type Diagnostic, type Location } from "./client.js";
import { specForFile, type ServerSpec } from "./servers.js";

export interface FileDiagnostic {
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  code?: string;
}

interface OpenDoc {
  version: number;
  text: string;
}

const SEVERITY = { 1: "error", 2: "warning", 3: "info", 4: "hint" } as const;

/**
 * Starts language servers lazily (one per language per project), keeps
 * documents in sync with Mendit's edits, and reports diagnostics right after
 * each edit — so type errors are caught in the same step that caused them.
 */
export class LspManager {
  private clients = new Map<string, Promise<LspClient | undefined>>();
  /** Every server process, including those that are still starting. */
  private started = new Map<string, LspClient>();
  private disposed = false;
  private docs = new Map<string, OpenDoc>();
  private failures = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly config: MenditConfig["lsp"],
    private readonly onNotice?: (msg: string) => void,
  ) {}

  spec(abs: string): ServerSpec | undefined {
    if (!this.config.enabled) return undefined;
    return specForFile(abs, this.config.servers);
  }

  /** Servers that would be used for this project, and whether they are available. */
  status(): Array<{ id: string; label: string; state: "running" | "available" | "missing" | "failed"; detail: string }> {
    const ids = new Set<string>();
    const out: Array<{ id: string; label: string; state: "running" | "available" | "missing" | "failed"; detail: string }> = [];
    for (const ext of [".ts", ".py", ".go", ".rs", ".c"]) {
      const s = specForFile(`x${ext}`, this.config.servers);
      if (!s || ids.has(s.id)) continue;
      ids.add(s.id);
      const crashed = this.started.get(s.id)?.dead;
      if (this.failures.has(s.id)) out.push({ id: s.id, label: s.label, state: "failed", detail: this.failures.get(s.id)! });
      else if (crashed) out.push({ id: s.id, label: s.label, state: "failed", detail: this.started.get(s.id)!.stderrTail.trim().split("\n").pop() || "it stopped unexpectedly" });
      else if (this.clients.has(s.id)) out.push({ id: s.id, label: s.label, state: "running", detail: "" });
      else {
        const cmd = s.resolve(this.root);
        out.push({ id: s.id, label: s.label, state: cmd ? "available" : "missing", detail: cmd ? cmd.join(" ") : s.hint });
      }
    }
    return out;
  }

  private client(spec: ServerSpec): Promise<LspClient | undefined> {
    let p = this.clients.get(spec.id);
    if (!p) {
      p = (async () => {
        const cmd = spec.resolve(this.root);
        if (!cmd) return undefined;
        const client = new LspClient(cmd, this.root, sanitizeEnv(process.env).env);
        this.started.set(spec.id, client);
        try {
          await client.start();
          return client;
        } catch (err) {
          if (this.disposed) return undefined;
          const msg = (err as Error).message;
          this.failures.set(spec.id, msg);
          this.onNotice?.(`${spec.label} language server failed to start: ${msg}`);
          return undefined;
        }
      })();
      this.clients.set(spec.id, p);
    }
    return p;
  }

  private uri(abs: string): string {
    return pathToFileURL(abs).href;
  }

  /** Open or update a document in its server. Returns the client, if any. */
  async sync(abs: string, text: string): Promise<LspClient | undefined> {
    const spec = this.spec(abs);
    if (!spec) return undefined;
    const client = await this.client(spec);
    if (!client || client.dead) return undefined;
    const uri = this.uri(abs);
    const key = normalizeUri(uri);
    const doc = this.docs.get(key);
    if (!doc) {
      this.docs.set(key, { version: 1, text });
      client.versions.set(key, 1);
      client.notify("textDocument/didOpen", { textDocument: { uri, languageId: spec.languageId(extname(abs).toLowerCase()), version: 1, text } });
    } else if (doc.text !== text) {
      doc.version++;
      doc.text = text;
      client.versions.set(key, doc.version);
      client.pushed.delete(key);
      client.notify("textDocument/didChange", { textDocument: { uri, version: doc.version }, contentChanges: [{ text }] });
      client.notify("textDocument/didSave", { textDocument: { uri } });
    }
    return client;
  }

  /** Start the right server in the background when the agent first reads a file. */
  warm(abs: string, text: string): void {
    void this.sync(abs, text).catch(() => undefined);
  }

  /** Diagnostics for exactly this content, or undefined when no server answered in time. */
  async diagnostics(abs: string, text: string, timeoutMs = this.config.diagnostics_timeout_ms): Promise<FileDiagnostic[] | undefined> {
    const uri = this.uri(abs);
    const key = normalizeUri(uri);
    const spec = this.spec(abs);
    if (!spec) return undefined;
    // A server that is still starting (or never will) must not hold up an edit.
    const ready = await Promise.race([this.client(spec), new Promise<undefined>((r) => setTimeout(() => r(undefined), timeoutMs).unref())]);
    if (!ready || ready.dead) return undefined;
    let raw: Diagnostic[] | undefined;
    try {
      if (ready.capabilities.diagnosticProvider) {
        await this.sync(abs, text);
        const r = await ready.request<{ kind?: string; items?: Diagnostic[] }>("textDocument/diagnostic", { textDocument: { uri } }, timeoutMs);
        raw = r?.items ?? [];
      } else {
        // Push model: wait for a publish after this change (servers often publish twice; take the latest).
        const pushed = ready.waitForPush(key, timeoutMs);
        await this.sync(abs, text);
        if (!ready.pushed.has(key)) {
          await pushed;
          await new Promise((r) => setTimeout(r, 250));
        }
        raw = ready.pushed.get(key);
      }
    } catch {
      return undefined;
    }
    if (!raw) return undefined;
    return raw.map((d) => ({
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      severity: SEVERITY[d.severity ?? 1],
      message: d.message.replace(/\s+/g, " ").trim(),
      code: d.code !== undefined ? String(d.code) : undefined,
    }));
  }

  private position(abs: string, line: number, column?: number, symbol?: string) {
    const lines = (this.docs.get(normalizeUri(this.uri(abs)))?.text ?? "").split("\n");
    const textLine = lines[line - 1] ?? "";
    let character = column ? column - 1 : textLine.search(/\S/);
    if (symbol) {
      const re = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      const i = textLine.search(re);
      if (i >= 0) character = i;
    }
    return { line: line - 1, character: Math.max(0, character) };
  }

  async locations(kind: "definition" | "references", abs: string, text: string, line: number, column?: number, symbol?: string): Promise<Location[] | undefined> {
    const client = await this.sync(abs, text);
    if (!client) return undefined;
    const params: Record<string, unknown> = { textDocument: { uri: this.uri(abs) }, position: this.position(abs, line, column, symbol) };
    if (kind === "references") params.context = { includeDeclaration: true };
    const r = await client.request<Location | Location[] | Array<{ targetUri: string; targetRange: Location["range"] }> | null>(`textDocument/${kind}`, params, 20_000);
    if (!r) return [];
    const list = Array.isArray(r) ? r : [r];
    return list.map((l) => ("targetUri" in l ? { uri: (l as { targetUri: string }).targetUri, range: (l as { targetRange: Location["range"] }).targetRange } : (l as Location)));
  }

  async hover(abs: string, text: string, line: number, column?: number, symbol?: string): Promise<string | undefined> {
    const client = await this.sync(abs, text);
    if (!client) return undefined;
    const r = await client.request<{ contents?: unknown } | null>("textDocument/hover", { textDocument: { uri: this.uri(abs) }, position: this.position(abs, line, column, symbol) }, 15_000);
    const c = r?.contents;
    if (!c) return "";
    const parts = Array.isArray(c) ? c : [c];
    return parts.map((p) => (typeof p === "string" ? p : (p as { value?: string }).value ?? "")).join("\n").trim();
  }

  async symbols(abs: string, text: string): Promise<Array<{ name: string; kind: number; line: number; depth: number }> | undefined> {
    const client = await this.sync(abs, text);
    if (!client) return undefined;
    const r = await client.request<Array<{ name: string; kind: number; range?: Location["range"]; location?: Location; children?: unknown[] }> | null>("textDocument/documentSymbol", { textDocument: { uri: this.uri(abs) } }, 15_000);
    const out: Array<{ name: string; kind: number; line: number; depth: number }> = [];
    const walk = (items: Array<{ name: string; kind: number; range?: Location["range"]; location?: Location; children?: unknown[] }>, depth: number) => {
      for (const s of items) {
        out.push({ name: s.name, kind: s.kind, line: (s.range ?? s.location?.range)!.start.line + 1, depth });
        if (s.children?.length) walk(s.children as typeof items, depth + 1);
      }
    };
    walk(r ?? [], 0);
    return out;
  }

  relPath(uri: string): string {
    try {
      return toPosix(relative(this.root, fileURLToPath(uri)));
    } catch {
      return uri;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.started.values()].map((c) => c.shutdown()));
  }
}

/** Compact, model-friendly rendering of diagnostics (errors first). */
export function renderDiagnostics(rel: string, diags: FileDiagnostic[], opts: { max?: number; errorsOnly?: boolean } = {}): string {
  const list = diags.filter((d) => (opts.errorsOnly ? d.severity === "error" : d.severity === "error" || d.severity === "warning")).sort((a, b) => (a.severity === b.severity ? a.line - b.line : a.severity === "error" ? -1 : 1));
  const max = opts.max ?? 15;
  const lines = list.slice(0, max).map((d) => `${rel}:${d.line}:${d.column} ${d.severity}${d.code ? ` ${d.code}` : ""}: ${d.message}`);
  if (list.length > max) lines.push(`… ${list.length - max} more`);
  return lines.join("\n");
}
