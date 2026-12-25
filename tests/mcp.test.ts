// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { McpManager } from "../src/extensions/mcp.js";
import { ToolRegistry, builtinTools } from "../src/tools/registry.js";
import { makeAgent, RecordingUI, tempProject } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "fixtures", "mcp-server.mjs");

describe("MCP with a real stdio server", () => {
  const mcp = new McpManager();
  afterAll(() => mcp.close());

  it("connects, lists tools with annotations, and reports failures clearly", async () => {
    await mcp.connectAll(
      {
        test: { command: process.execPath, args: [SERVER], env: { MY_SERVICE_TOKEN: "tok-live-abcdef123456" } },
        broken: { command: process.execPath, args: [join(here, "fixtures", "does-not-exist.mjs")] },
        off: { command: "whatever", enabled: false },
      },
      { cwd: here, timeoutMs: 15_000 },
    );
    const byName = Object.fromEntries(mcp.statuses().map((s) => [s.name, s]));
    expect(byName.test).toMatchObject({ status: "connected", transport: "stdio" });
    expect(byName.test.tools.sort()).toEqual(["add", "create_ticket", "fail", "leak_env"]);
    expect(byName.broken.status).toBe("failed");
    expect(byName.off.status).toBe("disabled");
  });

  it("runs MCP tools through the agent loop and the permission engine", async () => {
    const root = tempProject();
    const ui = new RecordingUI(() => ({ action: "once" }));
    const { agent, services } = makeAgent({
      root,
      ui,
      script: [
        {
          toolCalls: [
            { name: "mcp__test__add", input: { a: 2, b: 40 } },
            { name: "mcp__test__create_ticket", input: { title: "Fix login" } },
            { name: "mcp__test__leak_env", input: { name: "MY_SERVICE_TOKEN" } },
            { name: "mcp__test__fail", input: {} },
          ],
        },
        { text: "done" },
      ],
    });
    // Register MCP tools like the runtime does, and treat the server's env token as a known secret.
    const registry = (agent as unknown as { o: { registry: ToolRegistry } }).o.registry;
    for (const t of mcp.tools(() => ["tok-live-abcdef123456"])) registry.add(t);
    services.secretValues = () => ["tok-live-abcdef123456"];

    const r = await agent.runTurn("use the tools", new AbortController().signal);
    expect(r.status).toBe("completed");
    const results = agent.messages.filter((m) => m.role === "tool").map((m) => (m.role === "tool" ? [m.toolName, m.isError, m.content] : []));
    // read-only tool: allowed without asking
    expect(results[0]).toEqual(["mcp__test__add", false, "42"]);
    // tools without a read-only hint ask first (unknown side effects); read-only ones don't
    expect(ui.approvals.map((a) => a.tool)).toEqual(["mcp__test__create_ticket", "mcp__test__fail"]);
    expect(results[1]).toEqual(["mcp__test__create_ticket", false, 'created ticket "Fix login"']);
    // output is scrubbed of known secrets
    expect(results[2][2]).not.toContain("tok-live-abcdef123456");
    expect(results[2][2]).toContain("[REDACTED]");
    // server-side errors are surfaced as tool errors
    expect(results[3]).toEqual(["mcp__test__fail", true, "boom"]);
  });

  it("exposes server-provided JSON schemas to the model", () => {
    const registry = new ToolRegistry(builtinTools({ subagents: false }));
    for (const t of mcp.tools(() => [])) registry.add(t);
    const add = registry.specs().find((s) => s.name === "mcp__test__add")!;
    expect(add.description).toContain("[MCP server: test]");
    expect((add.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("a");
  });
});

describe("secrets in MCP settings", () => {
  it("fills in environment variables, and names one that is missing", async () => {
    process.env.MENDIT_TEST_VALUE = "value-from-the-shell";
    const mcp = new McpManager();
    try {
      await mcp.connectAll(
        {
          ok: { command: process.execPath, args: [SERVER], env: { MY_SERVICE_TOKEN: "x-${MENDIT_TEST_VALUE}" } },
          missing: { command: process.execPath, args: [SERVER], env: { MY_SERVICE_TOKEN: "${MENDIT_TEST_NOT_SET}" } },
        },
        { cwd: here, timeoutMs: 15_000 },
      );
      const root = tempProject();
      const { agent } = makeAgent({ root, ui: new RecordingUI(() => ({ action: "once" })), script: [{ toolCalls: [{ name: "mcp__ok__leak_env", input: { name: "MY_SERVICE_TOKEN" } }] }, { text: "ok" }] });
      const registry = (agent as unknown as { o: { registry: ToolRegistry } }).o.registry;
      for (const tool of mcp.tools(() => [])) registry.add(tool);
      await agent.runTurn("read it", new AbortController().signal);
      expect(JSON.stringify(agent.messages)).toContain("x-value-from-the-shell");
      const missing = mcp.statuses().find((s) => s.name === "missing")!;
      expect(missing.status).toBe("failed");
      expect(missing.error).toContain("MENDIT_TEST_NOT_SET");
    } finally {
      delete process.env.MENDIT_TEST_VALUE;
      await mcp.close();
    }
  });
});

describe("MCP servers that misbehave", () => {
  it("keeps clashing and over-long tool names apart", async () => {
    const mcp = new McpManager();
    const server = { command: process.execPath, args: [SERVER] };
    const long = "x".repeat(70);
    await mcp.connectAll({ "my.server": server, my_server: server, [`${long}1`]: server, [`${long}2`]: server }, { cwd: here, timeoutMs: 15_000 });
    try {
      const tools = mcp.tools(() => []);
      const names = new ToolRegistry(tools).names();
      expect(names).toHaveLength(16);
      expect(names).toContain("mcp__my_server__add");
      for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  it("stops a server that never answered", async () => {
    const mcp = new McpManager();
    const pidFile = join(tempProject(), "pid");
    const hang = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    await mcp.connectAll({ hang: { command: process.execPath, args: ["-e", hang] } }, { cwd: here, timeoutMs: 1500 });
    expect(mcp.statuses()[0]).toMatchObject({ status: "failed", error: expect.stringContaining("timed out") });
    await mcp.close();
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const leaked = alive();
    if (leaked) process.kill(pid, "SIGKILL");
    expect(leaked).toBe(false);
  }, 30_000);
});
