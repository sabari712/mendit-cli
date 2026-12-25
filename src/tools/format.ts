// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import picomatch from "picomatch";
import type { MenditConfig } from "../config/schema.js";
import { sanitizeEnv } from "../policy/secrets.js";
import type { ShellInfo } from "../runtime/shell.js";
import { toPosix } from "../util/fs.js";

/**
 * Auto-format files after Mendit edits them — but only with a formatter the
 * project has clearly opted into (config file + local install, or the
 * language's standard tool such as gofmt). Mendit never introduces a new
 * formatter or reformats a project that doesn't use one.
 */
interface Detected {
  id: string;
  run: (file: string) => { file: string; args: string[] };
}

const cmd = (argv: string[]) => ({ file: argv[0], args: argv.slice(1) });

const PRETTIER_EXT = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".jsonc", ".css", ".scss", ".less", ".html", ".vue", ".svelte", ".md", ".mdx", ".yaml", ".yml", ".graphql"];
const BIOME_EXT = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".jsonc", ".css"];
const C_EXT = [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"];

const whichCache = new Map<string, boolean>();
function onPath(cmd: string): boolean {
  let v = whichCache.get(cmd);
  if (v === undefined) {
    try {
      execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", timeout: 3000, windowsHide: true });
      v = true;
    } catch {
      v = false;
    }
    whichCache.set(cmd, v);
  }
  return v;
}

function readText(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/** Resolve a package's CLI entry in node_modules and run it with this Node (works on Windows without .cmd shims). */
function nodeBin(root: string, pkg: string, binName: string): string | undefined {
  const pj = join(root, "node_modules", pkg, "package.json");
  if (!existsSync(pj)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(pj, "utf8")) as { bin?: string | Record<string, string> };
    const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.[binName];
    return rel ? join(dirname(pj), rel) : undefined;
  } catch {
    return undefined;
  }
}

export class FormatService {
  private cache = new Map<string, Detected | null>();
  private readonly pkg: Record<string, unknown>;
  private readonly pyproject: string;

  constructor(
    private readonly root: string,
    private readonly config: MenditConfig["format"],
    private readonly shell: ShellInfo,
  ) {
    try {
      this.pkg = JSON.parse(readText(join(root, "package.json")) || "{}");
    } catch {
      this.pkg = {};
    }
    this.pyproject = readText(join(root, "pyproject.toml"));
  }

  private has(...files: string[]): boolean {
    return files.some((f) => existsSync(join(this.root, f)));
  }

  private usesDep(name: string): boolean {
    const deps = { ...(this.pkg.dependencies as object), ...(this.pkg.devDependencies as object) } as Record<string, string>;
    return name in deps;
  }

  /** Which formatter applies to this file, if any. */
  detect(abs: string): Detected | undefined {
    const ext = extname(abs).toLowerCase();
    const rel = toPosix(relative(this.root, abs));
    for (const [glob, command] of Object.entries(this.config.commands)) {
      if (picomatch(glob, { dot: true, basename: !glob.includes("/") })(rel)) {
        // The project-relative path (run from the root) needs no escaping in any supported shell.
        if (/["'$`\s;&|<>()%!^]/.test(rel)) return undefined;
        return { id: command.split(/\s+/)[0], run: () => ({ file: this.shell.path, args: this.shell.args(command.replace(/\$FILE/g, `"${rel}"`)) }) };
      }
    }
    if (this.cache.has(ext)) return this.cache.get(ext) ?? undefined;
    let found: Detected | undefined;

    if (BIOME_EXT.includes(ext) && this.has("biome.json", "biome.jsonc")) {
      const bin = nodeBin(this.root, "@biomejs/biome", "biome");
      if (bin) found = { id: "biome", run: (f) => cmd([process.execPath, bin, "format", "--write", f]) };
    }
    if (!found && PRETTIER_EXT.includes(ext)) {
      const configured =
        this.has(".prettierrc", ".prettierrc.json", ".prettierrc.yaml", ".prettierrc.yml", ".prettierrc.js", ".prettierrc.cjs", ".prettierrc.mjs", ".prettierrc.toml", "prettier.config.js", "prettier.config.cjs", "prettier.config.mjs") ||
        "prettier" in this.pkg ||
        this.usesDep("prettier");
      const bin = configured ? nodeBin(this.root, "prettier", "prettier") : undefined;
      if (bin) found = { id: "prettier", run: (f) => cmd([process.execPath, bin, "--write", "--log-level", "warn", f]) };
    }
    if (!found && (ext === ".py" || ext === ".pyi")) {
      if ((/\[tool\.ruff/.test(this.pyproject) || this.has("ruff.toml", ".ruff.toml")) && onPath("ruff")) found = { id: "ruff", run: (f) => cmd(["ruff", "format", "--quiet", f]) };
      else if (/\[tool\.black\]/.test(this.pyproject) && onPath("black")) found = { id: "black", run: (f) => cmd(["black", "--quiet", f]) };
    }
    if (!found && ext === ".go" && onPath("gofmt")) found = { id: "gofmt", run: (f) => cmd(["gofmt", "-w", f]) };
    if (!found && ext === ".rs" && this.has("Cargo.toml") && onPath("rustfmt")) {
      const edition = readText(join(this.root, "Cargo.toml")).match(/edition\s*=\s*"(\d{4})"/)?.[1] ?? "2021";
      found = { id: "rustfmt", run: (f) => cmd(["rustfmt", "--edition", edition, f]) };
    }
    if (!found && C_EXT.includes(ext) && this.has(".clang-format", "_clang-format") && onPath("clang-format")) found = { id: "clang-format", run: (f) => cmd(["clang-format", "-i", f]) };

    this.cache.set(ext, found ?? null);
    return found;
  }

  /** Format a file in place. Returns the formatter id when it ran successfully. */
  async format(abs: string): Promise<{ formatter?: string; error?: string }> {
    if (!this.config.enabled) return {};
    const det = this.detect(abs);
    if (!det) return {};
    const { file, args } = det.run(abs);
    const { env } = sanitizeEnv(process.env);
    return new Promise((resolve) => {
      execFile(file, args, { cwd: this.root, env, timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err) resolve({ error: `${det.id} failed on ${basename(abs)}: ${String(stderr || err.message).trim().split("\n")[0]}` });
        else resolve({ formatter: det.id });
      });
    });
  }
}
