// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { release, type as osType } from "node:os";
import { join, resolve } from "node:path";
import { allKnownSecretValues } from "../config/credentials.js";
import { loadConfig, type CliOverrides, type LoadedConfig } from "../config/load.js";
import type { MenditConfig } from "../config/schema.js";
import { HookRunner } from "../extensions/hooks.js";
import { McpManager } from "../extensions/mcp.js";
import { discoverSkills } from "../extensions/skills.js";
import { selectProvider, type ProviderSelection } from "../models/gateway.js";
import { allProviderKeyEnvNames } from "../models/presets.js";
import { ModelRoute } from "../models/route.js";
import type { ModelInfo, Provider } from "../models/types.js";
import { PathMatcher, type WorkspaceRoots } from "../policy/paths.js";
import { PermissionEngine } from "../policy/permissions.js";
import { sanitizeEnv } from "../policy/secrets.js";
import { ProcessManager } from "../runtime/process.js";
import { DockerSandbox } from "../runtime/sandbox.js";
import { resolveShell, type ShellInfo } from "../runtime/shell.js";
import { AuditLog } from "../storage/audit.js";
import { createSession, latestSession, loadSession, type SessionFile } from "../storage/sessions.js";
import { LspManager } from "../lsp/manager.js";
import { FormatService } from "../tools/format.js";
import { guessVision } from "../models/images.js";
import { ToolRegistry, builtinTools, wantsApplyPatch } from "../tools/registry.js";
import { ChangeLedger } from "../evidence/ledger.js";
import { FileTracker, PlanState } from "../tools/state.js";
import type { SkillInfo, ToolServices } from "../tools/types.js";
import { CheckpointStore } from "../workspace/checkpoints.js";
import { SnapshotStore } from "../workspace/snapshots.js";
import { renderTree, listFiles } from "../workspace/files.js";
import { currentBranch, findGitRoot, shipsNodeModules, statusSummary } from "../workspace/git.js";
import { loadInstructions, type InstructionFile } from "../workspace/instructions.js";
import { detectProject, type ProjectInfo } from "../workspace/project.js";
import { Agent } from "./agent.js";
import { buildSystemPrompt, explorerSystemPrompt } from "./prompts.js";
import { createExplorer } from "./subagent.js";
import type { AgentUI } from "./ui.js";

export const MENDIT_VERSION = "1.0.0";
export const MENDIT_AUTHOR = "Sabarinathan";
export const MENDIT_YEAR = "2026";

export interface RuntimeOptions {
  cwd: string;
  addDirs?: string[];
  cli?: CliOverrides;
  interactive: boolean;
  ui: AgentUI;
  resumeId?: string;
  continueLatest?: boolean;
  noMcp?: boolean;
}

export interface Runtime {
  loaded: LoadedConfig;
  config: MenditConfig;
  root: string;
  /** The model in use and what to use when it fails. */
  route: ModelRoute;
  readonly selection: ProviderSelection;
  readonly provider: Provider;
  readonly modelInfo: ModelInfo;
  agent: Agent;
  services: ToolServices;
  permissions: PermissionEngine;
  registry: ToolRegistry;
  session: SessionFile;
  resumed: boolean;
  mcp: McpManager;
  hooks: HookRunner;
  shell: ShellInfo;
  project: ProjectInfo;
  instructions: InstructionFile[];
  skills: SkillInfo[];
  sandbox?: DockerSandbox;
  switchModel(provider?: string, model?: string): Promise<void>;
  /** Apply changed keys and fallback models to this session. */
  reloadRoute(): void;
  dispose(): Promise<void>;
}

export function osDescription(): string {
  const names: Record<string, string> = { win32: "Windows", darwin: "macOS", linux: "Linux" };
  return `${names[process.platform] ?? osType()} ${release()} (${process.arch})`;
}

export function projectRootFor(cwd: string): string {
  return findGitRoot(cwd) ?? resolve(cwd);
}

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timer = new Promise<T>((r) => (t = setTimeout(() => r(fallback), ms)));
  try {
    return await Promise.race([p, timer]);
  } finally {
    clearTimeout(t);
  }
}

async function gitState(root: string): Promise<{ branch: string; status: string } | undefined> {
  const branch = await currentBranch(root);
  return branch ? { branch, status: await statusSummary(root) } : undefined;
}

