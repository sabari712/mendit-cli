// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHeadless } from "../src/cli/headless.js";
import { TerminalUI } from "../src/cli/render.js";
import { Repl } from "../src/cli/repl.js";
import { TerminalIO } from "../src/cli/terminal.js";
import { makeTheme } from "../src/cli/theme.js";
import { createRuntime, type Runtime } from "../src/core/runtime.js";
import { defaultConfig } from "../src/config/schema.js";
import { collectEvidence, findMismatches } from "../src/evidence/assess.js";
import { classifyCheck, couldNotRun, foundNoTests } from "../src/evidence/checks.js";
import { claimsChanges, claimsVerification, looksUnfinished } from "../src/evidence/claims.js";
import { ChangeLedger, type CheckRecord } from "../src/evidence/ledger.js";
import { OllamaProvider } from "../src/models/ollama.js";
import { RepetitionDetector } from "../src/models/repetition.js";
import { makeAgent, RecordingUI, tempProject } from "./helpers.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const signal = () => new AbortController().signal;
const plain = makeTheme(process.stdout, { color: "never", unicode: "always" });
const mockScript = (steps: unknown[]) => {
  const path = join(mkdtempSync(join(tmpdir(), "mendit-script-")), "script.json");
  writeFileSync(path, JSON.stringify(steps));
  return path;
};
const testFile = (ok: boolean) => `import test from "node:test"; import assert from "node:assert"; test("t", () => assert.ok(${ok}));\n`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a passing check doesn't cover other tests that failed", () => {
  const run = (command: string, cwd?: string) => ({ toolCalls: [{ name: "run_command", input: { command, ...(cwd ? { cwd } : {}) } }] });
  const turn = async (files: Record<string, string>, ...steps: ReturnType<typeof run>[]) => {
    const made = makeAgent({ root: tempProject(files), mode: "autonomous", script: [{ toolCalls: [{ name: "write_file", input: { path: "a.mjs", content: "export const a = 1;\n" } }] }, ...steps, { text: "Done. The tests pass." }] });
    made.config.agent.evidence = "report";
    return (await made.agent.runTurn("add a.mjs", signal())).evidence;
  };

  it("in another file", async () => {
    const files = { "a.test.mjs": testFile(false), "b.test.mjs": testFile(true) };
    const e = await turn(files, run("node --test a.test.mjs"), run("node --test b.test.mjs"));
    expect(e.status).toBe("failing");
    expect(e.mismatches.map((m) => m.kind)).toEqual(["check_failed"]);
    // A file that doesn't exist has nothing to say about the code.
    for (const wrong of ["node --test test/b.test.mjs", "node test/b.test.mjs"]) expect((await turn(files, run(wrong), run("node --test b.test.mjs"))).status, wrong).toBe("verified");
  });

  it("in another package", async () => {
    const pkg = (code: number) => JSON.stringify({ name: "x", scripts: { test: `node -e process.exit(${code})` } });
    const files = { "api/package.json": pkg(1), "web/package.json": pkg(0) };
    expect((await turn(files, run("npm test", "api"), run("npm test", "web"))).status).toBe("failing");
    expect((await turn(files, run("cd api && npm test"), run("cd web && npm test"))).status).toBe("failing");
  });

  it("unless they never started", () => {
    for (const out of ["ERROR: file or directory not found: tests/test_x.py", 'npm error Missing script: "test:unt"', "error: no test target named `foo`", 'error Command "test:unt" not found.', "Task 'tset' not found in root project 'app'."]) expect(couldNotRun(1, out), out).toBe(true);
    for (const out of ["AssertionError: user not found", "Error: Cannot find module './parser'\n  requireStack: [ '/app/a.js' ]", "1 failed, 2 passed"]) expect(couldNotRun(1, out), out).toBe(false);
  });

  const status = async (...checks: Array<[command: string, outcome: CheckRecord["outcome"]]>) => {
    const ledger = new ChangeLedger();
    ledger.recordFile({ rel: "a.ts", added: 1, removed: 0, kind: "modified" });
    for (const [command, outcome] of checks) ledger.recordCheck({ kind: "test", command, outcome, exitCode: outcome === "pass" ? 0 : 1 });
    return (await collectEvidence(ledger)).status;
  };

  it("whatever the runner, but a run that includes them settles it", async () => {
    for (const [failed, passed] of [["pytest tests/test_a.py", "pytest tests/test_b.py"], ["go test ./pkg/a", "go test ./pkg/b"], ["cargo test -p core", "cargo test -p cli"], ["npm run test:e2e", "npm run test:unit"], ["npm test -w api", "npm test -w web"], ["./gradlew :app:test", "./gradlew :lib:test"], ["npx vitest run src/a.test.ts", "npx vitest run src/b.test.ts"]])
      expect(await status([failed, "fail"], [passed, "pass"]), passed).toBe("failing");
    for (const [failed, passed] of [["pytest tests/test_a.py", "pytest"], ["pytest tests/test_a.py", "python -m pytest tests"], ["pytest tests/test_a.py::test_x", "pytest tests/test_a.py -v"], ["pytest .\\tests\\test_a.py", "pytest tests/test_a.py"], ["go test ./pkg/a", "go test ./..."], ["npm run test:unit", "npm test"], ["npx vitest run src/a.test.ts", "npm test"], ["npx vitest run src/a.test.ts", "npx vitest run a.test.ts"], ["npm test", "npx vitest run"], ["cd api && pytest", "pytest"], ["npm run test:unit", "npm run test:all"]])
      expect(await status([failed, "fail"], [passed, "pass"]), passed).toBe("verified");
  });
});

