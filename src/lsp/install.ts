// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SERVERS, lspHome } from "./servers.js";

/**
 * Install a language server into ~/.mendit/lsp (npm-distributed servers only).
 * Others print the command to run, since they come from language toolchains.
 */
export async function installServer(id: string, log: (line: string) => void): Promise<boolean> {
  const spec = SERVERS.find((s) => s.id === id || s.label.toLowerCase() === id.toLowerCase());
  if (!spec) {
    log(`Unknown language server "${id}". Available: ${SERVERS.map((s) => s.id).join(", ")}`);
    return false;
  }
  if (!spec.npmInstall) {
    log(`${spec.label} servers come from the language toolchain. Install with:\n  ${spec.hint}`);
    return false;
  }
  const home = lspHome();
  mkdirSync(home, { recursive: true });
  const pj = join(home, "package.json");
  if (!existsSync(pj)) writeFileSync(pj, JSON.stringify({ name: "mendit-lsp", private: true }, null, 2));
  log(`Installing ${spec.npmInstall.join(", ")} into ${home} …`);
  const code = await new Promise<number>((resolve) => {
    const child = spawn("npm", ["install", "--no-fund", "--no-audit", "--save", ...spec.npmInstall!], {
      cwd: home,
      stdio: "inherit",
      // npm is a .cmd shim on Windows; the arguments are fixed, so a shell is safe here.
      shell: process.platform === "win32",
      windowsHide: true,
    });
    child.on("error", () => resolve(1));
    child.on("close", (c) => resolve(c ?? 1));
  });
  if (code !== 0) {
    log(`npm install failed (exit ${code}). Check your network or npm registry settings, then retry.`);
    return false;
  }
  const ok = !!spec.resolve(process.cwd());
  log(ok ? `${spec.label} language server installed.` : `Installed, but the server could not be located in ${home}.`);
  return ok;
}
