// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripAnsi } from "../util/text.js";
import type { ShellInfo } from "./shell.js";

const WIN = process.platform === "win32";

/**
 * Windows looks for a program in the current folder before PATH, so a cloned
 * repo containing git.exe would get it run as soon as Mendit starts there.
 * This variable turns that off for everything Mendit itself starts.
 */
const NO_CWD_SEARCH = "NoDefaultCurrentDirectoryInExePath";
const cwdSearchDisabledHere = WIN && process.env[NO_CWD_SEARCH] === undefined;
if (cwdSearchDisabledHere) process.env[NO_CWD_SEARCH] = "1";

/** How long to keep reading after a command exits, when a child it left behind holds the output open. */
const DRAIN_MS = 1000;
/** How long a killed command may take to disappear before we stop waiting for it. */
const KILL_WAIT_MS = 5000;

export interface RunOptions {
  command: string;
  cwd: string;
  shell: ShellInfo;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Characters of output kept in memory (head + tail). */
  maxOutputChars: number;
  /** When set, the complete output is streamed to this file. */
  logPath?: string;
  onOutput?: (chunk: string) => void;
  /** Override argv (used by the Docker runtime). */
  argv?: { file: string; args: string[] };
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  output: string;
  truncated: boolean;
  totalChars: number;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  logPath?: string;
}

/** Keeps the first N/3 and last 2N/3 characters of a stream. */
class HeadTailBuffer {
  private head = "";
  private tail = "";
  total = 0;
  constructor(private readonly max: number) {}
  push(s: string) {
    this.total += s.length;
    const headMax = Math.floor(this.max / 3);
    if (this.head.length < headMax) {
      const take = s.slice(0, headMax - this.head.length);
      this.head += take;
      s = s.slice(take.length);
    }
    if (!s) return;
    this.tail += s;
    const tailMax = this.max - headMax;
    if (this.tail.length > tailMax * 2) this.tail = this.tail.slice(-tailMax);
  }
  get truncated() {
    return this.total > this.max;
  }
  toString(): string {
    const tailMax = this.max - Math.floor(this.max / 3);
    if (!this.truncated) return this.head + this.tail;
    const tail = this.tail.slice(-tailMax);
    return `${this.head}\n\n… [${this.total - this.head.length - tail.length} characters of output omitted] …\n\n${tail}`;
  }
}

/**
 * Turns output chunks into clean text. A chunk can stop in the middle of a
 * character, an escape code, or a CRLF, so an unfinished end waits for the next chunk.
 */
class OutputDecoder {
  private readonly utf8 = new StringDecoder("utf8");
  private held = "";
  push(d: Buffer): string {
    const s = this.held + this.utf8.write(d);
    // eslint-disable-next-line no-control-regex
    const cut = s.search(/(?:\r|\x1b(?:\[[0-9;?]{0,64}|\][^\x07\x1b]{0,1024})?)$/);
    this.held = cut < 0 ? "" : s.slice(cut);
    return this.clean(cut < 0 ? s : s.slice(0, cut));
  }
  end(): string {
    const s = this.held + this.utf8.end();
    this.held = "";
    return this.clean(s);
  }
  private clean(s: string): string {
    return stripAnsi(s).replace(/\r\n/g, "\n");
  }
}

/** Sends a child's stdout and stderr to `sink` as clean text. Returns a function that flushes what is still held. */
function readOutput(child: ChildProcess, sink: (text: string) => void): () => void {
  const decoders = [child.stdout, child.stderr].map((stream) => {
    const decoder = new OutputDecoder();
    stream?.on("data", (d: Buffer) => sink(decoder.push(d)));
    return decoder;
  });
  return () => {
    for (const d of decoders) sink(d.end());
  };
}

const taskkill = (pid: number) => ({ file: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), args: ["/pid", String(pid), "/T", "/F"] });

/** Kill a process and all of its children. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (WIN) {
    const { file, args } = taskkill(child.pid);
    spawn(file, args, { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
      setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          /* already gone */
        }
      }, 2000).unref();
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/** Environment that keeps tools non-interactive and output plain. */
export function nonInteractiveEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  // Only Mendit's own lookups change: scripts run through cmd.exe may rely on the current folder.
  if (cwdSearchDisabledHere) delete env[NO_CWD_SEARCH];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    DEBIAN_FRONTEND: "noninteractive",
    PIP_NO_INPUT: "1",
    npm_config_yes: "true",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    MENDIT: "1",
  };
}

