// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Agent } from "../src/core/agent.js";
import type { AgentUI, ApprovalDecision, ApprovalRequest, ToolCallView } from "../src/core/ui.js";
import { defaultConfig, type MenditConfig, type PermissionMode } from "../src/config/schema.js";
import { MockProvider, type MockScript } from "../src/models/mock.js";
import type { ModelSource } from "../src/models/route.js";
import type { ModelInfo, Provider } from "../src/models/types.js";
import { PathMatcher } from "../src/policy/paths.js";
import { PermissionEngine } from "../src/policy/permissions.js";
import { ProcessManager } from "../src/runtime/process.js";
import { resolveShell } from "../src/runtime/shell.js";
import { ToolRegistry, builtinTools } from "../src/tools/registry.js";
import { ChangeLedger } from "../src/evidence/ledger.js";
import { FileTracker, PlanState } from "../src/tools/state.js";
import type { ToolResult, ToolServices } from "../src/tools/types.js";
import { CheckpointStore } from "../src/workspace/checkpoints.js";

export function tempProject(files: Record<string, string> = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mendit-test-")));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}

export class RecordingUI implements AgentUI {
  text = "";
  tools: Array<{ name: string; label: string; ok?: boolean; denied?: boolean; content?: string }> = [];
  notices: string[] = [];
  approvals: ApprovalRequest[] = [];
  constructor(public decide: (req: ApprovalRequest) => ApprovalDecision = () => ({ action: "once" })) {}
  onText(d: string) {
    this.text += d;
  }
  onToolStart(c: ToolCallView) {
    this.tools.push({ name: c.name, label: c.label });
  }
  onToolEnd(c: ToolCallView, r: ToolResult, info: { denied?: boolean }) {
    const t = [...this.tools].reverse().find((x) => x.name === c.name && x.ok === undefined);
    if (t) Object.assign(t, { ok: r.ok, denied: info.denied, content: r.content });
    else this.tools.push({ name: c.name, label: c.label, ok: r.ok, denied: info.denied, content: r.content });
  }
  onNotice(_l: string, m: string) {
    this.notices.push(m);
  }
  async approve(req: ApprovalRequest) {
    this.approvals.push(req);
    return this.decide(req);
  }
}

export function makeServices(root: string, config: MenditConfig = defaultConfig()): ToolServices {
  const matcher = new PathMatcher();
  // Artifacts live outside the project, as in real use (~/.mendit/sessions/...).
  const artifacts = mkdtempSync(join(tmpdir(), "mendit-test-artifacts-"));
  return {
    ws: { root, extra: [], cwd: root },
    matcher,
    config,
    shell: resolveShell(),
    processes: new ProcessManager(),
    checkpoints: new CheckpointStore(join(artifacts, "checkpoints")),
    tracker: new FileTracker(),
    ledger: new ChangeLedger(),
    plan: new PlanState(),
    artifactsDir: artifacts,
    secretValues: () => ["sk-test-SECRETVALUE-123456"],
    skills: () => [],
    loadedInstructions: new Set(),
  };
}

export function makeAgent(opts: { root: string; script: MockScript; mode?: PermissionMode; ui?: RecordingUI; interactive?: boolean; config?: Partial<MenditConfig>; model?: ModelSource }) {
  const config = { ...defaultConfig(), ...opts.config } as MenditConfig;
  if (opts.mode) config.mode = opts.mode;
  const services = makeServices(opts.root, config);
  const provider = new MockProvider("mock", "mock-1", opts.script);
  const model: { provider: Provider; info: ModelInfo } = { provider, info: { id: "mock-1", contextWindow: 200_000 } };
  const ui = opts.ui ?? new RecordingUI();
  const permissions = new PermissionEngine(config, services.matcher, opts.interactive ?? true);
  const registry = new ToolRegistry(builtinTools({ subagents: false }));
  const agent = new Agent({
    model: opts.model ?? model,
    registry,
    services,
    permissions,
    config,
    ui,
    systemPrompt: "You are a test agent.",
  });
  return { agent, model, provider, ui, services, permissions, registry, config };
}
