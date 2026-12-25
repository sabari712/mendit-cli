// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { projectSkillsDir, userSkillsDir } from "../config/paths.js";
import type { SkillInfo } from "../tools/types.js";

/**
 * Skills are folders containing a SKILL.md (YAML front matter with `name`
 * and `description`, then instructions). Only names and descriptions go in
 * the system prompt; the body is loaded on demand with load_skill, so skills
 * cost almost nothing until used. Compatible with the common agent-skills
 * layout, so .claude/skills and .agents/skills folders also work.
 */
export function discoverSkills(root: string): SkillInfo[] {
  const dirs = [userSkillsDir(), projectSkillsDir(root), join(root, ".claude", "skills"), join(root, ".agents", "skills")];
  const byName = new Map<string, SkillInfo>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const folder = join(dir, entry);
      const file = join(folder, "SKILL.md");
      try {
        if (!statSync(folder).isDirectory() || !existsSync(file)) continue;
        const info = parseSkill(file, entry);
        // Project skills override user skills with the same name.
        if (info) byName.set(info.name.toLowerCase(), info);
      } catch {
        /* skip unreadable skill */
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function parseSkill(file: string, fallbackName: string): SkillInfo | undefined {
  const text = readFileSync(file, "utf8");
  let name = fallbackName;
  let description = "";
  const fm = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  if (fm) {
    try {
      const meta = parseYaml(fm[1]) as { name?: unknown; description?: unknown };
      if (typeof meta?.name === "string" && meta.name.trim()) name = meta.name.trim();
      if (typeof meta?.description === "string") description = meta.description.trim();
    } catch {
      /* fall back to body */
    }
  }
  if (!description) {
    const body = fm ? text.slice(fm[0].length) : text;
    description = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
  }
  if (!description) return undefined;
  return { name, description: description.replace(/\s+/g, " ").slice(0, 300), path: file };
}
