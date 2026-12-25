// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Terminal styling. Respects NO_COLOR / FORCE_COLOR and non-TTY output, and
 * falls back to ASCII symbols on legacy Windows consoles. Status is never
 * conveyed by color alone: every state also has a symbol or word.
 */
type Style = (s: string) => string;

function detectColor(stream: NodeJS.WriteStream, pref: "auto" | "always" | "never"): 0 | 1 | 2 | 3 {
  if (pref === "never") return 0;
  if (pref === "always") return 3;
  if ("NO_COLOR" in process.env) return 0;
  if (process.env.FORCE_COLOR === "0") return 0;
  if (process.env.FORCE_COLOR) return 3;
  if (!stream.isTTY) return 0;
  if (process.env.TERM === "dumb") return 0;
  const depth = typeof stream.getColorDepth === "function" ? stream.getColorDepth() : 4;
  return depth >= 24 ? 3 : depth >= 8 ? 2 : 1;
}

function detectUnicode(pref: "auto" | "always" | "never"): boolean {
  if (pref !== "auto") return pref === "always";
  if (process.platform !== "win32") return true;
  // Windows Terminal, VS Code, ConEmu, mintty, and modern shells render Unicode fine.
  return !!(process.env.WT_SESSION || process.env.TERM_PROGRAM || process.env.ConEmuANSI || process.env.TERM || process.env.MSYSTEM);
}

export interface Theme {
  level: number;
  unicode: boolean;
  accent: Style;
  accentBold: Style;
  bold: Style;
  dim: Style;
  italic: Style;
  red: Style;
  green: Style;
  yellow: Style;
  cyan: Style;
  magenta: Style;
  gray: Style;
  inverse: Style;
  sym: {
    ok: string;
    fail: string;
    warn: string;
    info: string;
    bullet: string;
    tool: string;
    branch: string;
    pipe: string;
    prompt: string;
    arrow: string;
    todo: string;
    doing: string;
    done: string;
    thinking: string;
    retry: string;
    spinner: string[];
    hr: string;
  };
}

const wrap = (open: string, close: string): Style => (s) => `\x1b[${open}m${s}\x1b[${close}m`;
const id: Style = (s) => s;

export function makeTheme(stream: NodeJS.WriteStream = process.stdout, prefs: { color?: "auto" | "always" | "never"; unicode?: "auto" | "always" | "never" } = {}): Theme {
  const level = detectColor(stream, prefs.color ?? "auto");
  const unicode = detectUnicode(prefs.unicode ?? "auto");
  const c = (open: string, close = "39"): Style => (level ? wrap(open, close) : id);
  const accent: Style = level >= 3 ? wrap("38;2;0;255;136", "39") : level === 2 ? wrap("38;5;48", "39") : c("92");
  const s = {
    level,
    unicode,
    accent,
    accentBold: level ? (x: string) => `\x1b[1m${accent(x)}\x1b[22m` : id,
    bold: c("1", "22"),
    dim: c("2", "22"),
    italic: c("3", "23"),
    red: c("91"),
    green: c("92"),
    yellow: c("93"),
    cyan: c("96"),
    magenta: c("95"),
    gray: c("90"),
    inverse: c("7", "27"),
    sym: unicode
      ? {
          ok: "✓",
          fail: "✗",
          warn: "⚠",
          info: "ℹ",
          bullet: "•",
          tool: "●",
          branch: "└",
          pipe: "│",
          prompt: "❯",
          arrow: "→",
          todo: "○",
          doing: "▸",
          done: "✓",
          thinking: "✻",
          retry: "↻",
          spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
          hr: "─",
        }
      : {
          ok: "OK",
          fail: "X",
          warn: "!",
          info: "i",
          bullet: "*",
          tool: "*",
          branch: "\\",
          pipe: "|",
          prompt: ">",
          arrow: "->",
          todo: "[ ]",
          doing: "[>]",
          done: "[x]",
          thinking: "~",
          retry: "~",
          spinner: ["|", "/", "-", "\\"],
          hr: "-",
        },
  };
  return s;
}

export function logo(t: Theme): string[] {
  if (!t.unicode) return [t.accentBold("MENDIT")];
  return [t.accent("█▀▄▀█ █▀▀ █▄ █ █▀▄ █ ▀█▀"), t.accent("█ ▀ █ ██▄ █ ▀█ █▄▀ █  █ ")];
}

const TITLE = [
  ["███    ███ ███████ ███    ██ ██████ ", "██ ████████"],
  ["████  ████ ██      ████   ██ ██   ██", "██    ██   "],
  ["██ ████ ██ █████   ██ ██  ██ ██   ██", "██    ██   "],
  ["██  ██  ██ ██      ██  ██ ██ ██   ██", "██    ██   "],
  ["██      ██ ███████ ██   ████ ██████ ", "██    ██   "],
];

/** The opening title, "mend" and "it" in two colours. Smaller where there is little room. */
export function title(t: Theme, cols: number, rows: number): string[] {
  if (cols < 56 || rows < 22) return logo(t);
  const paint = (s: string) => (t.unicode ? s : s.replace(/█/g, "#"));
  return TITLE.map(([mend, it]) => `${t.bold(paint(mend))} ${t.accentBold(paint(it))}`);
}

export function terminalWidth(): number {
  return Math.max(40, Math.min(process.stdout.columns || 100, 160));
}
