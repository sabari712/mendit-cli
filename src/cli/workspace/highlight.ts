// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { basename, extname } from "node:path";

/** Colours come from the terminal's own 16, so they fit light and dark themes. */
const STYLE = { keyword: "35", string: "32", number: "33", comment: "90", call: "36", heading: "1", plain: "" } as const;
type Kind = keyof typeof STYLE;

interface Language {
  keywords: Set<string>;
  line: string[];
  block?: [string, string];
  quotes: string;
  /** Quotes that may span lines. */
  long: string[];
  /** Names before a colon are keys (YAML, JSON, CSS). */
  keys?: boolean;
  markup?: boolean;
  anyCase?: boolean;
}

const set = (s: string) => new Set(s.split(" "));
const lang = (keywords: string, o: Partial<Language> = {}): Language => ({ keywords: set(keywords), line: ["//"], block: ["/*", "*/"], quotes: "\"'", long: [], ...o });

const JS = lang("abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface is keyof let namespace never new null number object of override private protected public readonly return satisfies set static string super switch symbol this throw true try type typeof undefined unknown var void while with yield", { long: ["`"] });
const PY = lang("and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield", { line: ["#"], block: undefined, long: ['"""', "'''"] });
const SH = lang("case do done echo elif else esac exit export fi for function if in local return select set shift source then until while param foreach process begin end try catch throw", { line: ["#"], block: undefined, long: [] });
const C = lang("alignas auto bool break case catch char class concept const constexpr continue default delete do double else enum explicit export extern false final float for friend goto if inline int long mutable namespace new noexcept nullptr operator override private protected public register return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while include define ifdef ifndef endif pragma");
const DATA = lang("true false null yes no on off", { line: ["#"], block: undefined, keys: true });

const LANGUAGES: Array<[string, Language]> = [
  ["js jsx ts tsx mjs cjs mts cts", JS],
  ["json jsonc", { ...DATA, line: ["//"] }],
  ["py pyi", PY],
  ["go", lang("break case chan const continue default defer else error fallthrough false for func go goto if import int interface map nil package range return select string struct switch true type var bool byte", { long: ["`"] })],
  ["rs", lang("as async await bool break const continue crate dyn else enum extern false fn for i32 i64 if impl in let loop match mod move mut pub ref return self Self static str String struct super trait true type u32 u64 u8 unsafe use usize where while", { quotes: '"' })],
  ["java kt kts scala groovy", lang("abstract boolean break byte case catch char class companion const continue data default do double else enum extends false final finally float for fun if implements import in instanceof int interface is long new null object open override package private protected public return sealed static super switch this throw throws true try val var void volatile when while", { long: ['"""'] })],
  ["c h cc cpp cxx hpp hh ino", C],
  ["cs", lang("abstract as async await base bool break case catch char class const continue decimal default delegate do double else enum event false finally float for foreach get if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly record ref return sealed set static string struct switch this throw true try typeof using var virtual void while yield")],
  ["rb", lang("alias and begin break case class def do else elsif end ensure false for if in module next nil not or raise redo rescue retry return self super then true undef unless until when while yield require", { line: ["#"], block: undefined })],
  ["php", lang("abstract and array as break case catch class const continue declare default do echo else elseif extends false final finally fn for foreach function global if implements interface match namespace new null private protected public return static string switch throw trait true try use var while", { line: ["//", "#"] })],
  ["swift dart", lang("as async await break case catch class const continue default defer do else enum extension extends false final for func guard if import in init is let nil null override private protocol public return self static struct super switch this throw throws true try var void where while")],
  ["sh bash zsh fish ps1 psm1 bat cmd", SH],
  ["yml yaml toml ini conf cfg properties env", DATA],
  ["css scss sass less", lang("important media import keyframes from to supports layer", { keys: true })],
  ["html htm xml svg vue svelte astro", lang("", { line: [], block: ["<!--", "-->"], markup: true })],
  ["sql", lang("add all alter and as asc between by case create default delete desc distinct drop else end exists foreign from group having if in index inner insert into is join key left like limit not null on or order outer primary references right select set table then union unique update values view when where with", { line: ["--"], anyCase: true })],
];
const BY_EXTENSION = new Map(LANGUAGES.flatMap(([ext, l]) => ext.split(" ").map((e) => [e, l] as const)));
const MARKDOWN = new Set(["md", "mdx", "markdown"]);

