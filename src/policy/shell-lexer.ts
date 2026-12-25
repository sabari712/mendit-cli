// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Shell syntax only: split a command line into segments and words, and strip
 * wrappers (`env`, `timeout`, `npx`, …) to find the program that really runs.
 * What a program is *allowed* to do is decided in commands.ts.
 */
import { basename } from "node:path";

interface Redirect {
  op: string;
  target?: string;
}

export interface RawSegment {
  words: string[];
  redirects: Redirect[];
  text: string;
  /** Operator that follows this segment ("|", "&&", ";", ...). */
  next?: string;
  /** Command substitutions, which run before the segment itself. */
  nested: string[];
  /** Here-document bodies: what the segment gets as input. */
  bodies: string[];
}

// ---------------------------------------------------------------------------
// Tokenizer (POSIX-ish, tolerant of Windows paths and PowerShell)
// ---------------------------------------------------------------------------

/** Which shell reads the command: they disagree about quotes and escapes, and a wrong guess hides commands inside a "string". */
export type ShellKind = "posix" | "powershell" | "cmd";
const ESCAPE: Record<ShellKind, string> = { posix: "\\", powershell: "`", cmd: "^" };

const ESCAPABLE = new Set([" ", "\t", '"', "'", "\\", "$", "`", ";", "&", "|", "(", ")", "<", ">", "\n", "*", "?", "#", "~"]);

interface HereDoc {
  delim: string;
  /** `<<-` drops leading tabs. */
  strip: boolean;
  /** A quoted delimiter turns off substitutions in the body. */
  literal: boolean;
  body: string;
}

