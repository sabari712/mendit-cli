// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { resolve } from "node:path";
import { listFiles, renderTree } from "../../workspace/files.js";
import { formatDuration, plural } from "../../util/text.js";
import { copyWithSystem } from "../clipboard.js";
import type { PromptHistory } from "../history.js";
import { fileSuggestions } from "../suggest.js";
import { searchItems, type Choice, type ChooseOptions, type CodePane, type Output, type PickItem, type PickOptions, type PromptResult, type SessionIO, type Suggest, type Suggestion } from "../terminal.js";
import { title, type Theme } from "../theme.js";
import { TextBuffer } from "./buffer.js";
import { cells, emphasize, fit, paint, textOf, widthOf, wrapCells, type Cell } from "./cells.js";
import { CodeView } from "./code-view.js";
import { CommandPanel } from "./command-panel.js";
import { randomTip, tipLine, type HomeInfo } from "./home.js";
import { KeyDecoder, type InputEvent, type KeyPress, type MouseEvent } from "./keys.js";
import { Screen, type Cursor } from "./screen.js";
import { Transcript } from "./transcript.js";

/** What the workspace needs from the running session. */
export interface Session {
  /** Project and branch, for the top row. */
  title: string;
  /** The folder and branch, for the start screen. */
  place: string;
  /** Mode, model, context, cost. The first ones are kept when space is short. */
  status(): string[];
  /** Where the model runs, e.g. "Ollama, on this computer". */
  provider(): string;
  /** F2, or a click on the model. */
  changeModel(): void;
  /** Whether a request only opens a menu, so that it needn't be shown in the conversation. */
  opensMenu(text: string): boolean;
  /** Shift+Tab. */
  cycleMode(): void;
  /** The user saved a file in the editor. */
  saved(rel: string): void;
}

/** Something that waits for the user: a request, an answer, or a choice. */
interface Question {
  kind: "prompt" | "ask" | "choose" | "pick";
  label: string;
  buffer: TextBuffer;
  mask?: boolean;
  suggest?: Suggest;
  choices?: Choice[];
  /** What typing means while there is a list; without it only the list can be used. */
  typed?: string;
  /** Asked by the workspace itself, about a file; the code stays in view. */
  own?: boolean;
  selected: number;
  /** The selected item of a list that may still grow. */
  at?: string;
  loading?: boolean;
  /** Keys before this moment were meant for something else. */
  since: number;
  done(answer: string | null): void;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
type Pane = "chat" | "code" | "terminal";

const SPLIT_FROM = 100;
const MAX_INPUT_ROWS = 8;
/** Share of the right side for the terminal panel. Ctrl+T goes through them. */
const TERMINAL_SIZES = [0.34, 0.75, 0];
const MAX_LIST_ROWS = 8;
const MAX_PICK_ROWS = 16;
const HOME_WIDTH = 80;
/** A question that appears while someone is typing doesn't take the next keys as its answer. */
const SETTLE_MS = 600;
const ESCAPE_MS = 40;
const FRAME_MS = 25;

/**
 * The full-screen interface: the conversation on the left, files and command
 * output on the right, and one input box below that always takes text, also
 * while Mendit works. It only draws and reads keys; the session drives it
 * through the same interfaces as the plain terminal.
 */
export class Workspace implements SessionIO, Output, CodePane {
  readonly isTTY = true;
  readonly code = this;
  readonly files: CodeView;
  readonly commands: CommandPanel;
  private readonly chat = new Transcript();
  private readonly screen: Screen;
  private readonly keys = new KeyDecoder();
  private questions: Question[] = [];
  /** What is typed while nothing is asked. */
  private draft = new TextBuffer();
  private queue: string[] = [];
  private interrupt?: () => void;
  /** The one that was already used, so that pressing Escape again does nothing worse. */
  private interrupted?: () => void;
  private work?: string;
  private turnStart?: number;
  private focus: "input" | "code" = "input";
  private split = true;
  private onlyCode = false;
  private terminalSize = 0;
  private up = 0;
  private chatHeight = 0;
  private missed = 0;
  private flash?: { text: string; until: number };
  private historyAt = -1;
  private beforeHistory = "";
  private dismissed?: string;
  private panes: Partial<Record<Pane, Rect>> = {};
  private selection?: { pane: Rect; from: Cursor; to: Cursor };
  private painted: Cell[][] = [];
  private lastTyped = 0;
  private timers: NodeJS.Timeout[] = [];
  private frameTimer?: NodeJS.Timeout;
  private escapeTimer?: NodeJS.Timeout;
  private tree: string[] = [];
  private projectFiles: string[] = [];
  /** The start screen, until the first request. */
  private home?: HomeInfo;
  private readonly tip = randomTip();
  private inMenu = false;
  /** What a click on the last drawn screen does. */
  private clicks: Array<{ x: number; y: number; w: number; run: () => void }> = [];
  private running = false;
  private ended = false;
  private session?: Session;
  private readonly onData = (d: Buffer) => this.receive(d);
  private readonly onResize = () => this.draw();
  private readonly onCrash = (err: Error) => {
    this.stop();
    process.stderr.write(`Mendit crashed: ${err.stack ?? err.message}\nYour session log is kept in ~/.mendit/sessions.\n`);
    process.exit(5);
  };
  private readonly onSignal = (_name: string, number: number) => {
    this.stop();
    process.exit(128 + number);
  };
  /** Node prints warnings straight to the terminal. */
  private readonly onWarning = () =>
    void setTimeout(() => {
      this.screen.refresh();
      this.draw();
    }, 50).unref();

  constructor(
    private readonly t: Theme,
    readonly root: string,
    private readonly history: PromptHistory,
    private readonly o: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream; mouse: boolean },
  ) {
    this.screen = new Screen(o.stdout, o.mouse);
    this.files = new CodeView(t, root);
    this.commands = new CommandPanel(t);
  }

