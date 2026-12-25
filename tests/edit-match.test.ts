// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { EditMatchError, findEditTarget } from "../src/tools/edit-match.js";

const apply = (content: string, oldS: string, newS: string) => {
  const m = findEditTarget(content, oldS, newS);
  return { out: content.slice(0, m.start) + m.replacement + content.slice(m.end), strategy: m.strategy };
};

describe("findEditTarget", () => {
  it("applies exact unique matches", () => {
    expect(apply("a\nb\nc\n", "b", "B").out).toBe("a\nB\nc\n");
  });

  it("rejects ambiguous matches with line numbers", () => {
    const src = "def process_user(n):\n    return n.strip()\n\ndef process_admin(n):\n    return n.strip()\n";
    expect(() => findEditTarget(src, "    return n.strip()", "    return n.strip().upper()")).toThrow(/2 places.*lines 2, 5/);
  });

  it("edits only the targeted function when context is given (the ambiguous.py case)", () => {
    const src = "def process_user(n):\n    return n.strip()\n\ndef process_admin(n):\n    return n.strip()\n\ndef process_guest(n):\n    return n.strip()\n";
    const { out } = apply(src, "def process_admin(n):\n    return n.strip()", "def process_admin(n):\n    return n.strip().upper()");
    expect(out.match(/upper/g)).toHaveLength(1);
    expect(out).toContain("def process_admin(n):\n    return n.strip().upper()");
  });

  it("repairs the indentation frame of an inline multi-line replacement (live qwen3 failure)", () => {
    const src = "def divide(a, b):\n    return a / b\n";
    // Exactly what the model sent: unindented old_string, new_string indented for an imagined 8-space frame.
    const { out } = apply(src, "return a / b", 'if b == 0:\n            raise ValueError("Cannot divide by zero.")\n        return a / b');
    expect(out).toBe('def divide(a, b):\n    if b == 0:\n        raise ValueError("Cannot divide by zero.")\n    return a / b\n');
  });

  it("treats relative inline replacements as relative to the line indentation", () => {
    const src = "def f(x):\n    return x\n";
    const { out } = apply(src, "return x", "if x is None:\n    return 0\nreturn x");
    expect(out).toBe("def f(x):\n    if x is None:\n        return 0\n    return x\n");
  });

  it("tolerates trailing whitespace and re-indents when the model's indentation is off", () => {
    const src = "class A:\n    def f(self):\n        return 1   \n";
    const { out, strategy } = apply(src, "def f(self):\n    return 1", "def f(self):\n    return 2");
    expect(out).toBe("class A:\n    def f(self):\n        return 2\n");
    expect(strategy).toBe("indentation");
  });

  it("normalizes smart quotes without shifting offsets", () => {
    const src = "msg = 'it’s fine' … done\nnext = 1\n";
    const { out } = apply(src, "msg = 'it's fine'", "msg = 'ok'");
    expect(out).toBe("msg = 'ok' … done\nnext = 1\n");
  });

  it("unescapes double-escaped newlines", () => {
    const src = "a = 1\nb = 2\n";
    expect(apply(src, "a = 1\\nb = 2", "a = 10\\nb = 20").out).toBe("a = 10\nb = 20\n");
  });

  it("refuses low-confidence fuzzy matches and points to the closest line", () => {
    const src = "print('test case scenario for mendit')\na=10\n";
    expect(() => findEditTarget(src, "old_title", "new_title")).toThrow(EditMatchError);
    expect(() => findEditTarget(src, "print('test case scenario for mendt')", "x")).toThrow(/closest line is 1/);
  });

  it("says that a fix is already in place, and to look at another line (live qwen3 loop)", () => {
    const cart = "function total(items) {\n  let sum = 0;\n  return sum >= 100 ? sum * 0.9 : sum;\n}\n";
    const line = "return sum >= 100 ? sum * 0.9 : sum;";
    expect(() => findEditTarget(cart, line, line)).toThrow(/line 3 already has exactly this text.*different line/);
  });

  it("explains identical old/new strings", () => {
    expect(() => findEditTarget("x", "y", "y")).toThrow(/identical.*TAB/);
  });
});

