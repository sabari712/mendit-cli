// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Minimal Language Server Protocol client over stdio (JSON-RPC 2.0, Content-Length framing). */
export interface Position {
  line: number;
  character: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Diagnostic {
  range: Range;
  severity?: 1 | 2 | 3 | 4;
  code?: string | number;
  source?: string;
  message: string;
}
export interface Location {
  uri: string;
  range: Range;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient {
  private proc?: ChildProcess;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private pushWaiters: Array<{ uri: string; resolve: () => void }> = [];
  /** Latest pushed diagnostics per document URI. */
  readonly pushed = new Map<string, Diagnostic[]>();
  /** Current version per document URI; results for older ones are of no use. */
  readonly versions = new Map<string, number>();
  private ready = false;
  private exited: Promise<unknown> = Promise.resolve();
  capabilities: Record<string, unknown> = {};
  dead = false;
  stderrTail = "";

  constructor(
    private readonly command: string[],
    private readonly root: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** Start the server, or fail without leaving a process behind. */
  async start(timeoutMs = 20_000): Promise<void> {
    try {
      await this.initialize(timeoutMs);
    } catch (err) {
      this.proc?.kill();
      throw err;
    }
  }

  private async initialize(timeoutMs: number): Promise<void> {
    const [file, ...args] = this.command;
    this.proc = spawn(file, args, { cwd: this.root, env: this.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.proc.stdout?.on("data", (d: Buffer) => this.onData(d));
    this.proc.stderr?.on("data", (d: Buffer) => (this.stderrTail = (this.stderrTail + d.toString()).slice(-2000)));
    this.proc.on("exit", () => this.onDead(new Error(`language server exited${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").pop()}` : ""}`)));
    this.proc.on("error", (err) => this.onDead(err));
    this.proc.stdin?.on("error", () => undefined);
    this.exited = new Promise((resolve) => this.proc!.once("close", resolve).once("error", resolve));

    const rootUri = pathToFileURL(this.root).href;
    const result = (await this.request(
      "initialize",
      {
        processId: process.pid,
        clientInfo: { name: "mendit", version: "1.0.0" },
        rootUri,
        rootPath: this.root,
        workspaceFolders: [{ uri: rootUri, name: "workspace" }],
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: false, versionSupport: true },
            diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
            hover: { contentFormat: ["plaintext", "markdown"] },
            definition: { linkSupport: false },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
          workspace: { configuration: true, workspaceFolders: true },
          window: { workDoneProgress: false },
        },
      },
      timeoutMs,
    )) as { capabilities?: Record<string, unknown> };
    this.capabilities = result?.capabilities ?? {};
    this.notify("initialized", {});
    this.ready = true;
  }

  private onDead(err: Error): void {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const w of this.pushWaiters.splice(0)) w.resolve();
  }

  private send(msg: Record<string, unknown>): void {
    if (this.dead || !this.proc?.stdin?.writable) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
    this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    if (this.dead) return Promise.reject(new Error("language server is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Resolve when the server next publishes diagnostics for this URI (or after timeoutMs). */
  waitForPush(uri: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const w = { uri, resolve: () => resolve() };
      this.pushWaiters.push(w);
      setTimeout(() => {
        this.pushWaiters = this.pushWaiters.filter((x) => x !== w);
        resolve();
      }, timeoutMs).unref();
    });
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buf.subarray(0, headerEnd).toString("ascii");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      if (this.buf.length < headerEnd + 4 + len) return;
      const body = this.buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString("utf8");
      this.buf = this.buf.subarray(headerEnd + 4 + len);
      try {
        this.onMessage(JSON.parse(body));
      } catch {
        /* ignore malformed message */
      }
    }
  }

  private onMessage(msg: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message: string } }): void {
    if (msg.method && msg.id !== undefined) {
      // Server → client request: answer the few that servers block on.
      let result: unknown = null;
      if (msg.method === "workspace/configuration") result = ((msg.params as { items?: unknown[] })?.items ?? []).map(() => null);
      else if (msg.method === "workspace/workspaceFolders") result = [{ uri: pathToFileURL(this.root).href, name: "workspace" }];
      this.send({ id: msg.id, result });
      return;
    }
    if (msg.method) {
      if (msg.method === "textDocument/publishDiagnostics") {
        const p = msg.params as { uri: string; version?: number; diagnostics: Diagnostic[] };
        const key = normalizeUri(p.uri);
        if ((p.version ?? Infinity) < (this.versions.get(key) ?? 0)) return;
        this.pushed.set(key, p.diagnostics ?? []);
        const ready = this.pushWaiters.filter((w) => w.uri === key);
        this.pushWaiters = this.pushWaiters.filter((w) => w.uri !== key);
        for (const w of ready) w.resolve();
      }
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    }
  }

  /** Ask the server to stop, and make sure that it did. */
  async shutdown(): Promise<void> {
    if (this.dead || !this.proc) return;
    const within = (ms: number) => Promise.race([this.exited, new Promise((r) => setTimeout(r, ms).unref())]);
    if (this.ready) {
      await this.request("shutdown", null, 2000).catch(() => undefined);
      this.notify("exit", null);
      await within(500);
    }
    if (!this.dead) this.proc.kill();
    await within(1000);
  }
}

/** Compare URIs from different sources (servers may percent-encode drive colons or change case on Windows). */
export function normalizeUri(uri: string): string {
  let u = decodeURIComponent(uri);
  if (process.platform === "win32") u = u.toLowerCase();
  return u.replace(/^file:\/\/\/?/, "file:///");
}