/** What a line begins inside of: a comment or a string that started further up. */
export type State = string;

/** Colours source code line by line. Unknown languages stay plain. */
export class Highlighter {
  private readonly language?: Language;
  private readonly markdown: boolean;

  constructor(path: string) {
    const name = basename(path).toLowerCase();
    const ext = extname(name).slice(1) || name.replace(/^\./, "");
    this.markdown = MARKDOWN.has(ext);
    this.language = name.startsWith("dockerfile") || name === "makefile" ? SH : BY_EXTENSION.get(ext);
  }

  /** The style of every character of a line, and the state the next line starts in. */
  line(text: string, state: State): { styles: string[]; next: State } {
    const styles = new Array<string>(text.length).fill("");
    const put = (from: number, to: number, kind: Kind) => STYLE[kind] && styles.fill(STYLE[kind], from, to);
    if (this.markdown) return { styles, next: markdownLine(text, state, put) };
    const l = this.language;
    if (!l) return { styles, next: "" };

    let i = 0;
    if (state) {
      const end = closing(text, 0, state);
      put(0, end < 0 ? text.length : end, state === l.block?.[1] ? "comment" : "string");
      if (end < 0) return { styles, next: state };
      i = end;
    }
    while (i < text.length) {
      const rest = text.slice(i);
      if (l.line.some((c) => rest.startsWith(c) && (c !== "#" || i === 0 || /\s/.test(text[i - 1])))) {
        put(i, text.length, "comment");
        break;
      }
      const opened = l.block && rest.startsWith(l.block[0]) ? { mark: l.block[0], end: l.block[1], kind: "comment" as const } : undefined;
      const long = opened ?? l.long.filter((q) => rest.startsWith(q)).map((q) => ({ mark: q, end: q, kind: "string" as const }))[0];
      if (long) {
        const end = closing(text, i + long.mark.length, long.end);
        put(i, end < 0 ? text.length : end, long.kind);
        if (end < 0) return { styles, next: long.end };
        i = end;
        continue;
      }
      const c = text[i];
      if (l.quotes.includes(c)) {
        const end = closing(text, i + 1, c);
        // In Rust, prose and shell scripts a single quote often isn't the start of a string.
        const to = end < 0 ? (c === "'" ? i + 1 : text.length) : end;
        const key = l.keys && /^\s*:/.test(text.slice(to));
        if (end >= 0 || c !== "'") put(i, to, key ? "call" : "string");
        i = to;
        continue;
      }
      const tag = l.markup ? rest.match(/^<\/?[\w:-]+|^\/?>/) : null;
      if (tag) {
        put(i, i + tag[0].length, "keyword");
        i += tag[0].length;
        continue;
      }
      const word = rest.match(/^[A-Za-z_$][\w$-]*/)?.[0];
      if (word) {
        const name = l.keys ? word : word.split("-")[0];
        const after = text.slice(i + name.length);
        if (l.keywords.has(l.anyCase ? name.toLowerCase() : name) && !(l.keys && /^\s*[:=]/.test(after))) put(i, i + name.length, "keyword");
        else if (l.keys ? /^\s*[:=]/.test(after) : /^\(/.test(after)) put(i, i + name.length, "call");
        else if (l.markup && /^=/.test(after)) put(i, i + name.length, "call");
        i += name.length;
        continue;
      }
      const number = rest.match(/^\d[\w.]*/)?.[0];
      if (number) {
        put(i, i + number.length, "number");
        i += number.length;
        continue;
      }
      i++;
    }
    return { styles, next: "" };
  }
}

/** The position after the closing mark, or -1. Skips escaped characters. */
function closing(text: string, from: number, mark: string): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\" && mark.length === 1) i++;
    else if (text.startsWith(mark, i)) return i + mark.length;
  }
  return -1;
}

function markdownLine(text: string, state: State, put: (from: number, to: number, kind: Kind) => void): State {
  const fence = text.match(/^\s*(```|~~~)/)?.[1];
  if (fence || state) {
    put(0, text.length, fence ? "comment" : "string");
    return fence ? (state ? "" : fence) : state;
  }
  if (/^#{1,6} /.test(text)) put(0, text.length, "heading");
  for (const m of text.matchAll(/`[^`]+`/g)) put(m.index, m.index + m[0].length, "call");
  const bullet = text.match(/^\s*(?:[-*+]|\d+\.) /);
  if (bullet) put(0, bullet[0].length, "keyword");
  return "";
}
