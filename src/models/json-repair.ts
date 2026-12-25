// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Best-effort repair of the almost-JSON smaller models produce: code fences,
 * trailing commas, single quotes, raw newlines inside strings, and missing
 * closing brackets. Returns undefined when repair fails.
 *
 * Only the syntax between strings is repaired. A string that never ends means
 * the text was cut off, and closing it could turn into half a file on disk.
 */
export function repairJson(raw: string): unknown | undefined {
  let s = raw.trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) s = fence[1];
  const start = s.search(/[[{]/);
  if (start > 0) s = s.slice(start);

  for (const fix of [(x: string) => x, tidy, (x: string) => tidy(doubleQuotes(x))]) {
    try {
      return JSON.parse(fix(s));
    } catch {
      /* next */
    }
  }
  return undefined;
}

const ENDS_LIST = /\s*(?:[}\]]|$)/y;

/** Escape raw line breaks and tabs in strings, drop trailing commas, and add missing closing brackets. */
function tidy(s: string): string {
  const open: string[] = [];
  let inString = false;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === "\\") out += ch + (s[++i] ?? "");
      else if (ch === "\n") out += "\\n";
      else if (ch === "\t") out += "\\t";
      else if (ch !== "\r") out += ch;
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") open.push("}");
    else if (ch === "[") open.push("]");
    else if (ch === "}" || ch === "]") open.pop();
    else if (ch === ",") {
      ENDS_LIST.lastIndex = i + 1;
      if (ENDS_LIST.test(s)) continue;
    }
    out += ch;
  }
  if (inString) throw new SyntaxError("Unterminated string.");
  return out + open.reverse().join("");
}

/** Turn 'single-quoted' strings into JSON strings, leaving double-quoted ones as they are. */
function doubleQuotes(s: string): string {
  return s.replace(/"(?:[^"\\]|\\.)*"|'((?:[^'\\]|\\.)*)'/gs, (whole, inner?: string) =>
    inner === undefined ? whole : `"${inner.replace(/\\.|"/gs, (m) => (m === '"' ? '\\"' : m === "\\'" ? "'" : m))}"`,
  );
}
