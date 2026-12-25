// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import * as readline from "node:readline";
import { MAX_HISTORY, PromptHistory } from "./history.js";

export type PromptResult = { kind: "line"; text: string } | { kind: "interrupt" } | { kind: "eof" };

/** Asking one question. Implemented by the plain terminal and by the full-screen workspace. */
export interface PromptIO {
  readonly isTTY: boolean;
  /** Returns null on Ctrl+C or the end of the input. */
  ask(question: string, opts?: { mask?: boolean }): Promise<string | null>;
  /** Pick from a list, or type something else. Returns a choice's key, the typed text, or null. Missing where only lines can be read. */
  choose?(title: string, choices: Choice[], opts?: ChooseOptions): Promise<string | null>;
  /** Pick from a longer list that can be searched and may still be loading. Returns the key of an item, or null. */
  pick?(title: string, items: () => PickItem[], opts?: PickOptions): Promise<string | null>;
  /** Run something that needs the terminal for itself. Missing where nothing has to be put away first. */
  suspend?<T>(run: () => Promise<T>): Promise<T>;
}

export interface Suggestion {
  /** Replaces the text from `from` to the end. */
  value: string;
  label: string;
  hint?: string;
  /** Items of a group that follow each other get one heading. */
  group?: string;
  /** Stays in view below the list, however long that is. */
  pinned?: boolean;
  /** Whether Enter also sends it. */
  send?: boolean;
}
/** What could complete the text typed so far. */
export type Suggest = (text: string) => { from: number; items: Suggestion[] } | undefined;

export interface Choice {
  /** What `choose` returns for it. */
  key: string;
  label: string;
}

export interface ChooseOptions {
  selected?: number;
  /** Says that typing something else is possible, and what it means. */
  typed?: string;
}

export interface PickItem {
  /** What `pick` returns for it. */
  key: string;
  label: string;
  hint?: string;
  group?: string;
  /** Only shown once something is typed. */
  rest?: boolean;
  /** Always in view, and offered when nothing matches what was typed. Comes last. */
  always?: boolean;
}

export interface PickOptions {
  /** The item to start on. */
  selected?: string;
  /** The list may grow until these are done. */
  loading?: Array<Promise<unknown>>;
  /** Allows an answer that isn't in the list, and says what it means. */
  other?: (typed: string) => string;
}

