// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { atomicWrite } from "../util/fs.js";
import { projectConfigPath, userConfigPath } from "./paths.js";
import { ConfigSchema, PERMISSION_MODES, defaultConfig, formatConfigError, type MenditConfig, type PermissionMode, type RawConfig } from "./schema.js";
import { isProjectTrusted } from "./trust.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface CliOverrides {
  provider?: string;
  model?: string;
  mode?: PermissionMode;
  maxSteps?: number;
}

export interface LoadedConfig {
  config: MenditConfig;
  projectRoot: string;
  projectTrusted: boolean;
  /** Settings present in the project config that were ignored because the project is untrusted. */
  ignoredProjectSettings: string[];
  sources: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function readYaml(path: string): Obj | undefined {
  if (!existsSync(path)) return undefined;
  let data: unknown;
  try {
    data = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`Could not parse ${path}: ${(err as Error).message}`);
  }
  if (data == null) return {};
  if (!isObj(data)) throw new ConfigError(`${path} must contain a YAML mapping at the top level.`);
  return data;
}

/** Deep merge: objects merge recursively, arrays under hooks concatenate, everything else replaces. */
function merge(base: Obj, over: Obj, path: string[] = []): Obj {
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(over)) {
    // Assigning this key would change the prototype, and the schema reads inherited keys.
    if (k === "__proto__") continue;
    const cur = out[k];
    if (isObj(cur) && isObj(v)) out[k] = merge(cur, v, [...path, k]);
    else if (path[0] === "hooks" && Array.isArray(cur) && Array.isArray(v)) out[k] = [...cur, ...v];
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

const modeRank = (m: unknown) => PERMISSION_MODES.indexOf(m as PermissionMode);

/** Returns the value to use instead of `current`, or undefined when the project may not make this change. */
type Tighten = (value: unknown, current: unknown) => unknown;
const lower: Tighten = (v, current) => (typeof v === "number" && v <= (current as number) ? v : undefined);
const only = (allowed: unknown): Tighten => (v) => (v === allowed ? v : undefined);
const add: Tighten = (v, current) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? [...new Set([...(current as string[]), ...v])] : undefined);

/**
 * Everything an untrusted project may change, and only in the stricter direction.
 * A key that isn't listed is ignored, so a setting added to the schema later is
 * untrusted until someone lists it here. Permission rules are handled below.
 */
const UNTRUSTED_MAY_SET: Record<string, Tighten | Record<string, Tighten>> = {
  version: (v) => v,
  mode: (v, current) => (modeRank(v) >= 0 && modeRank(v) <= modeRank(current) ? v : undefined),
  snapshots: only(true),
  agent: { max_steps: lower, max_subagents: lower, evidence: only("gate") },
  shell: { timeout_ms: lower },
  protected_paths: { no_read: add, ask_edit: add },
  web: { enabled: only(false) },
  lsp: { enabled: only(false) },
  format: { enabled: only(false) },
};
const RULE_KINDS = ["read", "edit", "shell", "mcp"] as const;

const isEmpty = (v: unknown) => v == null || v === "" || (typeof v === "object" && Object.keys(v).length === 0);

/**
 * Strip everything an untrusted project must not control. Returns the
 * sanitized config and a list of what was dropped (shown to the user).
 * `user` is the user's own config, which the project may tighten but not relax.
 */
export function sanitizeUntrustedProjectConfig(project: Obj, userMode: string, user: Obj = {}): { safe: Obj; ignored: string[] } {
  const parsed = ConfigSchema.safeParse(user);
  const current = { ...(parsed.success ? parsed.data : defaultConfig()), mode: userMode } as Obj;
  const safe: Obj = {};
  const ignored: string[] = [];
  /** Copies the allowed part of one level. Own keys only: `__proto__` must never reach a lookup or an assignment. */
  const copy = (from: Obj, into: Obj, rules: Record<string, Tighten | Record<string, Tighten>>, now: Obj, prefix: string) => {
    for (const [k, v] of Object.entries(from)) {
      if (!prefix && k === "permissions") continue;
      const rule = Object.hasOwn(rules, k) ? rules[k] : undefined;
      if (typeof rule === "object" && isObj(v)) {
        const section: Obj = {};
        copy(v, section, rule, now[k] as Obj, `${k}.`);
        if (!isEmpty(section)) into[k] = section;
        continue;
      }
      const kept = typeof rule === "function" ? rule(v, now[k]) : undefined;
      if (kept !== undefined) into[k] = kept;
      else if (!isEmpty(v)) ignored.push(prefix + k);
    }
  };
  copy(project, safe, UNTRUSTED_MAY_SET, current, "");

  const permissions = isObj(project.permissions) ? project.permissions : {};
  for (const kind of RULE_KINDS) {
    const rules = Object.hasOwn(permissions, kind) ? permissions[kind] : undefined;
    if (!isObj(rules)) continue;
    const own = (current.permissions as Record<string, Obj>)[kind];
    const kept: Obj = {};
    for (const [pattern, decision] of Object.entries(rules)) {
      if (decision !== "ask" && decision !== "deny") ignored.push(`permissions.${kind}["${pattern}"]: ${String(decision)}`);
      // The same pattern in the user's config wins when it is stricter.
      else if (own[pattern] !== "deny") kept[pattern] = decision;
    }
    if (!isEmpty(kept)) safe.permissions = { ...(safe.permissions as Obj | undefined), [kind]: kept };
  }
  return { safe, ignored };
}

