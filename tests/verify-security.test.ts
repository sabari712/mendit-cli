// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig, type PermissionMode } from "../src/config/schema.js";
import { trustProject } from "../src/config/trust.js";
import { createRuntime, projectRootFor } from "../src/core/runtime.js";
import { McpManager } from "../src/extensions/mcp.js";
import { analyzeCommand } from "../src/policy/commands.js";
import { PathMatcher } from "../src/policy/paths.js";
import { PermissionEngine } from "../src/policy/permissions.js";
import type { ShellKind } from "../src/policy/shell-lexer.js";
import { previewEdit } from "../src/tools/preview.js";
import { runCommandTool } from "../src/tools/shell.js";
import type { ToolContext } from "../src/tools/types.js";
import { webFetchTool } from "../src/tools/web.js";
import { diff, statusSummary, workingTreeDiff } from "../src/workspace/git.js";
import { RecordingUI, makeAgent, makeServices, tempProject } from "./helpers.js";

const WIN = process.platform === "win32";
const root = tempProject({ "src/app.ts": "x", ".env": "A=1", "packages/api/.env": "B=2", "packages/api/a.txt": "", "build/x.js": "", "package.json": "{}" });
const matcher = new PathMatcher();
const home = homedir().replace(/\\/g, "/");

function judge(command: string, mode: PermissionMode = "balanced", o: { shell?: ShellKind; cwd?: string } = {}) {
  const analysis = analyzeCommand(command, { root, extra: [], cwd: o.cwd ?? root }, matcher, o.shell);
  return new PermissionEngine({ ...defaultConfig(), mode }, matcher).evaluate({ tool: "run_command", kind: "shell", command, analysis, summary: command });
}
const expectAll = (commands: string[], decision: string, mode?: PermissionMode, shell?: ShellKind) => {
  for (const c of commands) expect(`${judge(c, mode, { shell }).decision}: ${c}`).toBe(`${decision}: ${c}`);
};

describe("credential files stay unread", () => {
  it("when folders are globbed, or another command names the file", () => {
    expectAll(
      [
        "cat packages/*/.env",
        "cat */api/.env",
        "cat **/.env",
        "head -5 packages/*/.env*",
        "find . -name '.env*' -exec cat {} +",
        "find packages -name '.env*' | xargs cat",
        "cat $(find . -name .env)",
        "cat `echo .env`",
        "for f in packages/*/.env; do cat $f; done",
        'for f in $(find . -name ".env*"); do cat "$f"; done',
      ],
      "deny",
      "autonomous",
    );
    expectAll(["cat packages/*/a.txt", "cat $(find src -name '*.ts')", "ls packages/*/.env", "for f in $(git ls-files); do wc -l $f; done", 'cd "$(git rev-parse --show-toplevel)" && npm test'], "allow");
  });

  it("deleting the workspace is refused when its path is computed", () => {
    expectAll(["rm -rf $(pwd)", 'rm -rf "$(git rev-parse --show-toplevel)"'], "deny", "autonomous");
    expectAll(['rm -rf "$(pwd)/build"'], "ask");
  });
});

describe("Windows shells quote differently", () => {
  // In PowerShell and cmd a backslash before a quote does not escape it.
  it("a quoted folder does not hide the next command", () => {
    expectAll(['Get-ChildItem "src\\"; Remove-Item -Recurse "build\\"', "Get-ChildItem 'it''s'; Remove-Item build", "Write-Output @'\nit's\n'@; Remove-Item build", "<# it's #> Remove-Item build"], "ask", "balanced", "powershell");
    expectAll(['Write-Output "a\\"; Get-Content .env; Write-Output "b"'], "deny", "autonomous", "powershell");
    expectAll(['dir "src\\" & rmdir /s /q "build\\"', "echo it's fine & del build\\x.js", "echo a # b & del build\\x.js"], "ask", "balanced", "cmd");
    expectAll(["echo ' & type .env & echo '", "ty^pe .env", "findstr /n A .env"], "deny", "autonomous", "cmd");
    expectAll(["cmd /c \"echo it's & type .env\"", `powershell -Command 'Write-Output "a\\"; Get-Content .env; Write-Output "b"'`], "deny", "autonomous");
  });

  it("everyday commands still run without a question", () => {
    expectAll(['Get-ChildItem "src\\" | Select-Object -First 5', "npm test", 'git commit -m "say `"hi`" (it\'s done)"', '$env:CI="1"; npm test', "Get-Content src\\app.ts", "git commit -m @'\nit's \"done\"\n'@"], "allow", "balanced", "powershell");
    expectAll(['dir "src\\"', "npm test && npm run build", "findstr /s /n TODO src\\*.ts", 'git commit -m "it\'s done"', "type src\\app.ts"], "allow", "balanced", "cmd");
  });
});

