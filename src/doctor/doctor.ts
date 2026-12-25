// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import { accessSync, constants, statfsSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { loadConfig, type CliOverrides } from "../config/load.js";
import { menditHome } from "../config/paths.js";
import { osDescription, projectRootFor, MENDIT_VERSION } from "../core/runtime.js";
import { McpManager } from "../extensions/mcp.js";
import { discoverSkills } from "../extensions/skills.js";
import { createProvider, selectProvider } from "../models/gateway.js";
import { apiKeysFor } from "../models/keys.js";
import { maskSecret } from "../policy/secrets.js";
import { dockerAvailable } from "../runtime/sandbox.js";
import { resolveShell } from "../runtime/shell.js";
import { formatBytes } from "../util/text.js";
import { ripgrep } from "../workspace/files.js";
import { LspManager } from "../lsp/manager.js";
import { findGitRoot, hasGit } from "../workspace/git.js";
import { loadInstructions } from "../workspace/instructions.js";
import { detectProject } from "../workspace/project.js";

const LANGUAGE_SERVER: Record<string, string[]> = { TypeScript: ["typescript"], JavaScript: ["typescript"], Python: ["python"], Go: ["go"], Rust: ["rust"], "C/C++": ["clangd"] };

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  group: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface HardwareInfo {
  cpu: string;
  cores: number;
  ramBytes: number;
  gpu?: { name: string; vramMiB: number; vendor: "nvidia" | "apple" };
}

function run(file: string, args: string[], timeoutMs = 5000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || stderr || "").trim() }));
  });
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`timed out after ${ms / 1000}s`)), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

export async function detectHardware(): Promise<HardwareInfo> {
  const c = cpus();
  const info: HardwareInfo = { cpu: c[0]?.model.trim() ?? "unknown", cores: c.length, ramBytes: totalmem() };
  const nv = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  if (nv.ok && nv.out) {
    const [name, mem] = nv.out.split("\n")[0].split(",").map((s) => s.trim());
    info.gpu = { name, vramMiB: Number(mem) || 0, vendor: "nvidia" };
  } else if (process.platform === "darwin" && process.arch === "arm64") {
    info.gpu = { name: "Apple Silicon GPU (unified memory)", vramMiB: Math.floor(totalmem() / 1024 / 1024), vendor: "apple" };
  }
  return info;
}

/** Suggest local models that fit the machine. Tags are suggestions; availability changes. */
export function recommendLocalModels(hw: HardwareInfo): { fit: string[]; note: string } {
  const vram = hw.gpu ? (hw.gpu.vendor === "apple" ? hw.gpu.vramMiB * 0.65 : hw.gpu.vramMiB) : 0;
  if (vram >= 22_000) return { fit: ["qwen3-coder:30b", "qwen2.5-coder:32b", "qwen3:32b"], note: "Your GPU can run 30B-class coding models." };
  if (vram >= 14_000) return { fit: ["qwen3:14b", "qwen2.5-coder:14b"], note: "14B models fit in your GPU memory." };
  if (vram >= 7_000) return { fit: ["qwen3:8b", "qwen2.5-coder:7b"], note: "7–8B models fit fully in GPU memory; 14B models will spill to CPU and run slowly." };
  if (vram > 0) return { fit: ["qwen3:4b"], note: "Small GPU: only ~4B models run well locally. A cloud model will be much more capable." };
  return { fit: ["qwen3:4b"], note: "No supported GPU detected: local models will run on CPU (slow). Consider a cloud provider." };
}

function paramBillions(model: string): number | undefined {
  const m = model.match(/(\d+(?:\.\d+)?)b\b/i);
  return m ? Number(m[1]) : undefined;
}

