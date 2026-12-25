// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { StreamStyler } from "../src/cli/markdown.js";
import { makeTheme } from "../src/cli/theme.js";

const plain = makeTheme(process.stdout, { color: "never", unicode: "always" });

function render(text: string, chunkSize: number): string {
  const s = new StreamStyler(plain);
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) out += s.push(text.slice(i, i + chunkSize));
  return out + s.end();
}

const SAMPLE = [
  "# Summary",
  "Fixed **two** bugs in `calc.py`:",
  "- add() used `-`",
  "- div() ignored zero",
  "",
  "```python",
  "def add(a, b):",
  "    return a * b  # not bold",
  "```",
  "Done with 2*3=6 math.",
].join("\n");

describe("StreamStyler", () => {
  it("strips markdown syntax in plain mode", () => {
    const out = render(SAMPLE, 1000);
    expect(out).toContain("Summary");
    expect(out).not.toContain("# Summary");
    expect(out).toContain("Fixed two bugs in calc.py:");
    expect(out).toContain("• add() used -");
    expect(out).toContain("  def add(a, b):");
    expect(out).toContain("return a * b  # not bold");
    expect(out).toContain("2*3=6");
    expect(out).not.toContain("```");
  });

  it("produces identical output regardless of chunking", () => {
    const whole = render(SAMPLE, 10_000);
    for (const size of [1, 2, 3, 5, 7, 13]) expect(render(SAMPLE, size)).toBe(whole);
  });

  it("does not lose trailing text", () => {
    expect(render("ends with star *", 3)).toBe("ends with star *");
    expect(render("#", 1)).toBe("#");
  });
});