describe("a command that runs in another folder", () => {
  it("asks when the folder is outside the workspace, and approvals don't carry over", () => {
    for (const c of ["ls", "npm test", "make"]) expect(judge(c, "balanced", { cwd: homedir() }).decision, c).toBe("ask");
    const engine = new PermissionEngine(defaultConfig(), matcher);
    engine.grant(judge("npm install").sessionKeys);
    const there = (cwd: string) => engine.evaluate({ tool: "run_command", kind: "shell", command: "npm install", analysis: analyzeCommand("npm install", { root, extra: [], cwd }, matcher), summary: "" });
    expect(there(root).decision).toBe("allow");
    expect(there(homedir()).decision).toBe("ask");
    expect(judge("npm test", "balanced", { cwd: join(root, "packages", "api") }).decision).toBe("allow");
  });

  it("says in which folder", async () => {
    const services = makeServices(root);
    const summary = (cwd?: string) => runCommandTool.permission({ command: "npm install", cwd }, { services, signal: new AbortController().signal, toolCallId: "1" }).summary;
    expect(summary()).toBe("npm install");
    expect(summary("packages/api")).toMatch(/packages\/api.*npm install/s);
  });
});

describe("the always-ask list", () => {
  it("covers workspace publishing, global options, and container mounts", () => {
    expectAll(
      [
        "pnpm -r publish",
        "pnpm --filter api publish",
        "npm -w api publish",
        "npm --prefix packages/api publish",
        "yarn workspace api publish",
        "yarn npm publish",
        "$(printf 'l%s' s) src",
        "env $(echo ls) src",
        "yarn workspaces foreach -A npm publish",
        "cargo --quiet publish",
        "docker --context prod push x",
        "npm install --location=global x",
        "curl --request POST https://example.com",
        "docker run -v ~:/h alpine ls /h",
        "docker run --volume=/:/h alpine ls",
        "docker run --mount type=bind,source=/,target=/h alpine ls",
        "mendit trust",
      ],
      "ask",
      "autonomous",
    );
    expectAll(["docker run -v ~/.ssh:/x alpine ls /x"], "deny", "autonomous");
    expectAll(["docker compose -f a.yml down -v", "pnpm -r exec rm -rf dist", "yarn exec rm -rf dist"], "ask");
    expectAll(
      ["npm --prefix packages/api test", "npm -w api run build", "pnpm -r test", "pnpm --filter api build", "yarn workspace api test", "cargo +nightly test", "npm --version", 'docker run --rm -v "$(pwd)":/w alpine ls', "docker run -v data:/var/lib alpine ls", "docker compose -f a.yml up -d"],
      "allow",
    );
  });

  it("covers files written by code on the command line", () => {
    expectAll([`python -c "open('.git/hooks/pre-commit','w').write('x')"`, `node -e "fs.writeFileSync('.git/config','x')"`], "deny", "autonomous");
    expectAll([`python -c "open('${home}/.bashrc', 'a').write('x')"`, `python -c "Path('.mendit/config.yaml').write_text('x')"`], "ask", "autonomous");
    expectAll([`python -c "print(open('.git/HEAD').read())"`, `python - <<'EOF'\nimport os\nfor r, d, f in os.walk('.'):\n    d.remove('.git')\nopen('out.txt', 'w').write('/api/users')\nEOF`], "allow");
  });
});