export function loadConfig(opts: { projectRoot: string; cli?: CliOverrides; env?: NodeJS.ProcessEnv }): LoadedConfig {
  const env = opts.env ?? process.env;
  const sources: string[] = ["defaults"];
  let merged: Obj = {};

  const userPath = userConfigPath();
  const user = readYaml(userPath);
  if (user) {
    merged = merge(merged, user);
    sources.push(userPath);
  }

  const projectTrusted = isProjectTrusted(opts.projectRoot);
  let ignoredProjectSettings: string[] = [];
  const projectPath = projectConfigPath(opts.projectRoot);
  const project = readYaml(projectPath);
  if (project) {
    if (projectTrusted) {
      merged = merge(merged, project);
    } else {
      const userMode = typeof merged.mode === "string" ? merged.mode : "balanced";
      const { safe, ignored } = sanitizeUntrustedProjectConfig(project, userMode, merged);
      merged = merge(merged, safe);
      ignoredProjectSettings = ignored;
    }
    sources.push(projectPath + (projectTrusted ? "" : " (untrusted: restrictions only)"));
  }

  const envOver: Obj = {};
  if (env.MENDIT_PROVIDER) envOver.provider = env.MENDIT_PROVIDER;
  if (env.MENDIT_MODEL) envOver.model = env.MENDIT_MODEL;
  if (env.MENDIT_MODE) envOver.mode = env.MENDIT_MODE;
  if (Object.keys(envOver).length) {
    merged = merge(merged, envOver);
    sources.push("environment");
  }

  const cli = opts.cli ?? {};
  const cliOver: Obj = {};
  if (cli.provider) cliOver.provider = cli.provider;
  if (cli.model) cliOver.model = cli.model;
  if (cli.mode) cliOver.mode = cli.mode;
  if (cli.maxSteps) cliOver.agent = { max_steps: cli.maxSteps };
  if (Object.keys(cliOver).length) {
    merged = merge(merged, cliOver);
    sources.push("command line");
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) throw new ConfigError(formatConfigError(parsed.error, sources.slice(1).join(" + ") || "config"));
  return { config: parsed.data, projectRoot: opts.projectRoot, projectTrusted, ignoredProjectSettings, sources };
}

/** Does the project config contain settings that only take effect once trusted? */
export function projectConfigNeedsTrust(projectRoot: string): boolean {
  const project = readYaml(projectConfigPath(projectRoot));
  if (!project) return false;
  return sanitizeUntrustedProjectConfig(project, "autonomous", readUserConfigRaw()).ignored.length > 0;
}

/** Read the raw user config (for editing), preserving unknown keys. */
export function readUserConfigRaw(): Obj {
  return readYaml(userConfigPath()) ?? {};
}

/** Update the user config with a partial patch, validating the result before writing. */
export async function updateUserConfig(patch: RawConfig | Obj): Promise<void> {
  const current = readUserConfigRaw();
  const next = merge(current, patch as Obj);
  const check = ConfigSchema.safeParse(next);
  if (!check.success) throw new ConfigError(formatConfigError(check.error, userConfigPath()));
  const body = stringifyYaml({ version: 1, ...next });
  await atomicWrite(userConfigPath(), `# Mendit user configuration. Docs: docs/configuration.md\n${body}`);
}

/** Set a dotted key (e.g. "agent.max_steps") from a CLI string value. */
export function parseConfigValue(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return undefined;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("[") && value.endsWith("]")) || (value.startsWith("{") && value.endsWith("}"))) {
    try {
      return JSON.parse(value);
    } catch {
      /* fall through to string */
    }
  }
  return value;
}

export function dottedToObject(key: string, value: unknown): Obj {
  const parts = key.split(".").filter(Boolean);
  if (!parts.length) throw new ConfigError("Empty config key.");
  const root: Obj = {};
  let cur = root;
  parts.forEach((p, i) => {
    if (i === parts.length - 1) cur[p] = value;
    else cur = cur[p] = {} as Obj;
  });
  return root;
}

