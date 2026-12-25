// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Notices a reply that has stopped making progress and goes in circles, which
 * small local models do. The same text rarely comes back letter for letter, so
 * this looks at short word sequences: text is old when its sequences have been
 * written twice before in the same reply.
 *
 * Old text adds up, and new text pays it back several times over. A loop
 * reaches the limit quickly, a loop with small changes a little later, and
 * code, tables or lists with similar lines don't, because each line also says
 * something new. Markup and code get more room, because a page of similar cards
 * is mostly old text; the very same text over and over is a loop anywhere.
 */
const SEQUENCE = 4;
/** Characters of old text, not paid back by new text, that make a loop. */
const LIMIT = 3000;
const NEW_TEXT_WEIGHT = 6;
/** How much more changing code may repeat than prose, and the share of symbols that makes text code. Inline code in prose has few of these. */
const CODE_FACTOR = 5;
const CODE_SYMBOLS = 0.02;
/** Tokens in the blocks used to look back for the start of the repetition. */
const BLOCK = 40;

/** A word, one character of a script without spaces, or a stretch without any words ("-----"). */
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}_]{1,32}|[^\p{L}\p{N}_]{24}/gu;

export class RepetitionDetector {
  private pending = "";
  /** Offset of `pending` in the reply. */
  private offset = 0;
  private sequence: string[] = [];
  private counts = new Map<string, number>();
  /** Where each token ends, and how often its sequence had been written before. */
  private tokens: Array<{ end: number; before: number }> = [];
  private balance = 0;
  /** Characters since the last new sequence. */
  private sinceNew = 0;
  private symbols = 0;

  /**
   * Add streamed text. When the reply is going in circles, returns the offset
   * where the repetition began: the text before it is worth keeping.
   */
  push(delta: string): number | undefined {
    this.pending += delta;
    let used = 0;
    for (const m of this.pending.matchAll(TOKEN)) {
      const end = m.index + m[0].length;
      if (end === this.pending.length) break; // the word may continue in the next delta
      this.add(m[0].toLowerCase(), this.offset + end, end - used);
      this.symbols += this.pending.slice(used, end).match(/[<>{}[\];=]/g)?.length ?? 0;
      used = end;
      const isCode = this.symbols > (this.offset + used) * CODE_SYMBOLS;
      if (this.sinceNew >= LIMIT || this.balance >= LIMIT * (isCode ? CODE_FACTOR : 1)) return this.repetitionStart();
    }
    this.pending = this.pending.slice(used);
    this.offset += used;
    return undefined;
  }

  private add(token: string, end: number, length: number): void {
    this.sequence = [...this.sequence.slice(1 - SEQUENCE), token];
    const key = this.sequence.join(" ");
    const before = this.counts.get(key) ?? 0;
    this.counts.set(key, before + 1);
    this.tokens.push({ end, before });
    this.sinceNew = before >= 2 ? this.sinceNew + length : 0;
    this.balance = before >= 2 ? this.balance + length : Math.max(0, this.balance - length * NEW_TEXT_WEIGHT);
  }

  private repetitionStart(): number {
    let i = this.tokens.length;
    for (;;) {
      const block = this.tokens.slice(Math.max(0, i - BLOCK), i);
      if (!block.length || block.filter((t) => t.before).length < block.length * 0.6) break;
      i -= block.length;
    }
    while (this.tokens[i] && !this.tokens[i].before) i++;
    while (i > 0 && this.tokens[i - 1].before) i--;
    // A sequence is recognized at its last token; it began a few tokens earlier.
    return this.tokens[i - SEQUENCE]?.end ?? 0;
  }
}
