// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Styled text as terminal cells. Everything the workspace draws goes through
 * here, so nothing but colours can reach the screen: codes that move the
 * cursor or change the terminal are dropped, whoever wrote them.
 */
export interface Cell {
  ch: string;
  /** Columns it takes: 2 for CJK and emoji. */
  w: number;
  /** Colour and style codes, e.g. "1;96". */
  st: string;
}

export const TAB = 4;

// Accents, vowel signs, joiners, and skin tones belong to the character before them.
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}\u{1f3fb}-\u{1f3ff}]/u;
// Ranges of characters that take two columns.
const WIDE: number[][] = [[0x1100, 0x115f], [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x18aff], [0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f265], [0x1f300, 0x1f320], [0x1f32d, 0x1f335], [0x1f337, 0x1f37c], [0x1f37e, 0x1f393], [0x1f3a0, 0x1f3ca], [0x1f3cf, 0x1f3d3], [0x1f3e0, 0x1f3f0], [0x1f3f4, 0x1f3f4], [0x1f3f8, 0x1f43e], [0x1f440, 0x1f440], [0x1f442, 0x1f4fc], [0x1f4ff, 0x1f53d], [0x1f54b, 0x1f567], [0x1f57a, 0x1f57a], [0x1f595, 0x1f596], [0x1f5a4, 0x1f5a4], [0x1f5fb, 0x1f64f], [0x1f680, 0x1f6c5], [0x1f6cc, 0x1f6cc], [0x1f6d0, 0x1f6d7], [0x1f6dc, 0x1f6df], [0x1f6eb, 0x1f6ec], [0x1f6f4, 0x1f6fc], [0x1f7e0, 0x1f7eb], [0x1f90c, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd]];

function within(ranges: number[][], cp: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x300) return 1;
  return ZERO.test(String.fromCodePoint(cp)) ? 0 : within(WIDE, cp) ? 2 : 1;
}

/** The style codes in force; each setting replaces the previous one of its kind. */
type Style = Partial<Record<"bold" | "dim" | "italic" | "underline" | "inverse" | "fg" | "bg", string>>;
const OFF: Record<string, Array<keyof Style>> = { "22": ["bold", "dim"], "23": ["italic"], "24": ["underline"], "27": ["inverse"], "39": ["fg"], "49": ["bg"] };
const ON: Record<string, keyof Style> = { "1": "bold", "2": "dim", "3": "italic", "4": "underline", "7": "inverse" };

function restyle(style: Style, params: string): Style {
  const next = { ...style };
  const p = params.split(";");
  for (let i = 0; i < p.length; i++) {
    const code = p[i];
    if (code === "" || code === "0") for (const k of Object.keys(next)) delete next[k as keyof Style];
    else if (ON[code]) next[ON[code]] = code;
    else if (OFF[code]) for (const k of OFF[code]) delete next[k];
    else if (code === "38" || code === "48") {
      const length = p[i + 1] === "2" ? 5 : 3;
      next[code === "38" ? "fg" : "bg"] = p.slice(i, i + length).join(";");
      i += length - 1;
    } else if (/^(3|9)[0-7]$/.test(code)) next.fg = code;
    else if (/^(4|10)[0-7]$/.test(code)) next.bg = code;
  }
  return next;
}
const codes = (s: Style) => Object.values(s).join(";");

// eslint-disable-next-line no-control-regex
const TOKEN = /\x1b\[([0-9;]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[ -/]*[0-~]?|[\s\S]/gu;

/** Turns text with colours into cells, one array per line. Remembers colours that stay on from one call to the next. */
export class CellReader {
  private style: Style = {};

  read(text: string): Cell[][] {
    const lines: Cell[][] = [[]];
    for (const m of text.matchAll(TOKEN)) {
      const ch = m[0];
      if (ch[0] === "\x1b") {
        if (m[1] !== undefined) this.style = restyle(this.style, m[1]);
        continue;
      }
      const line = lines[lines.length - 1];
      const st = codes(this.style);
      if (ch === "\n") lines.push([]);
      else if (ch === "\t") {
        const at = widthOf(line);
        for (let i = TAB - (at % TAB); i > 0; i--) line.push({ ch: " ", w: 1, st });
      } else {
        const cp = ch.codePointAt(0)!;
        if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
        const w = charWidth(cp);
        const before = line.at(-1);
        // Joiners, direction marks, and variants are left out, because terminals disagree about them.
        if (w > 0) line.push({ ch, w, st });
        else if (before && before.ch.length < 16 && /^(?![\ufe00-\ufe0f\u{e0100}-\u{e01ef}])\p{M}/u.test(ch)) line[line.length - 1] = { ...before, ch: before.ch + ch };
      }
    }
    return lines;
  }
}

export const cells = (text: string): Cell[] => new CellReader().read(text)[0];

export function widthOf(line: Cell[]): number {
  let n = 0;
  for (const c of line) n += c.w;
  return n;
}

/** The text of a line without styles. */
export const textOf = (line: Cell[]): string => line.map((c) => c.ch).join("");

/** Exactly `width` columns: cut off or filled up with spaces. */
export function fit(line: Cell[], width: number, from = 0): Cell[] {
  const out: Cell[] = [];
  let at = 0;
  let used = 0;
  for (const c of line) {
    const start = at;
    at += c.w;
    if (at <= from) continue;
    // Half of a wide character can't be shown.
    if (start < from) {
      out.push({ ch: " ", w: 1, st: "" });
      used++;
      continue;
    }
    if (used + c.w > width) break;
    out.push(c);
    used += c.w;
  }
  for (; used < width; used++) out.push({ ch: " ", w: 1, st: "" });
  return out;
}

/** Break a line between words. Continuation rows are indented by `hang` columns. */
export function wrapCells(line: Cell[], width: number, hang = 0): Cell[][] {
  if (width < 1 || widthOf(line) <= width) return [line];
  const pad: Cell[] = Array.from({ length: hang < width / 2 ? hang : 0 }, () => ({ ch: " ", w: 1, st: "" }));
  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let used = 0;
  let space = -1;
  for (const c of line) {
    if (used + c.w > width) {
      if (c.ch === " ") {
        rows.push(row);
        row = [...pad];
        used = pad.length;
        space = -1;
        continue;
      }
      // Move the unfinished word to the next row, unless it fills most of this one.
      const cut = space >= width * 0.4 ? space + 1 : row.length;
      const rest = row.slice(cut);
      rows.push(row.slice(0, cut));
      row = [...pad, ...rest];
      used = widthOf(row);
      space = -1;
    }
    row.push(c);
    used += c.w;
    if (c.ch === " " && row.length > pad.length) space = row.length - 1;
  }
  rows.push(row);
  return rows;
}

/** Cells as text for the terminal, with styles. */
export function paint(line: Cell[]): string {
  let out = "";
  let st = "";
  for (const c of line) {
    if (c.st !== st) {
      out += c.st ? `\x1b[0;${c.st}m` : "\x1b[0m";
      st = c.st;
    }
    out += c.ch;
  }
  return st ? `${out}\x1b[0m` : out;
}

/** Add a style, e.g. "7" for a selection, to the columns from `from` up to `to`. */
export function emphasize(line: Cell[], from: number, to: number, code: string): Cell[] {
  let at = 0;
  return line.map((c) => {
    const inside = at >= from && at < to;
    at += c.w;
    return inside ? { ...c, st: c.st ? `${c.st};${code}` : code } : c;
  });
}