describe("a correct edit is applied exactly as written", () => {
  it("keeps the indentation of a line wrapped in a block", () => {
    const src = "def run(ok):\n    foo()\n    bar()\n";
    expect(apply(src, "foo()", "if ok:\n        foo()").out).toBe("def run(ok):\n    if ok:\n        foo()\n    bar()\n");
  });

  it("keeps the indentation of lines added at the same level", () => {
    const src = "def f(x):\n    return g(x)\n";
    expect(apply(src, "return g(x)", "y = g(x)\n    return y").out).toBe("def f(x):\n    y = g(x)\n    return y\n");
  });

  it("does not nest a new top-level function in the one before it", () => {
    const src = "def f(x):\n    return x\n\n\nprint(f(1))\n";
    expect(apply(src, "return x", "return x\n\n\ndef g(x):\n    return -x").out).toBe("def f(x):\n    return x\n\n\ndef g(x):\n    return -x\n\n\nprint(f(1))\n");
  });

  it("does the same in languages with braces", () => {
    const src = "class A {\n  f() {\n    return 1;\n  }\n}\n";
    expect(apply(src, "return 1;", "return 1;\n  }\n\n  g() {\n    return 2;").out).toBe("class A {\n  f() {\n    return 1;\n  }\n\n  g() {\n    return 2;\n  }\n}\n");
    expect(apply(src, "return 1;", "return [\n      1,\n    ];").out).toBe("class A {\n  f() {\n    return [\n      1,\n    ];\n  }\n}\n");
  });

  it("still repairs lines written relative to the snippet", () => {
    const src = "def f():\n    x = 1\n    return x\n";
    expect(apply(src, "x = 1", "x = 1\ny = 2").out).toBe("def f():\n    x = 1\n    y = 2\n    return x\n");
    const js = "function f(a) {\n  return a;\n}\n";
    expect(apply(js, "return a;", "if (!a) {\n  return 0;\n}\nreturn a;").out).toBe("function f(a) {\n  if (!a) {\n    return 0;\n  }\n  return a;\n}\n");
  });
});

describe("a tolerated mismatch changes nothing else", () => {
  it("adds no blank line when the snippet ends with a newline", () => {
    expect(apply("a\n  b  \nc\n", "  b\n", "  B\n").out).toBe("a\n  B\nc\n");
    expect(apply("a\n  b  \nc\n", "  b\n", "").out).toBe("a\nc\n");
  });

  it("keeps the indentation when only the inner spacing differs", () => {
    expect(apply("def f():\n    x  =  1\n    return x\n", "x = 1", "x = 2").out).toBe("def f():\n    x = 2\n    return x\n");
  });

  it("does not count the blank lines above a match as other matches", () => {
    expect(apply("a\n\n\nfoo   bar\n", "foo bar", "x").out).toBe("a\n\n\nx\n");
  });

  it("keeps the file's version of lines that the edit does not change", () => {
    expect(apply("s = “hello”\nx = 1\n", 's = "hello"\nx = 1', 's = "hello"\nx = 2').out).toBe("s = “hello”\nx = 2\n");
    const src = "timeout = 3000\nretries = 5\nname = 'a'\n";
    expect(apply(src, "timeout = 300\nretries = 5\nname = 'a'", "timeout = 300\nretries = 6\nname = 'a'").out).toBe("timeout = 3000\nretries = 6\nname = 'a'\n");
    // Trailing spaces and odd indentation in untouched lines are not the edit's business either.
    expect(apply("if a:\n    b()  \n    c()\n", "if a:\n  b()\n  c()", "if a:\n  b()\n  d()").out).toBe("if a:\n    b()  \n    d()\n");
  });

  it("refuses when the line to change is not what the model thinks it is", () => {
    const src = "timeout = 3000\nretries = 5\nname = 'a'\n";
    expect(() => findEditTarget(src, "timeout = 300\nretries = 5\nname = 'a'", "timeout = 600\nretries = 5\nname = 'a'")).toThrow(/line 1.*timeout = 3000/);
  });

  it("reports overlapping matches as ambiguous", () => {
    expect(() => findEditTarget("}\n}\n}\n", "}\n}", "}")).toThrow(/2 places/);
  });

  it("unescapes backslashes in the replacement once", () => {
    expect(apply('say("hi")\n', 'say(\\"hi\\")', 'say(\\"hi\\\\n\\")').out).toBe('say("hi\\n")\n');
  });

  it("answers quickly for minified files", () => {
    const src = `${"var a=1;".repeat(15_000)}\n`;
    const started = Date.now();
    expect(() => findEditTarget(src, "function missing(){".repeat(400), "x")).toThrow(/not found/);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
