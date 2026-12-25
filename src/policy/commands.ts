// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse as parsePath, resolve, sep } from "node:path";
import picomatch from "picomatch";
import * as rules from "./command-rules.js";
import type { CommandClass } from "./command-rules.js";
import { classifyDocker, classifyGit, classifyGo, classifyJsPm, classifyPyPm, isUrl, type PathUse, type Scope } from "./command-tools.js";
import type { PathMatcher, ResolvedPath, WorkspaceRoots } from "./paths.js";
import { expandHome, realRoot, realpathLoose, resolvePath } from "./paths.js";
import { PRIVILEGED, findSubstitution, normalizeProgram, packageRunner, stripKeywords, tokenize, unwrap, type RawSegment, type ShellKind } from "./shell-lexer.js";

export type { CommandClass } from "./command-rules.js";

/**
 * Static analysis of shell commands before they run. This is deliberately
 * conservative: anything it cannot understand is classified "unknown" so the
 * permission engine asks. It is one layer of defense, not a sandbox: a
 * program can still do anything once it runs, which is why unknown commands
 * require approval outside autonomous mode.
 *
 * "complex" is stronger: the command to run is itself computed, so the floors
 * can't be checked and Mendit asks in every mode.
 */
export interface SegmentInfo {
  text: string;
  /** The command without wrappers, env assignments, or git's global options, for matching the user's deny and ask rules. */
  plain: string;
  program: string;
  args: string[];
  classes: Set<CommandClass>;
  /** e.g. "npm install" — used for "allow for this session" grants. The whole text when the exact command matters. */
  key: string;
  /** The key is the exact command, so approving it covers nothing else. */
  keyIsExact: boolean;
  /** A redirect writes outside the workspace or to a protected file. */
  redirectsOut: boolean;
}

export interface CommandAnalysis {
  command: string;
  segments: SegmentInfo[];
  classes: Set<CommandClass>;
  reasons: string[];
  outsidePaths: string[];
  secretPaths: string[];
}

interface Ctx {
  ws: WorkspaceRoots;
  matcher: PathMatcher;
  cwd: string;
  depth: number;
  shell: ShellKind;
  /** Variables the command itself sets. A loop variable has several values; undefined means only running it would tell. */
  vars: Map<string, string[] | undefined>;
}

/** The segment whose output is piped into the current one. */
interface Upstream {
  program: string;
  args: string[];
  /** Its here-documents, which `cat` passes on. */
  bodies: string[];
  /** Something earlier in the pipeline downloads. */
  network: boolean;
}

export function analyzeCommand(command: string, ws: WorkspaceRoots, matcher: PathMatcher, shell: ShellKind = "posix"): CommandAnalysis {
  const analysis: CommandAnalysis = { command, segments: [], classes: new Set(), reasons: [], outsidePaths: [], secretPaths: [] };
  const ctx: Ctx = { ws, matcher, cwd: ws.cwd, depth: 0, shell, vars: new Map() };
  analyzeInto(command, analysis, ctx);
  if (!analysis.segments.length && command.trim()) analysis.classes.add("unknown");
  if (checkPath(ws.cwd, { ...ctx, cwd: ws.cwd })?.outside) {
    // Same as a command that starts with `cd elsewhere`: rules and approvals for the project don't cover it.
    const cd = `cd ${ws.cwd}`;
    analysis.segments.unshift({ text: cd, plain: cd, program: "cd", args: [ws.cwd], classes: new Set(["outside_read"]), key: cd, keyIsExact: true, redirectsOut: false });
    analysis.classes.add("outside_read");
    analysis.outsidePaths.push(ws.cwd);
    analysis.reasons.push(`runs in a folder outside the workspace (${ws.cwd})`);
  }
  return analysis;
}

/** Analyzes a script into `out` and returns the classes of this script alone. */
function analyzeInto(command: string, out: CommandAnalysis, ctx: Ctx): Set<CommandClass> {
  const own = new Set<CommandClass>();
  const note = (classes: Iterable<CommandClass>) => {
    for (const c of classes) {
      own.add(c);
      out.classes.add(c);
    }
  };
  if (ctx.depth > 4) {
    note(["complex"]);
    out.reasons.push("deeply nested command");
    return own;
  }
  const { segments, complex } = tokenize(command, ctx.shell);
  if (complex) {
    note(["complex"]);
    out.reasons.push("has unbalanced quotes or parentheses");
  }
  let upstream: Upstream | undefined;
  for (const seg of segments) {
    const inner = seg.nested.map((script) => analyzeInto(script, out, { ...ctx, depth: ctx.depth + 1 }));
    for (const classes of inner) note(classes);
    const info = analyzeSegment(seg, ctx, out, upstream);
    out.segments.push(info);
    note(info.classes);

    const downloads = inner.some((classes) => classes.has("network"));
    const runsSubstitution = ["eval", "source", ".", "iex", "invoke-expression"].includes(info.program) || info.args.some((a) => /^-[a-z]*[cepr]$/i.test(a) || a.startsWith("<("));
    if (rules.RUNS_CODE.has(info.program) && (upstream?.network || (downloads && runsSubstitution))) {
      note(["remote_exec"]);
      out.reasons.unshift("runs downloaded content as code");
    }
    const piped = seg.next === "|" || seg.next === "|&";
    upstream = piped ? { program: info.program, args: info.args, bodies: seg.bodies, network: Boolean(upstream?.network) || downloads || info.classes.has("network") } : undefined;
  }
  return own;
}

// ---------------------------------------------------------------------------
// Words and paths
// ---------------------------------------------------------------------------