/** Parses the delimiter that follows `<<`. */
function hereDoc(s: string, at: number): { doc: HereDoc; end: number } | undefined {
  const m = /^(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/.exec(s.slice(at));
  if (!m) return undefined;
  return { doc: { delim: m[2].replace(/['"\\]/g, ""), strip: m[1] === "-", literal: /['"\\]/.test(m[2]), body: "" }, end: at + m[0].length };
}

/** Reads the bodies that start at `at`, just after a newline. Returns the index after the last delimiter line. */
function readBodies(s: string, at: number, docs: HereDoc[]): number {
  for (const doc of docs) {
    const start = at;
    for (let done = false; !done; ) {
      const nl = s.indexOf("\n", at);
      const line = s.slice(at, nl < 0 ? s.length : nl).replace(/\r$/, "");
      const closed = (doc.strip ? line.replace(/^\t+/, "") : line) === doc.delim;
      done = closed || nl < 0;
      if (done) doc.body = s.slice(start, closed ? at : s.length);
      at = nl < 0 ? s.length + 1 : nl + 1;
    }
  }
  return at;
}

/** Nobody writes `"$("$("$(…` this deep; past it, the command counts as unbalanced. */
const MAX_NESTING = 50;

/** Index just past the quote that closes the one at `open`, or -1. */
function closeDouble(s: string, open: number, depth: number, esc: string): number {
  for (let j = open + 1; j < s.length; j++) {
    if (s[j] === esc) j++;
    else if (s[j] === '"') return j + 1;
    else if (s[j] === "$" && s[j + 1] === "(") {
      j = closeParen(s, j + 1, depth + 1, esc) - 1;
      if (j < 0) return -1;
    }
  }
  return -1;
}

/** Index just past the ")" that closes the "(" at `open`, or -1. Quotes, comments, and here-documents may hold unbalanced ones. */
function closeParen(s: string, open: number, nesting = 0, esc = ESCAPE.posix): number {
  if (nesting > MAX_NESTING) return -1;
  let depth = 0;
  let docs: HereDoc[] = [];
  for (let j = open; j < s.length; j++) {
    const c = s[j];
    if (c === esc) j++;
    else if (c === "'") {
      const ansi = s[j - 1] === "$";
      for (j++; j < s.length && s[j] !== "'"; j++) if (ansi && s[j] === "\\") j++;
    } else if (c === '"') {
      j = closeDouble(s, j, nesting, esc) - 1;
      if (j < 0) return -1;
    } else if (c === "#" && /\s/.test(s[j - 1])) {
      while (j + 1 < s.length && s[j + 1] !== "\n") j++;
    } else if (c === "<" && s[j + 1] === "<") {
      const h = s[j + 2] === "<" ? undefined : hereDoc(s, j + 2);
      if (h) docs.push(h.doc);
      j = h ? h.end - 1 : j + 2;
    } else if (c === "\n" && docs.length) {
      j = readBodies(s, j + 1, docs) - 1;
      docs = [];
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j + 1;
  }
  return -1;
}

/** The command substitutions in text that the shell expands: a here-document body or an arithmetic expression. */
function substitutions(text: string): string[] {
  const found: string[] = [];
  for (let j = 0; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === "$" && text[j + 1] === "(") {
      const end = closeParen(text, j + 1);
      found.push(text.slice(j + 2, end < 0 ? text.length : end - 1));
      if (end < 0) break;
      j = end - 1;
    } else if (text[j] === "`") {
      const end = text.indexOf("`", j + 1);
      found.push(text.slice(j + 1, end < 0 ? text.length : end));
      if (end < 0) break;
      j = end;
    }
  }
  return found;
}

/** The command substitution in a word, with the text around it. */
export function findSubstitution(word: string): { before: string; script: string; after: string } | undefined {
  const at = word.search(/\$\((?!\()|`/);
  if (at < 0) return undefined;
  const end = word[at] === "`" ? word.indexOf("`", at + 1) + 1 : closeParen(word, at + 1);
  if (end <= 0) return undefined;
  return { before: word.slice(0, at), script: word.slice(word[at] === "`" ? at + 1 : at + 2, end - 1), after: word.slice(end) };
}

const ANSI_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "", b: "", e: "", f: "", v: "" };
/** `$'…'` spells characters as escapes: `$'\x72m'` is `rm`. */
function decodeAnsi(s: string): string {
  return s.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3})|([\s\S]))/g, (_, x, u, o, c) =>
    x || u ? String.fromCharCode(parseInt(x ?? u, 16)) : o ? String.fromCharCode(parseInt(o, 8)) : (ANSI_ESCAPES[c] ?? c),
  );
}

export function tokenize(cmd: string, shell: ShellKind = "posix"): { segments: RawSegment[]; complex: boolean } {
  const posix = shell === "posix";
  const esc = ESCAPE[shell];
  const segments: RawSegment[] = [];
  let complex = false;
  let words: string[] = [];
  let redirects: Redirect[] = [];
  let nested: string[] = [];
  let cur = "";
  let hasWord = false;
  let segStart = 0;
  let pendingRedirect: string | null = null;
  let docs: Array<{ doc: HereDoc; nested: string[]; bodies: string[] }> = [];
  let bodies: string[] = [];

  const endWord = () => {
    if (!hasWord) return;
    if (pendingRedirect !== null) {
      redirects.push({ op: pendingRedirect, target: cur });
      pendingRedirect = null;
    } else words.push(cur);
    cur = "";
    hasWord = false;
  };
  const endSegment = (op: string | undefined, end: number) => {
    endWord();
    if (pendingRedirect !== null) {
      redirects.push({ op: pendingRedirect });
      pendingRedirect = null;
    }
    const text = cmd.slice(segStart, end).trim();
    if (words.length || redirects.length) segments.push({ words, redirects, text, next: op, nested, bodies });
    else if (op && segments.length) segments[segments.length - 1].next = op;
    words = [];
    redirects = [];
    nested = [];
    bodies = [];
  };

  /** Records the substitution whose "(" is at `open`; returns the index after its ")". */
  const substitution = (open: number): number => {
    const close = closeParen(cmd, open, 0, esc);
    if (close < 0) complex = true;
    const end = close < 0 ? cmd.length + 1 : close;
    // `$((…))` is arithmetic, so only a substitution inside it runs anything.
    if (cmd[open - 1] === "$" && cmd[open + 1] === "(" && closeParen(cmd, open + 1, 0, esc) === end - 1) nested.push(...substitutions(cmd.slice(open + 2, end - 2)));
    else nested.push(cmd.slice(open + 1, end - 1));
    return Math.min(end, cmd.length);
  };

  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];

    // Here-document bodies are input, not commands, but an unquoted one still runs its substitutions.
    if (c === "\n" && docs.length) {
      endSegment("\n", i);
      i = readBodies(cmd, i + 1, docs.map((d) => d.doc));
      for (const d of docs) {
        d.bodies.push(d.doc.body);
        if (!d.doc.literal) d.nested.push(...substitutions(d.doc.body));
      }
      docs = [];
      segStart = i;
      continue;
    }

    if (shell === "powershell") {
      // Here-strings (@' … '@) and block comments may hold unbalanced quotes.
      const here = c === "@" && !hasWord ? /^@(['"])[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?\1@/.exec(cmd.slice(i)) : null;
      if (here) {
        const body = here[2] ?? "";
        if (here[1] === '"') nested.push(...substitutions(body));
        cur += body;
        hasWord = true;
        i += here[0].length;
        continue;
      }
      if (c === "<" && cmd[i + 1] === "#") {
        const end = cmd.indexOf("#>", i);
        i = end < 0 ? cmd.length : end + 2;
        continue;
      }
    }
    if (posix && c === "$" && cmd[i + 1] === "'") {
      const m = /^\$'((?:[^'\\]|\\[\s\S])*)'?/.exec(cmd.slice(i))!;
      cur += decodeAnsi(m[1]);
      hasWord = true;
      i += m[0].length;
      continue;
    }
    if (posix && c === "$" && cmd[i + 1] === '"') {
      i++;
      continue;
    }
    if (c === "'" && shell !== "cmd") {
      const end = cmd.indexOf("'", i + 1);
      const stop = end === -1 ? cmd.length : end;
      cur += cmd.slice(i + 1, stop);
      hasWord = true;
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') {
        if (shell !== "cmd" && cmd[j] === esc && j + 1 < cmd.length && (!posix || '"\\$`'.includes(cmd[j + 1]))) {
          cur += cmd[j + 1];
          j += 2;
          continue;
        }
        if (shell !== "cmd" && cmd[j] === "$" && cmd[j + 1] === "(") {
          const end = substitution(j + 1);
          cur += cmd.slice(j, end);
          j = end;
          continue;
        }
        if (posix && cmd[j] === "`") {
          const end = cmd.indexOf("`", j + 1);
          const stop = end === -1 ? cmd.length : end;
          nested.push(cmd.slice(j + 1, stop));
          cur += cmd.slice(j, stop + 1);
          j = stop + 1;
          continue;
        }
        cur += cmd[j];
        j++;
      }
      hasWord = true;
      i = j + 1;
      continue;
    }
    if (c === esc && i + 1 < cmd.length && (!posix || ESCAPABLE.has(cmd[i + 1]))) {
      // An escape character at the end of a line joins it to the next one.
      if (cmd[i + 1] !== "\n") {
        cur += cmd[i + 1];
        hasWord = true;
      }
      i += 2;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">") && cmd[i + 1] === "(" && (c === "$" || !hasWord)) {
      const end = substitution(i + 1);
      cur += cmd.slice(i, end);
      hasWord = true;
      i = end;
      continue;
    }
    if (posix && c === "`") {
      const end = cmd.indexOf("`", i + 1);
      const stop = end === -1 ? cmd.length : end;
      nested.push(cmd.slice(i + 1, stop));
      cur += cmd.slice(i, stop + 1);
      hasWord = true;
      i = stop + 1;
      continue;
    }
    if (c === "#" && shell !== "cmd" && !hasWord && (i === 0 || /\s/.test(cmd[i - 1]))) {
      const nl = cmd.indexOf("\n", i);
      i = nl === -1 ? cmd.length : nl;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
      continue;
    }
    if (c === "\n") {
      endSegment("\n", i);
      i++;
      segStart = i;
      continue;
    }
    if (c === "&" && cmd[i + 1] === "&") {
      endSegment("&&", i);
      i += 2;
      segStart = i;
      continue;
    }
    if (c === "|" && cmd[i + 1] === "|") {
      endSegment("||", i);
      i += 2;
      segStart = i;
      continue;
    }
    if (c === "|") {
      endSegment(cmd[i + 1] === "&" ? "|&" : "|", i);
      i += cmd[i + 1] === "&" ? 2 : 1;
      segStart = i;
      continue;
    }
    if (c === ";") {
      endSegment(";", i);
      i++;
      segStart = i;
      continue;
    }
    // `{}` and `{a,b}` are words; any other brace groups commands.
    const brace = c === "{" && !hasWord ? /^\{(?:|[^\s{}]*(?:,|\.\.)[^\s{}]*)\}/.exec(cmd.slice(i, i + 500)) : null;
    if (brace) {
      cur += brace[0].replace(/["']/g, "");
      hasWord = true;
      i += brace[0].length;
      continue;
    }
    if (c === "(" || c === ")" || c === "{" || c === "}") {
      if (hasWord && (c === "{" || c === "}")) {
        cur += c;
        i++;
        continue;
      }
      endSegment(";", i);
      i++;
      segStart = i;
      continue;
    }
    if (c === ">" || c === "<" || (c === "&" && cmd[i + 1] === ">")) {
      // fd prefix like 2> is part of the redirect, not a word
      let op = "";
      if (hasWord && /^\d+$/.test(cur)) {
        op = cur;
        cur = "";
        hasWord = false;
      } else endWord();
      let j = i;
      while (j < cmd.length && "<>&".includes(cmd[j]) && op.length < 4) op += cmd[j++];
      if (op.endsWith("<<") && !op.endsWith("<<<")) {
        const h = hereDoc(cmd, j);
        if (h) {
          docs.push({ doc: h.doc, nested, bodies });
          i = h.end;
          continue;
        }
      }
      if (op.endsWith("<<<")) {
        pendingRedirect = "<<<";
        i = j;
        continue;
      }
      if (/[>]&$/.test(op) && /[\d-]/.test(cmd[j] ?? "")) {
        // 2>&1 style fd duplication; consume the fd and move on
        while (j < cmd.length && /[\d-]/.test(cmd[j])) j++;
        i = j;
        continue;
      }
      if (op.endsWith(">") && cmd[j] === "|") j++; // `>|` overwrites even with noclobber set
      pendingRedirect = op;
      i = j;
      continue;
    }
    if (c === "&") {
      endSegment("&", i);
      i++;
      segStart = i;
      continue;
    }
    cur += c;
    hasWord = true;
    i++;
  }
  endSegment(undefined, cmd.length);
  return { segments, complex };
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export const PRIVILEGED = new Set("sudo su doas pkexec runas gsudo".split(" "));

export function normalizeProgram(word: string): string {
  const base = basename(word.replace(/\\/g, "/")).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/, "");
}

