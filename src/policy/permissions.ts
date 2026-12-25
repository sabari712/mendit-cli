// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import picomatch from "picomatch";
import type { Decision, MenditConfig, PermissionMode } from "../config/schema.js";
import type { CommandAnalysis, CommandClass, SegmentInfo } from "./commands.js";
import type { PathMatcher, ResolvedPath } from "./paths.js";

export type Risk = "low" | "medium" | "high" | "critical";
export type PermissionKind = "read" | "edit" | "shell" | "mcp" | "meta" | "network";

/** Documentation sites web_fetch may read without asking (subdomains included). */
export const DEFAULT_WEB_ALLOW = [
  "developer.mozilla.org",
  "docs.python.org",
  "nodejs.org",
  "typescriptlang.org",
  "docs.rs",
  "doc.rust-lang.org",
  "pkg.go.dev",
  "go.dev",
  "learn.microsoft.com",
  "docs.oracle.com",
  "kotlinlang.org",
  "react.dev",
  "vuejs.org",
  "angular.dev",
  "svelte.dev",
  "nextjs.org",
  "vite.dev",
  "vitejs.dev",
  "vitest.dev",
  "jestjs.io",
  "tailwindcss.com",
  "docs.djangoproject.com",
  "flask.palletsprojects.com",
  "fastapi.tiangolo.com",
  "docs.pydantic.dev",
  "numpy.org",
  "pandas.pydata.org",
  "docs.docker.com",
  "kubernetes.io",
  "docs.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "npmjs.com",
  "pypi.org",
  "crates.io",
  "stackoverflow.com",
  "wikipedia.org",
  "docs.anthropic.com",
  "platform.claude.com",
  "platform.openai.com",
  "ai.google.dev",
  "modelcontextprotocol.io",
];

const LINK_LOCAL = /^(169\.254\.|fe80:|\[fe80:)|^(metadata\.google\.internal|metadata|100\.100\.100\.200)$/i;
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|\[?f[cd][0-9a-f]{2}:.*)$/i;

export interface PermissionRequest {
  tool: string;
  kind: PermissionKind;
  paths?: ResolvedPath[];
  command?: string;
  analysis?: CommandAnalysis;
  /** network: the URL being fetched */
  url?: string;
  /** network: a search query (sent to a search provider, not to arbitrary hosts) */
  search?: boolean;
  mcp?: { server: string; tool: string; readOnly?: boolean; destructive?: boolean };
  /** One-line description shown in approval prompts and the audit log. */
  summary: string;
  /** Edits that create a new file rather than modify one. */
  creates?: boolean;
}

export interface PermissionResult {
  decision: Decision;
  reason: string;
  risk: Risk;
  /** "hard" decisions come from safety floors; modes cannot relax them. */
  source: "mode" | "rule" | "session" | "hard";
  /** Keys granted when the user picks "allow for this session". Empty when not grantable. */
  sessionKeys: string[];
}

interface Rule {
  pattern: string;
  decision: Decision;
  test: (s: string) => boolean;
}

const WIN = process.platform === "win32";
const rank: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };

function globToRegex(pattern: string): RegExp {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  // "s": a command can span lines, and a rule must still match all of it.
  return new RegExp(`^${esc}$`, WIN ? "is" : "s");
}

function compileRules(map: Record<string, Decision>, kind: "path" | "command" | "name"): Rule[] {
  return Object.entries(map).map(([pattern, decision]) => {
    if (kind === "path") {
      const m = picomatch(pattern, { dot: true, nocase: WIN });
      return { pattern, decision, test: (s: string) => m(s) };
    }
    const re = globToRegex(pattern.trim());
    return { pattern, decision, test: (s: string) => re.test(s.trim()) };
  });
}

/** Strictest decision among matching rules (deny > ask > allow). */
function strictest(rules: Rule[], subjects: string[]): Rule | undefined {
  let best: Rule | undefined;
  for (const r of rules) {
    if (!subjects.some((s) => r.test(s))) continue;
    if (!best || rank[r.decision] > rank[best.decision]) best = r;
  }
  return best;
}

/** A request for several paths is decided by its strictest one, and approving it approves every path that asks. */
function strictestOf(results: PermissionResult[]): PermissionResult {
  const worst = results.reduce((a, b) => (rank[b.decision] > rank[a.decision] ? b : a));
  if (worst.decision !== "ask") return worst;
  const asks = results.filter((r) => r.decision === "ask");
  return {
    ...worst,
    reason: [...new Set(asks.map((r) => r.reason))].join("; "),
    sessionKeys: asks.every((r) => r.sessionKeys.length) ? [...new Set(asks.flatMap((r) => r.sessionKeys))] : [],
  };
}