/** The items that contain every word that was typed. */
export function searchItems(items: PickItem[], typed: string): PickItem[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items.filter((i) => !i.rest);
  const found = items.filter((i) => {
    const text = `${i.label} ${i.hint ?? ""} ${i.group ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return found.length ? found : items.filter((i) => i.always);
}

/** Everything an interactive session needs from the keyboard. */
export interface SessionIO extends PromptIO {
  readPrompt(prompt: string, continuation: string, suggest?: Suggest): Promise<PromptResult>;
  /** While the agent works: Ctrl+C or Esc calls `onInterrupt`. Returns a function that stops watching. */
  watchInterrupt(onInterrupt: () => void): () => void;
  /** The code pane, where there is one. */
  code?: CodePane;
  /** Say something short that needn't stay. Missing where everything stays. */
  tell?(text: string): void;
  /** Run a menu whose messages needn't stay when it worked out. Missing where everything stays. */
  aside?<T>(run: () => Promise<T>): Promise<T>;
  /** Show a request that wasn't typed here, such as the one from the command line. */
  echo?(text: string): void;
  /** Whether nothing gets lost by ending the session now. */
  mayExit?(): Promise<boolean>;
}

export interface CodePane {
  open(path: string, line?: number): boolean;
  toggle(): void;
}

/** Where a session's output goes. */
export interface Output {
  write(text: string): void;
  /** Columns available for text. */
  width(): number;
  /** Show that work is going on, and what. Without a text it has ended. */
  busy(text?: string): void;
}

/**
 * Close a prompt and continue on a later tick. Changing the console mode or
 * pausing stdin synchronously inside a key/line handler stalls all further
 * input on Windows consoles (reproduced in the pseudo-terminal e2e tests), so
 * terminal hand-offs always happen outside the handler.
 */
function handOff(close: () => void, then: () => void): void {
  setTimeout(() => {
    close();
    then();
  }, 0);
}

/** Git Bash's mintty without a pseudo-console: stdin is a pipe, but a human is typing. */
export function isMintty(): boolean {
  return !process.stdin.isTTY && !!process.env.MSYSTEM && (process.env.TERM_PROGRAM === "mintty" || /xterm/.test(process.env.TERM ?? ""));
}

/**
 * Terminal input. A fresh readline interface is created per prompt and
 * closed afterwards, so while the agent works the terminal is in a simple
 * raw mode that only listens for Ctrl+C / Esc (typed characters don't
 * scribble over streaming output).
 */
export class TerminalIO implements SessionIO {
  private readonly history = new PromptHistory();
  readonly isTTY = !!process.stdin.isTTY && !!process.stdout.isTTY;
  /** Line mode (no TTY: Git Bash/mintty, scripted input): one persistent reader feeds a queue. */
  private lineReader?: readline.Interface;
  private queue: string[] = [];
  private waiters: Array<(line: string | null) => void> = [];
  private closed = false;
  /** Keys typed while the agent was working; replayed into the next prompt. */
  private typeahead = "";

  constructor() {
    if (!this.isTTY) {
      this.lineReader = readline.createInterface({ input: process.stdin, terminal: false });
      this.lineReader.on("line", (l) => {
        const w = this.waiters.shift();
        if (w) w(l);
        else this.queue.push(l);
      });
      this.lineReader.on("close", () => {
        this.closed = true;
        for (const w of this.waiters.splice(0)) w(null);
      });
    }
  }

  private nextLine(prompt: string, mask = false): Promise<string | null> {
    process.stdout.write(prompt);
    // A terminal like mintty echoes typed input itself; scripted/piped input is echoed for a readable transcript.
    const echo = (l: string) => {
      if (!isMintty()) process.stdout.write((mask ? "*".repeat(l.length) : l) + "\n");
    };
    if (this.queue.length) {
      const l = this.queue.shift()!;
      echo(l);
      return Promise.resolve(l);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) =>
      this.waiters.push((l) => {
        if (l !== null) echo(l);
        resolve(l);
      }),
    );
  }

  close(): void {
    this.lineReader?.close();
  }

  /**
   * Read one message. Lines that arrive within a few milliseconds of each
   * other (a paste) are joined into one message; a trailing backslash
   * continues onto the next line.
   */
  readPrompt(prompt: string, continuation: string, suggest?: Suggest): Promise<PromptResult> {
    if (this.lineReader) return this.readPromptLineMode(prompt, continuation);
    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: this.isTTY,
        history: [...this.history.entries],
        historySize: MAX_HISTORY,
        removeHistoryDuplicates: true,
        completer: (line: string) => {
          const s = suggest?.(line);
          return [s ? s.items.map((i) => line.slice(0, s.from) + i.value) : [], line];
        },
        tabSize: 2,
      });
      const lines: string[] = [];
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const finish = (r: PromptResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (r.kind === "line" && r.text.trim()) this.history.add(r.text);
        // Never remove readline's own 'close' listeners: they detach it from stdin
        // (removing them leaked keypress handlers and crashed on the next Ctrl+C).
        handOff(() => rl.close(), () => resolve(r));
      };
      rl.on("line", (line) => {
        if (/(^|[^\\])\\$/.test(line)) {
          lines.push(line.slice(0, -1));
          rl.setPrompt(continuation);
          rl.prompt();
          return;
        }
        lines.push(line);
        if (timer) clearTimeout(timer);
        // Pasted text that doesn't end with a newline leaves its last line in the editor; Enter sends it all.
        timer = setTimeout(() => !rl.line && finish({ kind: "line", text: lines.join("\n") }), this.isTTY ? 30 : 0);
      });
      rl.on("SIGINT", () => {
        if (settled) return;
        if (rl.line || lines.length) {
          lines.length = 0;
          rl.write("", { ctrl: true, name: "u" });
          process.stdout.write("\n");
          rl.setPrompt(prompt);
          rl.prompt();
        } else finish({ kind: "interrupt" });
      });
      rl.on("close", () => finish(lines.length ? { kind: "line", text: lines.join("\n") } : { kind: "eof" }));
      rl.setPrompt(prompt);
      rl.prompt();
      // Replay what the user typed while Mendit was busy (Enter submits as usual).
      const ahead = this.typeahead;
      this.typeahead = "";
      if (ahead) rl.write(ahead);
    });
  }

  private async readPromptLineMode(prompt: string, continuation: string): Promise<PromptResult> {
    const lines: string[] = [];
    let p = prompt;
    for (;;) {
      const l = await this.nextLine(p);
      if (l === null) return lines.length ? { kind: "line", text: lines.join("\n") } : { kind: "eof" };
      if (/(^|[^\\])\\$/.test(l)) {
        lines.push(l.slice(0, -1));
        p = continuation;
        continue;
      }
      lines.push(l);
      const text = lines.join("\n");
      if (text.trim()) this.history.add(text);
      return { kind: "line", text };
    }
  }

  /** Ask a single question. Returns null on Ctrl+C / EOF. */
  ask(question: string, opts: { mask?: boolean } = {}): Promise<string | null> {
    if (this.lineReader) return this.nextLine(question, opts.mask);
    if (opts.mask && this.isTTY) return this.askMasked(question);
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: this.isTTY });
      let settled = false;
      const done = (v: string | null) => {
        if (settled) return;
        settled = true;
        handOff(() => rl.close(), () => resolve(v));
      };
      rl.on("SIGINT", () => {
        process.stdout.write("\n");
        done(null);
      });
      rl.on("close", () => done(null));
      rl.question(question, (a) => done(a));
    });
  }

  private askMasked(question: string): Promise<string | null> {
    return new Promise((resolve) => {
      const stdin = process.stdin;
      process.stdout.write(question);
      let value = "";
      let settled = false;
      if (!stdin.isRaw) stdin.setRawMode(true);
      stdin.resume();
      const onData = (d: Buffer) => {
        if (settled) return;
        for (const ch of d.toString("utf8")) {
          if (ch === "\r" || ch === "\n") return finish(value);
          if (ch === "\u0003" || ch === "\u0004") return finish(null);
          if (ch === "\u007f" || ch === "\b") {
            if (value.length) {
              value = value.slice(0, -1);
              process.stdout.write("\b \b");
            }
          } else if (ch >= " ") {
            value += ch;
            process.stdout.write("*");
          }
        }
      };
      const finish = (v: string | null) => {
        settled = true;
        process.stdout.write("\n");
        stdin.off("data", onData);
        // Leave raw mode/flow as is: the next prompt (or the exit handler) resets it.
        handOff(() => undefined, () => resolve(v === null ? null : v.trim()));
      };
      stdin.on("data", onData);
    });
  }

  /** While the agent works: Ctrl+C or Esc interrupts. Returns a function that stops watching. */
  watchInterrupt(onInterrupt: () => void): () => void {
    const stdin = process.stdin;
    if (!this.isTTY || !stdin.isTTY) {
      const h = () => onInterrupt();
      process.on("SIGINT", h);
      return () => process.off("SIGINT", h);
    }
    const onData = (d: Buffer) => {
      const s = d.toString("utf8");
      if (s.includes("\u0003") || s === "\u001b") {
        this.typeahead = "";
        onInterrupt();
        return;
      }
      // Keep ordinary typing for the next prompt; drop cursor/function-key sequences.
      for (const ch of s.replace(/\u001b(\[[0-9;?]*[ -/]*[@-~]|O.|.)?/g, "")) {
        if (ch === "\u007f" || ch === "\b") this.typeahead = this.typeahead.slice(0, -1);
        else if (ch === "\r" || ch === "\n" || ch >= " ") this.typeahead += ch === "\n" ? "\r" : ch;
      }
      if (this.typeahead.length > 10_000) this.typeahead = this.typeahead.slice(-10_000);
    };
    if (!stdin.isRaw) stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    // Only detach. Toggling raw mode or pausing stdin here — often from inside
    // this very handler — stalls all later input on Windows consoles (found by
    // the pseudo-terminal e2e tests). The next prompt takes over the mode.
    return () => {
      stdin.off("data", onData);
    };
  }
}
