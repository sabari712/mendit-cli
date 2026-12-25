// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { normalizeProgram, packageRunner, tokenize, unwrap } from "../policy/shell-lexer.js";

export type CheckKind = "test" | "typecheck" | "lint" | "build";

export interface CheckCommand {
  kind: CheckKind;
  /**
   * The exit code Mendit sees is not the check's own, as in `npm test | tail`
   * or `npm test || true`. Exit 0 then says nothing about the result.
   */
  masked: boolean;
}

const TEST_PROGRAMS = new Set("pytest py.test unittest jest vitest mocha ava tap rspec phpunit ctest tox nox karma playwright cypress bats nextest gotestsum".split(" "));
const TYPE_PROGRAMS = new Set("tsc vue-tsc svelte-check mypy pyright basedpyright pyre".split(" "));
const LINT_PROGRAMS = new Set("eslint ruff flake8 pylint golangci-lint biome oxlint stylelint rubocop shellcheck clippy staticcheck".split(" "));
const BUILD_PROGRAMS = new Set("webpack rollup esbuild tsup".split(" "));
/** Project tools whose first word says what they do: `vite build`, `next lint`, `ng test`. */
const PROJECT_CLIS = new Set("vite next nuxt astro ng react-scripts vue-cli-service hatch".split(" "));
const TASK_RUNNERS = new Set("make just task rake gradle gradlew mvn mvnw ninja bazel nx turbo".split(" "));
const JS_PACKAGE_MANAGERS = new Set("npm pnpm yarn bun".split(" "));
/** With one of these, a check only prints or sets up something; it can't fail because of the code. */
const PRINTS_ONLY = /^(--(version|help|collect-only|co|list|list-?tests|no-run|init|show-?config|print-config|fixtures|markers|dry-run|just-print)|-h)$/i;
/** The same as a subcommand: `vitest list`, `ruff clean`, `biome init`. */
const SETS_UP = /^(init|list|open|clean|version|cache|help)$/;
/** The same for short options, which mean something else in other programs. */
const SHORT_PRINTS_ONLY: Record<string, RegExp> = { tsc: /^-v$/, jest: /^-v$/, mypy: /^-V$/, pytest: /^-V$/, make: /^-n$/, go: /^-(c|list|n)$/ };

/** Kind of check a task name such as `test:unit`, `type-check`, or `verify-all` stands for. */
function kindFromName(name: string): CheckKind | undefined {
  const has = (words: string) => new RegExp(`(^|[:_-])(${words})([:_-]|$)`, "i").test(name);
  const general = has("check|verify|ci");
  if (/typecheck/i.test(name) || has("types?|tsc")) return "typecheck";
  if (/(^|[:_-])lint/i.test(name) || (general && has("format|fmt|prettier|style"))) return "lint";
  if (has("tests?|unittests?|spec|e2e")) return "test";
  if (has("build|compile")) return "build";
  return general ? "test" : undefined;
}

/** Gradle tasks are named in camel case: `testDebugUnitTest`, `assembleDebug`, `ktlintCheck`. */
function gradleKind(task: string): CheckKind | undefined {
  const name = task.slice(task.lastIndexOf(":") + 1);
  if (/^(compile|assemble|bundle)([A-Z]|$)/.test(name)) return "build";
  if (/lint|^(spotless|checkstyle|detekt)/i.test(name)) return "lint";
  if (/(Resources|Classes)$/.test(name)) return undefined;
  return /^test([A-Z]|$)|Tests?$/.test(name) ? "test" : kindFromName(name);
}

/** Files that decide whether tests pass: `test_calc.py`, `calc_test.go`, `a.test.ts`, `tests/all.py`, `conftest.py`, snapshots. */
export function isTestFile(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return /(^|\/)(tests?|__tests__|__snapshots__|specs?)\//i.test(p) || /(^|\/)conftest\.py$/.test(p) || /(^|[/._-])(tests?|spec)([._-][^/]*)?\.[a-z]+$/i.test(p) || /(Test|Tests|Spec)\.(java|kt|cs|swift|php|scala)$/.test(p);
}