/** The top of the file tree, for the system prompt. Skipped when listing the files takes too long. */
async function repoOverview(root: string): Promise<string | undefined> {
  const listing = await withTimeout(listFiles(root, { max: 8000 }), 5000, { files: [], truncated: false });
  const tree = renderTree(listing.files, { maxDepth: 2, maxEntriesPerDir: 15 });
  return (tree.length > 4000 ? `${tree.slice(0, 4000)}\n…` : tree) || undefined;
}

export async function createRuntime(opts: RuntimeOptions): Promise<Runtime> {
  const cwd = resolve(opts.cwd);
  const root = projectRootFor(cwd);
  const loaded = loadConfig({ projectRoot: root, cli: opts.cli });
  const config = loaded.config;

  const selection = selectProvider(config, { provider: opts.cli?.provider, model: opts.cli?.model });
  const route = await ModelRoute.open(config, selection);

  const shell = resolveShell(config.shell.program);
  const matcher = new PathMatcher({ noRead: config.protected_paths.no_read, askEdit: config.protected_paths.ask_edit });
  const permissions = new PermissionEngine(config, matcher, opts.interactive);
  const ws: WorkspaceRoots = { root, extra: (opts.addDirs ?? []).map((d) => resolve(cwd, d)), cwd };

  const resumeId = opts.resumeId ?? (opts.continueLatest ? latestSession(root)?.id : undefined);
  if (opts.continueLatest && !resumeId) opts.ui.onNotice("info", "No previous session in this project; starting a new one.");
  const previous = resumeId ? loadSession(root, resumeId) : undefined;
  const plan = new PlanState();
  if (previous) plan.steps = previous.plan;

  const secretCache = [...new Set([...allKnownSecretValues(allProviderKeyEnvNames()), ...sanitizeEnv(process.env).removedValues])];
  const skills = discoverSkills(root);
  const project = detectProject(root, config);
  const instructions = config.context.instructions ? loadInstructions(root, cwd, config.context.max_instruction_chars) : [];

  // MCP servers connect in parallel with prompt construction.
  const mcp = new McpManager();
  const mcpReady =
    !opts.noMcp && Object.keys(config.mcp_servers).length
      ? mcp.connectAll(config.mcp_servers, {
          cwd: root,
          onStatus: (s) => {
            if (s.status === "failed") opts.ui.onNotice("warn", `MCP server "${s.name}" failed to start: ${s.error}`);
          },
        })
      : Promise.resolve();

  plan.onChange = (steps) => opts.ui.onPlan?.(steps);

  // Placeholder session id until the session exists (needed by sandbox naming).
  const pendingId = resumeId ?? `new-${Date.now().toString(36)}`;
  const sandbox = config.sandbox.mode === "docker" ? new DockerSandbox(config.sandbox, root, pendingId) : undefined;

  const processes = new ProcessManager();
  // Never leave dev servers running after Mendit exits, even on a forced quit.
  const killOnExit = () => processes.killAllSync();
  process.once("exit", killOnExit);

  await mcpReady;
  const registry = new ToolRegistry([
    ...builtinTools({
      subagents: config.agent.max_subagents > 0,
      web: config.web.enabled,
      lsp: config.lsp.enabled,
      applyPatch: wantsApplyPatch(config.tools.apply_patch, selection.model),
      // Nobody can answer in CI or -p runs; one tool fewer helps small models.
    }).filter((t) => opts.interactive || t.name !== "ask_user"),
    ...mcp.tools(() => secretCache),
  ]);

  // A resumed session keeps the prompt it was started with.
  const systemPrompt =
    previous?.file.header.systemPrompt ||
    buildSystemPrompt({
      os: osDescription(),
      shell: sandbox ? "sh (Linux)" : shell.describe,
      root,
      cwd,
      date: new Date().toISOString().slice(0, 10),
      git: await gitState(root),
      project,
      tree: config.context.repo_overview ? await repoOverview(root) : undefined,
      instructions,
      skills,
      sandbox: sandbox?.describe,
      extraRoots: ws.extra,
      hasSubagents: config.agent.max_subagents > 0,
      mcpServers: mcp.connectedServers(),
      tools: registry.names(),
    });
  const session = previous?.file ?? createSession(root, { root, cwd, provider: selection.name, model: selection.model, systemPrompt, menditVersion: MENDIT_VERSION });

  // Language servers and formatters start by themselves, so they must not come from a repository nobody trusted.
  const ownPrograms = loaded.projectTrusted || !(await shipsNodeModules(root));
  if (!ownPrograms && (config.lsp.enabled || config.format.enabled)) {
    opts.ui.onNotice("info", "This project comes with its own node_modules, so its language server and formatter stay off until you run `mendit trust`.");
  }

  const services: ToolServices = {
    ws,
    matcher,
    config,
    shell,
    processes,
    checkpoints: new CheckpointStore(join(session.artifactsDir, "checkpoints"), config.snapshots ? new SnapshotStore(root) : undefined),
    tracker: new FileTracker(),
    ledger: new ChangeLedger(),
    plan,
    artifactsDir: session.artifactsDir,
    verifyCommand: project.verify.test ?? project.verify.typecheck ?? project.verify.build,
    secretValues: () => secretCache,
    skills: () => skills,
    loadedInstructions: new Set(instructions.map((i) => i.path)),
    sandbox,
    lsp: config.lsp.enabled && ownPrograms ? new LspManager(root, config.lsp, (m) => opts.ui.onNotice("info", m)) : undefined,
    format: config.format.enabled && ownPrograms ? new FormatService(root, config.format, shell) : undefined,
    askUser: opts.interactive && opts.ui.ask ? (q, o) => opts.ui.ask!(q, o) : undefined,
    pendingImages: [],
    vision: () => runtime.modelInfo.supportsVision ?? guessVision(runtime.selection.model),
  };

  // "What did you change?" may be about work from before the session was resumed.
  services.ledger.earlierChanges = !!previous?.entries.some((e) => e.type === "event" && e.event === "turn_finished" && Array.isArray(e.data?.changed) && e.data.changed.length > 0);

  const hooks = new HookRunner(config.hooks, shell, root, session.id);
  const audit = new AuditLog(() => secretCache);

  const agent = new Agent({
    model: route,
    registry,
    services,
    permissions,
    config,
    ui: opts.ui,
    systemPrompt,
    session,
    hooks,
    audit,
    messages: previous?.messages,
  });

  if (config.agent.max_subagents > 0) {
    const override = config.agent.subagent_model;
    let own: ModelRoute | undefined;
    services.explore = createExplorer({
      registry,
      services,
      config,
      ui: opts.ui,
      systemPrompt: explorerSystemPrompt({ os: osDescription(), shell: shell.describe, root }),
      model: async () => (override ? (own ??= await ModelRoute.open(config, { ...selection, model: override })) : route),
      onUsage: (usage) => agent.absorbUsage(usage),
    });
  }

  if (!previous && hooks.has("session_start")) {
    const h = await hooks.run("session_start", { cwd });
    for (const w of h.warnings) opts.ui.onNotice("warn", w);
    if (h.context.length) agent.addNote(`[Context from session_start hook]\n${h.context.join("\n")}`);
  }

  const runtime: Runtime = {
    loaded,
    config,
    root,
    route,
    get selection() {
      return route.selection;
    },
    get provider() {
      return route.provider;
    },
    get modelInfo() {
      return route.info;
    },
    agent,
    services,
    permissions,
    registry,
    session,
    resumed: !!previous,
    mcp,
    hooks,
    shell,
    project,
    instructions,
    skills,
    sandbox,
    async switchModel(providerName?: string, model?: string) {
      const sel = selectProvider(config, { provider: providerName ?? runtime.selection.name, model: model ?? (providerName ? undefined : runtime.selection.model) });
      await route.use(sel);
      session.meta("model_switch", { provider: sel.name, model: sel.model });
    },
    reloadRoute() {
      const fresh = loadConfig({ projectRoot: root, cli: opts.cli }).config;
      config.fallback = fresh.fallback;
      config.providers = fresh.providers;
      route.reload(config);
      for (const value of allKnownSecretValues(allProviderKeyEnvNames())) if (!secretCache.includes(value)) secretCache.push(value);
    },
    async dispose() {
      services.processes.killAll();
      process.off("exit", killOnExit);
      await mcp.close();
      await services.lsp?.dispose();
      await sandbox?.dispose();
    },
  };
  return runtime;
}
