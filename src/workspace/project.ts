// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MenditConfig } from "../config/schema.js";

export interface VerifyCommands {
  test?: string;
  lint?: string;
  typecheck?: string;
  build?: string;
}

export interface ProjectInfo {
  languages: string[];
  packageManager?: string;
  frameworks: string[];
  verify: VerifyCommands;
  /** Where each verify command came from, for transparency. */
  verifySource: Record<string, string>;
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Detect how to verify changes in this repository. Explicit `verify:` config
 * wins; otherwise infer from package.json scripts, pyproject, Cargo, go.mod,
 * Makefile, etc. Verification commands are what turn "the model says it's
 * done" into evidence.
 */
export function detectProject(root: string, config?: MenditConfig): ProjectInfo {
  const info: ProjectInfo = { languages: [], frameworks: [], verify: {}, verifySource: {} };
  const has = (f: string) => existsSync(join(root, f));
  const set = (k: keyof VerifyCommands, cmd: string, source: string) => {
    if (!info.verify[k]) {
      info.verify[k] = cmd;
      info.verifySource[k] = source;
    }
  };

  // Explicit configuration first.
  for (const k of ["test", "lint", "typecheck", "build"] as const) {
    const v = config?.verify[k];
    if (v) set(k, v, "config");
  }

  // JavaScript / TypeScript
  const pkg = has("package.json") ? readJson(join(root, "package.json")) : undefined;
  if (pkg) {
    info.languages.push(has("tsconfig.json") ? "TypeScript" : "JavaScript");
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
    info.packageManager = pm;
    const run = (s: string) => (pm === "npm" ? (s === "test" ? "npm test" : `npm run ${s}`) : `${pm} ${s === "test" ? "test" : `run ${s}`}`);
    const scripts = (pkg.scripts ?? {}) as Record<string, string>;
    const deps = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) } as Record<string, string>;
    for (const fw of ["react", "next", "vue", "svelte", "@angular/core", "express", "fastify", "nestjs", "vite", "electron"]) if (deps[fw]) info.frameworks.push(fw.replace("@angular/core", "angular"));
    if (scripts.test && !/no test specified/.test(scripts.test)) set("test", run("test"), "package.json");
    for (const name of ["lint", "eslint"]) if (scripts[name]) set("lint", run(name), "package.json");
    for (const name of ["typecheck", "type-check", "check-types", "tsc", "types"]) if (scripts[name]) set("typecheck", run(name), "package.json");
    if (!info.verify.typecheck && has("tsconfig.json") && (deps.typescript || existsSync(join(root, "node_modules", ".bin", "tsc")))) set("typecheck", "npx tsc --noEmit", "tsconfig.json");
    if (scripts.build) set("build", run("build"), "package.json");
  }

  // Python
  const pyproject = readText(join(root, "pyproject.toml"));
  if (pyproject || has("setup.py") || has("requirements.txt") || has("setup.cfg")) {
    info.languages.push("Python");
    const usesUv = has("uv.lock");
    const usesPoetry = /\[tool\.poetry\]/.test(pyproject);
    const prefix = usesUv ? "uv run " : usesPoetry ? "poetry run " : "";
    const hasPytest = /pytest/.test(pyproject) || has("pytest.ini") || has("conftest.py") || /pytest/.test(readText(join(root, "requirements-dev.txt"))) || /pytest/.test(readText(join(root, "requirements.txt")));
    if (hasPytest || has("tests") || has("test")) set("test", `${prefix}python -m pytest -q`, "python project");
    if (/\[tool\.ruff/.test(pyproject) || has("ruff.toml") || has(".ruff.toml")) set("lint", `${prefix}ruff check .`, "ruff config");
    else if (has(".flake8")) set("lint", `${prefix}flake8`, ".flake8");
    if (/\[tool\.mypy\]/.test(pyproject) || has("mypy.ini")) set("typecheck", `${prefix}mypy .`, "mypy config");
    else if (/\[tool\.pyright\]/.test(pyproject) || has("pyrightconfig.json")) set("typecheck", `${prefix}pyright`, "pyright config");
    if (/django/i.test(pyproject + readText(join(root, "requirements.txt")))) info.frameworks.push("django");
    if (/fastapi/i.test(pyproject + readText(join(root, "requirements.txt")))) info.frameworks.push("fastapi");
    if (/flask/i.test(pyproject + readText(join(root, "requirements.txt")))) info.frameworks.push("flask");
  }

  if (has("Cargo.toml")) {
    info.languages.push("Rust");
    set("test", "cargo test", "Cargo.toml");
    set("lint", "cargo clippy --all-targets -- -D warnings", "Cargo.toml");
    set("build", "cargo build", "Cargo.toml");
  }
  if (has("go.mod")) {
    info.languages.push("Go");
    set("test", "go test ./...", "go.mod");
    set("lint", "go vet ./...", "go.mod");
    set("build", "go build ./...", "go.mod");
  }
  if (has("pom.xml")) {
    info.languages.push("Java");
    set("test", "mvn -q test", "pom.xml");
    set("build", "mvn -q -DskipTests package", "pom.xml");
  } else if (has("build.gradle") || has("build.gradle.kts")) {
    info.languages.push(has("build.gradle.kts") ? "Kotlin/Java" : "Java");
    const gw = has("gradlew") ? (process.platform === "win32" ? "gradlew.bat" : "./gradlew") : "gradle";
    set("test", `${gw} test`, "gradle");
    set("build", `${gw} build -x test`, "gradle");
  }
  if (existsSync(root) && readDirSafe(root).some((f) => f.endsWith(".csproj") || f.endsWith(".sln"))) {
    info.languages.push("C#");
    set("test", "dotnet test", ".NET project");
    set("build", "dotnet build", ".NET project");
  }
  if (has("CMakeLists.txt")) info.languages.push("C/C++");
  if (has("Gemfile")) {
    info.languages.push("Ruby");
    if (has("spec")) set("test", "bundle exec rspec", "Gemfile");
  }
  if (has("composer.json")) {
    info.languages.push("PHP");
    if (has("phpunit.xml") || has("phpunit.xml.dist")) set("test", "vendor/bin/phpunit", "phpunit.xml");
  }

  // Makefile targets as a fallback.
  const makefile = readText(join(root, "Makefile"));
  if (makefile) {
    for (const [k, target] of [
      ["test", "test"],
      ["lint", "lint"],
      ["build", "build"],
    ] as const) {
      if (new RegExp(`^${target}:`, "m").test(makefile)) set(k, `make ${target}`, "Makefile");
    }
  }
  return info;
}

function readDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