  // ---- life ---------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.screen.enter();
    this.listen();
    this.timers = [setInterval(() => this.interrupt && this.draw(), 100), setInterval(() => this.files.poll() && this.draw(), 1000)];
    process.on("uncaughtException", this.onCrash).on("warning", this.onWarning);
    for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, this.onSignal);
    this.draw();
  }

  /** Leave the full screen. The end of the conversation stays readable in the normal terminal. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.ended = true;
    process.off("uncaughtException", this.onCrash).off("warning", this.onWarning);
    for (const s of ["SIGTERM", "SIGHUP"] as const) process.off(s, this.onSignal);
    for (const t of this.timers.splice(0)) clearInterval(t);
    clearTimeout(this.frameTimer);
    clearTimeout(this.escapeTimer);
    this.frameTimer = undefined;
    this.o.stdin.off("data", this.onData);
    this.o.stdout.off("resize", this.onResize);
    this.screen.leave();
    this.o.stdout.write(`${this.chat.tail(400).map(paint).join("\n").trimEnd()}\n`);
  }

  async suspend<T>(run: () => Promise<T>): Promise<T> {
    this.running = false;
    this.o.stdin.off("data", this.onData);
    this.o.stdout.off("resize", this.onResize);
    this.screen.leave();
    // On a later tick, because Windows consoles stall when the mode changes inside a key handler.
    await new Promise((r) => setTimeout(r, 0));
    this.o.stdin.setRawMode(false);
    this.o.stdin.pause();
    try {
      return await run();
    } finally {
      this.running = true;
      this.screen.enter();
      this.listen();
      this.draw();
    }
  }

  private listen(): void {
    this.o.stdin.setRawMode(true);
    this.o.stdin.resume();
    this.o.stdin.on("data", this.onData);
    this.o.stdout.on("resize", this.onResize);
  }

  /** Begin with the title in the middle of the screen. */
  showHome(info: HomeInfo): void {
    this.home = info;
    this.draw();
  }
  get atHome(): boolean {
    return !!this.home;
  }

  connect(session: Session): void {
    this.session = session;
    if (this.home) this.home = { ...this.home, place: session.place };
    void this.listProject();
    this.draw();
  }

  /** Empty the conversation, for a new session. */
  clear(): void {
    this.chat.clear();
    this.up = 0;
    this.missed = 0;
  }

  private async listProject(): Promise<void> {
    const { files } = await listFiles(this.root, { max: 20_000 }).catch(() => ({ files: [] as string[] }));
    this.projectFiles = files;
    this.tree = renderTree(files, { maxDepth: 2, maxEntriesPerDir: 30 }).split("\n");
    this.draw();
  }

  // ---- output ---------------------------------------------------------------

  write(text: string): void {
    if (this.ended) return void this.o.stdout.write(text);
    const width = this.chatWidth();
    const before = this.up ? this.chat.height(width) : 0;
    this.chat.write(text);
    if (this.up) {
      // Someone reading further up stays where they are.
      const more = this.chat.height(width) - before;
      this.up += more;
      this.missed += more;
    }
    this.draw();
  }

  width(): number {
    return Math.min(this.chatWidth(), 120);
  }

  busy(text?: string): void {
    this.work = text;
    this.draw();
  }

  /** Write on lines of its own. */
  private say(text: string): void {
    this.write(`${this.chat.atLineStart ? "" : "\n"}${text}\n`);
  }

  /** Something short: on the start screen it goes away by itself, otherwise it is part of the conversation. */
  tell(text: string): void {
    if (this.home) this.notify(text);
    else this.say(text);
  }

  /** On the start screen, what a menu writes is taken away again when it worked out. */
  async aside<T>(run: () => Promise<T>): Promise<T> {
    const mark = this.home && this.chat.mark();
    this.inMenu = true;
    const result = await run().finally(() => (this.inMenu = false));
    if (mark !== undefined && this.home && result) {
      this.chat.rewind(mark);
      this.draw();
    }
    return result;
  }

  /** A short message in the status line. */
  notify(text: string): void {
    this.flash = { text, until: Date.now() + 3000 };
    setTimeout(() => this.draw(), 3050).unref();
    this.draw();
  }

  // ---- code pane --------------------------------------------------------------

  open(path: string, line?: number): boolean {
    const ok = this.files.open(resolve(this.root, path), { line });
    if (!this.codeVisible()) this.toggle();
    this.draw();
    return ok;
  }

  toggle(): void {
    if (this.home) {
      this.home = undefined;
      this.split = true;
      this.onlyCode = !this.wide();
    } else if (this.wide()) this.split = !this.split;
    else this.onlyCode = !this.onlyCode;
    if (!this.codeVisible()) this.focus = "input";
    this.up = 0;
    this.missed = 0;
    this.draw();
  }

  /** Whether the output of commands can be seen in its own panel. */
  get terminalVisible(): boolean {
    return this.codeVisible() && TERMINAL_SIZES[this.terminalSize] > 0 && this.screen.rows >= 20;
  }

  /** Whether files Mendit touches may take over the pane: not while the user is reading or editing one. */
  get following(): boolean {
    return this.focus !== "code" && !this.files.editing;
  }

  redraw(): void {
    this.draw();
  }

  private wide(): boolean {
    return this.screen.cols >= SPLIT_FROM;
  }
  private codeVisible(): boolean {
    return !this.home && (this.wide() ? this.split : this.onlyCode);
  }
  /** Columns of the left side, up to the line in the middle. */
  private leftWidth(): number {
    const { cols } = this.screen;
    return this.wide() && this.split ? Math.max(44, Math.floor(cols * 0.46)) : cols;
  }
  /** Columns for text in it. */
  private chatWidth(): number {
    return this.leftWidth() - 2;
  }

  // ---- questions ---------------------------------------------------------------

  readPrompt(_prompt: string, _continuation: string, suggest?: Suggest): Promise<PromptResult> {
    this.turnStart = undefined;
    const next = this.queue.shift();
    if (next !== undefined) {
      this.history.add(next);
      if (!this.session?.opensMenu(next)) this.echo(next);
      return Promise.resolve({ kind: "line", text: next });
    }
    return new Promise((done) => {
      const buffer = this.draft;
      this.draft = new TextBuffer();
      this.push({
        kind: "prompt",
        label: "",
        buffer,
        suggest,
        done: (text) => {
          if (text === null) return done({ kind: "eof" });
          if (text === "") return done({ kind: "interrupt" });
          this.history.add(text);
          if (!this.session?.opensMenu(text)) this.echo(text);
          done({ kind: "line", text });
        },
      });
    });
  }

  ask(question: string, opts: { mask?: boolean } = {}): Promise<string | null> {
    return new Promise((done) => {
      // Lines before the last one are information; the last one is what is asked.
      const lines = question.replace(/\s+$/, "").split("\n");
      let label = lines.pop()!.trim();
      if (widthOf(cells(label)) > this.screen.cols - 8) {
        lines.push(label);
        label = "Your answer";
      }
      if (lines.length) this.say(lines.join("\n"));
      this.push({
        kind: "ask",
        label,
        buffer: new TextBuffer(),
        mask: opts.mask,
        done: (text) => {
          const shown = text === null ? this.t.dim("(cancelled)") : opts.mask ? "*".repeat(Math.min(text.length, 24)) : text;
          this.say(`${label} ${shown}`);
          done(text);
        },
      });
    });
  }

  choose(title: string, choices: Choice[], opts: ChooseOptions = {}): Promise<string | null> {
    return this.list(title, choices, opts).then((answer) => {
      const c = choices.find((x) => x.key === answer);
      this.say(`${this.t.dim(this.t.sym.arrow)} ${answer === null ? this.t.dim("stopped") : (c?.label ?? answer)}`);
      return answer;
    });
  }

  pick(label: string, items: () => PickItem[], opts: PickOptions = {}): Promise<string | null> {
    return new Promise((done) => {
      const question = this.push({
        kind: "pick",
        label,
        buffer: new TextBuffer(),
        at: opts.selected,
        loading: !!opts.loading?.length,
        suggest: (text) => {
          const hits = searchItems(items(), text);
          // Something that loads later must not push the selection to another item.
          const at = hits[question.selected];
          if (question.at === undefined && at && !at.always) question.at = at.key;
          const found = hits.map((i) => ({ value: i.key, label: i.label, hint: i.hint, group: i.group, pinned: i.always }));
          const typed = text.trim();
          const exact = found.some((i) => i.label === typed);
          return { from: 0, items: typed && opts.other && !exact ? [...found, { value: typed, label: opts.other(typed) }] : found };
        },
        done,
      });
      void Promise.allSettled((opts.loading ?? []).map((p) => p.finally(() => this.draw()))).then(() => {
        question.loading = false;
        this.draw();
      });
    });
  }

  private list(title: string, choices: Choice[], opts: ChooseOptions & { own?: boolean }): Promise<string | null> {
    return new Promise((done) => this.push({ kind: "choose", label: title, buffer: new TextBuffer(), choices, ...opts, done }));
  }

  private push(q: Omit<Question, "selected" | "since"> & { selected?: number }): Question {
    const asked = q.kind !== "prompt" && !q.own;
    // Nobody is surprised by the questions of a menu they opened.
    const question = { selected: 0, ...q, since: asked && !this.inMenu && Date.now() - this.lastTyped < 1500 ? Date.now() + SETTLE_MS : 0 };
    if (!q.own && this.question?.own) {
      // What the user is doing in the workspace comes first; this is next.
      this.questions.splice(this.questions.findIndex((x) => x.own), 0, question);
      this.draw();
      return question;
    }
    this.questions.push(question);
    this.historyAt = -1;
    this.dismissed = undefined;
    // Someone reading or editing a file isn't pulled away from it, except by a question.
    if (this.focus === "code" && !q.own && (!asked || this.files.editing)) {
      if (asked) this.notify("Mendit has a question. Press Esc to answer it.");
    } else {
      this.focus = "input";
      if (asked) this.onlyCode = false;
    }
    if (asked) {
      this.up = 0;
      this.missed = 0;
    }
    this.draw();
    return question;
  }

  private answer(value: string | null): void {
    const q = this.questions.pop();
    this.historyAt = -1;
    this.dismissed = undefined;
    if (q?.own && this.question && this.question.kind !== "prompt") this.question.since = Date.now() + SETTLE_MS;
    q?.done(value);
    this.draw();
  }

  echo(text: string): void {
    const { t } = this;
    // What was said on the start screen is over with it.
    if (this.home) this.home = this.flash = undefined;
    this.say(`${this.chat.empty ? "" : "\n"}${t.accentBold(t.sym.prompt)} ${t.bold(text.replace(/\n/g, "\n  "))}`);
  }

  /** Ask before edits that aren't saved are lost. */
  async mayExit(): Promise<boolean> {
    const { unsaved } = this.files;
    if (!unsaved.length) return true;
    const choices = [{ key: "save", label: "Save and exit" }, { key: "drop", label: "Exit without saving" }, { key: "back", label: "Stay" }];
    const a = await this.list(`${unsaved.join(", ")} ${unsaved.length > 1 ? "have" : "has"} changes that aren't saved.`, choices, { own: true });
    if (a === "drop") return true;
    if (a !== "save") return false;
    try {
      if (await this.files.saveAll()) return true;
      this.say(this.t.yellow(`${this.t.sym.warn} ${this.files.current?.rel} was changed by something else, so it wasn't saved. Press Tab, then Ctrl+S, to decide.`));
    } catch (err) {
      this.say(this.t.red(`${this.t.sym.fail} Could not save: ${(err as Error).message}`));
    }
    return false;
  }

  watchInterrupt(onInterrupt: () => void): () => void {
    this.interrupt = onInterrupt;
    this.turnStart ??= Date.now();
    this.draw();
    return () => {
      if (this.interrupt === onInterrupt) this.interrupt = undefined;
      this.draw();
    };
  }

  private get question(): Question | undefined {
    return this.questions.at(-1);
  }
  private get buffer(): TextBuffer {
    return this.question?.buffer ?? this.draft;
  }

  private suggestions(): { from: number; items: Suggestion[] } | undefined {
    const q = this.question;
    const text = this.buffer.text;
    if (!q?.suggest || (q.kind === "prompt" && text === this.dismissed) || this.historyAt >= 0) return undefined;
    if (this.buffer.row < this.buffer.lines.length - 1 || this.buffer.col < this.buffer.line.length) return undefined;
    const s = q.suggest(text);
    if (!s?.items.length) return undefined;
    if (q.at !== undefined) {
      const i = s.items.findIndex((x) => x.value === q.at);
      if (i >= 0) q.selected = i;
    }
    // Nothing left to complete.
    if (q.kind === "prompt" && s.items.length === 1 && text.slice(s.from) === s.items[0].value.trimEnd()) return undefined;
    return s;
  }

  // ---- keys ----------------------------------------------------------------------

  receive(data: Buffer | string): void {
    clearTimeout(this.escapeTimer);
    for (const e of this.keys.push(data)) this.handle(e);
    // A lone Escape looks like the start of a longer sequence until nothing follows.
    if (this.keys.waiting) {
      this.escapeTimer = setTimeout(() => {
        for (const e of this.keys.flush()) this.handle(e);
      }, ESCAPE_MS);
    }
  }

  private handle(e: InputEvent): void {
    if (e.type === "mouse") this.mouse(e);
    else {
      this.selection = undefined;
      // What is typed while nothing is asked must not become the answer to a question that appears now.
      if (!this.question || this.focus === "code") this.lastTyped = Date.now();
      if (e.type === "text") this.typed(e.text, !!e.pasted);
      else this.press(e);
    }
    this.draw();
  }

  private typed(text: string, pasted: boolean): void {
    if (this.focus === "code") {
      if (this.files.editing) return this.files.type(text);
      const [first = "", ...rest] = pasted ? "" : text;
      this.codeCommand(first);
      if (rest.length) this.typed(rest.join(""), false);
      return;
    }
    const q = this.question;
    if (q && Date.now() < q.since) return;
    if (q?.kind === "choose") {
      const picked = this.buffer.empty && !pasted && /^[1-9]$/.test(text) ? q.choices![Number(text) - 1] : undefined;
      if (picked) return this.answer(picked.key);
      if (!q.typed) return;
    }
    this.buffer.insert(q?.mask ? text.replace(/\s/g, "") : this.oneLine ? text.replace(/\s+/g, " ") : text);
    this.historyAt = -1;
    if (q && q.kind !== "choose") {
      q.selected = 0;
      q.at = undefined;
    }
  }

  private press(k: KeyPress): void {
    if (k.ctrl && k.name === "c") return this.cancel();
    if (k.ctrl && k.name === "o") return this.toggle();
    if (k.ctrl && k.name === "t") return this.resizeTerminal();
    if (k.ctrl && k.name === "p") return this.pickFile();
    if (k.ctrl && k.name === "l") return this.screen.refresh();
    if (k.name === "f2") return this.changeModel();
    if (this.focus === "code") return this.pressInCode(k);

    const q = this.question;
    if (q && Date.now() < q.since) return;
    const s = this.suggestions();
    const items = q?.kind === "choose" ? (this.buffer.empty ? q.choices! : undefined) : s?.items;
    switch (k.name) {
      case "escape":
        if (q?.kind === "prompt") {
          if (s) this.dismissed = this.buffer.text;
        } else if (q) this.answer(null);
        else this.cancel(true);
        return;
      case "up":
      case "down": {
        const by = k.name === "up" ? -1 : 1;
        if (k.ctrl || k.shift) return this.scrollChat(-by * 3);
        if (q && items) this.select((q.selected + by + items.length) % items.length, s);
        else if (!this.buffer.key(k)) this.recall(-by);
        return;
      }
      case "pageup":
      case "pagedown":
        return this.scrollChat((k.name === "pageup" ? 1 : -1) * Math.max(1, this.chatHeight - 2));
      case "tab":
        if (k.shift) {
          if (q?.kind === "prompt") this.session?.cycleMode();
          else this.notify("The mode can be changed when Mendit is waiting for you.");
        } else if (q?.kind === "pick" && !q.own) return;
        else if (s && q) this.complete(s, q.selected);
        else if (this.codeVisible()) this.focus = "code";
        return;
      case "enter":
        return this.enter(k, s);
      case "j":
        if (k.ctrl) return this.newline();
        break;
      case "d":
        if (k.ctrl && this.buffer.empty) return q ? this.answer(null) : undefined;
        if (k.ctrl) return void this.buffer.key({ type: "key", name: "delete" });
        break;
      case "z":
        if (k.ctrl) return void this.buffer.undo();
        break;
    }
    if (this.buffer.key(k)) this.historyAt = -1;
  }

  private select(i: number, s: ReturnType<Workspace["suggestions"]>): void {
    const q = this.question!;
    q.selected = i;
    if (q.kind === "pick") q.at = s?.items[i].value;
  }

  private enter(k: KeyPress, s: ReturnType<Workspace["suggestions"]>): void {
    const q = this.question;
    const { buffer } = this;
    if (q?.kind === "choose") return this.answer(buffer.empty ? q.choices![q.selected].key : buffer.text.trim());
    if (q?.kind === "pick") return s ? this.answer(s.items[q.selected]?.value ?? null) : undefined;
    if (k.shift || k.alt || k.ctrl) return this.newline();
    // A backslash at the end continues on a new line, as in the plain terminal.
    if (buffer.col === buffer.line.length && /(^|[^\\])\\$/.test(buffer.line) && !q?.mask) {
      buffer.key({ type: "key", name: "backspace" });
      return buffer.insert("\n");
    }
    if (q?.kind === "ask") return this.answer(buffer.text.trim());
    if (q && s && !this.complete(s, q.selected).send) return;
    const text = buffer.text.trim();
    if (!text) return;
    if (q) return this.answer(text);
    // Mendit is busy: it is sent when this turn is over.
    this.queue.push(text);
    this.draft = new TextBuffer();
  }

  /** Questions with a short answer stay on one line. */
  private get oneLine(): boolean {
    const q = this.question;
    return !!q && (q.kind === "choose" || q.kind === "pick" || !!q.mask || !!q.own);
  }
  private newline(): void {
    if (!this.oneLine) this.buffer.insert("\n");
  }

  private complete(s: { from: number; items: Suggestion[] }, selected: number): Suggestion {
    const item = s.items[Math.min(selected, s.items.length - 1)];
    this.buffer.set(this.buffer.text.slice(0, s.from) + item.value);
    // After "add " the next word can be suggested right away.
    if (!item.value.endsWith(" ")) this.dismissed = this.buffer.text;
    return item;
  }

  private changeModel(): void {
    const q = this.question;
    if (q?.kind === "prompt") this.session?.changeModel();
    else if (q?.kind === "pick" && !q.own) this.answer(null);
    else if (!q && this.session) this.notify("The model can be changed when Mendit is waiting for you.");
  }

  /** Go through earlier requests. */
  private recall(by: number): void {
    if (this.question && this.question.kind !== "prompt") return;
    const { entries } = this.history;
    const to = Math.max(-1, Math.min(this.historyAt + by, entries.length - 1));
    if (to === this.historyAt) return;
    if (this.historyAt < 0) this.beforeHistory = this.buffer.text;
    this.historyAt = to;
    this.buffer.set(to < 0 ? this.beforeHistory : entries[to]);
  }

  private resizeTerminal(): void {
    if (!this.codeVisible()) {
      this.toggle();
      this.terminalSize = 0;
    } else this.terminalSize = (this.terminalSize + 1) % TERMINAL_SIZES.length;
    if (!this.commands.used) this.notify("The terminal panel opens when a command runs. Try !git status");
  }

  /** Ctrl+C, and Escape while Mendit works. */
  private cancel(byEscape = false): void {
    if (this.focus === "code" && this.files.editing) return this.leaveEditing();
    this.focus = "input";
    const q = this.question;
    if (q && q.kind !== "prompt") return this.answer(null);
    if (this.interrupt) {
      if (byEscape && this.interrupted === this.interrupt) return;
      this.interrupted = this.interrupt;
      // Whatever was waiting to be sent comes back, so that nothing is sent by surprise.
      if (this.queue.length) this.draft.set([...this.queue.splice(0), this.draft.text].filter(Boolean).join("\n"));
      return this.interrupt();
    }
    if (!this.buffer.empty) return this.buffer.set("");
    if (q) this.answer("");
  }

  private pressInCode(k: KeyPress): void {
    if (k.ctrl && k.name === "s") return void this.save();
    if (k.name === "escape") {
      if (this.files.editing) this.leaveEditing();
      else this.focus = "input";
      return;
    }
    if (this.files.key(k)) return;
    if (k.name === "tab") this.focus = "input";
    else if (k.name === "enter") this.edit();
  }

  /** Single letters while looking at a file. */
  private codeCommand(text: string): void {
    switch (text) {
      case "e":
      case "i":
        return this.edit();
      case "n":
        return this.found(this.files.find(undefined));
      case "/":
        return void this.push({
          kind: "ask",
          label: "Find (or :line)",
          buffer: new TextBuffer(),
          own: true,
          done: (query) => {
            this.focus = "code";
            if (query) this.found(this.files.find(query));
          },
        });
      case "]":
        return this.files.step(1);
      case "[":
        return this.files.step(-1);
      case "c":
        return void (this.files.nextChange(1) || this.notify("Nothing was changed in this file."));
      case "C":
        return void (this.files.nextChange(-1) || this.notify("Nothing was changed in this file."));
      case "x":
        if (this.files.current?.dirty) return this.leaveEditing();
        this.files.close();
        return;
    }
  }

  private found(ok: boolean): void {
    if (!ok) this.notify("Not found.");
  }

  private edit(): void {
    if (this.files.editable) this.files.editing = true;
  }

  private async save(): Promise<void> {
    try {
      const file = this.files.current?.rel;
      let result = await this.files.save();
      if (result === "conflict") {
        const a = await this.list(`${file} was changed by something else in the meantime.`, [{ key: "keep", label: "Don't save yet" }, { key: "over", label: "Save my version over it" }, { key: "drop", label: "Drop my changes and show the new version" }], { own: true });
        this.focus = "code";
        if (a === "over") result = await this.files.save(true);
        else if (a === "drop") this.files.discard();
      }
      if (result === "saved") {
        this.notify(`Saved ${file}`);
        if (file) this.session?.saved(file);
      } else if (result === "unchanged") this.notify("Nothing to save.");
    } catch (err) {
      this.notify(`Could not save: ${(err as Error).message}`);
    }
    this.draw();
  }

  private leaveEditing(): void {
    if (!this.files.current?.dirty) {
      this.files.editing = false;
      return;
    }
    void this.list(`Save your changes to ${this.files.current.rel}?`, [{ key: "save", label: "Save" }, { key: "drop", label: "Drop them" }, { key: "back", label: "Keep editing" }], { own: true }).then(async (a) => {
      this.focus = "code";
      if (a === "save") await this.save();
      else if (a === "drop") this.files.discard();
      if (a === "save" || a === "drop") this.files.editing = !!this.files.current?.dirty;
      this.draw();
    });
  }

  private pickFile(): void {
    if (this.question?.kind === "pick") return this.answer(null);
    if (this.question?.own) return;
    void this.listProject();
    this.push({
      kind: "pick",
      own: true,
      label: "Open file",
      buffer: new TextBuffer(),
      suggest: (text) => ({ from: 0, items: fileSuggestions(this.projectFiles, text) }),
      done: (file) => {
        if (!file) return;
        this.open(file);
        this.focus = "code";
      },
    });
  }

  // ---- mouse ------------------------------------------------------------------------

  private mouse(e: MouseEvent): void {
    const at = (Object.entries(this.panes) as Array<[Pane, Rect]>).find(([, r]) => e.x >= r.x && e.x < r.x + r.w && e.y >= r.y && e.y < r.y + r.h);
    if (e.action === "wheelup" || e.action === "wheeldown") {
      const by = e.action === "wheelup" ? 1 : -1;
      const pane = at?.[0] ?? (this.onlyCode && !this.wide() ? "code" : "chat");
      if (pane === "code") this.files.scroll(-by * 3);
      else if (pane === "terminal") this.commands.scroll(by * 3);
      else if (this.question?.kind === "pick") {
        const s = this.suggestions();
        if (s) this.select(Math.max(0, Math.min(this.question.selected - by, s.items.length - 1)), s);
      } else this.scrollChat(by * 3);
      return;
    }
    if (e.action === "down") {
      this.selection = undefined;
      const target = this.clicks.find((c) => e.y === c.y && e.x >= c.x && e.x < c.x + c.w);
      if (target) return target.run();
      const code = this.panes.code;
      if (code && e.y === code.y - 1 && e.x >= code.x) {
        this.files.clickTab(e.x - code.x);
        this.focus = "code";
        return;
      }
      if (!at) return void (this.focus = "input");
      this.selection = { pane: at[1], from: { x: e.x, y: e.y }, to: { x: e.x, y: e.y } };
      this.focus = at[0] === "code" && !this.question?.own ? "code" : "input";
      if (at[0] === "code") this.files.click(e.x - at[1].x, e.y - at[1].y);
      return;
    }
    const s = this.selection;
    if (!s) return;
    s.to = { x: Math.max(s.pane.x, Math.min(e.x, s.pane.x + s.pane.w - 1)), y: Math.max(s.pane.y, Math.min(e.y, s.pane.y + s.pane.h - 1)) };
    if (e.action !== "up") return;
    if (s.from.x === s.to.x && s.from.y === s.to.y) this.selection = undefined;
    else this.copy(this.selectedText());
  }

  /** The selected columns of each row. */
  private selected(): Array<{ y: number; from: number; to: number }> {
    const s = this.selection;
    if (!s) return [];
    const [a, b] = s.from.y < s.to.y || (s.from.y === s.to.y && s.from.x <= s.to.x) ? [s.from, s.to] : [s.to, s.from];
    return Array.from({ length: b.y - a.y + 1 }, (_, i) => ({ y: a.y + i, from: i ? s.pane.x : a.x, to: a.y + i === b.y ? b.x + 1 : s.pane.x + s.pane.w }));
  }

  private selectedText(): string {
    return this.selected()
      .map(({ y, from, to }) => textOf(fit(this.painted[y] ?? [], to - from, from)).trimEnd())
      .join("\n")
      .trim();
  }

  copy(text: string): void {
    if (!text) return;
    this.screen.copy(text);
    copyWithSystem(text);
    this.notify(`Copied ${plural(text.length, "character")}`);
  }

  private scrollChat(by: number): void {
    const most = Math.max(0, this.chat.height(this.chatWidth()) - this.chatHeight);
    this.up = Math.max(0, Math.min(this.up + by, most));
    if (!this.up) this.missed = 0;
  }

  // ---- drawing -------------------------------------------------------------------------

  private draw(): void {
    if (!this.running || this.frameTimer) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      if (!this.running) return;
      const { rows, cursor } = this.compose();
      this.screen.paint(rows.map(paint), cursor);
    }, FRAME_MS);
  }

  /** Everything on the screen, as rows of exactly the screen's width. */
  compose(): { rows: Cell[][]; cursor?: Cursor } {
    this.clicks = [];
    const start = this.home && this.composeHome(this.home);
    if (start) return start;
    const { t } = this;
    const { cols, rows: height } = this.screen;
    const input = this.composeInput(cols);
    const body = Math.max(1, height - input.rows.length - 2); // title above, status below
    const codeOnly = !this.wide() && this.onlyCode;
    const split = this.wide() && this.split;
    const leftW = this.leftWidth();
    const rightX = split ? leftW + 1 : 0;
    const rightW = split ? cols - rightX : cols;
    this.panes = {};

    const margin = (rows: Cell[][]) => rows.map((r) => (r.length ? [...cells(" "), ...r] : r));
    const under = this.composeList((codeOnly ? cols : leftW) - 2, Math.max(1, Math.floor((height - 5) * 0.7)));
    const list = margin(under.rows);
    const chatH = Math.max(0, body - list.length);
    this.clickable(under.targets, 0, 1 + chatH, codeOnly ? cols : leftW);
    let left: Cell[][] = [];
    if (!codeOnly) {
      this.chatHeight = chatH;
      this.scrollChat(0);
      const shown = margin(this.chat.rows(this.chatWidth(), chatH, this.up));
      left = [...shown, ...Array.from({ length: chatH - shown.length }, () => [])];
      if (this.up && chatH) left[chatH - 1] = cells(t.accent(` ${t.unicode ? "↓" : "v"} ${this.missed ? `${plural(this.missed, "new line")} below` : "more below"} · PgDn`));
      this.panes.chat = { x: 0, y: 1, w: leftW, h: chatH };
      left.push(...list);
    }

    let right: Cell[][] = [];
    let codeCursor: Cursor | undefined;
    if (split || codeOnly) {
      const listH = codeOnly ? list.length : 0;
      const room = body - listH;
      const share = TERMINAL_SIZES[this.terminalSize];
      const termH = this.commands.used && share && room >= 12 ? Math.max(5, Math.floor(room * share)) : 0;
      const codeH = room - termH;
      const focused = this.focus === "code";
      const view = this.files.render(rightW, codeH, focused, this.tree);
      right = [...view.rows, ...Array.from({ length: codeH - view.rows.length }, () => [])];
      if (view.cursor) codeCursor = { x: rightX + view.cursor.x, y: 1 + view.cursor.y };
      if (termH) {
        const term = this.commands.render(rightW, termH);
        right.push(...term, ...Array.from({ length: termH - term.length }, () => []));
        this.panes.terminal = { x: rightX, y: 1 + codeH + 1, w: rightW, h: termH - 1 };
      }
      this.panes.code = { x: rightX, y: 1, w: rightW, h: codeH };
      if (codeOnly) right.push(...list);
    }

    const bar = cells(t.dim(t.sym.pipe));
    const join = (l: Cell[], r: Cell[]) => (codeOnly ? fit(r, cols) : split ? [...fit(l, leftW), ...bar, ...fit(r, rightW)] : fit(l, cols));
    const top = [...cells(t.accentBold(" mendit ")), ...cells(t.dim(this.session?.title ?? ""))];
    const rows: Cell[][] = [join(top, split || codeOnly ? this.files.tabs(rightW, this.focus === "code") : [])];
    for (let i = 0; i < body; i++) rows.push(join(left[i] ?? [], right[i] ?? []));
    for (const r of input.rows) rows.push(fit(r, cols));
    rows.push(fit(this.composeStatus(cols), cols));
    this.painted = rows;
    for (const { y, from, to } of this.selected()) if (rows[y]) rows[y] = emphasize(rows[y], from, to, "7");
    const inputCursor = input.cursor && { x: input.cursor.x, y: 1 + body + input.cursor.y };
    return { rows: rows.slice(0, height), cursor: this.focus === "code" ? codeCursor : inputCursor };
  }

  /** The start screen. Undefined, and over, when there is more to say than fits on it. */
  private composeHome(home: HomeInfo): { rows: Cell[][]; cursor?: Cursor } | undefined {
    const { t } = this;
    const { cols, rows: height } = this.screen;
    const width = Math.min(cols - 4, HOME_WIDTH);
    const x = Math.floor((cols - width) / 2);
    const inset = (r: Cell[]) => [...cells(" ".repeat(x + 1)), ...r];
    const centered = (r: Cell[]) => [...cells(" ".repeat(Math.max(0, Math.floor((cols - widthOf(r)) / 2)))), ...r];

    const art = title(t, cols, height).map((l) => centered(cells(l)));
    const input = this.composeInput(width);
    const notes = this.chat.empty ? 0 : this.chat.height(width - 2);
    const needed = art.length + 2 + (notes ? notes + 1 : 0) + input.rows.length;
    if (notes && needed + 6 > height) {
      this.home = undefined;
      return undefined;
    }
    const asking = this.question && this.question.kind !== "prompt";
    // A long list needs the space above the title more than the title does.
    const above = Math.max(0, Math.min(Math.floor((height - needed - 5) * 0.4), asking ? height - needed - 2 - MAX_PICK_ROWS : height));

    const rows: Cell[][] = Array.from({ length: above }, () => []);
    rows.push(...art, art.length ? centered(cells(t.dim(`by ${home.author}`))) : [], []);
    if (notes) rows.push(...this.chat.rows(width - 2, notes).map(inset), []);
    const boxY = rows.length;
    rows.push(...input.rows.map((r) => [...cells(" ".repeat(x)), ...r]));
    const under = this.composeList(width - 2, height - rows.length - 1);
    this.clickable(under.targets, x, rows.length, width);
    rows.push(...under.rows.map(inset));
    if (!under.rows.length && !asking) {
      rows.push(inset(this.composeAbout(width - 2, x + 1, rows.length)));
      const tip = cells(tipLine(t, this.tip));
      if (this.question && height - rows.length > 3 && widthOf(tip) <= cols - 2) rows.push([], centered(tip));
    }
    while (rows.length < height - 1) rows.push([]);
    rows.length = height - 1;

    if (this.flash && Date.now() > this.flash.until) this.flash = undefined;
    const left = cells(this.flash ? ` ${t.accent(this.flash.text)}` : ` ${t.dim(home.place)}`);
    const version = `v${home.version}`;
    const owned = `${t.unicode ? "©" : "(c)"} ${home.year} ${home.author} · ${version}`;
    const right = cells(t.dim(` ${asking ? this.hints() : widthOf(left) + owned.length + 3 <= cols ? owned : version} `));
    rows.push([...fit(left, Math.max(0, cols - widthOf(right))), ...right]);
    this.panes = {};
    this.painted = rows.map((r) => fit(r, cols));
    return { rows: this.painted, cursor: input.cursor && { x: x + input.cursor.x, y: boxY + input.cursor.y } };
  }

  /** Below the box on the start screen: the mode, the model, and how to change them. */
  private composeAbout(width: number, x: number, y: number): Cell[] {
    const { t, session } = this;
    if (!session || !this.question) return cells(t.dim(this.work ?? "Starting…"));
    const [mode = "", model = ""] = session.status();
    const before = cells(`${mode}${t.dim(" · ")}`);
    const hints = ["F2 change model", "Shift+Tab mode", "/ commands"];
    const provider = cells(t.dim(` ${session.provider()}`));
    const room = width - widthOf(before) - widthOf(cells(model)) - hints[0].length - 2;
    const name = [...cells(model), ...(widthOf(provider) <= room ? provider : [])];
    this.clicks.push({ x: x + widthOf(before), y, w: widthOf(name), run: () => this.changeModel() });
    const left = [...before, ...name];
    while (hints.length > 1 && widthOf(left) + hints.join(" · ").length + 2 > width) hints.pop();
    const right = cells(t.dim(hints.join(" · ")));
    return widthOf(left) + widthOf(right) + 1 > width ? fit(left, width) : [...fit(left, width - widthOf(right)), ...right];
  }

  private clickable(targets: Array<(() => void) | undefined>, x: number, y: number, w: number): void {
    targets.forEach((run, i) => run && this.clicks.push({ x, y: y + i, w, run }));
  }

  /** The box at the bottom: what is typed, wrapped, with the cursor in it. */
  private composeInput(cols: number): { rows: Cell[][]; cursor?: Cursor } {
    const { t } = this;
    const q = this.question;
    const { buffer } = this;
    const inner = Math.max(8, cols - 6);
    const rows: Cell[][] = [];
    let cursor: Cursor = { x: 0, y: 0 };
    buffer.lines.forEach((line, n) => {
      let row: Cell[] = [];
      let used = 0;
      let at = 0;
      const mark = () => {
        if (n === buffer.row && at === buffer.col) cursor = { x: used, y: rows.length };
      };
      for (const ch of line) {
        const [cell] = q?.mask ? cells("*") : cells(ch === "\t" ? " " : ch);
        if (cell && used + cell.w > inner) {
          rows.push(row);
          row = [];
          used = 0;
        }
        mark();
        if (cell) {
          row.push(cell);
          used += cell.w;
        } else if (row.length && /\p{M}/u.test(ch)) row[row.length - 1] = { ...row[row.length - 1], ch: row[row.length - 1].ch + ch };
        at += ch.length;
      }
      if (used >= inner) {
        rows.push(row);
        row = [];
        used = 0;
      }
      mark();
      rows.push(row);
    });
    const placeholder = q?.kind === "choose" ? (q.typed ?? "") : q?.kind === "pick" ? "Type to search" : q?.kind === "ask" ? "" : q ? "Ask Mendit to build, fix, or explain something" : this.interrupt ? "Type the next request; it is sent when this one is done" : "";
    if (buffer.empty && placeholder) rows[0] = cells(t.dim(placeholder));
    const shown = Math.min(rows.length, Math.max(1, Math.min(MAX_INPUT_ROWS, this.screen.rows - 8)));
    const top = Math.max(0, cursor.y - shown + 1);
    const focused = this.focus === "input";
    const edge = (s: string) => (focused ? (q && q.kind !== "prompt" ? t.yellow(s) : t.accent(s)) : t.dim(s));
    const [tl, tr, bl, br, h, v] = t.unicode ? ["╭", "╮", "╰", "╯", "─", "│"] : ["+", "+", "+", "+", "-", "|"];
    const name = q?.kind === "ask" || q?.kind === "pick" ? q.label : (!q || q.kind === "prompt") && buffer.line.startsWith("!") && !buffer.row ? "Run a command yourself" : "";
    const label = name ? fit(cells(` ${name} `), Math.min(widthOf(cells(name)) + 2, cols - 6)) : [];
    const out: Cell[][] = [[...cells(edge(tl + h)), ...label, ...cells(edge(h.repeat(Math.max(0, cols - 3 - widthOf(label))) + tr))]];
    rows.slice(top, top + shown).forEach((r, i) => out.push([...cells(`${edge(v)} ${i + top === 0 ? edge(t.sym.prompt) : " "} `), ...fit(r, inner), ...cells(` ${edge(v)}`)]));
    out.push(cells(edge(bl + h.repeat(cols - 2) + br)));
    return { rows: out, cursor: { x: 4 + cursor.x, y: 1 + cursor.y - top } };
  }

  /** Next to the input box: progress, waiting messages, and lists to choose from. With what a click on each row does. */
  private composeList(width: number, most: number): { rows: Cell[][]; targets: Array<(() => void) | undefined> } {
    const { t } = this;
    const out: string[] = [];
    const q = this.question;
    if (this.interrupt && !q) {
      const spin = t.sym.spinner[Math.floor(Date.now() / 100) % t.sym.spinner.length];
      const secs = Math.floor((Date.now() - (this.turnStart ?? Date.now())) / 1000);
      const hint = this.interrupted === this.interrupt ? "stopping" : "esc to interrupt";
      out.push(`${t.accent(spin)} ${this.work ?? "Working…"} ${t.dim(`${secs ? `${formatDuration(secs * 1000)} ` : ""}· ${hint}`)}`);
    }
    for (const text of this.queue) out.push(t.dim(`${t.sym.arrow} next: ${text.replace(/\s+/g, " ")}`));
    const rows = out.map((l) => cells(l));
    const targets: Array<(() => void) | undefined> = [];
    if (q?.kind === "choose") {
      const picking = this.buffer.empty;
      rows.push(...wrapCells(cells(t.yellow(q.label)), width).slice(0, 4));
      q.choices!.forEach((c, i) => {
        const on = picking && i === q.selected;
        // A click only selects: these questions often allow something, and that takes a deliberate key.
        targets[rows.length] = () => void (q.selected = i);
        rows.push(...wrapCells(cells(`${on ? t.accent(t.sym.prompt) : " "} ${on ? t.bold(`${i + 1}. ${c.label}`) : t.dim(`${i + 1}. `) + c.label}`), width, 5).slice(0, 3));
      });
    }
    const s = this.suggestions();
    if (s && q) {
      q.selected = Math.min(q.selected, s.items.length - 1);
      const column = Math.min(q.kind === "pick" ? Math.max(30, Math.floor(width * 0.55)) : 30, Math.max(...s.items.map((i) => (i.hint ? widthOf(cells(i.label)) : 0))) + 2);
      const all: Array<{ row: Cell[]; item?: number }> = [];
      const pinned: typeof all = [];
      s.items.forEach((item, i) => {
        if (item.group && item.group !== s.items[i - 1]?.group) all.push({ row: cells(`${t.dim(item.group)}`) });
        const on = i === q.selected;
        const label = item.hint ? `${item.label.padEnd(column - 1)} ` : item.label;
        (item.pinned ? pinned : all).push({ item: i, row: cells(`${on ? t.accent(t.sym.prompt) : " "} ${on ? t.bold(label) : item.pinned ? t.accent(label) : label}${item.hint ? t.dim(item.hint) : ""}`) });
      });
      const size = Math.max(1, Math.min(q.kind === "pick" ? MAX_PICK_ROWS : MAX_LIST_ROWS, most - rows.length - 1 - pinned.length));
      const at = all.findIndex((r) => r.item === q.selected);
      const top = q.selected === 0 ? 0 : Math.max(0, Math.min(at < 0 ? all.length : at - size + 2, all.length - size));
      const place = all.length > size ? [{ row: cells(t.dim(`  ${q.selected + 1} of ${s.items.length}`)), item: undefined }] : [];
      for (const { row, item } of [...all.slice(top, top + size), ...place, ...pinned]) {
        if (item !== undefined)
          targets[rows.length] = () => {
            q.selected = item;
            this.enter({ type: "key", name: "enter" }, s);
          };
        rows.push(widthOf(row) > width ? [...fit(row, width - 1), ...cells(t.dim(t.unicode ? "…" : ">"))] : row);
      }
    }
    if (q?.kind === "pick" && (q.loading || !s)) rows.push(cells(t.dim(q.loading ? "  Loading…" : "  Nothing matches.")));
    const cut = Math.max(0, rows.length - most);
    return { rows: rows.slice(cut), targets: Array.from({ length: rows.length - cut }, (_, i) => targets[i + cut]) };
  }

  private composeStatus(cols: number): Cell[] {
    const { t } = this;
    if (this.flash && Date.now() > this.flash.until) this.flash = undefined;
    const parts = this.focus === "code" || this.flash ? [] : (this.session?.status() ?? []);
    const sep = t.dim(" · ");
    // Where we are matters more than the hints, so those go first when there is little room.
    const needed = widthOf(cells(parts.slice(0, 2).join(sep)));
    const hints = this.hints().split(" · ");
    while (hints.length > 1 && widthOf(cells(hints.join(" · "))) + needed + 4 > cols) hints.pop();
    const right = cells(t.dim(` ${hints.join(" · ")} `));
    const room = cols - widthOf(right) - 1;
    let left = cells(" ");
    if (this.flash) left = cells(` ${t.accent(this.flash.text)}`);
    else if (this.focus === "code") left = cells(` ${this.files.editing ? t.yellow("editing ") : ""}${this.files.position()}`);
    else {
      parts.forEach((p, i) => {
        const part = cells(p);
        const next = [...left, ...(i ? cells(sep) : []), ...part];
        if (widthOf(next) > room) return;
        left = next;
        if (i === 1) this.clicks.push({ x: widthOf(next) - widthOf(part), y: this.screen.rows - 1, w: widthOf(part), run: () => this.changeModel() });
      });
    }
    return widthOf(left) > room ? left : [...fit(left, room + 1), ...right];
  }

  private hints(): string {
    const q = this.question;
    if (this.focus === "code") {
      if (q && q.kind !== "prompt") return "Esc answer Mendit's question";
      if (this.files.editing) return "Ctrl+S save · Ctrl+Z undo · Esc done";
      return this.files.current ? "e edit · / find · c next change · [ ] files · x close · Tab back" : "Ctrl+P open · Tab back";
    }
    if (q?.kind === "choose") return `${this.t.unicode ? "↑↓" : "Up/Down"} and Enter, or a number · Esc ${q.own ? "cancels" : "stops"}`;
    if (q?.kind === "pick") return `${this.t.unicode ? "↑↓" : "Up/Down"} and Enter · type to search · Esc ${q.own ? "cancels" : "goes back"}`;
    if (q?.kind === "ask") return "Enter answers · Esc cancels";
    return this.codeVisible() ? "Tab code · Ctrl+P open file · Ctrl+T terminal · Ctrl+O hide" : "Ctrl+O code · Ctrl+P open file · / commands";
  }
}