/** Environment variables that hold a path. No others are looked up: values shown in prompts must not be secrets. */
const PATH_VARS = new Set("TMPDIR TEMP TMP SHELL APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES SYSTEMROOT WINDIR SYSTEMDRIVE XDG_CONFIG_HOME".split(" "));

function lookup(name: string, ctx: Ctx, anyCase: boolean): string[] | undefined {
  if (ctx.vars.has(name)) return ctx.vars.get(name);
  const upper = name.toUpperCase();
  if (upper === "HOME" || upper === "USERPROFILE") return [homedir()];
  if (upper === "PWD") return [ctx.cwd];
  const value = PATH_VARS.has(anyCase ? upper : name) ? process.env[upper] : undefined;
  return value ? [value] : undefined;
}

/** The paths a substitution prints, for the commands that say so themselves: `$(find . -name .env)`, `$(pwd)`. */
function printedPaths(script: string, ctx: Ctx): string[] {
  return tokenize(script, ctx.shell).segments.flatMap(({ words: [program = "", ...args] }) => {
    const operands = args.filter((a) => !a.startsWith("-"));
    if (program === "find") return findMatches(args);
    if (program === "pwd") return [ctx.cwd];
    if (program === "git") return args.join(" ") === "rev-parse --show-toplevel" ? [ctx.ws.root] : [];
    return ["echo", "printf", "ls"].includes(program) ? operands : [];
  });
}

/** The paths a word stands for when it holds such a substitution; otherwise the word itself. */
function fillSubstitution(word: string, ctx: Ctx, depth = 0): string[] {
  const inner = depth < 4 && ctx.shell !== "cmd" ? findSubstitution(word) : undefined;
  const printed = inner ? printedPaths(inner.script, ctx) : [];
  return printed.length ? printed.flatMap((p) => fillSubstitution(inner!.before + p + inner!.after, ctx, depth + 1)).slice(0, 50) : [word];
}