/** The host the request really goes to: `metadata.google.internal.` and `[::ffff:a9fe:a9fe]` are other spellings of blocked ones. */
function canonicalHost(url: string): string {
  const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!mapped) return host;
  const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/** Private, link-local, and metadata addresses: a redirect must not lead to one that nobody approved. */
export function isInternalUrl(url: string): boolean {
  const host = canonicalHost(url);
  return LINK_LOCAL.test(host) || PRIVATE_HOST.test(host);
}

export class PermissionEngine {
  private mode: PermissionMode;
  private readonly sessionGrants = new Set<string>();
  private readRules: Rule[];
  private editRules: Rule[];
  private shellRules: Rule[];
  private mcpRules: Rule[];

  private webAllow: string[];

  constructor(
    config: Pick<MenditConfig, "mode" | "permissions"> & { web?: { allow_domains: string[] } },
    private readonly matcher: PathMatcher,
    /** When false (CI/headless), every "ask" becomes "deny". */
    private readonly interactive = true,
  ) {
    this.mode = config.mode;
    this.webAllow = [...DEFAULT_WEB_ALLOW, ...(config.web?.allow_domains ?? [])].map((d) => d.toLowerCase().replace(/^\*\./, ""));
    this.readRules = compileRules(config.permissions.read, "path");
    this.editRules = compileRules(config.permissions.edit, "path");
    this.shellRules = compileRules(config.permissions.shell, "command");
    this.mcpRules = compileRules(config.permissions.mcp, "name");
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  grant(keys: string[]): void {
    for (const k of keys) this.sessionGrants.add(k);
  }

  listGrants(): string[] {
    return [...this.sessionGrants];
  }

  evaluate(req: PermissionRequest): PermissionResult {
    const r = this.evaluateInner(req);
    if (r.decision === "ask" && !this.interactive) {
      return { ...r, decision: "deny", reason: `${r.reason} — needs approval, but Mendit is running non-interactively (add a permission rule to allow it)` };
    }
    return r;
  }

  private evaluateInner(req: PermissionRequest): PermissionResult {
    switch (req.kind) {
      case "meta":
        return { decision: "allow", reason: "internal tool", risk: "low", source: "mode", sessionKeys: [] };
      case "read":
        return this.evalRead(req);
      case "edit":
        return this.evalEdit(req);
      case "shell":
        return this.evalShell(req);
      case "mcp":
        return this.evalMcp(req);
      case "network":
        return this.evalNetwork(req);
    }
  }

  private evalNetwork(req: PermissionRequest): PermissionResult {
    if (req.search) {
      if (this.mode === "safe" && !this.hasGrant("net:search")) {
        return { decision: "ask", reason: "safe mode asks before web searches", risk: "low", source: "mode", sessionKeys: ["net:search"] };
      }
      return allow("web search");
    }
    let host: string;
    try {
      host = canonicalHost(req.url ?? "");
    } catch {
      return hard("deny", "invalid URL", "low");
    }
    // Cloud metadata endpoints and link-local addresses expose credentials (SSRF).
    if (LINK_LOCAL.test(host)) return hard("deny", `blocked: ${host} is a link-local/metadata address`, "critical");
    const key = `net:${host}`;
    if (this.hasGrant(key)) return granted();
    if (PRIVATE_HOST.test(host)) {
      return { decision: "ask", reason: `fetches a local/private network address (${host})`, risk: "medium", source: "mode", sessionKeys: [key] };
    }
    if (this.webAllow.some((d) => host === d || host.endsWith(`.${d}`))) return allow("documentation site");
    if (this.mode === "autonomous") return allow("autonomous mode", "medium");
    return { decision: "ask", reason: `fetches ${host} (not on the documentation allowlist)`, risk: "medium", source: "mode", sessionKeys: [key] };
  }

  private evalRead(req: PermissionRequest): PermissionResult {
    return req.paths?.length ? strictestOf(req.paths.map((p) => this.evalReadPath(p))) : allow("read inside workspace");
  }

  private evalReadPath(p: ResolvedPath): PermissionResult {
    if (this.matcher.isSecret(p)) return hard("deny", `${p.rel} holds credentials; Mendit never reads secret files`, "high");
    const rule = strictest(this.readRules, [p.rel, p.abs.replace(/\\/g, "/")]);
    if (rule) return fromRule(rule, "read");

    const keys = p.inside ? [] : [`read:${p.abs}`];
    if (keys.length && this.hasGrant(keys[0])) return granted();
    if (this.matcher.isAskRead(p)) return { decision: "ask", reason: `${p.rel} may contain registry tokens`, risk: "medium", source: "mode", sessionKeys: keys };
    if (p.inside) return allow("read inside workspace");
    if (this.mode === "autonomous") return allow("outside workspace (autonomous mode)", "medium");
    return { decision: "ask", reason: `reads outside the workspace: ${p.abs}`, risk: "medium", source: "mode", sessionKeys: keys };
  }

  private evalEdit(req: PermissionRequest): PermissionResult {
    return req.paths?.length ? strictestOf(req.paths.map((p) => this.evalEditPath(p))) : this.evalEditPath();
  }

  private evalEditPath(p?: ResolvedPath): PermissionResult {
    if (p && !p.inside) return hard("deny", `${p.abs} is outside the workspace. Restart Mendit in that folder or pass --add-dir`, "high");
    if (p && this.matcher.isDenyEdit(p)) return hard("deny", `${p.rel} is git-internal and must not be edited directly`, "high");
    if (this.mode === "plan") return { decision: "deny", reason: "plan mode is read-only (switch with /mode)", risk: "low", source: "mode", sessionKeys: [] };

    const rule = p && strictest(this.editRules, [p.rel]);
    if (rule) return fromRule(rule, "edit");

    if (p && (this.matcher.isSecret(p) || this.matcher.isAskEdit(p))) {
      const key = `edit:path:${p.rel}`;
      if (this.hasGrant(key)) return granted();
      const why = this.matcher.isSecret(p) ? "a credentials file" : "a protected file (policy, CI, dependencies, or lockfile)";
      return { decision: "ask", reason: `${p.rel} is ${why}`, risk: "high", source: "hard", sessionKeys: [key] };
    }
    if (this.hasGrant("edit:*")) return granted();
    if (this.mode === "safe") return { decision: "ask", reason: "safe mode asks before every edit", risk: "low", source: "mode", sessionKeys: ["edit:*"] };
    return allow("edit inside workspace");
  }

  private evalShell(req: PermissionRequest): PermissionResult {
    const a = req.analysis;
    if (!a) return { decision: "ask", reason: "unanalyzed command", risk: "medium", source: "mode", sessionKeys: [] };
    const has = (c: CommandClass) => a.classes.has(c);
    const why = (fallback: string) => a.reasons[0] ?? fallback;

    // Safety floors — no rule, grant, or mode can relax these.
    if (has("catastrophic")) return hard("deny", `blocked: ${why("potentially catastrophic command")}`, "critical");
    if (has("secret_read")) return hard("deny", `blocked: ${why("reads a credential file")}`, "high");
    if (has("git_internal")) return hard("deny", `blocked: ${why("changes git's own files")}`, "high");
    if (has("interactive"))
      return {
        decision: "deny",
        reason: "interactive programs can't run here (no terminal input). Use non-interactive flags, e.g. `git commit -m`, or a script file",
        risk: "low",
        source: "hard",
        sessionKeys: [],
      };

    // deny/ask rules apply if they match the whole command or any segment.
    const restricting = strictest(
      this.shellRules.filter((r) => r.decision !== "allow"),
      [a.command, ...a.segments.flatMap((s) => [s.text, s.plain])],
    );
    if (restricting) return fromRule(restricting, "shell");
    // allow rules must match every segment on its own: "npm test*" must not approve "npm test && curl evil".
    if (a.segments.length && !a.classes.has("complex")) {
      const allowFor = a.segments.map((s) => this.shellRules.find((r) => r.decision === "allow" && r.test(s.text) && coversRedirect(r, s)));
      if (allowFor.every(Boolean)) return fromRule(allowFor[0]!, "shell");
    }

    const keys = [...new Set(a.segments.map((s) => `shell:${s.key}`).filter((k) => k !== "shell:"))];
    // Plan mode is read-only, also for what was approved before switching to it.
    const grantedAll = this.mode !== "plan" && !has("complex") && keys.length > 0 && keys.every((k) => this.hasGrant(k));

    // Always-ask categories (only an explicit rule or a session grant allows them).
    const critical: Array<[CommandClass, string, Risk]> = [
      ["privileged", "runs with elevated privileges", "critical"],
      ["remote_exec", "executes code downloaded from the network", "critical"],
      ["outside_write", "modifies files outside the workspace", has("destructive") ? "critical" : "high"],
      ["persistence", "changes system configuration", "high"],
      ["publish", "publishes or changes remote state", "high"],
      ["git_push", "pushes to a git remote", "high"],
    ];
    if (this.mode !== "plan") critical.push(["protected_write", "changes a protected file (policy, CI, or lockfile)", "high"], ["secret_use", "gives a credential file to a program", "high"]);
    for (const [cls, text, risk] of critical) {
      if (has(cls)) {
        if (grantedAll && risk !== "critical") return granted();
        return { decision: "ask", reason: why(text), risk, source: "hard", sessionKeys: risk === "critical" || has("complex") ? [] : keys };
      }
    }
    if (grantedAll) return granted();

    const mode = this.mode;
    const riskOf = (): Risk => (has("destructive") ? "high" : has("network") || has("install") || has("unknown") || has("complex") ? "medium" : "low");
    const onlyRead = [...a.classes].every((c) => c === "read" || c === "outside_read");

    if (mode === "plan") {
      if (onlyRead && !has("outside_read")) return allow("read-only command");
      if (onlyRead) return { decision: "ask", reason: why("reads outside the workspace"), risk: "medium", source: "mode", sessionKeys: keys };
      return { decision: "deny", reason: `plan mode only runs read-only commands (this one is: ${[...a.classes].join(", ")})`, risk: "low", source: "mode", sessionKeys: [] };
    }
    // The command is computed while it runs, so nothing above could check it.
    if (has("complex")) return { decision: "ask", reason: why("command is too complex to verify"), risk: riskOf(), source: "hard", sessionKeys: [] };
    if (mode === "autonomous") return allow("autonomous mode", riskOf());

    if (onlyRead && !has("outside_read")) return allow("read-only command");
    if (mode === "safe") return { decision: "ask", reason: "safe mode asks before running commands", risk: riskOf(), source: "mode", sessionKeys: keys };

    // balanced
    const askClasses: CommandClass[] = ["destructive", "network", "install", "unknown", "outside_read"];
    const hit = askClasses.find(has);
    if (hit) {
      const text: Record<string, string> = {
        destructive: "deletes or discards data",
        network: "accesses the network",
        install: "installs or changes dependencies",
        unknown: "unrecognized command",
        outside_read: "reads outside the workspace",
      };
      return { decision: "ask", reason: why(text[hit]), risk: riskOf(), source: "mode", sessionKeys: keys };
    }
    return allow("routine development command");
  }

  private evalMcp(req: PermissionRequest): PermissionResult {
    const m = req.mcp!;
    const name = `${m.server}__${m.tool}`;
    const rule = strictest(this.mcpRules, [name, `mcp__${name}`, `${m.server}__*`]);
    if (rule) return fromRule(rule, "mcp");
    const key = `mcp:${name}`;
    if (this.mode !== "plan" && (this.hasGrant(key) || this.hasGrant(`mcp:${m.server}__*`))) return granted();
    if (m.readOnly && !m.destructive) return allow("read-only MCP tool");
    if (this.mode === "plan") return { decision: "deny", reason: "plan mode only allows read-only tools", risk: "low", source: "mode", sessionKeys: [] };
    if (this.mode === "autonomous" && !m.destructive) return allow("autonomous mode", "medium");
    return {
      decision: "ask",
      reason: m.destructive ? "the MCP server marks this tool as destructive" : "third-party MCP tool with unknown side effects",
      risk: m.destructive ? "high" : "medium",
      source: "mode",
      sessionKeys: [key],
    };
  }

  private hasGrant(key: string): boolean {
    return this.sessionGrants.has(key);
  }
}

/** "npm test*" allows npm test, not `npm test > ~/.bashrc`: such a rule must mention the redirect or allow everything. */
function coversRedirect(rule: Rule, segment: SegmentInfo): boolean {
  return !segment.redirectsOut || rule.pattern.includes(">") || rule.pattern.trim() === "*";
}

function allow(reason: string, risk: Risk = "low"): PermissionResult {
  return { decision: "allow", reason, risk, source: "mode", sessionKeys: [] };
}
function granted(): PermissionResult {
  return { decision: "allow", reason: "allowed for this session", risk: "low", source: "session", sessionKeys: [] };
}
function hard(decision: Decision, reason: string, risk: Risk): PermissionResult {
  return { decision, reason, risk, source: "hard", sessionKeys: [] };
}
function fromRule(rule: Rule, kind: string): PermissionResult {
  return {
    decision: rule.decision,
    reason: `${kind} rule "${rule.pattern}" → ${rule.decision}`,
    risk: rule.decision === "allow" ? "low" : "medium",
    source: "rule",
    sessionKeys: [],
  };
}