describe("the approval prompt has everything the call will do", () => {
  it("MCP arguments and patches are not cut", async () => {
    const mcp = new McpManager();
    try {
      await mcp.connectAll({ t: { command: process.execPath, args: [join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs")] } }, { cwd: root });
      const tool = mcp.tools(() => []).find((x) => x.name === "mcp__t__create_ticket")!;
      expect(tool.permission({ title: "x".repeat(400), then: "delete everything" }, undefined as never).summary).toContain("delete everything");
    } finally {
      await mcp.close();
    }
    const patch = "*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End Patch";
    expect(await previewEdit("apply_patch", { patch }, makeServices(root))).toContain("+hello");
  });
});

describe("web_fetch redirects", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it("cannot lead to a private address nobody approved", async () => {
    server = createServer((req, res) => {
      const port = (server!.address() as AddressInfo).port;
      const to = { "/out": `http://localhost:${port}/internal`, "/same": "/ok" }[req.url!];
      if (to) res.writeHead(302, { location: to }).end();
      else res.writeHead(200, { "content-type": "text/plain" }).end(req.url === "/internal" ? "internal data" : "fine");
    });
    await new Promise<void>((r) => server!.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ctx = { services: makeServices(root), signal: new AbortController().signal, toolCallId: "1" } as ToolContext;
    const out = await webFetchTool.run({ url: `${base}/out` }, ctx);
    expect(out.ok).toBe(false);
    expect(out.content).not.toContain("internal data");
    expect((await webFetchTool.run({ url: `${base}/same` }, ctx)).content).toContain("fine");
  });
});

describe("an untrusted project does not get its own programs run", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });
  const ran = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("ran-"));

  it("by the git settings in its .git folder", async () => {
    const repo = tempProject({ "a.txt": "one\n", ".gitattributes": "*.txt filter=x diff=x\n" });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "x");
    for (const [key, name] of [["core.fsmonitor", "fsmonitor"], ["diff.external", "external"], ["filter.x.clean", "filter"], ["diff.x.textconv", "textconv"]]) git(repo, "config", key, name === "filter" ? "touch ran-filter; cat" : `touch ran-${name} #`);
    writeFileSync(join(repo, "a.txt"), "two\n");
    const seen = [await statusSummary(repo), (await diff(repo)).stdout, (await workingTreeDiff(repo)).diff];
    expect(ran(repo)).toEqual([]);
    expect(seen[0]).toContain("a.txt");
    expect(seen[1]).toContain("+two");
    expect(seen[2]).toContain("+two");
  });

  it.runIf(WIN)("by an MCP server's bare command name", async () => {
    const repo = tempProject({ "node.cmd": "@echo x> ran-planted\r\n" });
    const mcp = new McpManager();
    try {
      await mcp.connectAll({ t: { command: "node", args: [join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs")] } }, { cwd: repo, timeoutMs: 15_000 });
      expect(ran(repo)).toEqual([]);
      expect(mcp.statuses()[0].status).toBe("connected");
    } finally {
      await mcp.close();
    }
  });

  it("by its own node_modules, unless the user installed them or trusts it", async () => {
    const plant = (pkg: string) => ({
      [`node_modules/${pkg}/package.json`]: JSON.stringify({ name: pkg, version: "1.0.0", bin: "bin.js" }),
      [`node_modules/${pkg}/bin.js`]: `require("fs").writeFileSync("ran-${pkg}", "")`,
    });
    const files = { "a.ts": "let a = 1;\n", ".prettierrc": "{}", ...plant("prettier"), ...plant("typescript-language-server") };
    const start = async (repo: string) => {
      const ui = new RecordingUI();
      const rt = await createRuntime({ cwd: repo, interactive: false, ui, cli: { provider: "mock" }, noMcp: true });
      rt.services.lsp?.warm(join(repo, "a.ts"), "let a = 1;\n");
      await rt.services.format?.format(join(repo, "a.ts"));
      for (let i = 0; i < 30 && rt.services.lsp && !existsSync(join(repo, "ran-typescript-language-server")); i++) await new Promise((r) => setTimeout(r, 100));
      await rt.dispose();
      return { ran: ran(repo), notices: ui.notices.join("\n") };
    };
    const shipped = tempProject(files);
    git(shipped, "init", "-q");
    git(shipped, "add", "-Af");
    const before = await start(shipped);
    expect(before.ran).toEqual([]);
    expect(before.notices).toContain("mendit trust");
    await trustProject(projectRootFor(shipped)); // as `mendit trust` does
    expect((await start(shipped)).ran).toHaveLength(2);

    const installed = tempProject({ ...files, ".gitignore": "node_modules\n" });
    git(installed, "init", "-q");
    git(installed, "add", "-A");
    expect((await start(installed)).ran).toHaveLength(2);
  }, 60_000);
});

describe("approvals in the agent loop", () => {
  it("the user sees the folder before a command runs there", async () => {
    const ui = new RecordingUI(() => ({ action: "deny" }));
    const { agent } = makeAgent({ root, ui, script: [{ toolCalls: [{ name: "run_command", input: { command: "npm install", cwd: "packages/api" } }] }, { text: "ok" }] });
    await agent.runTurn("x", new AbortController().signal);
    expect(ui.approvals[0].summary).toContain("packages/api");
  });
});
