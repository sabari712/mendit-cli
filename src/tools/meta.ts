// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { resolvePath } from "../policy/paths.js";
import { redactKnownValues } from "../policy/secrets.js";
import { plural, truncateEnd, truncateMiddle } from "../util/text.js";
import { diff, git, statusSummary } from "../workspace/git.js";
import { defineTool, fail, ok } from "./types.js";

export const gitStatusTool = defineTool({
  name: "git_status",
  description: "Show the git branch and changed files (read-only).",
  schema: z.object({}),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: () => "",
  permission: (_i, ctx) => ({ tool: "git_status", kind: "read", paths: [resolvePath(".", ctx.services.ws)], summary: "git status" }),
  async run(_i, ctx) {
    const root = ctx.services.ws.root;
    const b = await git(["rev-parse", "--abbrev-ref", "HEAD"], root, 5000);
    if (b.code !== 0) return fail("Not a git repository.");
    return ok(`Branch: ${b.stdout.trim()}\n${await statusSummary(root)}`);
  },
});

export const gitDiffTool = defineTool({
  name: "git_diff",
  description: "Show a git diff (read-only). Default: all uncommitted changes vs HEAD. Use staged, base (e.g. 'main'), or path to narrow it.",
  schema: z.object({
    path: z.string().optional(),
    staged: z.boolean().optional(),
    base: z.string().regex(/^[\w./~^@{}-]+$/, "invalid ref").optional(),
    stat: z.boolean().optional().describe("Summary only (files and line counts)."),
  }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => [i.base, i.path, i.staged ? "--staged" : ""].filter(Boolean).join(" ") || "HEAD",
  permission: (i, ctx) => ({ tool: "git_diff", kind: "read", paths: [resolvePath(i.path ?? ".", ctx.services.ws)], summary: "git diff" }),
  async run(i, ctx) {
    const root = ctx.services.ws.root;
    const { ws, matcher, secretValues } = ctx.services;
    const base = i.staged ? undefined : (i.base ?? "HEAD");
    const paths = i.path ? [resolvePath(i.path, ws).rel] : [];
    const names = await git(["diff", "--name-only", "-z", i.staged ? "--cached" : base!, "--", ...paths], root);
    // Credential files are sometimes committed by mistake; the diff must not show them either.
    const secret = names.stdout.split("\0").filter((f) => f && matcher.isSecret(resolvePath(f, { ...ws, cwd: root })));
    const r = await diff(root, { staged: i.staged, base, paths: [...paths, ...secret.map((f) => `:(top,exclude,literal)${f}`)], stat: i.stat });
    if (r.code !== 0) return fail(`git diff failed: ${r.stderr.trim().split("\n")[0]}`);
    const untracked = i.staged ? [] : (await git(["ls-files", "-z", "--others", "--exclude-standard", "--", ...paths], root)).stdout.split("\0").filter(Boolean);
    const notes = [
      secret.length ? `[Changed, but not shown because it holds secrets: ${secret.join(", ")}]` : "",
      untracked.length ? `[New files that git doesn't track yet: ${untracked.slice(0, 20).join(", ")}${untracked.length > 20 ? `, and ${untracked.length - 20} more` : ""}]` : "",
    ].filter(Boolean);
    const body = r.stdout.trim() ? redactKnownValues(truncateMiddle(r.stdout, 40_000, 0.6), secretValues()) : "No differences.";
    const files = (r.stdout.match(/^diff --git /gm) ?? []).length;
    return ok([body, ...notes].join("\n\n"), { summary: i.stat ? "stat" : files ? plural(files, "file") : "no changes" });
  },
});

export const gitLogTool = defineTool({
  name: "git_log",
  description: "Show recent commits (read-only), optionally for one path.",
  schema: z.object({ limit: z.number().int().min(1).max(100).optional(), path: z.string().optional() }),
  kind: "read",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.limit ?? 15}${i.path ? ` ${i.path}` : ""}`,
  permission: (i, ctx) => ({ tool: "git_log", kind: "read", paths: [resolvePath(i.path ?? ".", ctx.services.ws)], summary: "git log" }),
  async run(i, ctx) {
    const args = ["log", `-${i.limit ?? 15}`, "--date=short", "--pretty=format:%h %ad %an: %s"];
    if (i.path) args.push("--", resolvePath(i.path, ctx.services.ws).rel);
    const r = await git(args, ctx.services.ws.root, 10_000);
    if (r.code !== 0) return fail(`git log failed: ${r.stderr.trim().split("\n")[0]}`);
    return ok(r.stdout.trim() || "No commits.");
  },
});

export const updatePlanTool = defineTool({
  name: "update_plan",
  description:
    "Record or update your step-by-step plan for multi-step tasks; the user sees it as a checklist. " +
    "Keep exactly one step in_progress while working and mark steps done as you finish them. Skip for trivial one-step tasks.",
  schema: z.object({
    steps: z
      .array(z.object({ text: z.string().min(1), status: z.enum(["pending", "in_progress", "done"]) }))
      .min(1)
      .max(20),
  }),
  kind: "meta",
  readOnly: true,
  idempotent: true,
  label: (i) => `${i.steps.filter((s) => s.status === "done").length}/${i.steps.length} done`,
  permission: () => ({ tool: "update_plan", kind: "meta", summary: "Update plan" }),
  async run(i, ctx) {
    ctx.services.plan.set(i.steps);
    const done = i.steps.filter((s) => s.status === "done").length;
    return ok(`Plan updated (${done}/${i.steps.length} done).`, { summary: `${done}/${i.steps.length}` });
  },
});

export const loadSkillTool = defineTool({
  name: "load_skill",
  description: "Load the full instructions of a named skill listed in the system prompt, when the task matches its description.",
  schema: z.object({ name: z.string() }),
  kind: "meta",
  readOnly: true,
  idempotent: true,
  label: (i) => i.name,
  permission: (i) => ({ tool: "load_skill", kind: "meta", summary: `Load skill ${i.name}` }),
  async run(i, ctx) {
    const skills = ctx.services.skills();
    const skill = skills.find((s) => s.name.toLowerCase() === i.name.toLowerCase());
    if (!skill) return fail(`No skill named "${i.name}". Available: ${skills.map((s) => s.name).join(", ") || "none"}.`);
    let body: string;
    try {
      body = readFileSync(skill.path, "utf8").replace(/^---[\s\S]*?\n---\s*\n/, "");
    } catch (err) {
      return fail(`Could not read skill ${skill.name}: ${(err as Error).message}`);
    }
    return ok(`Skill "${skill.name}" (files in ${dirname(skill.path)}):\n\n${truncateEnd(body.trim(), 30_000)}`, { summary: "loaded" });
  },
});

export const exploreTool = defineTool({
  name: "explore",
  description:
    "Delegate a read-only investigation to a subagent with its own context (e.g. 'find where auth tokens are validated and list the call sites'). " +
    "It can read, search, and run read-only commands, then returns a concise report. Use it for broad searches so your own context stays focused. " +
    "Several explore calls in one step run in parallel.",
  schema: z.object({ task: z.string().min(10).describe("Precise question or investigation, with what to report back.") }),
  kind: "meta",
  readOnly: true,
  idempotent: true,
  label: (i) => i.task.slice(0, 80),
  permission: () => ({ tool: "explore", kind: "meta", summary: "Run explorer subagent" }),
  async run(i, ctx) {
    if (!ctx.services.explore) return fail("Subagents are not available in this session.");
    const report = await ctx.services.explore(i.task, ctx.signal);
    return ok(report, { summary: "report ready" });
  },
});

export const askUserTool = defineTool({
  name: "ask_user",
  description:
    "Ask the user a question and wait for the answer. Use only when a decision genuinely needs them (ambiguous requirements, " +
    "choosing between valid approaches, missing information you cannot find in the project). Offer short options when possible.",
  schema: z.object({
    question: z.string().min(5),
    options: z.array(z.string().min(1)).max(6).optional().describe("Suggested answers; the user may also type their own."),
  }),
  kind: "meta",
  readOnly: true,
  idempotent: false,
  label: (i) => i.question.slice(0, 80),
  permission: () => ({ tool: "ask_user", kind: "meta", summary: "Ask the user" }),
  async run(i, ctx) {
    if (!ctx.services.askUser) {
      return ok("No user is available to answer (non-interactive run). Make a reasonable assumption, state it clearly in your final answer, and continue.", { summary: "no user" });
    }
    const answer = await ctx.services.askUser(i.question, i.options);
    if (answer === null || !answer.trim()) return ok("The user did not answer. Proceed with your best judgment and state the assumption you made.", { summary: "no answer" });
    return ok(`The user answered: ${answer.trim()}`, { summary: "answered" });
  },
});

export const metaTools = [gitStatusTool, gitDiffTool, gitLogTool, updatePlanTool, loadSkillTool, exploreTool, askUserTool];
