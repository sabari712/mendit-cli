// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Tools whose effect depends on their subcommand: git, package managers, Docker, Go.
 * Each classifier adds classes for one command and returns the key for session grants.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { GIT_CONFIG_RUNS, GIT_HARMLESS_CONFIG, GIT_RUNNING_OPTIONS, GIT_SHOWS_CONTENT, GIT_SUBCOMMANDS, type CommandClass } from "./command-rules.js";
import { expandHome } from "./paths.js";
import { managerArgs, skipOptions } from "./shell-lexer.js";

/** How a command treats a path: shows its content, only names it, writes it, or deletes it. */
export type PathUse = "read" | "name" | "write" | "destructive";

/** What a classifier can see and record about the command it looks at. */
export interface Scope {
  classes: Set<CommandClass>;
  /** Shown to the user when Mendit asks or refuses. */
  reasons: string[];
  cwd: string;
  /** Checks paths the command uses against the workspace and the protected files. */
  paths(tokens: string[], use: PathUse): void;
  isSecret(token: string): boolean;
  isOutside(path: string): boolean;
  /** Analyzes a command line that this command will run. */
  run(script: string): void;
}

export function isUrl(tok: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(tok) || /^git@[^:]+:/.test(tok);
}


/** Flags like `-c` and `-C` come before the subcommand; returns where it starts and the folder git will run in. */
function gitGlobals(args: string[], scope: Scope): { at: number; cwd: string } {
  let cwd = scope.cwd;
  let i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const [flag, attached] = args[i].startsWith("--") ? args[i].split(/=(.*)/s) : [args[i], undefined];
    if (flag === "-C" || flag === "--work-tree" || flag === "--git-dir") {
      const dir = attached ?? args[++i];
      if (!dir) continue;
      scope.paths([dir], "name");
      if (flag !== "--git-dir") cwd = resolve(cwd, expandHome(dir));
    } else if (flag === "-c" || flag === "--config-env") {
      const [key, value = ""] = (attached ?? args[++i] ?? "").split(/=(.*)/s);
      // An alias that starts with "!" is a shell command.
      if (/^alias\./i.test(key) && value.startsWith("!")) scope.run(value.slice(1));
      else if (GIT_CONFIG_RUNS.test(key) && value) scope.run(value);
      else if (!GIT_HARMLESS_CONFIG.test(key) && value) scope.classes.add("execute");
    } else if (flag === "--exec-path" && attached) scope.classes.add("execute");
  }
  return { at: i, cwd };
}

/** The command after `--exec`, `-x`, `bisect run`, or `submodule foreach`. */
function gitRuns(sub: string, rest: string[]): string[] {
  if (sub === "bisect" && rest[0] === "run") return [rest.slice(1).join(" ")];
  if (sub === "submodule") {
    const words = rest.filter((a) => !a.startsWith("-"));
    return words[0] === "foreach" ? [words.slice(1).join(" ")] : [];
  }
  if (sub !== "rebase") return [];
  return rest.flatMap((a, i) => (a === "-x" || a === "--exec" ? [rest[i + 1] ?? ""] : a.startsWith("--exec=") ? [a.slice(7)] : []));
}