/** Options of package managers that take a value, as in `pnpm --filter web test`. */
const PM_VALUE_FLAG = /^(--filter|-F|--prefix|--cwd|-C|--workspace)$/;
/** For pnpm, `-w` means the workspace root and takes no value. */
const NPM_VALUE_FLAG = /^(--prefix|-C|--workspace|-w)$/;
/** The same for `docker exec` and `docker compose run`. */
const CONTAINER_VALUE_FLAG = /^(-e|--env|--env-file|-u|--user|-w|--workdir|-v|--volume|--mount|-p|--publish|--name|--entrypoint|--network|--platform|--index)$/;

function dropValueFlags(args: string[], flag: RegExp): string[] {
  return args.filter((a, i) => !flag.test(a) && !(i > 0 && flag.test(args[i - 1])));
}

/** The command run inside a container: `docker compose exec web pytest` → `pytest`. */
function insideContainer(args: string[]): string[] {
  const at = args.findIndex((a) => a === "exec" || a === "run");
  if (at < 0) return [];
  const rest = dropValueFlags(args.slice(at + 1), CONTAINER_VALUE_FLAG);
  const service = rest.findIndex((a) => !a.startsWith("-"));
  return service < 0 ? [] : rest.slice(service + 1);
}

function kindOfWords(words: string[], depth = 0): CheckKind | undefined {
  if (!words.length || depth > 3) return undefined;
  const program = normalizeProgram(words[0]);
  const args = words.slice(1);
  if (args.some((a) => PRINTS_ONLY.test(a) || SHORT_PRINTS_ONLY[program]?.test(a))) return undefined;
  if (/^(docker|podman|docker-compose)$/.test(program)) return kindOfWords(unwrap(insideContainer(args)).words, depth + 1);
  const runner = packageRunner(program, args);
  if (runner) return runner.tool ? kindOfWords([runner.tool, ...runner.rest], depth + 1) : undefined;

  const sub = args.find((a) => !/^[-+]/.test(a));
  if (program === "playwright") return sub === "test" ? "test" : undefined;
  if (program === "ruff" && sub === "format") return args.includes("--check") ? "lint" : undefined;
  if (program === "coverage") return sub === "run" ? kindOfWords(["python", ...args.slice(args.indexOf(sub) + 1)], depth + 1) : undefined;
  if ((TEST_PROGRAMS.has(program) || TYPE_PROGRAMS.has(program) || LINT_PROGRAMS.has(program)) && args[0] && SETS_UP.test(args[0])) return undefined;
  if (TEST_PROGRAMS.has(program)) return "test";
  if (TYPE_PROGRAMS.has(program)) return "typecheck";
  if (LINT_PROGRAMS.has(program)) return "lint";
  if (BUILD_PROGRAMS.has(program)) return "build";
  if (/^(hatch|pdm|rye)$/.test(program) && sub === "run") {
    const rest = args.slice(args.indexOf(sub) + 1);
    return kindOfWords(rest, depth + 1) ?? kindFromName(rest[0] ?? "");
  }
  if (program === "astro" && sub === "check") return "typecheck";
  if (PROJECT_CLIS.has(program)) return kindFromName(sub ?? "");
  if (program === "cmake") return !args.includes("--build") ? undefined : /^(test|check)$/i.test(args[args.findIndex((a) => /^(-t|--target)$/.test(a)) + 1] ?? "") ? "test" : "build";
  if (program === "prettier") return args.includes("--check") || args.includes("-c") ? "lint" : undefined;

  if (JS_PACKAGE_MANAGERS.has(program)) {
    let rest = dropValueFlags(args, program === "npm" ? NPM_VALUE_FLAG : PM_VALUE_FLAG).filter((a) => !a.startsWith("-"));
    if (rest[0] === "workspace") rest = rest.slice(2);
    if (rest[0] === "workspaces" && rest.includes("run")) rest = rest.slice(rest.indexOf("run"));
    if (rest[0] === "test" || rest[0] === "t" || rest[0] === "tst") return "test";
    const viaRun = rest[0] === "run" || rest[0] === "run-script";
    if (viaRun) rest = rest.slice(1);
    // `yarn lint` runs a script and `yarn jest` an installed program; npm only runs scripts, and only with `run`.
    if (!rest.length || (program === "npm" && !viaRun) || (program === "bun" && rest[0] === "ci" && !viaRun)) return undefined;
    return kindFromName(rest[0]) ?? (program === "npm" ? undefined : kindOfWords(rest, depth + 1));
  }
  if (/^(python[\d.]*|py|pypy3?)$/.test(program)) {
    const m = args.indexOf("-m");
    if (m >= 0) return args[m + 1] ? kindOfWords(args.slice(m + 1), depth + 1) : undefined;
    if (sub && /(^|[\\/])manage\.py$/.test(sub)) return args[args.indexOf(sub) + 1] === "test" ? "test" : undefined;
    return sub && isTestFile(sub) ? "test" : undefined;
  }
  if (program === "node" || program === "tsx" || program === "ts-node") return args.includes("--test") || (sub !== undefined && isTestFile(sub)) ? "test" : undefined;
  if (program === "deno") return sub === "test" ? "test" : sub === "check" ? "typecheck" : sub === "lint" ? "lint" : undefined;
  if (program === "go") {
    const [verb] = dropValueFlags(args, /^-C$/);
    return verb === "test" ? "test" : verb === "vet" ? "lint" : verb === "build" ? "build" : undefined;
  }
  if (program === "cargo") {
    if (sub === "fmt") return args.includes("--check") ? "lint" : undefined;
    return /^(test|t|nextest)$/.test(sub ?? "") ? "test" : sub === "clippy" ? "lint" : /^(check|c)$/.test(sub ?? "") ? "typecheck" : /^(build|b)$/.test(sub ?? "") ? "build" : undefined;
  }
  if (program === "dotnet" && sub === "format") return args.includes("--verify-no-changes") ? "lint" : undefined;
  if (["dotnet", "swift", "mix", "flutter", "dart", "zig"].includes(program)) return sub === "test" ? "test" : sub === "build" ? "build" : sub === "analyze" ? "lint" : undefined;
  if (/^(gradlew?|mvnw?)$/.test(program) && args.some((a) => /^(\S*:)?(build|check|verify|install|package|test)$/.test(a))) {
    // All of these run the tests, unless told not to.
    return args.some((a, i) => /^-D(skipTests|maven\.test\.skip)/.test(a) || (a === "test" && args[i - 1] === "-x")) ? "build" : "test";
  }
  if (TASK_RUNNERS.has(program)) {
    const tasks = args.filter((a) => !a.startsWith("-"));
    const kinds = tasks.flatMap((a) => (/^gradlew?$/.test(program) ? gradleKind(a) : kindFromName(a)) ?? (/^(compile|package|all)$/.test(a) ? "build" : []));
    if (kinds.length) return kinds.includes("test") ? "test" : kinds[0];
    return !tasks.length && (program === "make" || program === "ninja") ? "build" : undefined;
  }
  if (["bash", "sh", "zsh"].includes(program)) {
    const script = args[args.findIndex((a) => /^-\w*c$/.test(a)) + 1];
    if (sub && script === sub && args[0].startsWith("-")) {
      const inner = classifyCheck(script);
      return inner && !inner.masked ? inner.kind : undefined;
    }
    return sub && isTestFile(sub) ? "test" : undefined;
  }
  // A script run directly: ./run-tests.sh
  return /[\\/]/.test(words[0]) && isTestFile(words[0]) ? "test" : undefined;
}