/** Programs that only start another one: their options that take a separate value, and the operands before the command. */
const WRAPPERS: Record<string, { values?: RegExp; operands?: number }> = {
  env: { values: /^(-u|--unset|-C|--chdir)$/ },
  time: { values: /^-[of]$/ },
  nohup: {},
  command: {},
  builtin: {},
  exec: { values: /^-a$/ },
  setsid: {},
  winpty: {},
  busybox: {},
  toybox: {},
  unbuffer: {},
  stdbuf: { values: /^-[ioe]$/ },
  caffeinate: { values: /^-[tw]$/ },
  "xvfb-run": { values: /^-[enfps]$/ },
  nice: { values: /^(-n|--adjustment)$/ },
  ionice: { values: /^-[cnp]$/ },
  timeout: { values: /^(-k|-s|--kill-after|--signal)$/, operands: 1 },
  gtimeout: { values: /^(-k|-s|--kill-after|--signal)$/, operands: 1 },
  taskset: { operands: 1 },
  chrt: { operands: 1 },
  flock: { values: /^-[wE]$/, operands: 1 },
  strace: { values: /^-[eopsuPE]$/ },
};
const ELEVATED = { values: /^-[ugCphUDRT]$/ };
/** Options that hold the whole command as one string: `env -S "…"`, `su -c "…"`. */
const COMMAND_STRING: Record<string, RegExp> = { env: /^(?:-S|--split-string=?)([\s\S]*)$/, su: /^(?:-c|--command=?)([\s\S]*)$/ };

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/;