/** Classifies a git command. `plain` is the command without global options, for matching the user's rules. */
export function classifyGit(args: string[], scope: Scope): { key: string; plain: string } {
  const { classes, reasons } = scope;
  const { at, cwd } = gitGlobals(args, scope);
  const sub = args[at] ?? "";
  const rest = args.slice(at + 1);
  const operands = rest.filter((a) => !a.startsWith("-"));
  const has = (...flags: string[]) => rest.some((a) => flags.includes(a));
  const discards = (reason: string) => {
    classes.add("destructive");
    reasons.push(reason);
  };

  for (const script of gitRuns(sub, rest)) {
    classes.add("execute");
    scope.run(script);
  }
  if (rest.some((a) => GIT_RUNNING_OPTIONS.test(a)) || (sub === "grep" && rest.some((a) => /^(-O|--open-files-in-pager)/.test(a))) || (sub === "clone" && has("-u", "-c", "--config"))) classes.add("execute");
  const output = rest.findIndex((a) => /^--output(=|$)/.test(a));
  if (output >= 0) {
    classes.add("write");
    scope.paths([rest[output].slice(9) || (rest[output + 1] ?? "")], "write");
  }
  const shows = GIT_SHOWS_CONTENT.has(sub) ? !has("--stat", "--name-only", "--name-status", "--shortstat") : sub === "log" && rest.some((a) => /^(-p|-u|--patch|-L.*)$/.test(a));
  if (shows) {
    // `git show HEAD:.env` names the file after a revision.
    const files = (sub === "grep" ? operands.slice(1) : operands).map((a) => a.replace(/^[^:]*:/, ""));
    scope.paths(files.filter((f) => scope.isSecret(f)), "read");
  }

  if (Object.hasOwn(GIT_SUBCOMMANDS, sub)) for (const c of GIT_SUBCOMMANDS[sub]) classes.add(c);
  switch (sub) {
    case "branch":
      if (has("-D")) discards("force-deletes a branch");
      else classes.add(operands.length || has("-d", "--delete", "-m", "-M", "--move", "-c", "-C") ? "git_write" : "read");
      break;
    case "tag":
      if (has("-d", "--delete")) classes.add("destructive");
      else classes.add(operands.length && !has("-l", "--list") ? "git_write" : "read");
      break;
    case "remote":
      if (["add", "remove", "rm", "rename", "set-url", "prune"].includes(rest[0])) classes.add("git_write");
      else classes.add(rest[0] === "update" ? "network" : "read");
      break;
    case "config":
      if (has("--get", "--get-all", "--list", "-l", "--get-regexp") || rest[0] === "get" || rest[0] === "list" || (operands.length <= 1 && !rest.some((a) => /^(--(unset|remove-section|rename-section|edit|add|replace-all)|-e$)/.test(a)))) classes.add("read");
      else {
        classes.add("git_write");
        if (operands.some((a) => GIT_CONFIG_RUNS.test(a))) {
          classes.add("persistence");
          reasons.push("changes git configuration that can execute programs");
        }
      }
      break;
    case "worktree":
      if (rest[0] === "list") classes.add("read");
      else {
        classes.add("git_write");
        if (rest[0] === "remove" && has("-f", "--force")) discards("removes a worktree with its uncommitted changes");
        scope.paths(operands.slice(1, 2), "write");
      }
      break;
    case "submodule":
      if (["status", "summary"].includes(rest[0] ?? "status")) classes.add("read");
      else {
        classes.add("network");
        classes.add("git_write");
      }
      break;
    case "bisect":
      classes.add("git_write");
      break;
    case "credential":
      classes.add("execute");
      break;
    case "stash":
      if (["list", "show"].includes(rest[0])) classes.add("read");
      else if (["drop", "clear"].includes(rest[0])) discards(`git stash ${rest[0]} discards saved changes`);
      else classes.add("git_write");
      break;
    case "reset":
      if (has("--hard", "--merge", "--keep")) discards("git reset --hard discards uncommitted changes");
      else classes.add("git_write");
      break;
    case "clean":
      if (rest.some((a) => /^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/.test(a))) classes.add("read");
      else discards("git clean deletes untracked files");
      break;
    case "checkout":
      // Without "--", git treats a name that exists as a file as "discard my changes to it".
      if (has("--", ".", "-f", "--force") || (!has("-b", "-B", "--orphan") && operands.some((a) => existsSync(resolve(cwd, a))))) discards("git checkout of paths discards local changes");
      else classes.add("git_write");
      break;
    case "switch":
      if (has("-f", "--force", "--discard-changes")) discards("git switch --discard-changes throws away local changes");
      else classes.add("git_write");
      break;
    case "restore":
      if (has("--staged", "-S") && !has("--worktree", "-W")) classes.add("git_write");
      else discards("git restore discards local changes");
      break;
    case "rm":
      classes.add("destructive");
      scope.paths(operands, "destructive");
      break;
    case "rebase":
      classes.add(has("-i", "--interactive") ? "interactive" : "git_write");
      break;
    case "commit":
      classes.add("git_write");
      if (!has("-F", "--file", "-C", "--reuse-message", "--no-edit", "--fixup", "--squash", "--allow-empty-message") && !rest.some((a) => /^-[a-zA-Z]*m/.test(a) || /^--message(=|$)/.test(a))) classes.add("interactive");
      break;
    case "push":
      classes.add("git_push");
      if (has("--force", "-f", "--force-with-lease", "--mirror", "--delete", "-d") || rest.some((a) => /^[+:]|^--force-with-lease=/.test(a))) discards("force-push/delete rewrites remote history");
      reasons.push("publishes commits to a remote");
      break;
    case "clone":
      scope.paths(operands.filter((a) => !isUrl(a)), "write");
      break;
    case "reflog":
    case "filter-branch":
    case "filter-repo":
      if (sub === "reflog" && (!rest.length || rest[0] === "show")) classes.add("read");
      else discards(`git ${sub} rewrites history`);
      break;
    default:
      if (!Object.hasOwn(GIT_SUBCOMMANDS, sub)) classes.add("unknown");
  }
  if ((classes.has("git_write") || classes.has("destructive")) && scope.isOutside(cwd)) {
    classes.add("outside_write");
    reasons.push(`changes a repository outside the workspace (${cwd})`);
  }
  return { key: `git ${sub}`, plain: ["git", sub, ...rest].join(" ") };
}