/**
 * Is this command a test, type check, linter, or build whose result says
 * something about the code? Decided from the parsed command, so `cat test.log`
 * or `npm install jest` don't count.
 */
export function classifyCheck(command: string, verifyCommand?: string): CheckCommand | undefined {
  const { segments } = tokenize(command);
  const declared = verifyCommand?.trim();
  let kind: CheckKind | undefined;
  let at = -1;
  for (let i = 0; i < segments.length; i++) {
    const k = declared && segments[i].text.trim().startsWith(declared) ? "test" : kindOfWords(unwrap(segments[i].words).words);
    if (k) {
      kind = k;
      at = i;
    }
  }
  // A declared command may itself be a chain (`npm run lint && npm test`).
  if (!kind && declared && command.includes(declared)) {
    kind = "test";
    at = segments.length - 1;
  }
  if (!kind) return undefined;
  // Only `&&` keeps a failure visible in the final exit code.
  const masked = segments.slice(at, -1).some((s) => s.next !== "&&") || segments[segments.length - 1]?.next === "&";
  return { kind, masked: masked && !/\bpipefail\b/.test(command) };
}

/** The words of the check itself, without what is chained before or after it. */
function checkWords(command: string): string[] {
  const all = tokenize(command).segments.map((s) => unwrap(s.words).words);
  return (all.findLast((w) => kindOfWords(w)) ?? []).filter((w) => w !== "--");
}