/** Strip env assignments and transparent wrappers; report what they set and any privilege escalation. */
export function unwrap(words: string[]): { words: string[]; privileged: boolean; wrappers: string[]; env: Array<[string, string]> } {
  const w = [...words];
  let privileged = false;
  const wrappers: string[] = [];
  const env: Array<[string, string]> = [];
  for (let guard = 0; guard < 10; guard++) {
    for (let m; w.length && (m = ASSIGNMENT.exec(w[0])); w.shift()) env.push([m[1], m[2]]);
    if (!w.length) break;
    const p = normalizeProgram(w[0]);
    const elevated = PRIVILEGED.has(p);
    const rule = elevated ? ELEVATED : Object.hasOwn(WRAPPERS, p) ? WRAPPERS[p] : undefined;
    if (!rule) break;
    // `command -v x` only looks x up.
    if (p === "command" && /^-[vV]$/.test(w[1] ?? "")) return { words: ["which", ...w.slice(2)], privileged, wrappers, env };
    privileged ||= elevated;
    wrappers.push(p);
    w.shift();
    while (w.length && w[0].startsWith("-")) {
      const flag = w.shift()!;
      if (flag === "--") break;
      const whole = COMMAND_STRING[p]?.exec(flag);
      if (whole) w.unshift(...(whole[1] || w.shift() || "").split(/\s+/).filter(Boolean));
      else if (rule.values?.test(flag)) w.shift();
    }
    if ("operands" in rule) w.splice(0, rule.operands);
  }
  return { words: w, privileged, wrappers, env };
}

