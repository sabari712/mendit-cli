// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import { credentialsPath } from "../config/paths.js";
import { toPosix } from "../util/fs.js";

const WIN = process.platform === "win32";

export interface WorkspaceRoots {
  /** Primary project root (relative paths in output are shown against this). */
  root: string;
  /** Additional directories the user explicitly allowed (--add-dir). */
  extra: string[];
  /** Directory relative paths are resolved against. */
  cwd: string;
}

export interface ResolvedPath {
  input: string;
  /** Absolute path with symlinks resolved for the existing part. */
  abs: string;
  /** Posix path relative to the containing root, or absolute posix path when outside. */
  rel: string;
  inside: boolean;
  /** The absolute path as written, when links make it differ from `abs`. */
  named?: string;
}

/** Resolve symlinks for the deepest existing ancestor, then re-append the rest. */
export function realpathLoose(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

const realRootCache = new Map<string, string>();
/** `realpathLoose` for folders that stay put while Mendit runs: workspace roots, home, temp. */
export function realRoot(r: string): string {
  let v = realRootCache.get(r);
  if (!v) {
    v = realpathLoose(r);
    realRootCache.set(r, v);
  }
  return v;
}

export function resolvePath(input: string, ws: WorkspaceRoots): ResolvedPath {
  const expanded = expandHome(input.trim().replace(/^["']|["']$/g, ""));
  const written = resolve(ws.cwd, expanded);
  const abs = realpathLoose(written);
  const named = written === abs ? undefined : written;
  for (const r of [ws.root, ...ws.extra]) {
    const rr = realRoot(r);
    if (isWithin(rr, abs)) {
      const rel = toPosix(relative(rr, abs)) || ".";
      return { input, abs, rel: r === ws.root ? rel : `${toPosix(r)}/${rel}`, inside: true, named };
    }
  }
  return { input, abs, rel: toPosix(abs), inside: false, named };
}

// ---------------------------------------------------------------------------
// Protected paths
// ---------------------------------------------------------------------------

/** Files that hold credentials. Reading them is denied; the model never needs raw secrets. */
export const DEFAULT_NO_READ = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*.jks",
  "**/*.keystore",
  "**/id_rsa",
  "**/id_rsa.*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  "**/.ssh/**",
  "**/.aws/credentials",
  "**/.netrc",
  "**/_netrc",
  "**/.git-credentials",
  "**/.docker/config.json",
  "**/.kube/config",
  "**/.mendit/credentials.json",
];
/** Public or template files that match the patterns above but are safe. */
const NO_READ_EXCEPTIONS = [/\.env\.(example|sample|template|dist|defaults|schema|test\.example)$/i, /\.pub$/i];

/** May contain tokens (registry auth); reading asks first. */
export const DEFAULT_ASK_READ = ["**/.npmrc", "**/.pypirc", "**/.yarnrc.yml", "**/.gem/credentials"];

/** Never edited by tools (git internals). */
export const DEFAULT_DENY_EDIT = ["**/.git/**", ".git"];

/** Edits need approval even in autonomous mode: policy files, CI, dependencies, lockfiles. */
export const DEFAULT_ASK_EDIT = [
  "**/.mendit/**",
  "**/.github/workflows/**",
  "**/.gitlab-ci.yml",
  "**/node_modules/**",
  "**/.venv/**",
  "**/venv/**",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/Cargo.lock",
  "**/poetry.lock",
  "**/uv.lock",
];

export class PathMatcher {
  private noRead: picomatch.Matcher;
  private askRead: picomatch.Matcher;
  private denyEdit: picomatch.Matcher;
  private askEdit: picomatch.Matcher;
  private credentialsAbs: string;

  constructor(extra: { noRead?: string[]; askEdit?: string[] } = {}) {
    const opts = { dot: true, nocase: WIN };
    this.noRead = picomatch([...DEFAULT_NO_READ, ...(extra.noRead ?? [])], opts);
    this.askRead = picomatch(DEFAULT_ASK_READ, opts);
    this.denyEdit = picomatch(DEFAULT_DENY_EDIT, opts);
    this.askEdit = picomatch([...DEFAULT_ASK_EDIT, ...(extra.askEdit ?? [])], opts);
    this.credentialsAbs = toPosix(credentialsPath());
  }

  private test(m: picomatch.Matcher, p: ResolvedPath): boolean {
    // A link called .env or .ssh is protected too, whatever its target is called.
    return m(p.rel) || [p.abs, p.named].some((path) => path !== undefined && (m(toPosix(path)) || m(toPosix(path).replace(/^[A-Za-z]:/, ""))));
  }

  isSecret(p: ResolvedPath): boolean {
    const name = basename(p.abs);
    if (NO_READ_EXCEPTIONS.some((re) => re.test(name))) return false;
    if (toPosix(p.abs).toLowerCase() === this.credentialsAbs.toLowerCase()) return true;
    return this.test(this.noRead, p);
  }

  isAskRead(p: ResolvedPath): boolean {
    return this.test(this.askRead, p);
  }

  isDenyEdit(p: ResolvedPath): boolean {
    return this.test(this.denyEdit, p);
  }

  isAskEdit(p: ResolvedPath): boolean {
    return this.test(this.askEdit, p);
  }
}
