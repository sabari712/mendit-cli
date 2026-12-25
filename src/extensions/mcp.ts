// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { McpServerConfig } from "../config/schema.js";
import { redactSecrets } from "../policy/secrets.js";
import type { Tool, ToolResult } from "../tools/types.js";
import { truncateEnd } from "../util/text.js";

/**
 * MCP client manager. Each configured server's tools become Mendit tools
 * named mcp__<server>__<tool>. They go through the same permission engine
 * as built-in tools (default: ask), using the server's read-only/destructive
 * hints only to relax or tighten that default — never to bypass policy.
 */
export interface McpServerStatus {
  name: string;
  status: "connected" | "failed" | "disabled";
  tools: string[];
  error?: string;
  transport: "stdio" | "http";
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface Connection {
  name: string;
  client?: Client;
  /** Set when a failed connection is being shut down. */
  closing?: Promise<void>;
  tools: McpToolDef[];
  status: McpServerStatus;
  stderr: string;
}

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

/** Providers allow 64 characters. Shortening and replacing characters can make two names equal. */
function uniqueName(name: string, taken: Set<string>): string {
  let out = name.slice(0, 64);
  for (let n = 2; taken.has(out); n++) out = `${name.slice(0, 63 - String(n).length)}_${n}`;
  taken.add(out);
  return out;
}

/** Fill in ${NAME} from the environment, so tokens don't have to be written into the config file. */
function withEnv(values: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!values) return undefined;
  const fill = (key: string, value: string) =>
    value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
      const found = process.env[name];
      if (!found) throw new Error(`${key} needs the environment variable ${name}, which is not set`);
      return found;
    });
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fill(k, v)]));
}

export class McpManager {
  private conns: Connection[] = [];

  async connectAll(servers: Record<string, McpServerConfig>, opts: { cwd: string; timeoutMs?: number; onStatus?: (s: McpServerStatus) => void }): Promise<void> {
    const entries = Object.entries(servers);
    await Promise.all(
      entries.map(async ([name, cfg]) => {
        const transportKind = "url" in cfg ? "http" : "stdio";
        const conn: Connection = { name, tools: [], stderr: "", status: { name, status: "failed", tools: [], transport: transportKind } };
        this.conns.push(conn);
        if (cfg.enabled === false) {
          conn.status = { ...conn.status, status: "disabled" };
          opts.onStatus?.(conn.status);
          return;
        }
        try {
          const client = (conn.client = new Client({ name: "mendit", version: "1.0.0" }));
          let transport;
          if ("url" in cfg) {
            transport = new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: withEnv(cfg.headers) } });
          } else {
            // On Windows a command like `npx` runs through cmd.exe, which would try npx.cmd in the project folder first.
            const env = { ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}), ...withEnv(cfg.env) };
            const stdio = new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env, cwd: cfg.cwd ?? opts.cwd, stderr: "pipe" });
            stdio.stderr?.on("data", (d: Buffer) => {
              conn.stderr = (conn.stderr + d.toString()).slice(-4000);
            });
            transport = stdio;
          }
          await withTimeout(client.connect(transport), opts.timeoutMs ?? 20_000, `connecting to ${name}`);
          const listed = await withTimeout(client.listTools(), opts.timeoutMs ?? 20_000, `listing tools of ${name}`);
          conn.tools = listed.tools as McpToolDef[];
          conn.status = { name, status: "connected", tools: conn.tools.map((t) => t.name), transport: transportKind };
        } catch (err) {
          // A server that never answered is still running.
          conn.closing = conn.client?.close().catch(() => undefined);
          const tail = conn.stderr.trim().split("\n").slice(-2).join(" ");
          conn.status = { name, status: "failed", tools: [], transport: transportKind, error: `${(err as Error).message}${tail ? ` — ${tail}` : ""}` };
        }
        opts.onStatus?.(conn.status);
      }),
    );
  }

  statuses(): McpServerStatus[] {
    return this.conns.map((c) => c.status);
  }

  connectedServers(): string[] {
    return this.conns.filter((c) => c.status.status === "connected").map((c) => c.name);
  }

  /** Wrap every discovered MCP tool as a Mendit tool. */
  tools(secretValues: () => string[]): Array<Tool<Record<string, unknown>>> {
    const out: Array<Tool<Record<string, unknown>>> = [];
    const taken = new Set<string>();
    for (const conn of this.conns) {
      if (!conn.client) continue;
      for (const def of conn.tools) {
        const name = uniqueName(`mcp__${safeName(conn.name)}__${safeName(def.name)}`, taken);
        const client = conn.client;
        const ann = def.annotations ?? {};
        out.push({
          name,
          description: `[MCP server: ${conn.name}] ${def.description ?? def.name}`.slice(0, 1024),
          schema: z.record(z.string(), z.unknown()),
          jsonSchema: { type: "object", properties: {}, ...def.inputSchema },
          kind: "mcp",
          readOnly: !!ann.readOnlyHint,
          idempotent: !!ann.readOnlyHint,
          label: (i) => truncateEnd(JSON.stringify(i), 80, "…"),
          permission: (i) => ({
            tool: name,
            kind: "mcp",
            mcp: { server: conn.name, tool: def.name, readOnly: ann.readOnlyHint, destructive: ann.destructiveHint },
            // In full: the user approves exactly these arguments.
            summary: `${conn.name}: ${def.name} ${JSON.stringify(i)}`,
          }),
          async run(input, ctx): Promise<ToolResult> {
            try {
              const res = await client.callTool({ name: def.name, arguments: input }, undefined, { signal: ctx.signal, timeout: 120_000 });
              const text = renderContent(res.content as unknown[]);
              const content = redactSecrets(truncateEnd(text || "(no output)", 50_000), secretValues());
              return { ok: !res.isError, content, summary: res.isError ? "error" : "ok" };
            } catch (err) {
              return { ok: false, content: `MCP call failed: ${(err as Error).message}` };
            }
          },
        });
      }
    }
    return out;
  }

  async close(): Promise<void> {
    await Promise.all(this.conns.map((c) => c.closing ?? c.client?.close().catch(() => undefined)));
  }
}

function renderContent(content: unknown[] = []): string {
  return content
    .map((c) => {
      const item = c as { type: string; text?: string; mimeType?: string; data?: string; resource?: { uri?: string; text?: string } };
      if (item.type === "text") return item.text ?? "";
      if (item.type === "image" || item.type === "audio") return `[${item.type}: ${item.mimeType ?? "binary"}, ${Math.round(((item.data?.length ?? 0) * 3) / 4)} bytes]`;
      if (item.type === "resource") return item.resource?.text ?? `[resource ${item.resource?.uri ?? ""}]`;
      if (item.type === "resource_link") return `[resource link ${(item as { uri?: string }).uri ?? ""}]`;
      return JSON.stringify(item);
    })
    .join("\n");
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out ${what}`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