export function classifyJsPm(program: string, given: string[], scope: Scope): string {
  const { classes, reasons } = scope;
  given.forEach((a, i) => /^(--prefix|-C|--dir|--cwd)$/.test(a) && given[i + 1] && scope.paths([given[i + 1]], "name"));
  const args = managerArgs(program, given);
  const sub = args[0] ?? "";
  const script = args[1] ?? "";
  const scriptClass = (name: string): CommandClass => {
    if (/^test|^t$|:test|spec|e2e/.test(name)) return "test";
    if (/^(build|lint|typecheck|type-check|tsc|check|format|fmt|prettier|compile|validate|verify)/.test(name)) return "build";
    if (/^(dev|start|serve|watch|preview|storybook)/.test(name)) return "long_running";
    if (/^(deploy|publish|release)/.test(name)) return "publish";
    return "execute";
  };
  if (["test", "t", "tst"].includes(sub)) classes.add("test");
  else if (sub === "run" || sub === "run-script") {
    const c = scriptClass(script);
    classes.add(c);
    if (c === "long_running") classes.add("execute");
    if (c === "publish") reasons.push(`${program} run ${script} looks like a deploy/publish script`);
    return `${program} run ${script}`;
  } else if (["install", "i", "ci", "add", "update", "up", "upgrade", "uninstall", "remove", "rm", "un", "link", "dedupe", "prune"].includes(sub)) {
    classes.add("install");
    if (given.some((a) => /^(-g|--global(=true)?|--location=global)$/.test(a))) {
      classes.add("persistence");
      reasons.push("installs a package globally");
    }
  } else if (sub === "" && (program === "yarn" || program === "bun")) {
    classes.add("install");
  } else if (["publish", "unpublish", "deprecate", "dist-tag", "owner", "access", "adduser", "login", "logout", "token"].includes(sub)) {
    classes.add("publish");
    reasons.push(`${program} ${sub} changes the package registry`);
  } else if (["ls", "list", "view", "info", "outdated", "audit", "doctor", "why", "explain", "root", "bin", "prefix", "--version", "-v", "help", "search", "pack", "fund", "whoami", "query"].includes(sub)) {
    classes.add(sub === "pack" ? "build" : sub === "audit" && args.includes("fix") ? "install" : "read");
  } else if (sub === "config" || sub === "c") {
    if (["get", "list", "ls", undefined].includes(args[1])) classes.add("read");
    else {
      classes.add("persistence");
      reasons.push(`changes ${program} settings for every project`);
    }
  } else if (sub === "version") {
    classes.add(args.length > 1 ? "git_write" : "read"); // `npm version patch` edits package.json and commits
  } else if (sub === "start" || sub === "dev" || sub === "serve") {
    classes.add("execute");
    classes.add("long_running");
  } else if (sub === "init" || sub === "create") {
    classes.add("write");
    classes.add("network");
  } else if (program === "yarn" || program === "bun" || program === "pnpm") {
    // yarn <script> runs a package.json script
    const c = scriptClass(sub);
    classes.add(c);
    if (c === "long_running") classes.add("execute");
    return `${program} ${sub}`;
  } else classes.add("unknown");
  return `${program} ${sub}`.trim();
}

export function classifyPyPm(program: string, args: string[], { classes }: Scope): string {
  const sub = args[0] ?? "";
  if (["install", "add", "sync", "update", "upgrade", "lock", "remove", "uninstall", "download"].includes(sub) || (program === "uv" && sub === "pip" && ["install", "uninstall", "sync"].includes(args[1] ?? ""))) {
    classes.add("install");
  } else if (["list", "show", "freeze", "check", "--version", "tree", "search", "info"].includes(sub) || (sub === "pip" && ["list", "show", "freeze"].includes(args[1] ?? ""))) {
    classes.add("read");
  } else if (sub === "version" || sub === "env") {
    const reads = args.length === 1 || ["list", "info", "export"].includes(args[1]);
    classes.add(reads ? "read" : sub === "env" ? "install" : "write"); // `conda env remove`, `poetry version patch`
  } else if (["publish", "upload"].includes(sub)) {
    classes.add("publish");
  } else if (sub === "venv" || sub === "init" || sub === "new" || sub === "create") {
    classes.add("write");
  } else if (sub === "build") {
    classes.add("build");
  } else classes.add("unknown");
  return `${program} ${sub}`.trim();
}