/** Everything a word can stand for once braces and known variables are filled in. Unknown variables stay as written. */
function expandWord(word: string, ctx: Ctx, depth = 0): string[] {
  if (depth > 6 || !/[{$%]/.test(word)) return [word];
  const brace = /\s/.test(word) ? null : /(^|[^$])\{([^{}\s"':]*,[^{}\s"':]*)\}/.exec(word);
  if (brace) {
    const start = brace.index + brace[1].length;
    const end = brace.index + brace[0].length;
    return brace[2].split(",").flatMap((part) => expandWord(word.slice(0, start) + part + word.slice(end), ctx, depth + 1)).slice(0, 50);
  }
  for (const m of word.matchAll(/\$\{(\w+)\}|\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/gi)) {
    const values = lookup(m[1] ?? m[2] ?? m[3], ctx, /^(\$env:|%)/i.test(m[0])); // Windows variables ignore case
    if (values) return values.flatMap((v) => expandWord(word.slice(0, m.index) + v + word.slice(m.index + m[0].length), ctx, depth + 1)).slice(0, 50);
  }
  return [word];
}

function looksLikePath(tok: string, slashOptions: boolean): boolean {
  if (!tok || isUrl(tok) || tok.startsWith("-")) return false;
  if (slashOptions && /^\/[A-Za-z?][A-Za-z0-9:]{0,3}$/.test(tok)) return false;
  if (/^[A-Za-z]:([\\/]|$)/.test(tok) || /^[~*]/.test(tok)) return true;
  if (/[\\/]/.test(tok) || tok.includes("..") || tok === ".") return true;
  if (/^\.[A-Za-z0-9_-]+$/.test(tok)) return true; // dotfiles like .env
  return /\.[A-Za-z0-9]{1,8}$/.test(tok) && !/^\d+(\.\d+)+$/.test(tok);
}

const SAFE_OUTSIDE = /^(\/dev\/(null|stdout|stderr|tty|zero|urandom|random|fd\/\d+)|nul|con|\/proc\/(cpuinfo|meminfo|version))$/i;
const RAW_DEVICE = /^(\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|disk|rdisk|mapper\/)|\\\\\.\\)/i;
/** Rebuilt by the package manager, so deleting them loses nothing. */
const DEPENDENCY_DIR = /[\\/](node_modules|\.?venv)([\\/]|$)/i;

interface PathCheck {
  outside: boolean;
  secret: boolean;
  isRoot: boolean;
  isHome: boolean;
  isWorkspaceRoot: boolean;
  path: ResolvedPath;
}

function checkPath(tok: string, ctx: Ctx): PathCheck | undefined {
  if (SAFE_OUTSIDE.test(tok)) return undefined;
  const ws = { ...ctx.ws, cwd: ctx.cwd };
  let t = expandHome(tok);
  const at = t.search(/[*?[]/);
  // A glob like *.tmp matches some files; a bare "*" is the whole directory.
  const whole = at < 0 || /(^|[\\/])(\*|\*\.\*|\.\*)$/.test(t);
  let secret = false;
  if (at >= 0) {
    // Judge a glob by the directory it expands in, plus the credential files it matches there.
    const [, dir, pattern] = /^(.*[\\/])?(.*)$/s.exec(t)!;
    secret = expandGlob(ctx.cwd, `${dir ?? ""}${pattern}`).some((file) => ctx.matcher.isSecret({ input: file, abs: file, rel: file, inside: true }));
    t = t.slice(0, at).replace(/[^\\/]*$/, "") || ".";
  }
  const path = resolvePath(t, ws);
  // Scratch files strictly inside the temp dir are fine; the temp root itself is not.
  const tmp = realRoot(process.env.TMPDIR || process.env.TEMP || "/tmp");
  const inTmp = path.abs.toLowerCase().startsWith((tmp + (tmp.endsWith(sep) ? "" : sep)).toLowerCase());
  const same = (dir: string) => realRoot(dir).toLowerCase() === path.abs.toLowerCase();
  const { root } = parsePath(path.abs);
  return {
    outside: !path.inside && !inTmp,
    // In a POSIX shell `.e\nv` is `.env`.
    secret: secret || ctx.matcher.isSecret(path) || (t.includes("\\") && ctx.matcher.isSecret(resolvePath(t.replace(/\\/g, ""), ws))),
    isRoot: root === path.abs || path.abs === root.replace(/[\\/]$/, ""),
    isHome: whole && same(homedir()),
    isWorkspaceRoot: whole && same(ctx.ws.root),
    path,
  };
}

/** The most folder entries looked at to see what one glob matches. */
const MAX_GLOB_ENTRIES = 20_000;

/** The files a glob matches, as absolute paths with links resolved. A last part without wildcards is returned whether or not it exists. */
function expandGlob(cwd: string, glob: string): string[] {
  const parts = glob.split(/[\\/]+/);
  const first = parts.findIndex((p) => /[*?[]/.test(p));
  let budget = MAX_GLOB_ENTRIES;
  const list = (dir: string) => {
    if (budget <= 0) return [];
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      budget -= entries.length;
      return entries;
    } catch {
      return [];
    }
  };
  const walk = (dir: string, i: number): string[] => {
    const part = parts[i];
    if (part === undefined) return [dir];
    if (!/[*?[]/.test(part)) return walk(join(dir, part), i + 1);
    if (part === "**") {
      const folders = list(dir).filter((e) => e.isDirectory() && e.name !== "node_modules" && e.name !== ".git");
      return [...walk(dir, i + 1), ...folders.flatMap((e) => walk(join(dir, e.name), i))];
    }
    const matches = picomatch(part, { dot: part.startsWith("."), nocase: true });
    return list(dir).flatMap((e) => (matches(e.name) ? walk(e.isSymbolicLink() ? realpathLoose(join(dir, e.name)) : join(dir, e.name), i + 1) : []));
  };
  const start = parts.slice(0, first).join("/");
  return walk(resolve(cwd, first === 0 ? "." : /^([A-Za-z]:)?$/.test(start) ? `${start}/` : start), first);
}

// ---------------------------------------------------------------------------
// One command
// ---------------------------------------------------------------------------

/** Session grants for these must match the exact command: what the user approved is this command, not this program. */
const GRANT_EXACTLY: CommandClass[] = ["destructive", "outside_write", "protected_write", "secret_use", "persistence", "publish", "git_push", "privileged", "remote_exec"];

function analyzeSegment(seg: RawSegment, ctx: Ctx, out: CommandAnalysis, input?: Upstream): SegmentInfo {
  const classes = new Set<CommandClass>();
  const reasons = out.reasons;
  let exact = false;

  const secret = (tok: string) => {
    classes.add("secret_read");
    out.secretPaths.push(tok);
    reasons.push(`reads a credential file (${tok})`);
  };
  const paths = (tokens: string[], use: PathUse) => {
    for (const tok of tokens.flatMap((t) => fillSubstitution(t, ctx))) {
      if (!tok || tok.startsWith("-") || isUrl(tok)) continue;
      const pc = checkPath(tok, ctx);
      if (!pc) continue;
      const changes = use === "write" || use === "destructive";
      if (pc.secret && use === "read") secret(tok);
      if (changes && RAW_DEVICE.test(tok)) {
        classes.add("catastrophic");
        reasons.push(`writes directly to a device (${tok})`);
      }
      // Git leaves *.lock files behind when it is interrupted; removing one is the documented fix.
      if (changes && ctx.matcher.isDenyEdit(pc.path) && !(use === "destructive" && /\.lock$/.test(tok))) {
        classes.add("git_internal");
        reasons.push(`${tok} is git-internal and must not be changed directly`);
      } else if (changes && ctx.matcher.isAskEdit(pc.path) && !(use === "destructive" && DEPENDENCY_DIR.test(pc.path.abs))) {
        classes.add("protected_write");
        reasons.push(`changes a protected file (${tok})`);
      }
      if (pc.outside) {
        classes.add(changes ? "outside_write" : "outside_read");
        out.outsidePaths.push(tok);
        reasons.push(`${changes ? "modifies" : "reads"} a path outside the workspace (${tok})`);
      }
      if (use === "destructive" && (pc.isRoot || pc.isHome)) {
        classes.add("catastrophic");
        reasons.push(`deletes ${pc.isRoot ? "a filesystem root" : "the home directory"} (${tok})`);
      }
    }
  };
  const run = (script: string, shell = ctx.shell) => {
    for (const c of analyzeInto(script, out, { ...ctx, shell, depth: ctx.depth + 1 })) classes.add(c);
  };
  const sub = (words: string[]) => {
    const info = analyzeSegment({ words, text: seg.text, redirects: [], nested: [], bodies: seg.bodies }, ctx, out, input);
    for (const c of info.classes) classes.add(c);
    return info;
  };
  const setVar = ([name, value]: [string, string]) => {
    ctx.vars.set(name, /\$\(|`/.test(value) ? undefined : [value]);
  };
  /** Variables like GIT_PAGER and LD_PRELOAD make a harmless command run something else. */
  const checkEnv = ([name, value]: [string, string]) => {
    if (!value) return;
    if (rules.ENV_COMMAND.test(name)) run(value);
    else if (rules.ENV_LOADS_CODE.test(name)) {
      classes.add("execute");
      reasons.push(`${name} changes which code the command loads`);
    }
  };

  // The first word may hold a whole command: X="rm -rf"; $X build
  const expanded = seg.words.flatMap((w, i) => (i === 0 && w.startsWith("$") ? expandWord(w, ctx)[0].split(/\s+/) : expandWord(w, ctx)));
  const grammar = stripKeywords(expanded);
  if (grammar.loop) ctx.vars.set(grammar.loop.name, grammar.loop.values.flatMap((v) => fillSubstitution(v, ctx)));
  const { words, privileged, wrappers, env } = unwrap(grammar.words);
  if (privileged) {
    classes.add("privileged");
    reasons.push(`runs with elevated privileges (${wrappers.find((w) => PRIVILEGED.has(w))})`);
  }

  for (const r of seg.redirects) {
    if (!r.target || r.op === "<<<") continue;
    const writes = r.op.includes(">");
    const targets = expandWord(r.target, ctx);
    if (writes) classes.add("write");
    if (writes && targets.some((t) => checkPath(t, ctx)?.isRoot)) classes.add("catastrophic");
    paths(targets, writes ? "write" : "read");
  }
  const redirectsOut = classes.has("outside_write") || classes.has("protected_write");

  const program = words.length ? normalizeProgram(words[0]) : "";
  const args = words.slice(1);
  let key = program;
  let plain = [program, ...args].join(" ");

  if (words.length) {
    env.forEach(checkEnv);
    classify();
  } else {
    env.forEach(setVar);
    if (!classes.size) classes.add("read");
  }

  if (/^[\w./-]+$/.test(args[0] ?? "") && key === program && !args[0].startsWith("-")) key = `${program} ${args[0]}`;
  const keyIsExact = exact || GRANT_EXACTLY.some((c) => classes.has(c));
  if (keyIsExact) key = seg.text;
  return { text: seg.text, plain, program, args, classes, key, keyIsExact, redirectsOut };

  function classify(): void {
    const slashOptions = rules.SLASH_OPTIONS.has(program);
    const operands = args.filter((a) => !a.startsWith("-") && !(slashOptions && /^\/[A-Za-z]$/.test(a)));
    const operand = operands[0] as string | undefined;
    const pathLike = args.filter((a) => looksLikePath(a, slashOptions));
    const scope: Scope = { classes, reasons, cwd: ctx.cwd, paths, run, isSecret: (t) => Boolean(checkPath(t, ctx)?.secret), isOutside: (p) => Boolean(checkPath(p, ctx)?.outside) };

    if (rules.PRINTS_CREDENTIALS.some((re) => re.test(plain))) {
      classes.add("secret_read");
      reasons.push(`prints a password or token (${plain})`);
    }

    // Programs whose real effect is another command.
    if (/[$`]/.test(words[0]) && !/^\$env:/i.test(words[0])) {
      if (args[0] === "=" && args.length > 1) sub(args.slice(1)); // PowerShell: $x = command
      else if (/^\$\w+[.[]/.test(words[0])) classes.add("unknown"); // PowerShell: $x.Property
      else {
        classes.add("complex");
        classes.add("unknown");
        reasons.push(`the program to run is computed (${words[0]})`);
        secretArguments();
      }
      return;
    }
    if (rules.RUNS_CODE.has(program) && args.some((a) => a.startsWith("<("))) {
      classes.add("complex");
      reasons.push(`${program} runs text that Mendit can't see`);
    }
    if (rules.POSIX_SHELLS.has(program)) return shell();
    if (program === "cmd") {
      const c = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
      if (c >= 0) run(args.slice(c + 1).join(" "), "cmd");
      else classes.add("interactive");
      return;
    }
    if (program === "powershell" || program === "pwsh") return powershell();
    if (program === "eval" || program === "invoke-expression" || program === "iex") {
      classes.add("complex");
      if (args.length) run(args.join(" "));
      else classes.add("unknown");
      reasons.push("evaluates a dynamically built command");
      return;
    }
    if (program === "trap" || program === "alias" || program === "set-alias") {
      // The text runs later, when the signal arrives or the alias is used.
      if (program === "trap" && operand) run(operand);
      else if (program === "alias") for (const a of args) if (a.includes("=")) run(a.slice(a.indexOf("=") + 1));
      if (program === "set-alias") classes.add("execute");
      classes.add("read");
      return;
    }
    if (program === "xargs" || program === "parallel") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) i += /^-(n|I|L|P|d|E|s|a)$/.test(args[i]) ? 2 : 1;
      const command = args.slice(i);
      // The operands come from the pipe; `find` and `echo` say what they are.
      const piped = input?.program === "find" ? findMatches(input.args) : input?.program === "echo" || input?.program === "printf" ? input.args : [];
      if (command.length) key = `xargs ${sub([...command.filter((a) => a !== "{}"), ...piped]).key}`;
      else classes.add("read");
      return;
    }
    const runner = packageRunner(program, args);
    if (runner) {
      if (!runner.tool) {
        classes.add("unknown");
        return;
      }
      const info = sub([runner.tool, ...runner.rest]);
      if (classes.delete("unknown")) {
        classes.add("execute");
        if (runner.mayDownload) classes.add("network");
      }
      key = `${program} ${info.key}`;
      return;
    }

    if (program === "git") ({ key, plain } = classifyGit(args, scope));
    else if (program === "find") find();
    else if (Object.hasOwn(rules.INTERPRETERS, program)) interpreter();
    else if (rules.READ_ONLY.has(program)) readOnly();
    else if (rules.SHELL_BUILTINS.has(program)) classes.add("read");
    else if (rules.DECLARATIONS.has(program) || program.startsWith("$env:")) {
      classes.add("read");
      for (const a of args) {
        const m = /^(\w+)=([\s\S]*)$/.exec(a);
        if (!m) continue;
        setVar([m[1], m[2]]);
        checkEnv([m[1], m[2]]);
      }
    } else if (rules.CATASTROPHIC.has(program) || /^mkfs(\.|$)/.test(program)) {
      if (program === "init" && args[0] !== "0" && args[0] !== "6") classes.add("unknown");
      else {
        classes.add("catastrophic");
        reasons.push(`${program} can destroy data or stop the machine`);
      }
    } else if (program === "dd") {
      classes.add("write");
      const of = args.find((a) => a.startsWith("of="))?.slice(3);
      if (of?.startsWith("/dev/") && !SAFE_OUTSIDE.test(of)) {
        classes.add("catastrophic");
        reasons.push("dd writes directly to a device");
      }
      if (of) paths([of], "write");
    } else if (rules.DESTRUCTIVE.has(program)) remove();
    else if (rules.WRITE.has(program)) write();
    else if (rules.ARCHIVERS.has(program)) archive();
    else if (["curl", "wget", "http", "https", "aria2c"].includes(program)) {
      classes.add("network");
      const o = args.findIndex((a) => /^(-[a-zA-Z]*[oO]|--output|--output-document)$/.test(a));
      if (o >= 0 && args[o + 1] && !args[o + 1].startsWith("-") && !isUrl(args[o + 1])) {
        classes.add("write");
        paths([args[o + 1]], "write");
      }
      if (args.some((a) => /^(-[a-zA-Z]*[dFT]|--(data|form|json|upload-file|post-data|post-file|request).*|-X(POST|PUT|PATCH|DELETE)?)$/.test(a))) {
        classes.add("publish");
        reasons.push("sends data to a remote server");
      }
      paths(args.filter((a) => a.startsWith("@")).map((a) => a.slice(1)), "read");
    } else if (rules.NETWORK.has(program)) {
      classes.add("network");
      if (rules.REMOTE_SHELLS.has(program)) {
        classes.add("publish");
        reasons.push(`${program} connects to a remote machine`);
        if (program === "ssh" && operands.length <= 1) classes.add("interactive");
      }
      if (/^(invoke-webrequest|iwr|invoke-restmethod|irm)$/.test(program) && args.some((a) => /^-(method|body)$/i.test(a))) classes.add("publish");
    } else if (["npm", "pnpm", "yarn", "bun"].includes(program)) key = classifyJsPm(program, args, scope);
    else if (["pip", "pip3", "uv", "poetry", "pipenv", "conda", "mamba", "pipx"].includes(program)) key = classifyPyPm(program, args, scope);
    else if (program === "go") key = classifyGo(args, scope);
    else if (program === "docker" || program === "podman" || program === "docker-compose") key = classifyDocker(program, args, scope);
    else if (rules.SYSTEM_PM.has(program)) {
      if (/^(list|search|show|info|policy|query|outdated|--version|version|doctor)$/.test(operand ?? "")) classes.add("read");
      else {
        classes.add("install");
        classes.add("persistence");
        reasons.push(`${program} ${operand ?? ""} changes system-wide packages`);
      }
    } else if (rules.PERSISTENCE.has(program)) {
      classes.add("persistence");
      reasons.push(`${program} changes system scheduling/registry/environment or Mendit's own settings`);
    } else if (program === "systemctl" || program === "service") {
      if (/^(status|show|list-units|list-unit-files|is-active|is-enabled|cat)$/.test(operand ?? "")) classes.add("read");
      else if (/^(poweroff|reboot|halt|kexec)$/.test(operand ?? "")) classes.add("catastrophic");
      else {
        classes.add("persistence");
        reasons.push(`systemctl ${operand ?? ""} changes system services`);
      }
    } else if (rules.INTERACTIVE.has(program)) classes.add("interactive");
    else if (program === "venv" || program === "virtualenv") classes.add("write");
    else if (program === "ensurepip") classes.add("install");
    else if (program === "cargo") {
      const sub = args.find((a) => !/^[-+]/.test(a)) ?? args[0] ?? "";
      key = `cargo ${sub}`;
      if (sub === "test" || sub === "nextest") classes.add("test");
      else if (["build", "check", "clippy", "fmt", "doc", "tree", "metadata", "bench"].includes(sub)) classes.add("build");
      else if (sub === "run") classes.add("execute");
      else if (["add", "install", "update", "fetch", "remove", "rm"].includes(sub)) classes.add("install");
      else if (["publish", "login", "yank", "owner"].includes(sub)) classes.add("publish");
      else classes.add(sub === "--version" || sub === "version" ? "read" : "unknown");
    } else if (rules.TASK_RUNNERS.has(program)) {
      const task = operand ?? "";
      key = `${program} ${task}`.trim();
      if (/test|check|verify/.test(task)) classes.add("test");
      else if (/deploy|publish|release|push|upload/.test(task)) {
        classes.add("publish");
        reasons.push(`${program} ${task} publishes or deploys`);
      } else if (/install/.test(task) && program !== "dotnet") classes.add("install");
      else if (/run|start|serve|dev|watch/.test(task)) classes.add("execute");
      else if (/clean/.test(task)) classes.add("write");
      else if (/add|restore/.test(task) && program === "dotnet") classes.add("install");
      else classes.add("build");
    } else if (program === "gh" || program === "glab") {
      const action = `${args[0] ?? ""} ${args[1] ?? ""}`.trim();
      key = `${program} ${action}`;
      if (/^(pr|issue|repo|run|release|workflow|api|search|gist)\s+(view|list|status|diff|checks|watch|download)$/.test(action) || args[0] === "status" || action === "auth status") classes.add("network");
      else {
        classes.add("publish");
        reasons.push(`${program} ${action} changes state on the hosting service`);
      }
    } else if (rules.DEPLOY_CLIS.has(program)) {
      key = `${program} ${operand ?? ""}`.trim();
      if (operands.slice(0, 2).some((s) => rules.DEPLOY_READ_SUBCMDS.has(s))) classes.add("network");
      else {
        classes.add("publish");
        reasons.push(`${program} ${operand ?? ""} changes cloud/cluster infrastructure`);
      }
    } else if (rules.PROCESS_KILLERS.has(program)) {
      classes.add("destructive");
      reasons.push("terminates processes");
    } else if (rules.TEST_RUNNERS.has(program)) classes.add("test");
    else if (rules.BUILD_TOOLS.has(program)) {
      classes.add(args.some((a) => a === "--watch" || a === "-w") && program !== "prettier" ? "long_running" : "build");
      if (rules.FORMATTERS.has(program)) paths(pathLike, "write");
    } else if (rules.DEV_SERVERS.has(program)) {
      if (program === "flask" && operand !== "run") classes.add("execute");
      else if (["next", "nuxt", "astro", "ng"].includes(program) && ["build", "lint", "test", "check"].includes(operand ?? "")) classes.add(operand === "test" ? "test" : "build");
      else {
        classes.add("execute");
        classes.add("long_running");
      }
    } else if (program === "source" || program === ".") {
      classes.add("execute");
      paths(args.slice(0, 1), "read");
    } else if (rules.OPENERS.has(program)) classes.add("execute");
    else if (/^[./\\]/.test(words[0]) || /\.(sh|py|js|mjs|ts|rb|pl|ps1|bat|cmd)$/i.test(words[0])) {
      // Running a script from the project.
      classes.add("execute");
      paths([words[0]], "read");
    } else if (rules.REPLS.has(program)) classes.add(args.length ? "execute" : "interactive");
    else if (words[0].includes("\\") && normalizeProgram(words[0].replace(/\\/g, "")) !== program) {
      // A POSIX shell drops the backslash (`c\at` is `cat`), so judge it as both.
      sub([words[0].replace(/\\/g, ""), ...args]);
      classes.add("unknown");
    } else {
      classes.add("unknown");
      reasons.push(`unrecognized program "${program}"`);
    }
    if (program !== "git" && program !== "find" && ![rules.READ_ONLY, rules.SHELL_BUILTINS, rules.DECLARATIONS, rules.WRITE, rules.DESTRUCTIVE, rules.ENV_LOADERS].some((s) => s.has(program))) secretArguments();

    // -----------------------------------------------------------------------

    /** Text on standard input that the shell or interpreter will run, as far as it is visible. Undefined when it isn't. */
    function codeOnInput(): string[] | undefined {
      const given = [...seg.bodies, ...seg.redirects.filter((r) => r.op === "<<<").map((r) => r.target ?? "")];
      if (given.length) return given;
      if (input?.program === "echo" || input?.program === "printf") return [input.args.filter((a) => !/^-[neE]+$/.test(a)).join(" ").replace(/\\n/g, "\n")];
      return input?.bodies.length ? input.bodies : undefined;
    }

    function shell(): void {
      const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      const readsInput = args.some((a) => /^-[a-z]*s$/.test(a)) || !operand;
      if (c >= 0 && args[c + 1] !== undefined) {
        run(args[c + 1], "posix");
        classes.add("execute");
        return;
      }
      if (!readsInput) {
        classes.add("execute");
        paths([operand!], "read");
        return;
      }
      const code = codeOnInput();
      classes.add(code || input ? "execute" : "interactive");
      if (code) for (const text of code) run(text, "posix");
      else if (input && !["cat", "type", "get-content", "gc"].includes(input.program)) {
        classes.add("complex");
        reasons.push(`${program} runs text that Mendit can't see`);
      }
    }

    function powershell(): void {
      const enc = args.findIndex((a) => /^-e(nc(odedcommand)?)?$/i.test(a));
      if (enc >= 0) {
        classes.add("complex");
        classes.add("unknown");
        reasons.push("runs an encoded (obfuscated) PowerShell command");
      }
      const c = args.findIndex((a) => /^-c(ommand)?$/i.test(a));
      if (c >= 0) run(args.slice(c + 1).join(" "), "powershell");
      else if (args.some((a) => /^-f(ile)?$/i.test(a))) classes.add("execute");
      else if (enc < 0) classes.add("interactive");
    }

    function interpreter(): void {
      const m = program.startsWith("py") ? args.indexOf("-m") : -1;
      if (m >= 0 && args[m + 1]) {
        sub([args[m + 1], ...args.slice(m + 2)]);
        if (classes.delete("unknown")) classes.add("execute");
        key = `${program} -m ${args[m + 1]}`;
        return;
      }
      if (args.some((a) => /^(--version|-version|-V)$/.test(a)) || (args[0] === "-v" && args.length === 1)) {
        classes.add("read");
        return;
      }
      const letters = rules.INTERPRETERS[program];
      const flag = letters ? new RegExp(`^(?:-[a-zA-Z]*?[${letters}]|--eval=?|--print=?)([\\s\\S]*)$`) : undefined;
      const at = args.findIndex((a) => flag?.test(a));
      const inline = at >= 0 ? flag!.exec(args[at])![1] || (args[at + 1] ?? "") : program === "deno" && args[0] === "eval" ? args.slice(1).join(" ") : undefined;
      const script = operand && operand !== "-" && inline === undefined ? operand : undefined;
      const code = inline !== undefined ? [inline] : script ? [] : codeOnInput();
      if (!script && !code?.length && !input) {
        classes.add(args.length && operand !== "-" ? "execute" : "interactive");
        return;
      }
      classes.add("execute");
      if (program === "deno" && ["install", "add"].includes(args[0])) classes.add("install");
      if (script) {
        paths([script], "read");
        if (program.startsWith("py")) key = `${program} ${script}`;
      }
      if (code?.length) {
        exact = true;
        code.forEach(checkCode);
      }
      if (program === "perl" && args.some((a) => /^-[a-zA-Z]*i/.test(a))) paths(operands.filter((a) => a !== inline), "write");
    }

    /** The floors still apply inside `python -c` and `node -e`: look at the files and commands written in the code. */
    function checkCode(code: string): void {
      const seen = new Set<string>();
      for (const m of code.matchAll(/(?:([\w$.]{1,80})\s{0,9}\(?\s{0,9})?(["'`])((?:\\.|(?!\2)[^\\])*)\2/gs)) {
        const [, call = "", quote, text] = m;
        if (rules.CODE_RUNS.test(call) || (quote === "`" && /^(ruby|perl|php)$/.test(program))) {
          // Not everything called exec() runs a command, so keep only what a floor or an approval depends on.
          const found = analyzeInto(text, { command: text, segments: [], classes: new Set(), reasons, outsidePaths: out.outsidePaths, secretPaths: out.secretPaths }, { ...ctx, depth: ctx.depth + 1 });
          for (const c of found) if (c !== "unknown" && c !== "complex" && c !== "interactive") classes.add(c);
        } else if (rules.CODE_DELETES.test(call)) {
          classes.add("destructive");
          reasons.push(`deletes files (${text})`);
          paths([text], "destructive");
        } else if (!/\s/.test(text) && (rules.CODE_WRITES.test(call) || (rules.CODE_OPENS.test(call) && rules.CODE_WRITE_MODE.test(code.slice(m.index + m[0].length, m.index + m[0].length + 60))))) {
          paths([text], "write");
        } else if (!seen.has(text) && !/\s/.test(text) && (looksLikePath(text, false) || /^(id|_)/.test(text))) {
          seen.add(text);
          if (scope.isSecret(text)) secret(text);
        }
      }
    }

    function readOnly(): void {
      classes.add("read");
      if (["cd", "pushd", "set-location", "sl"].includes(program)) {
        const pc = operand ? checkPath(fillSubstitution(operand, ctx)[0], ctx) : undefined;
        if (pc) ctx.cwd = pc.path.abs;
        paths(operand ? [operand] : [], "name");
        return;
      }
      if (rules.TEXT_ONLY.has(program)) return;
      if ((program === "less" || program === "more") && !args.length) classes.add("interactive");

      const writes = option(rules.WRITING_OPTIONS[program]);
      if (writes.length) {
        classes.add("write");
        paths(writes, "write");
      }
      const starts = option(rules.RUNNING_OPTIONS[program]);
      if (starts.length) classes.add("execute");
      for (const program of starts) run(program);
      if (rules.SECOND_OPERAND_WRITTEN.has(program) && operands.length > 1) {
        classes.add("write");
        paths(operands.slice(1), "write");
      }

      const pattern = Object.hasOwn(rules.PATTERN_FIRST, program) ? rules.PATTERN_FIRST[program] : undefined;
      let files = rules.FILE_OPERANDS.has(program) ? operands : pathLike;
      if (pattern) {
        const { scripts, rest } = splitPattern(args, pattern);
        files = slashOptions ? rest.filter((a) => !/^\/[A-Za-z]$/.test(a)) : rest; // findstr /s /n
        if (program === "sed") scripts.forEach(checkSed);
        if (program === "awk" || program === "gawk") scripts.forEach(checkAwk);
      }
      const inPlace = Object.hasOwn(rules.IN_PLACE, program) && args.some((a) => rules.IN_PLACE[program].test(a));
      if (inPlace) {
        classes.delete("read");
        classes.add("write");
      }
      paths(files, inPlace ? "write" : rules.NAMES_ONLY.has(program) ? "name" : "read");
    }

    /** Values of every option that matches `re`, whether attached or in the next argument. */
    function option(re: RegExp | undefined): string[] {
      if (!re) return [];
      return args.flatMap((a, i) => {
        const m = re.exec(a);
        return m ? [m[1] || (args[i + 1] ?? "")] : [];
      });
    }

    function checkSed(script: string): void {
      // The `e` command and flag run a program; `w` writes a file.
      if (/(^|[;{\n/]|\d|\$)\s*e(\s|$)/.test(script) || /s([^\w\s\\])(?:\\.|(?!\1)[^\n])*\1(?:\\.|(?!\1)[^\n])*\1[gpiImM0-9]*e/.test(script)) classes.add("execute");
      const w = /(?:^|[;{\n/]|\d|\$)\s*[gpiImM0-9]*[wW]\s+(\S+)/.exec(script);
      if (w) {
        classes.add("write");
        paths([w[1]], "write");
      }
    }

    function checkAwk(script: string): void {
      if (/\bsystem\s*\(|\|\s*&?\s*"|"\s*\|\s*&?\s*getline/.test(script)) classes.add("execute");
      if (/\bprintf?\b[^;}|]*>/.test(script)) classes.add("write");
      checkCode(script);
    }

    function find(): void {
      const matches = findMatches(args);
      if (args.includes("-delete")) {
        classes.add("destructive");
        reasons.push("find -delete removes files");
        paths(matches, "destructive");
      }
      const written = option(rules.WRITING_OPTIONS.find);
      if (written.length) {
        classes.add("write");
        paths(written, "write");
      }
      for (let i = 0; i < args.length; i++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(args[i])) continue;
        const rest = args.slice(i + 1);
        const end = rest.findIndex((a) => a === ";" || a === "+");
        sub([...rest.slice(0, end < 0 ? undefined : end).filter((a) => a !== "{}"), ...matches]);
      }
      if (!classes.size) classes.add("read");
      paths(findRoots(args), "name");
    }

    function remove(): void {
      classes.add("destructive");
      const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive" || /^\/s$/i.test(a) || /^-recurse$/i.test(a));
      for (const t of operands.flatMap((o) => fillSubstitution(o, ctx))) {
        if (recursive && checkPath(t, ctx)?.isWorkspaceRoot) {
          classes.add("catastrophic");
          reasons.push(`recursively deletes the entire workspace (${t})`);
        }
        if (t === "/*" || t === "/" || t === "~" || t === "~/" || /^[A-Za-z]:[\\/]?\*?$/.test(t)) {
          classes.add("catastrophic");
          reasons.push(`deletes a filesystem root or home directory (${t})`);
        }
        // With the variable unset, "$DIR"/* is /*.
        if (/^\$\{?\w+\}?[\\/]+[*.]*$/.test(t)) {
          classes.add("complex");
          reasons.unshift(`deletes ${t}, and Mendit can't tell what the variable holds`);
        }
      }
      paths(operands, "destructive");
      reasons.push(`deletes files (${operands.join(" ") || "?"})`);
    }

    function write(): void {
      classes.add("write");
      const into = args.findIndex((a) => /^(-t|--target-directory(=.*)?)$/.test(a));
      const target = into < 0 ? undefined : (args[into].split("=")[1] ?? args[into + 1]);
      const sources = target ? operands.filter((a) => a !== target) : operands.slice(0, -1);
      const targets = target ? [target] : operands.slice(-1);
      if (/^(chmod|chown|chgrp)$/.test(program)) {
        const files = operands.slice(1);
        if (args.some((a) => /^-[a-zA-Z]*R/.test(a) || a === "--recursive"))
          for (const t of files) {
            const pc = checkPath(t, ctx);
            if (!pc?.isRoot && !pc?.isHome) continue;
            classes.add("catastrophic");
            reasons.push(`recursively changes permissions on ${t}`);
          }
        paths(files, "write");
      } else if (rules.COPY.has(program) && sources.length) {
        paths(sources, "read");
        paths(targets, "write");
      } else if (rules.MOVE.has(program) && sources.length) {
        // Under a harmless name, a moved or linked credential file could be read.
        if (!targets.some(scope.isSecret)) for (const s of sources) if (scope.isSecret(s)) secret(s);
        paths(program === "ln" ? targets : operands, "write");
        if (program === "ln") paths(sources, "name");
      } else paths(operands, "write");
    }

    function archive(): void {
      classes.add("write");
      const packs = program === "zip" || args[0] === "a" || /^-?[a-zA-Z]*[cru]/.test(program === "tar" ? (args[0] ?? "") : "") || args.includes("--create");
      const isArchive = (a: string) => rules.ARCHIVE_FILE.test(a);
      if (["gzip", "gunzip", "bzip2", "xz", "zstd"].includes(program)) return paths(pathLike, "write");
      paths(pathLike.filter(isArchive), packs ? "write" : "name");
      paths(pathLike.filter((a) => !isArchive(a)), packs ? "name" : "write");
    }

    /** A credential file given to any other program: refuse when the program shows or sends it, ask when it may just be its input. */
    function secretArguments(): void {
      const leaks = rules.SHOWS_CONTENT.has(program) || rules.NETWORK.has(program);
      args.forEach((a, i) => {
        const before = args[i - 1] ?? "";
        if (rules.ENV_FILE_OPTION.test(a) || rules.ENV_FILE_OPTION.test(before) || /[\s()]/.test(a)) return;
        // Also `if=.env`, `@.env`, `file=@.env`, and `-T.env`.
        const named = [a, a.replace(/^[^=]*=/, ""), a.replace(/^[^@]*@/, ""), a.replace(/^-[a-zA-Z]/, "")].find((t) => t && !t.startsWith("-") && scope.isSecret(t));
        if (!named) return;
        if (leaks && !rules.KEY_OPTION.test(before)) secret(named);
        else {
          classes.add("secret_use");
          reasons.push(`gives a credential file to ${program} (${named})`);
        }
      });
    }
  }
}

/** Splits arguments into the script or pattern and the files it applies to. */
function splitPattern(args: string[], rule: { script?: RegExp; values?: RegExp }): { scripts: string[]; rest: string[] } {
  const scripts: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    const m = a.startsWith("-") ? rule.script?.exec(a) : undefined;
    if (m) scripts.push(m[1] || (args[++i] ?? ""));
    else if (rule.values?.test(a)) i++;
    else if (!a.startsWith("-")) rest.push(a);
  }
  if (!scripts.length && rest.length) scripts.push(rest.shift()!);
  return { scripts, rest };
}

/** The directories `find` starts in. */
function findRoots(args: string[]): string[] {
  const end = args.findIndex((a) => a.startsWith("-") || a === "(" || a === "!");
  const roots = args.slice(0, end < 0 ? undefined : end);
  return roots.length ? roots : ["."];
}

/** What `find` hands to -delete, -exec, or xargs: the names it looks for, at any depth below the directories it searches. */
function findMatches(args: string[]): string[] {
  const names = args.flatMap((a, i) => (/^-i?(name|path|wholename)$/.test(a) && args[i + 1] ? [args[i + 1].replace(/^.*[\\/]/, "")] : []));
  return findRoots(args).flatMap((root) => (names.length ? names.map((n) => `${root.replace(/[\\/]$/, "")}/**/${n}`) : [root]));
}
