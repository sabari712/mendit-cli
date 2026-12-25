// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { menditHome } from "../config/paths.js";

/**
 * Language servers Mendit knows how to find. A server is used only if it is
 * already available: in the project's node_modules, in ~/.mendit/lsp
 * (installed with `mendit lsp install`), or on PATH. Mendit never downloads
 * a server on its own.
 */
export interface ServerSpec {
  id: string;
  label: string;
  extensions: string[];
  languageId: (ext: string) => string;
  /** Command line to start the server, or undefined when not installed. */
  resolve: (root: string) => string[] | undefined;
  /** npm packages for `mendit lsp install <id>`. */
  npmInstall?: string[];
  hint: string;
}

export const lspHome = () => join(menditHome(), "lsp");

function onPath(cmd: string): string | undefined {
  try {
    // Plain `where x` lists the current folder first, which may be an untrusted repo.
    const [finder, query] = process.platform === "win32" ? ["where", `$PATH:${cmd}`] : ["which", cmd];
    const out = execFileSync(finder, [query], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000, windowsHide: true });
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // Prefer real executables over .cmd shims on Windows.
    return lines.find((l) => /\.exe$/i.test(l)) ?? lines[0];
  } catch {
    return undefined;
  }
}

/** Wrap Windows .cmd/.bat shims so they can be spawned without a shell. */
function execCommand(path: string, args: string[]): string[] {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(path)) return ["cmd.exe", "/d", "/s", "/c", path, ...args];
  return [path, ...args];
}

/** Run a node package's bin with the current Node (no shims needed). */
function nodePkgBin(baseDirs: string[], pkg: string, bin: string): string | undefined {
  for (const base of baseDirs) {
    const pj = join(base, "node_modules", pkg, "package.json");
    if (!existsSync(pj)) continue;
    try {
      const meta = JSON.parse(readFileSync(pj, "utf8")) as { bin?: string | Record<string, string> };
      const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.[bin];
      if (rel) return join(dirname(pj), rel);
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/** TypeScript 7+ ships a native language server: `tsc --lsp --stdio`. */
function nativeTsServer(root: string): string[] | undefined {
  const pj = join(root, "node_modules", "typescript", "package.json");
  if (!existsSync(pj)) return undefined;
  try {
    const major = Number(JSON.parse(readFileSync(pj, "utf8")).version.split(".")[0]);
    if (major < 7) return undefined;
  } catch {
    return undefined;
  }
  const exe = join(root, "node_modules", "@typescript", `typescript-${process.platform}-${process.arch}`, "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
  return existsSync(exe) ? [exe, "--lsp", "--stdio"] : undefined;
}

const TS_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export const SERVERS: ServerSpec[] = [
  {
    id: "typescript",
    label: "TypeScript/JavaScript",
    extensions: TS_EXT,
    languageId: (e) => (e === ".tsx" ? "typescriptreact" : e === ".jsx" ? "javascriptreact" : [".js", ".mjs", ".cjs"].includes(e) ? "javascript" : "typescript"),
    resolve: (root) => {
      const native = nativeTsServer(root);
      if (native) return native;
      const bin = nodePkgBin([root, lspHome()], "typescript-language-server", "typescript-language-server");
      if (bin) return [process.execPath, bin, "--stdio"];
      const p = onPath("typescript-language-server");
      return p ? execCommand(p, ["--stdio"]) : undefined;
    },
    npmInstall: ["typescript-language-server", "typescript"],
    hint: "uses the project's TypeScript 7 (built-in server) or typescript-language-server — `mendit lsp install typescript`",
  },
  {
    id: "python",
    label: "Python",
    extensions: [".py", ".pyi"],
    languageId: () => "python",
    resolve: (root) => {
      const bin = nodePkgBin([root, lspHome()], "pyright", "pyright-langserver");
      if (bin) return [process.execPath, bin, "--stdio"];
      for (const name of ["basedpyright-langserver", "pyright-langserver"]) {
        const p = onPath(name);
        if (p) return execCommand(p, ["--stdio"]);
      }
      const pylsp = onPath("pylsp");
      return pylsp ? execCommand(pylsp, []) : undefined;
    },
    npmInstall: ["pyright"],
    hint: "Pyright — `mendit lsp install python` (or pip install basedpyright / python-lsp-server)",
  },
  {
    id: "go",
    label: "Go",
    extensions: [".go"],
    languageId: () => "go",
    resolve: () => {
      const p = onPath("gopls");
      return p ? [p] : undefined;
    },
    hint: "go install golang.org/x/tools/gopls@latest",
  },
  {
    id: "rust",
    label: "Rust",
    extensions: [".rs"],
    languageId: () => "rust",
    resolve: () => {
      const p = onPath("rust-analyzer");
      return p ? [p] : undefined;
    },
    hint: "rustup component add rust-analyzer",
  },
  {
    id: "clangd",
    label: "C/C++",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
    languageId: (e) => (e === ".c" ? "c" : "cpp"),
    resolve: () => {
      const p = onPath("clangd");
      return p ? [p] : undefined;
    },
    hint: "install clangd (LLVM)",
  },
];

export function specForFile(path: string, overrides: Record<string, { command?: string[]; extensions?: string[]; enabled?: boolean }>): ServerSpec | undefined {
  const ext = extname(path).toLowerCase();
  for (const [id, o] of Object.entries(overrides)) {
    if (o.enabled === false || !o.command || !o.extensions?.map((e) => e.toLowerCase()).includes(ext)) continue;
    if (SERVERS.some((s) => s.id === id)) continue;
    return { id, label: id, extensions: o.extensions, languageId: () => id, resolve: () => o.command, hint: "configured in lsp.servers" };
  }
  const spec = SERVERS.find((s) => s.extensions.includes(ext));
  if (!spec) return undefined;
  const o = overrides[spec.id];
  if (o?.enabled === false) return undefined;
  if (o?.command) return { ...spec, resolve: () => o.command };
  return spec;
}