describe("a run that tested nothing is no evidence", () => {
  it.each([
    ["gradle", "> Task :compileJava\n> Task :test NO-SOURCE\n\nBUILD SUCCESSFUL in 1s"],
    ["ctest", "Test project /build\nNo tests were found!!!"],
    ["phpunit", "PHPUnit 9.5.0\n\nNo tests executed!"],
    ["rspec", "No examples found.\n\nFinished in 0.0002 seconds\n0 examples, 0 failures"],
    ["swift", "Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds"],
  ])("%s", (_name, output) => expect(foundNoTests(output)).toBe(true));

  it("unless another module has tests", () => {
    for (const out of ["> Task :lib:test NO-SOURCE\n> Task :app:compileTestJava\n> Task :app:test\n\nBUILD SUCCESSFUL", "> Task :lib:test NO-SOURCE\n> Task :app:test UP-TO-DATE\n\nBUILD SUCCESSFUL", "10 examples, 0 failures", "100% tests passed, 0 tests failed out of 3"]) expect(foundNoTests(out), out).toBe(false);
  });

  it("also when Mendit ran the check itself", async () => {
    vi.stubEnv("MENDIT_MOCK_SCRIPT", mockScript([{ text: "Hi." }]));
    const root = tempProject({ "package.json": JSON.stringify({ name: "x", scripts: { test: "node t.mjs" } }), "t.mjs": 'console.log("No tests found, exiting with code 0");' });
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    const code = await runHeadless({ cwd: root, cli: { provider: "mock", model: "mock-1" }, prompt: "hello", json: true, events: false, verify: true, allowSecrets: false, noMcp: true });
    expect(JSON.parse(out).evidence.status).toBe("inconclusive");
    expect(code).toBe(0);
  }, 60_000);

  it("commands of a check program that check nothing", () => {
    for (const c of ["npx tsc --init", "npx tsc -v", "tsc --showConfig", "pytest --co -q", "pytest -h", "jest -v", "npx jest --init", "npx eslint --init", "npx vitest list", "npx cypress open", "golangci-lint version", "ruff clean", "npx biome init", "make -n test", "./gradlew test --dry-run", "go test -c ./pkg"]) expect(classifyCheck(c), c).toBeUndefined();
    for (const c of ["pytest -v", "go test -v ./...", "npx mocha -c", "npx vitest run list.test.ts", "pytest -n 4", "./gradlew test"]) expect(classifyCheck(c)?.kind, c).toBe("test");
  });

  it("a build file is code, whatever its extension", async () => {
    for (const rel of ["CMakeLists.txt", "requirements.txt", "requirements-dev.txt"]) {
      const ledger = new ChangeLedger();
      ledger.recordCheck({ kind: "test", command: "ctest", outcome: "pass", exitCode: 0 });
      ledger.recordFile({ rel, added: 1, removed: 0, kind: "modified" });
      expect((await collectEvidence(ledger)).status, rel).toBe("stale");
    }
  });
});

