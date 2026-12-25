// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Theme } from "./theme.js";

/**
 * Incremental Markdown styler for streamed model output. Text is emitted as
 * soon as it arrives; only a few characters at the start of a line (to spot
 * fences, headings, bullets) and a trailing "*" (to spot bold) are held back.
 * Output is identical no matter how the input is chunked.
 */
type Mode = "lineStart" | "body" | "fenceLine";

const COULD_BE_PREFIX = /^ {0,3}(`{1,2}|~{1,2}|#{1,6}|[-*+])?$/;

export class StreamStyler {
  private mode: Mode = "lineStart";
  private lineBuf = "";
  private heldStar = false;
  private inFence = false;
  private inCode = false;
  private inBold = false;
  private inHeading = false;

  constructor(private readonly t: Theme) {}

  private on(code: string): string {
    return this.t.level ? `\x1b[${code}m` : "";
  }

  push(chunk: string): string {
    let out = "";
    let text = chunk;
    if (this.heldStar) {
      text = "*" + text;
      this.heldStar = false;
    }
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (this.mode === "fenceLine") {
        if (c === "\n") {
          out += this.toggleFence(this.lineBuf) + "\n";
          this.lineBuf = "";
          this.mode = "lineStart";
        } else this.lineBuf += c;
        i++;
        continue;
      }
      if (this.mode === "lineStart") {
        if (c === "\n") {
          out += this.decideLine(this.lineBuf, true) + "\n";
          this.lineBuf = "";
          this.mode = "lineStart";
          i++;
          continue;
        }
        this.lineBuf += c;
        i++;
        if (!COULD_BE_PREFIX.test(this.lineBuf)) out += this.decideLine(this.lineBuf, false);
        continue;
      }
      // body
      if (c === "\n") {
        out += this.closeLine() + "\n";
        this.mode = "lineStart";
        i++;
        continue;
      }
      if (this.inFence) {
        const nl = text.indexOf("\n", i);
        const seg = text.slice(i, nl === -1 ? text.length : nl);
        out += this.t.cyan(seg);
        i += seg.length;
        continue;
      }
      if (c === "`") {
        this.inCode = !this.inCode;
        i++;
        continue;
      }
      if (c === "*" && !this.inCode) {
        if (i + 1 >= text.length) {
          this.heldStar = true;
          i++;
          continue;
        }
        if (text[i + 1] === "*") {
          this.inBold = !this.inBold;
          out += this.on(this.inBold ? "1" : "22");
          i += 2;
          continue;
        }
      }
      let j = i + 1;
      while (j < text.length && !"`*\n".includes(text[j])) j++;
      const seg = text.slice(i, j);
      out += this.inCode ? this.t.cyan(seg) : seg;
      i = j;
    }
    return out;
  }

  /** Decide how to render a line start once it can no longer be an unfinished marker. */
  private decideLine(buf: string, lineEnded: boolean): string {
    this.lineBuf = "";
    if (/^ {0,3}(```|~~~)/.test(buf)) {
      if (lineEnded) return this.toggleFence(buf);
      this.mode = "fenceLine";
      this.lineBuf = buf;
      return "";
    }
    this.mode = "body";
    if (this.inFence) return this.t.cyan(`  ${buf}`);
    const heading = buf.match(/^( {0,3})#{1,6} $/);
    if (heading) {
      this.inHeading = true;
      return heading[1] + this.on("1");
    }
    const bullet = buf.match(/^( {0,3})[-*+] $/);
    if (bullet) return `${bullet[1]}${this.t.accent(this.t.sym.bullet)} `;
    // Not a marker: render the buffered characters as ordinary body text.
    const rest = this.push(buf);
    return lineEnded ? rest + this.closeLine() : rest;
  }

  private toggleFence(line: string): string {
    const lang = line.trim().replace(/^(```|~~~)/, "").trim();
    this.inFence = !this.inFence;
    this.mode = "lineStart";
    return this.inFence && lang ? this.t.dim(`  ${lang}`) : "";
  }

  private closeLine(): string {
    let s = "";
    if (this.inHeading || this.inBold) s += this.on("22");
    this.inHeading = false;
    this.inBold = false;
    this.inCode = false;
    return s;
  }

  /** Flush held characters and reset styles at the end of a message. */
  end(): string {
    let out = "";
    if (this.mode === "fenceLine") out += this.toggleFence(this.lineBuf);
    else if (this.mode === "lineStart" && this.lineBuf) {
      const buf = this.lineBuf;
      this.lineBuf = "";
      this.mode = "body";
      out += this.inFence ? this.t.cyan(`  ${buf}`) : buf;
    }
    if (this.heldStar) {
      out += "*";
      this.heldStar = false;
    }
    out += this.closeLine();
    this.inFence = false;
    this.mode = "lineStart";
    this.lineBuf = "";
    return out;
  }
}
