// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { StringDecoder } from "node:string_decoder";

export interface KeyPress {
  type: "key";
  /** "a", "enter", "up", "pageup", "f2", … */
  name: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}
export interface MouseEvent {
  type: "mouse";
  action: "down" | "drag" | "up" | "wheelup" | "wheeldown";
  /** Column and row, from 0. */
  x: number;
  y: number;
}
/** Typed characters, or a paste (which may contain line breaks). */
export interface TextInput {
  type: "text";
  text: string;
  pasted?: boolean;
}
export type InputEvent = KeyPress | MouseEvent | TextInput;

const LETTERS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const NUMBERS: Record<string, string> = { 1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end", 11: "f1", 12: "f2", 13: "f3", 14: "f4", 15: "f5", 17: "f6", 18: "f7", 19: "f8", 20: "f9", 21: "f10", 23: "f11", 24: "f12" };
const CODES: Record<string, string> = { 9: "tab", 13: "enter", 27: "escape", 32: "space", 127: "backspace" };
const PASTE_END = "\x1b[201~";

/** Turns the bytes a terminal sends into key presses, mouse events and text. */
export class KeyDecoder {
  private readonly utf8 = new StringDecoder("utf8");
  private pending = "";
  private paste?: string;

  /** Whether something incomplete is waiting: most often Escape, which also starts every longer sequence. */
  get waiting(): boolean {
    return this.pending !== "" && this.paste === undefined;
  }

  push(chunk: Buffer | string): InputEvent[] {
    const text = typeof chunk === "string" ? chunk : this.utf8.write(chunk);
    // Terminals without mouse support turn the wheel into arrow keys, three or more at once.
    const wheel = text.match(/^(\x1b[[O]([AB]))\1{2,}$/); // eslint-disable-line no-control-regex
    if (wheel && !this.pending && this.paste === undefined) return Array.from({ length: text.length / wheel[1].length }, () => ({ type: "mouse", action: wheel[2] === "A" ? "wheelup" : "wheeldown", x: 0, y: 0 }));
    this.pending += text;
    return this.read(false);
  }

  /** Nothing more is coming: what is left is what it looks like. */
  flush(): InputEvent[] {
    return this.read(true);
  }

  private read(final: boolean): InputEvent[] {
    const out: InputEvent[] = [];
    const typed = (s: string) => {
      const last = out.at(-1);
      if (last?.type === "text" && !last.pasted) last.text += s;
      else out.push({ type: "text", text: s });
    };
    while (this.pending) {
      if (this.paste !== undefined) {
        const end = this.pending.indexOf(PASTE_END);
        if (end < 0) {
          // Keep what could be the beginning of the end marker.
          const keep = [...PASTE_END].findIndex((_, i) => this.pending.endsWith(PASTE_END.slice(0, PASTE_END.length - 1 - i)));
          const cut = keep < 0 ? this.pending.length : this.pending.length - (PASTE_END.length - 1 - keep);
          this.paste += this.pending.slice(0, cut);
          this.pending = this.pending.slice(cut);
          return out;
        }
        const text = (this.paste + this.pending.slice(0, end)).replace(/\r\n?/g, "\n");
        this.pending = this.pending.slice(end + PASTE_END.length);
        this.paste = undefined;
        if (text) out.push({ type: "text", text, pasted: true });
        continue;
      }
      const s = this.pending;
      if (s[0] !== "\x1b") {
        const cp = String.fromCodePoint(s.codePointAt(0)!);
        this.pending = s.slice(cp.length);
        const key = control(cp);
        if (key) out.push(key);
        else typed(cp);
        continue;
      }
      if (s.startsWith("\x1b[200~")) {
        this.pending = s.slice(6);
        this.paste = "";
        continue;
      }
      // eslint-disable-next-line no-control-regex
      const m = s.match(/^\x1b(?:\[(<?[0-9;?]*)([ -/]*[@-~])|O([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\))/);
      if (m) {
        this.pending = s.slice(m[0].length);
        const key = m[3] ? LETTERS[m[3]] && ({ type: "key", name: LETTERS[m[3]] } as const) : m[2] ? sequence(m[1], m[2]) : undefined;
        if (key) out.push(key);
        continue;
      }
      // eslint-disable-next-line no-control-regex
      if (!final && /^\x1b(?:\[[0-9;?<]*|O|\][^\x07]*)?$/.test(s)) return out;
      if (s.length > 1 && s[1] !== "\x1b") {
        const cp = String.fromCodePoint(s.codePointAt(1)!);
        this.pending = s.slice(1 + cp.length);
        out.push({ ...(control(cp) ?? { type: "key", name: cp }), alt: true });
        continue;
      }
      this.pending = s.slice(1);
      out.push({ type: "key", name: "escape" });
    }
    return out;
  }
}

function control(ch: string): KeyPress | undefined {
  const code = ch.codePointAt(0)!;
  if (ch === "\r") return { type: "key", name: "enter" };
  if (ch === "\t") return { type: "key", name: "tab" };
  if (code === 0x7f || code === 0x08) return { type: "key", name: "backspace" };
  if (code === 0) return { type: "key", name: "space", ctrl: true };
  if (code < 0x1b) return { type: "key", name: String.fromCharCode(code + 0x60), ctrl: true };
  if (code < 0x20) return { type: "key", name: String.fromCharCode(code + 0x40), ctrl: true };
  return undefined;
}

function sequence(params: string, end: string): KeyPress | MouseEvent | undefined {
  if (params[0] === "<" && (end === "M" || end === "m")) {
    const [button, x, y] = params.slice(1).split(";").map(Number);
    if (![button, x, y].every(Number.isInteger)) return undefined;
    const at = { type: "mouse" as const, x: x - 1, y: y - 1 };
    if (button & 64) return button & 2 ? undefined : { ...at, action: button & 1 ? "wheeldown" : "wheelup" };
    if ((button & 3) !== 0) return undefined; // only the left button
    return { ...at, action: end === "m" ? "up" : button & 32 ? "drag" : "down" };
  }
  const [first, second] = params.split(";");
  if (end === "Z") return { type: "key", name: "tab", shift: true };
  const name = end === "~" ? NUMBERS[first] : end === "u" ? (CODES[first] ?? (Number(first) > 32 ? String.fromCodePoint(Number(first)) : undefined)) : LETTERS[end];
  if (!name) return undefined;
  const mod = Number(second || 1) - 1;
  return { type: "key", name, ...(mod & 1 ? { shift: true } : {}), ...(mod & 2 ? { alt: true } : {}), ...(mod & 4 ? { ctrl: true } : {}) };
}