describe("everyday commands count as checks", () => {
  it.each(
    Object.entries({
      test: ["npm -w web test", "npm -w packages/api run test", "yarn workspaces foreach -A run test", "./gradlew testDebugUnitTest", "./gradlew :app:testDebugUnitTest", "./gradlew integrationTest", "make unittest", "go -C svc test ./...", "gotestsum ./...", "cargo t", "pdm run pytest", "hatch run test", "ng test --watch=false", "cmake --build build --target test"],
      build: ["npx vite build", "vite build", "npx next build", "ng build", "npx webpack", "cmake --build build", "./gradlew assembleDebug", "./gradlew compileJava", "./gradlew compileTestKotlin"],
      lint: ["next lint", "cargo fmt --check", "cargo fmt --all -- --check", "dotnet format --verify-no-changes", "./gradlew ktlintCheck"],
    }).flatMap(([kind, commands]) => commands.map((c) => [c, kind])),
  )("%s → %s", (command, kind) => expect(classifyCheck(command)).toEqual({ kind, masked: false }));

  it("without mistaking other commands of the same tools", () => {
    for (const c of ["npx vite", "vite preview", "next dev", "pnpm -w add vitest", "cmake -B build", "cargo fmt", "dotnet format", "./gradlew processTestResources", "./gradlew bootRun", "pdm run python app.py"]) expect(classifyCheck(c), c).toBeUndefined();
    expect(classifyCheck("pnpm -w test")?.kind).toBe("test");
  });
});

describe("normal final messages are not flagged", () => {
  const flags = (text: string, request: string) => {
    const ledger = new ChangeLedger();
    return findMismatches(text, request, { status: "not_needed", checks: [], editedTests: [] }, ledger, true).map((m) => m.kind);
  };

  it.each([
    "I verified that no other callers use this function.",
    "I've verified that the config file already contains this setting.",
    "The test passes an empty string to `login()` and expects an error.",
    "This test passes `null` as the user.",
    "The build passes the version through an environment variable.",
    "When all checks pass, the deploy job runs.",
    "Once the tests pass, you can merge the PR.",
    "This ensures the tests pass on Windows too.",
    "Run `npm test` and check that all tests pass.",
    "## Test results:\nI was unable to run the tests because npm is missing.",
    "The timeout has been changed from 30 to 60 in the last commit.",
    "I've created a plan with four steps.",
    "I've added a short summary below.",
    "TLS is handled by Let's Encrypt.",
    "The middleware is going to check the token first.",
    "It returns early. Next, I'd suggest adding a test for the empty case.",
    "Tell me which option you prefer and I'll implement it.",
    "Please set the API key, then I'll run the tests.",
    "Say the word and I'll update the docs too.",
  ])("%s", (text) => expect(flags(text, "how does this work?")).toEqual([]));

  it("while real claims still are", () => {
    for (const t of ["After the fix, all tests pass.", "I can confirm that all tests pass.", "I verified that the fix works.", "The tests pass in 3 ms.", "I ran the tests and they all pass.", "All existing tests still pass.", "All tests ran successfully.", "All tests continue to pass.", "Test results: 3 passed, 0 failed."]) expect(claimsVerification(t), t).toBe(true);
    expect(flags("I've updated the parser.", "how does this work?")).toEqual(["no_changes"]);
    expect(flags("The parser has been updated.", "fix the parser")).toEqual(["no_changes"]);
    expect(claimsChanges("I've updated the plan.md file.")).toBe(true);
    for (const t of ["I'm going to run the tests.", "The fix is in place. Going to run the tests now.", "Next, I will fix the parser.", "I'll confirm the fix by running the tests.", "Now let's run the tests."]) expect(looksUnfinished(t), t).toBe(true);
  });

  it("about earlier work, after the session was resumed", async () => {
    const root = tempProject({ "a.js": "1\n" });
    const start = (steps: unknown[], resumeId?: string) => {
      vi.stubEnv("MENDIT_MOCK_SCRIPT", mockScript(steps));
      return createRuntime({ cwd: root, cli: { provider: "mock", model: "mock-1", mode: "autonomous" }, interactive: true, ui: new RecordingUI(), noMcp: true, resumeId });
    };
    const first = await start([{ toolCalls: [{ name: "write_file", input: { path: "b.js", content: "2\n" } }] }, { text: "Done." }, { text: "Done." }]);
    await first.agent.runTurn("add b.js", signal());
    await first.dispose();
    const again = await start([{ text: "I've created b.js." }], first.session.id);
    const r = await again.agent.runTurn("what did you do?", signal());
    await again.dispose();
    expect(r.evidence.mismatches).toEqual([]);
  }, 30_000);
});