export function classifyGo(args: string[], { classes, reasons }: Scope): string {
  const sub = args[0] ?? "";
  if (sub === "test") classes.add("test");
  else if (sub === "build") classes.add("build");
  else if (sub === "fmt") classes.add("write");
  else if (sub === "generate") classes.add("execute"); // runs the commands in //go:generate comments
  else if (sub === "env" && args.some((a) => a === "-w" || a === "-u")) {
    classes.add("persistence");
    reasons.push("changes Go settings for every project");
  } else if (["vet", "list", "doc", "env", "version"].includes(sub)) classes.add("read");
  else if (sub === "run") {
    classes.add("execute");
    if (args.some((a) => !a.startsWith("-") && /@\S/.test(a))) classes.add("network"); // go run pkg@version downloads it
  } else if (["get", "install", "mod"].includes(sub)) classes.add("install");
  else classes.add("unknown");
  return `go ${sub}`;
}

const DOCKER_VALUES = /^(-c|--context|-H|--host|--config|-l|--log-level|-f|--file|-p|--project-name|--project-directory|--profile|--env-file)$/;

/** Host folders and files that `docker run` gives the container, with whether it may write to them. */
function dockerMounts(args: string[]): Array<{ host: string; readOnly: boolean }> {
  return args.flatMap((a, i) => {
    const m = /^(?:(-v|--volume)|--mount)(?:=([\s\S]*))?$/.exec(a) ?? /^(-v)([\s\S]+)$/.exec(a);
    if (!m) return [];
    const spec = m[2] ?? args[i + 1] ?? "";
    const host = m[1] ? /^((?:[A-Za-z]:[\\/])?[^:]*):/.exec(spec)?.[1] : /(?:^|,)(?:source|src)=([^,]*)/.exec(spec)?.[1];
    // A plain word is a named volume, not a path.
    return host && /[\\/~]|^\.|^[A-Za-z]:$/.test(host) ? [{ host, readOnly: /[:,](ro|readonly)\b/.test(spec) }] : [];
  });
}

export function classifyDocker(program: string, given: string[], scope: Scope): string {
  const { classes, reasons } = scope;
  const args = skipOptions(given, DOCKER_VALUES);
  let sub = args[0] ?? "";
  let rest = args.slice(1);
  if (sub === "compose" || program === "docker-compose") {
    if (sub === "compose") {
      rest = skipOptions(rest, DOCKER_VALUES);
      sub = rest[0] ?? "";
      rest = rest.slice(1);
    }
    if (["ps", "logs", "config", "ls", "images", "top", "version"].includes(sub)) classes.add("read");
    else if (sub === "up") {
      classes.add("execute");
      if (!rest.includes("-d") && !rest.includes("--detach")) classes.add("long_running");
    } else if (["down", "rm", "kill", "stop"].includes(sub)) {
      classes.add("destructive");
      if (rest.includes("-v") || rest.includes("--volumes")) reasons.push("removes containers and their volumes");
    } else if (sub === "build" || sub === "pull") classes.add(sub === "build" ? "build" : "network");
    else if (sub === "push") classes.add("publish");
    else classes.add("execute");
    return `${program} compose ${sub}`;
  }
  if (["ps", "images", "logs", "inspect", "version", "info", "stats", "top", "history", "diff", "port"].includes(sub)) classes.add("read");
  else if (sub === "build" || sub === "buildx") classes.add("build");
  else if (["run", "exec", "start", "create", "restart"].includes(sub)) {
    classes.add("execute");
    for (const { host, readOnly } of dockerMounts(rest)) {
      if (/^(\/+|[A-Za-z]:[\\/]?|.*docker\.sock)$/.test(host)) {
        classes.add("privileged");
        reasons.push("mounts the host root or Docker socket into a container");
      } else {
        scope.paths([host], "read");
        if (!readOnly) scope.paths([host], "write");
      }
    }
    if (rest.includes("--privileged")) {
      classes.add("privileged");
      reasons.push("runs a privileged container");
    }
  } else if (["rm", "rmi", "kill", "stop", "prune"].includes(sub) || (["system", "volume", "network", "image", "container", "builder"].includes(sub) && ["prune", "rm"].includes(rest[0] ?? ""))) {
    classes.add("destructive");
    reasons.push(`docker ${sub} ${rest[0] ?? ""} removes Docker resources`.trim());
  } else if (sub === "pull" || sub === "search") classes.add("network");
  else if (sub === "push" || sub === "login") classes.add("publish");
  else classes.add("unknown");
  return `${program} ${sub}`.trim();
}
