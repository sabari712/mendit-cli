// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

/** Root for user-level state. Override with MENDIT_HOME (tests, portable installs). */
export function menditHome(): string {
  return resolve(process.env.MENDIT_HOME || join(homedir(), ".mendit"));
}

export const userConfigPath = () => join(menditHome(), "config.yaml");
export const credentialsPath = () => join(menditHome(), "credentials.json");
export const trustStorePath = () => join(menditHome(), "trusted-projects.json");
export const historyPath = () => join(menditHome(), "history");
export const auditLogPath = () => join(menditHome(), "audit.jsonl");
export const userSkillsDir = () => join(menditHome(), "skills");
export const userInstructionsPath = () => join(menditHome(), "MENDIT.md");

export const projectDir = (root: string) => join(root, ".mendit");
export const projectConfigPath = (root: string) => join(root, ".mendit", "config.yaml");
export const projectSkillsDir = (root: string) => join(root, ".mendit", "skills");

/** Sessions are stored per project, keyed by a readable slug + short hash of the absolute path. */
export function projectSessionsDir(root: string): string {
  const abs = resolve(root);
  const base = abs.replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "").slice(-60) || "root";
  const hash = createHash("sha1").update(process.platform === "win32" ? abs.toLowerCase() : abs).digest("hex").slice(0, 8);
  return join(menditHome(), "sessions", `${base}-${hash}`);
}

/** Pre-1.0 Mendit stored config here; we offer a one-time import. */
export const legacyConfigPath = () => join(homedir(), ".config", "mendit", "config.yaml");