describe("context size and compaction", () => {
  it("counts a request that Ollama had to repeat once, not twice", async () => {
    let replies = 0;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        if (req.url === "/api/show") return res.end(JSON.stringify({ capabilities: ["completion", "tools"], model_info: { "qwen3.context_length": 40960 } }));
        const text = JSON.parse(raw).tools ? (replies++ ? "It says hello." : "") : '{"tool": "read_file", "arguments": {"path": "a.txt"}}';
        res.end(JSON.stringify({ message: { role: "assistant", content: text }, done: true, done_reason: "stop", prompt_eval_count: 8000, eval_count: 80 }) + "\n");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { agent, model, ui } = makeAgent({ root: tempProject({ "a.txt": "hello\n" }), script: [] });
      const provider = new OllamaProvider({ name: "ollama", model: "qwen3:8b", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, options: { ...defaultConfig().model_options, num_ctx: 16_000 } });
      Object.assign(model, { provider: provider, info: await provider.modelInfo() });
      const r = await agent.runTurn("what does a.txt say?", signal());
      expect(r.finalText).toBe("It says hello.");
      expect(agent.usage.inputTokens).toBe(24_000);
      expect(agent.currentContextTokens()).toBeLessThan(9000);
      expect([...r.warnings, ...ui.notices]).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("keeps the images of the request it is working on", async () => {
    const words = (from: number) => Array.from({ length: 2500 }, (_, i) => `w${from + i}`).join(" ");
    const { agent, model, provider } = makeAgent({ root: tempProject(), script: [{ text: words(0) }, { text: words(5000) }, { text: "SUMMARY" }, { text: "It is a red square." }] });
    await agent.runTurn("one", signal());
    await agent.runTurn("two", signal());
    Object.assign(model, { provider: provider, info: { id: "m", contextWindow: 12_000 } });
    await agent.runTurn("what is in this picture?", signal(), [{ mediaType: "image/png", data: "AAAA", name: "shot.png" }]);
    expect(provider.requests.map((r) => r.purpose)).toEqual(["agent", "agent", "compaction", "agent"]);
    expect(provider.requests.at(-1)!.messages.flatMap((m) => (m.role === "user" ? (m.images ?? []) : [])).map((i) => i.name)).toEqual(["shot.png"]);
  });
});

describe("repetition", () => {
  const stopsAfter = (text: string) => {
    const d = new RepetitionDetector();
    for (let i = 0; i < text.length; i += 9) if (d.push(text.slice(i, i + 9)) !== undefined) return i;
    return undefined;
  };
  const card = (i: number) =>
    `<div class="max-w-sm rounded overflow-hidden shadow-lg bg-white hover:shadow-xl transition-shadow duration-300 ease-in-out">\n  <img class="w-full h-48 object-cover object-center" src="/img/${i}.jpg" alt="Product ${i}">\n  <div class="px-6 py-4">\n    <div class="font-bold text-xl mb-2 text-gray-900">Product ${i}</div>\n    <p class="text-gray-700 text-base leading-relaxed">Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>\n  </div>\n  <div class="px-6 pt-4 pb-2">\n    <span class="inline-block bg-gray-200 rounded-full px-3 py-1 text-sm font-semibold text-gray-700 mr-2 mb-2">New</span>\n    <button class="bg-blue-500 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded focus:outline-none focus:shadow-outline">Buy now</button>\n  </div>\n</div>\n`;

  it("a page with twelve product cards is not a loop", () => {
    expect(stopsAfter(Array.from({ length: 12 }, (_, i) => card(i + 1)).join(""))).toBeUndefined();
  });

  it("a loop about code still is", () => {
    const say = (i: number) => `Wait, but \`parse()\` returns \`${["None", "[]", "rows"][i % 3]}\` when \`line\` is ${["empty", "blank"][i % 2]}. So the ${["test", "caller"][(i >> 1) % 2]} in \`test_parse.py\` would fail. Let me check \`parse()\` again. `;
    expect(stopsAfter(Array.from({ length: 400 }, (_, i) => say(i)).join(""))).toBeLessThan(8000);
  });

  it("the same card over and over is", () => {
    expect(stopsAfter(card(1).repeat(60))).toBeLessThan(6000);
    expect(stopsAfter(Array.from({ length: 200 }, (_, i) => card(i + 1)).join(""))).toBeLessThan(40_000);
  });
});

describe("terminal", () => {
  it("waits for Enter when pasted text doesn't end with a newline", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
    const real = { stdin: Object.getOwnPropertyDescriptor(process, "stdin")!, tty: Object.getOwnPropertyDescriptor(process.stdout, "isTTY") };
    vi.stubEnv("MENDIT_HOME", mkdtempSync(join(tmpdir(), "mendit-home-")));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const answer = new TerminalIO().readPrompt("> ", "… ");
      input.write("fix these:\rone\rtwo");
      await new Promise((r) => setTimeout(r, 150));
      input.write("\r");
      expect(await answer).toEqual({ kind: "line", text: "fix these:\none\ntwo" });
    } finally {
      Object.defineProperty(process, "stdin", real.stdin);
      if (real.tty) Object.defineProperty(process.stdout, "isTTY", real.tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  it("Ctrl+C stops /compact, not Mendit", async () => {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    let interrupt: (() => void) | undefined;
    const io = { isTTY: false, watchInterrupt: (f: () => void) => ((interrupt = f), () => (interrupt = undefined)) } as unknown as TerminalIO;
    const compact = (s?: AbortSignal) => new Promise<boolean>((resolve, reject) => (s ? s.addEventListener("abort", () => reject(new Error("Request cancelled."))) : resolve(true)));
    const repl = new Repl({ agent: { compact } } as unknown as Runtime, new TerminalUI(plain, io), io, plain);
    const done = repl["command"]("/compact");
    expect(interrupt).toBeDefined();
    interrupt!();
    await done;
    expect(out).toContain("cancelled");
    expect(interrupt).toBeUndefined();
  });

  it("finishes the task when nobody reads the output any more", async () => {
    const root = tempProject();
    const env: NodeJS.ProcessEnv = { MENDIT_HOME: mkdtempSync(join(tmpdir(), "mendit-home-")), MENDIT_MOCK_SCRIPT: mockScript([{ text: "word ".repeat(100), chunkDelayMs: 20, toolCalls: [{ name: "write_file", input: { path: "b.txt", content: "x\n" } }] }, { text: "Done." }]) };
    for (const [k, v] of Object.entries(process.env)) if (!/KEY|TOKEN|SECRET|^MSYSTEM$|^TERM|^MENDIT/i.test(k)) env[k] = v;
    const p = spawn(process.execPath, ["--import", "tsx", "src/cli/main.ts", "--provider", "mock", "--cwd", root, "-p", "write b.txt"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.stdout.once("data", () => p.stdout.destroy()); // like `mendit -p "…" | head -1`
    const code = await new Promise((r) => p.on("close", r));
    expect(err).not.toContain("EPIPE");
    expect(existsSync(join(root, "b.txt"))).toBe(true);
    expect(code).toBe(0);
  }, 60_000);
});