export async function runDoctor(opts: { cwd: string; cli?: CliOverrides; connectivity?: boolean }): Promise<{ checks: DoctorCheck[]; hardware: HardwareInfo }> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  // --- System
  const hw = await detectHardware();
  add({ group: "System", label: "Mendit", status: "info", detail: `v${MENDIT_VERSION} · home ${menditHome()}` });
  add({ group: "System", label: "OS", status: "info", detail: osDescription() });
  add({ group: "System", label: "CPU / RAM", status: "info", detail: `${hw.cpu} · ${hw.cores} threads · ${formatBytes(hw.ramBytes)} RAM (${formatBytes(freemem())} free)` });
  add({
    group: "System",
    label: "GPU",
    status: hw.gpu ? "ok" : "info",
    detail: hw.gpu ? `${hw.gpu.name} · ${(hw.gpu.vramMiB / 1024).toFixed(1)} GB` : "no NVIDIA/Apple GPU detected",
  });
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 12);
  add({ group: "System", label: "Node.js", status: nodeOk ? "ok" : "fail", detail: process.versions.node, hint: nodeOk ? undefined : "Install Node.js 22.12 or newer (https://nodejs.org)." });
  try {
    const fs = statfsSync(homedir());
    const free = fs.bavail * fs.bsize;
    add({ group: "System", label: "Disk", status: free > 2 * 1024 ** 3 ? "ok" : "warn", detail: `${formatBytes(free)} free in home` });
  } catch {
    /* statfs unsupported */
  }

  // --- Tools
  add({ group: "Tools", label: "git", status: hasGit() ? "ok" : "warn", detail: hasGit() ? (await run("git", ["--version"])).out : "not found", hint: hasGit() ? undefined : "Install git for diffs and reviews (Mendit's /undo works without it)." });
  add({ group: "Tools", label: "ripgrep", status: ripgrep() ? "ok" : "info", detail: ripgrep() ? (await run("rg", ["--version"])).out.split("\n")[0] : "not found (built-in search is used; install rg for speed)" });
  try {
    const sh = resolveShell(undefined);
    add({ group: "Tools", label: "Shell", status: "ok", detail: `${sh.describe} — ${sh.path}` });
  } catch (err) {
    add({ group: "Tools", label: "Shell", status: "fail", detail: (err as Error).message });
  }
  const dk = await dockerAvailable();
  add({ group: "Tools", label: "Docker", status: dk.ok ? "ok" : "info", detail: dk.ok ? `daemon ${dk.version} (sandbox available)` : `unavailable: ${dk.error ?? "not installed"} (optional)` });

  // --- Configuration
  const root = projectRootFor(opts.cwd);
  let loaded;
  try {
    loaded = loadConfig({ projectRoot: root, cli: opts.cli });
    add({ group: "Config", label: "Configuration", status: "ok", detail: loaded.sources.join(" + ") });
    if (loaded.ignoredProjectSettings.length) {
      add({
        group: "Config",
        label: "Project trust",
        status: "warn",
        detail: `project is untrusted; ignored: ${loaded.ignoredProjectSettings.join(", ")}`,
        hint: "Review .mendit/config.yaml, then run `mendit trust` to enable those settings.",
      });
    }
    add({ group: "Config", label: "Permission mode", status: "info", detail: loaded.config.mode });
  } catch (err) {
    add({ group: "Config", label: "Configuration", status: "fail", detail: (err as Error).message });
  }

  // --- Model provider
  if (loaded) {
    const config = loaded.config;
    try {
      const sel = selectProvider(config, { provider: opts.cli?.provider, model: opts.cli?.model });
      add({
        group: "Model",
        label: "Provider",
        status: "ok",
        detail: `${sel.preset?.label ?? sel.name} · model ${sel.model}${sel.apiKey ? ` · key ${maskSecret(sel.apiKey)} (${sel.keySource === "env" ? "environment" : "~/.mendit/credentials.json"})` : ""}`,
      });
      const keys = apiKeysFor(sel.name, config).length;
      const backups = config.fallback.enabled ? config.fallback.models : [];
      add({
        group: "Model",
        label: "When it fails",
        status: "info",
        detail: [keys > 1 ? `${keys - 1} more ${keys === 2 ? "key" : "keys"}` : "", ...backups].filter(Boolean).join(", then ") || "nothing to continue with (optional: mendit keys add, mendit fallback add)",
      });
      if (opts.connectivity !== false) {
        try {
          const p = createProvider(sel, config);
          const info = await withTimeout(p.modelInfo(), 15_000);
          if (sel.kind !== "anthropic") await withTimeout(p.listModels(), 15_000).catch(() => undefined);
          const tools = info.supportsTools === false ? " · NO native tool calling (text fallback, less reliable)" : "";
          add({ group: "Model", label: "Connectivity", status: info.supportsTools === false ? "warn" : "ok", detail: `reachable · context ${info.contextWindow ? `${Math.round(info.contextWindow / 1000)}k` : "?"} tokens${tools}` });
          if (sel.kind === "ollama") {
            const b = paramBillions(sel.model);
            const rec = recommendLocalModels(hw);
            if (b && hw.gpu && hw.gpu.vendor === "nvidia" && b * 650 > hw.gpu.vramMiB) {
              add({
                group: "Model",
                label: "Local model fit",
                status: "warn",
                detail: `${sel.model} (~${b}B) likely exceeds ${(hw.gpu.vramMiB / 1024).toFixed(0)} GB VRAM and will run partly on CPU (slow).`,
                hint: `Try: ${rec.fit.map((m) => `ollama pull ${m}`).join("  or  ")}`,
              });
            }
          }
        } catch (err) {
          add({ group: "Model", label: "Connectivity", status: "fail", detail: (err as Error).message });
        }
      }
    } catch (err) {
      add({ group: "Model", label: "Provider", status: "fail", detail: (err as Error).message, hint: "Run `mendit setup`." });
    }
  }

  // --- Local runtimes
  const ollama = await fetchJson("http://localhost:11434/api/tags");
  const rec = recommendLocalModels(hw);
  if (ollama) {
    const models = ((ollama as { models?: Array<{ name: string }> }).models ?? []).map((m) => m.name);
    add({ group: "Local models", label: "Ollama", status: "ok", detail: models.length ? `running · ${models.join(", ")}` : "running · no models pulled", hint: models.length ? undefined : `ollama pull ${rec.fit[0]}` });
  } else {
    add({ group: "Local models", label: "Ollama", status: "info", detail: "not running (optional; start with `ollama serve`)" });
  }
  const lms = await fetchJson("http://localhost:1234/v1/models");
  if (lms) add({ group: "Local models", label: "LM Studio", status: "ok", detail: "server running on :1234" });
  add({ group: "Local models", label: "Recommendation", status: "info", detail: `${rec.note} Suggested: ${rec.fit.join(", ")}` });

  // --- Workspace
  const gitRoot = findGitRoot(opts.cwd);
  add({ group: "Workspace", label: "Project root", status: "info", detail: `${root}${gitRoot ? " (git repository)" : " (not a git repository)"}` });
  try {
    accessSync(root, constants.W_OK);
    add({ group: "Workspace", label: "Writable", status: "ok", detail: "yes" });
  } catch {
    add({ group: "Workspace", label: "Writable", status: "fail", detail: "no write permission in the project directory" });
  }
  if (root === homedir() || /^([A-Za-z]:\\?|\/)$/.test(root)) {
    add({ group: "Workspace", label: "Scope", status: "warn", detail: "running in your home directory or a drive root gives Mendit a very wide scope", hint: "cd into a project folder first." });
  }
  const instr = loadInstructions(root, opts.cwd, 24_000);
  add({ group: "Workspace", label: "Instructions", status: "info", detail: instr.length ? instr.map((i) => i.path).join(", ") : "none (create MENDIT.md or AGENTS.md, or run /init)" });
  const project = detectProject(root, loaded?.config);
  const verify = Object.entries(project.verify).map(([k, v]) => `${k}: ${v}`);
  add({ group: "Workspace", label: "Verification", status: verify.length ? "ok" : "info", detail: verify.length ? verify.join(" · ") : "no test/lint commands detected (set verify: in config)" });
  const skills = discoverSkills(root);
  if (skills.length) add({ group: "Workspace", label: "Skills", status: "info", detail: skills.map((s) => s.name).join(", ") });

  // --- Code intelligence (language servers for the detected languages)
  if (loaded?.config.lsp.enabled !== false) {
    const wanted = new Set(project.languages.flatMap((l) => LANGUAGE_SERVER[l] ?? []));
    const lsp = new LspManager(root, loaded?.config.lsp ?? { enabled: true, diagnostics_timeout_ms: 6000, servers: {} });
    for (const s of lsp.status().filter((x) => wanted.has(x.id))) {
      add({
        group: "Code intelligence",
        label: s.label,
        status: s.state === "available" ? "ok" : "warn",
        detail: s.state === "available" ? "language server available (diagnostics after edits, lsp tool)" : "no language server — edits are checked by syntax only",
        hint: s.state === "available" ? undefined : s.detail,
      });
    }
  }

  // --- MCP
  if (loaded && Object.keys(loaded.config.mcp_servers).length) {
    const mcp = new McpManager();
    await mcp.connectAll(loaded.config.mcp_servers, { cwd: root, timeoutMs: 15_000 });
    for (const s of mcp.statuses()) {
      add({
        group: "MCP",
        label: s.name,
        status: s.status === "connected" ? "ok" : s.status === "disabled" ? "info" : "fail",
        detail: s.status === "connected" ? `${s.tools.length} tools (${s.transport})` : s.status === "disabled" ? "disabled" : (s.error ?? "failed"),
      });
    }
    await mcp.close();
  }
  return { checks, hardware: hw };
}

async function fetchJson(url: string): Promise<unknown | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}