const KEYWORDS_BEFORE_COMMAND = new Set("if then elif else while until do ! coproc".split(" "));
const KEYWORDS_ALONE = new Set("fi done esac case function".split(" "));

/** Drop shell grammar in front of a command (`if x`, `do x`). A `for` header gives the loop variable and its values. */
export function stripKeywords(words: string[]): { words: string[]; loop?: { name: string; values: string[] } } {
  let i = 0;
  while (KEYWORDS_BEFORE_COMMAND.has(words[i])) i++;
  const first = words[i];
  if ((first === "for" || first === "select") && words[i + 1]) return { words: [], loop: { name: words[i + 1], values: words.slice(i + 3) } };
  return { words: KEYWORDS_ALONE.has(first) ? [] : words.slice(i) };
}

/** Drops options that come before the subcommand: `docker --context x push`. */
export function skipOptions(args: string[], withValue: RegExp): string[] {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += withValue.test(args[i]) ? 2 : 1;
  return i < args.length ? args.slice(i) : args;
}

/** A JS package manager's subcommand and its arguments, without what only selects a folder or workspace: `pnpm -r publish`, `yarn workspace a test`. */
export function managerArgs(program: string, given: string[]): string[] {
  // `-w` takes a workspace in npm, but means "the root" in pnpm.
  const values = program === "pnpm" ? /^(--filter|--filter-prod|-F|-C|--dir)$/ : /^(--prefix|-w|--workspace|-C|--cwd|--filter|-F|--include|--exclude|--from)$/;
  const args = skipOptions(given, values);
  if (program === "pnpm" && /^(recursive|multi|m)$/.test(args[0])) return skipOptions(args.slice(1), values);
  if (program !== "yarn") return args;
  const inner = args[0] === "workspace" ? args.slice(2) : args[0] === "workspaces" && args[1] === "foreach" ? skipOptions(args.slice(2), values) : args;
  return inner[0] === "npm" ? inner.slice(1) : inner;
}

/** The tool behind `npx x`, `uv run x`, `poetry run x`, …; undefined when the program isn't a runner. */
export function packageRunner(program: string, given: string[]): { tool?: string; rest: string[]; mayDownload: boolean } | undefined {
  const args = /^(npm|pnpm|yarn|bun)$/.test(program) ? managerArgs(program, given) : given;
  const pick = (from: number, mayDownload: boolean) => {
    let i = from;
    while (i < args.length && args[i].startsWith("-")) {
      if (/^(-p|--package|-c|--call)$/.test(args[i])) i++;
      i++;
    }
    return { tool: args[i], rest: args.slice(i + 1), mayDownload };
  };
  if (program === "npx" || program === "pnpx" || program === "bunx") return pick(0, true);
  if ((program === "pnpm" || program === "yarn") && args[0] === "dlx") return pick(1, true);
  if (program === "npm" && (args[0] === "exec" || args[0] === "x")) return pick(1, true);
  if ((program === "pnpm" || program === "yarn" || program === "bun") && args[0] === "exec") return pick(1, false);
  if (program === "uv" && args[0] === "run") return pick(1, false);
  if (program === "uvx") return pick(0, true);
  if ((program === "poetry" || program === "pipenv") && args[0] === "run") return pick(1, false);
  if (program === "bundle" && args[0] === "exec") return pick(1, false);
  if (program === "conda" && args[0] === "run") {
    let i = 1;
    while (i < args.length && args[i].startsWith("-")) {
      if (/^(-n|--name|-p|--prefix)$/.test(args[i])) i++;
      i++;
    }
    return { tool: args[i], rest: args.slice(i + 1), mayDownload: false };
  }
  return undefined;
}
