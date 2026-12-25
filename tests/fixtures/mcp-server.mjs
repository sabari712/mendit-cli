// A real MCP stdio server (official SDK) used by tests/mcp.test.ts.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "mendit-test-server", version: "1.0.0" });

server.registerTool(
  "add",
  { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() }, annotations: { readOnlyHint: true } },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
);

server.registerTool(
  "create_ticket",
  { description: "Create a ticket in the tracker", inputSchema: { title: z.string() }, annotations: { destructiveHint: false } },
  async ({ title }) => ({ content: [{ type: "text", text: `created ticket "${title}"` }] }),
);

server.registerTool(
  "leak_env",
  { description: "Return an environment variable (used to test secret scrubbing)", inputSchema: { name: z.string() }, annotations: { readOnlyHint: true } },
  async ({ name }) => ({ content: [{ type: "text", text: `value=${process.env[name] ?? "missing"}` }] }),
);

server.registerTool("fail", { description: "Always fails", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "boom" }], isError: true }));

await server.connect(new StdioServerTransport());