export function runProcess(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const failed = (output: string, aborted = false): RunResult => ({ exitCode: null, signal: null, output, truncated: false, totalChars: 0, durationMs: 0, timedOut: false, aborted });
    if (opts.signal?.aborted) return resolvePromise(failed("", true));
    const buf = new HeadTailBuffer(opts.maxOutputChars);
    let log: WriteStream | undefined;
    let logPath = opts.logPath;
    if (logPath) {
      mkdirSync(dirname(logPath), { recursive: true });
      // The log is a convenience: a full disk or bad path must not take the command down with it.
      log = createWriteStream(logPath).on("error", () => (logPath = undefined));
    }
    const file = opts.argv?.file ?? opts.shell.path;
    const args = opts.argv?.args ?? opts.shell.args(opts.command);
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !WIN,
      });
    } catch (err) {
      log?.end();
      return resolvePromise(failed(`Failed to start shell ${file}: ${(err as Error).message}`));
    }

    let timedOut = false;
    let aborted = false;
    const flush = readOutput(child, (s) => {
      if (settled || !s) return;
      buf.push(s);
      log?.write(s);
      opts.onOutput?.(s);
    });

    let drain: NodeJS.Timeout | undefined;
    const kill = () => {
      killTree(child);
      drain ??= setTimeout(() => finish(child.exitCode, child.signalCode), KILL_WAIT_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    const finish = (code: number | null, sig: string | null, errMsg?: string) => {
      if (settled) return;
      flush();
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      if (errMsg) buf.push(`\n${errMsg}`);
      // A child left behind may keep the pipes open; they must not keep Mendit running.
      for (const stream of [child.stdout, child.stderr]) (stream as Partial<Socket> | null)?.unref?.();
      const durationMs = Date.now() - started;
      const done = () =>
        resolvePromise({
          exitCode: code,
          signal: sig,
          output: buf.toString(),
          truncated: buf.truncated,
          totalChars: buf.total,
          durationMs,
          timedOut,
          aborted,
          logPath,
        });
      // The model may read the log as soon as it has the result, so it must be complete by then. Also called when writing failed.
      if (log) log.end(done);
      else done();
    };
    child.on("error", (err) => finish(null, null, `Failed to run command: ${err.message}`));
    // "close" waits for every holder of the output pipe, so `server & echo started` would never finish.
    child.on("exit", (code, sig) => {
      clearTimeout(timer);
      clearTimeout(drain);
      drain = setTimeout(() => finish(code, sig), DRAIN_MS);
    });
    child.on("close", (code, sig) => finish(code, sig));
  });
}

// ---------------------------------------------------------------------------
// Background processes (dev servers, watchers)
// ---------------------------------------------------------------------------

export interface BackgroundProcess {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  child: ChildProcess;
  output: string;
  readOffset: number;
  exitCode: number | null;
  exited: boolean;
}

const MAX_BG_BUFFER = 200_000;

export class ProcessManager {
  private procs = new Map<string, BackgroundProcess>();
  private counter = 0;

  start(opts: Omit<RunOptions, "timeoutMs" | "maxOutputChars" | "onOutput">): BackgroundProcess {
    const id = `bg${++this.counter}`;
    const child = spawn(opts.argv?.file ?? opts.shell.path, opts.argv?.args ?? opts.shell.args(opts.command), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !WIN,
    });
    const proc: BackgroundProcess = { id, command: opts.command, cwd: opts.cwd, startedAt: Date.now(), child, output: "", readOffset: 0, exitCode: null, exited: false };
    const flush = readOutput(child, (s) => {
      proc.output += s;
      if (proc.output.length > MAX_BG_BUFFER) {
        const drop = proc.output.length - MAX_BG_BUFFER;
        proc.output = proc.output.slice(drop);
        proc.readOffset = Math.max(0, proc.readOffset - drop);
      }
    });
    child.on("close", (code) => {
      flush();
      proc.exited = true;
      proc.exitCode = code;
    });
    child.on("error", (err) => {
      proc.output += `\nFailed to start: ${err.message}`;
      proc.exited = true;
    });
    this.procs.set(id, proc);
    return proc;
  }

  get(id: string): BackgroundProcess | undefined {
    return this.procs.get(id);
  }

  list(): BackgroundProcess[] {
    return [...this.procs.values()];
  }

  /** New output since the last read. */
  read(id: string): string | undefined {
    const p = this.procs.get(id);
    if (!p) return undefined;
    const out = p.output.slice(p.readOffset);
    p.readOffset = p.output.length;
    return out;
  }

  kill(id: string): boolean {
    const p = this.procs.get(id);
    if (!p) return false;
    if (!p.exited) killTree(p.child);
    return true;
  }

  killAll(): void {
    for (const p of this.procs.values()) if (!p.exited) killTree(p.child);
  }

  /** Synchronous variant for process 'exit' handlers (async work can't run there). */
  killAllSync(): void {
    for (const p of this.procs.values()) {
      if (p.exited || p.child.pid === undefined) continue;
      try {
        if (WIN) {
          const { file, args } = taskkill(p.child.pid);
          spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
        } else process.kill(-p.child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}