/** Is this the same check as `wider`, run on less of the project (`pytest` → `pytest tests/test_a.py`)? */
export function narrows(command: string, wider: string): boolean {
  const rest = checkWords(command);
  const whole = checkWords(wider);
  if (!whole.length || rest[0] !== whole[0]) return false;
  let narrower = false;
  for (const w of whole) {
    const dir = w.replace(/\/?(\.\.\.)?$/, "");
    const i = rest.findIndex((r) => r === w || r.startsWith(`${dir}/`) || r.startsWith(`${dir}::`));
    if (i < 0) return false;
    if (rest[i] !== w) narrower = true;
    rest.splice(i, 1);
  }
  return narrower || rest.some((r) => !/^-|^\d+$/.test(r) || /^--(ignore|deselect|exclude|filter|grep|test-?name-?pattern)=/i.test(r));
}

/** Options that choose a package. */
const PACKAGE_FLAG = /^(-w|--workspace|--filter|-F|-p|--package|-pl|--project)$/;

/** The files, folders, packages, or scripts a check is limited to. Empty when it runs whatever the project has. */
function targets(command: string): string[] {
  const words = checkWords(command);
  const named = words.filter((w, i) => (i > 0 && !w.startsWith("-") && /[\\/]|::|\w\.\w+$/.test(w)) || PACKAGE_FLAG.test(words[i - 1] ?? "") || /^:?[\w-]+(:[\w-]+)+$/.test(w));
  const folders = tokenize(command).segments.flatMap((s) => (s.words[0] === "cd" && s.words[1] ? [s.words[1]] : []));
  return [...folders, ...named].map((w) => w.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/?(\.\.\.)?$/, "")).filter((w) => w && w !== "." && !/:(all|ci)$/.test(w));
}

/** Was this check limited to other tests than `failed`, so its result says nothing about that failure? */
export function checksOther(command: string, failed: string): boolean {
  const now = targets(command);
  const covers = (f: string) => now.some((t) => f === t || f.startsWith(`${t}/`) || f.startsWith(`${t}::`) || f.endsWith(`/${t}`));
  return now.length > 0 && targets(failed).some((f) => !covers(f));
}

const NEVER_STARTED = new RegExp(
  [
    "(directory|command|script|command \"[^\"]*\") not found", // pytest, go, shells, bun, yarn
    "missing script",
    "could not find '", // node --test
    "requireStack: \\[\\]", // node, when the file itself is missing
    "can't open file", // python
    "no test target named|did not match any packages", // cargo
    "not found in (root )?project", // gradle
    "no workspaces found",
    "is not recognized as",
  ].join("|"),
  "i",
);

/** Did a check fail before it could look at the code, for example because the file it names doesn't exist? */
export function couldNotRun(exitCode: number | null, output: string): boolean {
  return exitCode === 126 || exitCode === 127 || foundNoTests(output) || NEVER_STARTED.test(output);
}

/** Did the test runner succeed without running a single test? Exit 0 then says nothing about the code. */
export function foundNoTests(output: string): boolean {
  // One package of several may have none, so any test that did run settles it.
  if (/\b[1-9]\d* (tests? )?pass(ed|ing)\b|^\W*pass [1-9]|\bran [1-9]\d* tests?\b|\b(tests run|passed): *[1-9]|\b[1-9]\d* examples?,|^> Task \S*:\w*test( UP-TO-DATE| FROM-CACHE)?$|^ok\s+\S+\s+(\(cached\)|[\d.]+s)\s*(coverage.*)?$/im.test(output)) return false;
  return /\b0 pass(ed|ing)\b|^\W*tests 0\s*$|\b(ran|running|executed) 0 tests\b|\b0 examples\b|^> Task \S*:\w*test NO-SOURCE$|\[no test files\]|\bno tests? (files? )?((were )?found|to run|executed|is available|matches)\b/im.test(output);
}
