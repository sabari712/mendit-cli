# Architecture Decision Records

Each record follows the template from the master spec: context, options, decision, why, rejected alternatives, and when to revisit. Evidence cited as "measured" comes from runs recorded in session trajectories during development.

---

## ADR-0001 — TypeScript on Node.js 22+

**Context.** The spec's reference layout is Python, but the existing code was TypeScript, and the product is a terminal tool that "everyone" must be able to install.

**Options.** Python (uv/pipx); TypeScript/Node; Go/Rust single binary.

**Decision.** TypeScript on Node.js ≥ 22.12, compiled with TypeScript 7 (native compiler), distributed via npm (`npm i -g mendit-cli`).

**Why.** Node is already installed on most developer machines and on every CI image; `npm i -g` works identically on Windows, macOS, and Linux. The leading terminal agents (Claude Code, Gemini CLI, OpenCode) are TypeScript, so the ecosystem (official Anthropic/OpenAI/MCP SDKs) is first-class. Python packaging for end-user CLIs on Windows is still a common source of support issues.

**Rejected.** Python — viable, but no advantage for this product and worse install ergonomics. Go/Rust — best startup time and single binaries, but a full rewrite with less mature LLM SDKs.

**Revisit when.** Startup latency or install size become top complaints (bundle with esbuild or ship a Node SEA binary first).

---

## ADR-0002 — Explicit harness loop instead of LangGraph

**Context.** The spec suggests LangGraph for workflow state, checkpoints, interrupts, and resume — "only if current evaluation confirms it remains a strong fit."

**Options.** LangGraph.js; a custom state machine; an explicit agent loop with durable event log.

**Decision.** An explicit agent loop (`src/core/agent.ts`) with an append-only JSONL session log (`src/storage/sessions.ts`) as the durable state.

**Why.**
- The core workflow of a coding agent is a single loop: model step → policy → tools → observe. Encoding it as a graph adds indirection without adding capability.
- Everything LangGraph would provide is already covered more directly: *checkpoint/resume* by replaying the JSONL log (tested, including crash mid-write); *interrupts* by `AbortController` plus user approvals inside the loop; *human-in-the-loop* by the permission engine; *retries* by the gateway.
- Append-only history is also what providers require for prompt caching and reasoning-signature validity (see ADR-0003), which is simpler to guarantee without a framework managing state.
- Fewer dependencies and no framework version churn.

**Rejected.** LangGraph — adds a runtime dependency and a second state model for no measured gain at this scope.

**Revisit when.** Multi-stage, long-running workflows with branching (e.g. multi-hour migrations with parallel workers and human sign-offs) become a product requirement.

---

## ADR-0003 — Model gateway: official SDKs, native Ollama

**Context.** The product must support Anthropic, OpenAI, Google, Qwen, OpenRouter, Ollama, and other local runtimes without provider-specific code leaking upward.

**Decision.** A small provider interface (`stream`, `listModels`, `modelInfo`) with three adapters:

| Adapter | Implementation | Covers |
|---|---|---|
| `anthropic` | Official `@anthropic-ai/sdk`, Messages API streaming | Claude models |
| `openai-compatible` | Official `openai` SDK with custom `baseURL` | OpenAI, Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Qwen/DashScope, Together, LM Studio, vLLM, any compatible endpoint |
| `ollama` | Native `/api/chat` over `fetch` | Local Ollama models |

**Why.**
- *Anthropic:* the native API is required for prompt caching, adaptive thinking, replaying thinking blocks unchanged (append-only history), eager tool-input streaming, and server-side refusal fallback. An OpenAI-compatibility shim loses these.
- *OpenAI-compatible:* one adapter covers a dozen providers. Provider quirks are handled explicitly and tested against a live SSE server: Gemini omits `index` on parallel tool calls and needs `extra_content` thought signatures echoed back; some servers reject `stream_options`; Gemini rejects some JSON-schema keywords.
- *Ollama native:* the OpenAI-compatible endpoint cannot set `num_ctx`; Ollama's default context silently truncates the system prompt and tool schemas, which is the main reason local models "forget" how to use tools. The native API also reports model capabilities (`tools`, `thinking`), which drives the text-based tool fallback for models without native tool calling.

**Rejected.** LiteLLM (Python), Vercel AI SDK (another abstraction layer over the same SDKs, with its own message model and upgrade cadence). Raw `fetch` for Anthropic/OpenAI (reimplements retries, SSE parsing, and typed errors the SDKs already provide).

**Revisit when.** A provider requires a protocol neither SDK can express (e.g. OpenAI Responses-only features for reasoning items).

---

## ADR-0004 — Persistence: append-only JSONL files

**Context.** The spec lists SQLite (local) → PostgreSQL (multi-user), Redis, and pgvector.

**Decision.** Plain files under `~/.mendit/`: one JSONL file per session (header + messages + events + usage), checkpoint blobs per turn, an audit log, and YAML config.

**Why.** Mendit is a single-user local tool. JSONL is crash-safe with synchronous appends (a torn last line is skipped on load — tested), human-inspectable, greppable, and doubles as the trajectory record the spec asks for. It removes the native `better-sqlite3` dependency, whose compile step was the most common install failure in the previous version on Windows. The spec itself says to avoid tables for data that can remain append-only events.

**Rejected.** SQLite/PostgreSQL/Redis — no query workload justifies them. Vector DB — no semantic retrieval workload yet (see ADR-0007).

**Revisit when.** A server/multi-user mode exists, or session search across thousands of sessions is needed.

---

## ADR-0005 — Terminal UI: readline + ANSI instead of Ink/React

**Context.** The previous version used Ink (React for terminals), with an 800-line component mixing UI, tool registration, and business logic.

**Decision.** A line-oriented REPL on `node:readline` with a small renderer (`src/cli/render.ts`): streamed Markdown styling, spinners, inline diffs, approval prompts. The core never touches the terminal; it talks to an `AgentUI` interface with terminal, headless, and test implementations.

**Why.** Output stays in normal scrollback (copyable, searchable), works over SSH and in CI logs, degrades cleanly without colors or Unicode, and has no React re-render cost on long streams. The same code runs a *line mode* for terminals without a TTY — notably Git Bash's mintty on Windows, where Ink-style apps don't work — and for scripted end-to-end tests.

**Rejected.** Ink — heavier, harder to test, poor behavior without a real TTY.

**Revisit when.** Full-screen features (split panes, file trees) become requirements. *They did: see ADR-0024. This interface is still what `--classic`, line mode, and small terminals use.*

---

## ADR-0006 — Security boundary: policy engine + optional Docker sandbox

**Context.** The spec wants filesystem isolation, network control, and resource limits, with Docker as the candidate.

**Decision.** Two layers:
1. **Permission engine (always on).** Every tool call is described as a permission request and evaluated against mode, user rules, session grants, and hard floors *before* it runs (details in `docs/security.md`). Shell commands are statically analyzed (`src/policy/commands.ts`).
2. **Docker sandbox (opt-in, `sandbox.mode: docker`).** Commands run in a per-session container with no network by default, memory/CPU/PID limits, all capabilities dropped, and only the project mounted.

**Why.** A mandatory container breaks the most common workflows (the user's own toolchain, GPU, credentials helpers) and requires Docker, which many users don't have running. The permission engine catches the concrete failures seen in the previous version's logs (deleting a directory outside the workspace, writing an API key to disk) without any setup. Docker adds real isolation for users who want autonomous runs on untrusted code.

**Limits (documented, not hidden).** Without the sandbox, a command that is approved can do anything the user can. Static analysis cannot see what `python script.py` will do; that is why unknown and execute-class commands ask in `safe` mode, and why `autonomous` mode should be used in a git repo or the sandbox.

**Revisit when.** Lightweight OS sandboxes (macOS Seatbelt, Linux Landlock/bubblewrap, Windows AppContainer) can be wrapped portably; add them as a `sandbox.mode: os` option.

---

## ADR-0007 — Code intelligence: ripgrep + regex outlines, no Tree-sitter/LSP/embeddings in v1

**Decision.** Search uses ripgrep when installed, with a JS fallback; symbol outlines and the repo map use per-language regex extractors (TS/JS, Python, Go, Rust, Java/Kotlin/C#, C/C++, Ruby, PHP); `find_symbol` combines definition patterns with word-boundary search.

**Why.** These cover the "locate relevant code" need with zero native dependencies and instant startup. Tree-sitter needs WASM grammars per language (~MBs each); LSP servers must be installed per language and add startup latency; embeddings need a model and an index. The spec's retrieval hierarchy puts exact file/symbol/text search first; semantic retrieval is last.

**Revisit when.** Benchmarks show retrieval misses in large repos, or rename/refactor accuracy needs real references (then add LSP as an optional adapter).

**Update.** LSP was added as an optional adapter before the first release — see ADR-0015. The regex tools remain the zero-dependency baseline.

---

## ADR-0008 — One agent plus read-only explorer subagents

**Decision.** A single main agent performs the task. It can delegate broad read-only investigations to *explorer* subagents (own context window, plan-mode permissions, bounded concurrency), and reviews run in a read-only reviewer agent. No supervisor/planner/coder/tester/integrator graph.

**Why.** The spec says to use multiple agents only where they measurably help. Subagents help in one clear case: keeping the main context small during broad searches. Splitting implementation across agents mostly adds coordination failures. Planning is handled by `plan` mode and the `update_plan` checklist; testing by deterministic verification (`/verify`, `--verify`).

**Revisit when.** Benchmarks show gains from parallel implementation in isolated git worktrees.

---

## ADR-0009 — Permission model and project trust

**Decision.** Four modes (`plan`, `safe`, `balanced` default, `autonomous`), user rules (`allow`/`ask`/`deny` globs; strictest wins; allow rules must match every segment of a compound command), per-session grants, and non-overridable floors. A cloned repository's `.mendit/config.yaml` is untrusted until the user trusts it: it may add restrictions but cannot add allow rules, hooks, MCP servers, verify commands, env passthrough, or change the model provider (which could send your API key to an attacker's base URL).

**Why.** Repository content is attacker-controlled input. Tests cover the sanitizer and a bug found in development where a prefix allow rule (`npm test*`) also matched `npm test && curl …`.

---

## ADR-0010 — Local model defaults (measured)

**Decision.** For Ollama: request `num_ctx: 16384` (configurable), and default `thinking: auto` to **off**; `thinking: on` opts in.

**Evidence.** Same task (fix two bugs, qwen3:8b on an 8 GB RTX 4060): with thinking on, 6 steps took 7 m 45 s, and reasoning was ~80% of output tokens (up to 9k reasoning characters for a one-line edit). With thinking off, the task completed and verified in 25 s.

**Models that always think.** The prompt template of some models, such as `qwen3:4b`, opens a `<think>` section every time. Asked not to think, Ollama then returns the thoughts as the answer. In one run they were shown as text, stayed in the history, and filled a 16k window within a single small task. Mendit reads the template and asks for thinking when it can't be avoided, so the thoughts arrive separately and aren't sent back. For other servers, the gateway takes `<think>` sections out of the text. On a small GPU, prefer a model that can answer without thinking, such as `qwen3:8b`.

---

## ADR-0011 — Retries owned by the gateway

**Decision.** The SDKs' own retries are turned off. `streamStep` is the only place that retries: network errors, overload, and rate limits, with the delay the provider asks for, including delays that only appear in the error text ("Please retry in 39s"). A wait of more than 65 s ends the step and says how long to wait. A request is repeated only while no answer text has been shown, and a timeout is never repeated, because it already means minutes of silence.

**Evidence.** On Gemini's free tier (5 requests/minute), SDK-level immediate retries each consumed quota and failed; the body-specified delay was ignored.

---

## ADR-0012 — Validation with zod v4

**Decision.** Config and tool inputs are zod schemas; provider tool schemas are generated from them (`z.toJSONSchema`), so validation and advertised schemas can't drift. MCP tools use their server-provided JSON schema and are validated by the server.

---

## ADR-0013 — Observability: trajectories and audit log, no OpenTelemetry in v1

**Decision.** Every session file records messages, policy decisions, tool timings, approvals, model latency, token usage, and cost; `--debug` streams events; `--events` emits JSONL for tooling; a separate audit log (`~/.mendit/audit.jsonl`, outside any workspace) records every consequential action and who approved it.

**Why.** These answer the spec's key question — was a failure caused by the model, the context, the tools, the policy, or the workflow? — and were used during development to diagnose the local-model latency (ADR-0010) and an edit-indentation bug. OpenTelemetry adds a collector/backend requirement with no consumer yet.

**Revisit when.** Team or server deployments need centralized traces.

---

## ADR-0014 — Undo via a shadow git repository

**Decision.** At the start and end of every turn Mendit snapshots the project with `git add -A && git write-tree` into a separate repository under `~/.mendit/snapshots/<hash>` (its own `GIT_DIR`, the project as work tree). `/undo` works out a plan first, applies it, and then checks the result (`src/workspace/restore.ts`). It restores only paths that Mendit changed. To tell those from the user's own edits, the store records when commands, MCP tools, and hooks run; a change at any other time is the user's. If both changed the same file, that is a conflict, and undo refuses unless forced. Files it leaves alone are listed with the reason. Without git, the per-file checkpoints of the file tools are used.

**Why.** Per-file checkpoints only cover Mendit's own edit tools; real tasks also change files through commands (code generators, `npm install` rewriting a lockfile, `sed`). The user's own repository, index, and stash are never touched, and the approach works in folders that aren't git repositories at all. `node_modules`, build output, virtualenvs, and secret files are excluded so snapshots stay fast and credentials are never copied.

**Trade-off.** Disk use for large binary files in the project; `git gc --auto` keeps it bounded. An edit the user makes *while* a command is running counts as the command's. Changes by background processes, and by commands inside a nested git repository, are not undone.

---

## ADR-0015 — Language servers as an optional adapter

**Decision.** A minimal JSON-RPC LSP client starts servers lazily (TypeScript 7's built-in `tsc --lsp`, typescript-language-server, Pyright/basedpyright/pylsp, gopls, rust-analyzer, clangd, or any configured command). After each write the file is synced and diagnostics are collected — pull diagnostics when the server supports them, otherwise the next published set — within `lsp.diagnostics_timeout_ms`. Errors are appended to the tool result. An `lsp` tool exposes definition, references, hover, symbols, and diagnostics.

**Why.** Feedback in the same step that caused an error is the cheapest repair loop: the model fixes a type error immediately instead of discovering it at the end (or never, for models that skip verification). Servers are only used when installed; nothing is downloaded implicitly (`mendit lsp install` is explicit), and an untrusted project config cannot set server commands.

---

## ADR-0016 — apply_patch for GPT-family models, edit_file for everyone

**Decision.** `apply_patch` accepts the `*** Begin Patch` format and unified diffs, locates hunks by context using the same strict matcher as `edit_file`, validates the whole patch before writing, and applies it all-or-nothing. It is offered automatically to GPT/o-series/Codex models (trained on that format) and can be enabled for others with `tools.apply_patch: on`.

**Why.** GPT-family models are trained on this patch format, so it should produce fewer malformed edits for them (expected, not measured here); offering it to every model would add tool-choice confusion and schema tokens for small local models.

---

## ADR-0017 — Web access through the permission engine

**Decision.** `web_fetch` (HTML → Markdown, 5 MB cap, untrusted-content label) and `web_search` (Tavily/Brave/Exa with a key, DuckDuckGo otherwise) are `network`-kind tools: documentation domains are allowed, other hosts ask once per host, private addresses ask, link-local/metadata addresses are always denied.

**Why.** Up-to-date docs and error searches fix a real failure mode (models guessing APIs from stale training data), but fetching arbitrary URLs is also an exfiltration and SSRF channel; host-level grants keep the prompts rare without opening everything.

---

## ADR-0018 — Images as user-message attachments

**Decision.** Images (PNG/JPEG/GIF/WebP, ≤ 3.75 MB, type detected from bytes) enter the conversation through `@path` in the prompt or `read_file` on an image, as an image part of a user message right after the tool results. Each adapter converts them (Anthropic image blocks, OpenAI `image_url` data URLs, Ollama `images`). Vision support comes from the provider when reported (Anthropic, OpenRouter, Ollama capabilities) and a conservative model-name heuristic otherwise; text-only models get a clear refusal instead of a failed request.

**Why.** Screenshots of UI bugs and error dialogs are common inputs; putting images in user messages (not tool results) works on every provider that supports vision.

---

## ADR-0019 — Layers with a test that enforces them

**Context.** The agent loop had grown to hold tool execution, completion rules, and evidence checks. Some folders imported each other in circles (tools and process runtime, models and utilities), so no part could be changed or tested on its own.

**Decision.** Source folders form layers, and imports only point downwards. The loop (`core/agent.ts`) keeps only the loop; running tools (`core/tool-executor.ts`), the reasons to send the model back (`core/completion.ts`), subagents (`core/subagent.ts`), and evidence (`src/evidence`) are separate. `tests/architecture.test.ts` holds the table of allowed imports and fails on a new cycle, an import that points upwards, or terminal output outside `src/cli`.

**Why.** A source study of eleven production agents recommends starting with a plain loop and moving to small independent policies only once several turn-level rules exist, and finds that none of them builds its runtime on an agent framework ([arXiv 2609.00006](https://arxiv.org/pdf/2609.00006)). Mendit had reached that point: six separate rules lived in one function. A rule that only exists in a document erodes, so a test enforces it.

**Rejected.** A plugin or middleware framework for the loop: more indirection than six rules need.

---

## ADR-0020 — Judge "done" by evidence tied to the code

**Context.** Models say "all tests pass" when no test ran, when the last run failed, or when the code changed after the run. Reproducing these cases showed Mendit missed several of them.

**Decision.** Every test, type check, lint, and build run is recorded with its outcome and an identifier of the exact project state it ran on (a git tree id from the shadow repository). A result counts only if the code hasn't changed since. Exit codes hidden by a pipe or `||` are inconclusive, not a pass. When the model says it is finished, small policies compare that claim with the record and may send it back, at most twice per turn. `agent.evidence: report` turns the sending back off and only informs the user.

**Why.** Separating "what the model says" from "what happened" needs no second model: a study found no LLM judge that reliably spots false success ([arXiv 2606.09863](https://arxiv.org/pdf/2606.09863)). Tying results to the code state follows [Proof-or-Stop](https://arxiv.org/pdf/2607.14890). The two modes exist so the effect of the gate can be measured; see [research.md](research.md).

**Trade-off.** A gate costs extra model calls, and it can only check what the project's own checks cover. A passing test suite doesn't prove the change is right.

**Revisit when.** Measurements show that showing the evidence works as well as blocking on it. A first pilot of 36 runs found no clear benefit from the gate and about a third more time per task, but it is too small to decide ([research.md](research.md)).

---

## ADR-0021 — Trim old tool output before summarizing

**Context.** When the context filled up, Mendit always asked the model to summarize the conversation. On a local model that is a slow extra call, and details are lost.

**Decision.** First replace old, long tool outputs with a one-line stub, keeping the last two steps complete. Summarize only if that doesn't free enough space. Files whose contents were removed must be read again before they are edited. The session file keeps everything.

**Why.** In a controlled comparison across 176 settings, trimming first had the lowest average cost at every window size with similar success rates, and letting the model fetch trimmed output back didn't help ([arXiv 2609.20804](https://arxiv.org/pdf/2609.20804)). That study used 30B and larger models; the effect on 8B models hasn't been measured here.

**Trade-off.** Recent Claude models accept their earlier thinking only together with the exact history it was written for, and refuse the request otherwise. Changing an old tool output breaks that, so Mendit leaves out the thinking of every reply after the first removed output; the text and the tool calls stay. If the history differs for another reason, such as a resumed session with other tools, the request is sent once more without thinking. This follows Anthropic's documentation and is tested against a local stand-in for the API, not the live service.

---

## ADR-0022 — Stop replies that go in circles

**Context.** In a benchmark run, one reply from an 8B local model kept going for more than four minutes, until it was stopped by hand. Only the output limit (8,192 tokens, about ten minutes on a laptop GPU) or the timeout would have ended it.

**Decision.** The gateway watches every reply, for every provider. Text whose four-word sequences were already written twice counts as old. Old text adds up and new text pays it back six times over; 3,000 characters of unpaid old text end the reply. The useful part is kept and the model is asked to take its next step, at most twice per turn.

**Why.** Small models repeat themselves, but rarely letter for letter, so comparing whole lines isn't enough. Counting short sequences needs no model and no settings. In samples, exact loops stopped after 3,100 to 4,000 characters, which is about a minute on a slow local model. None of 335 source files came close to the limit.

**Trade-off.** Loops made only of short numbered lines, and loops inside a tool call, aren't noticed; the output limit still ends them. A list of more than about 30 long, almost identical rows could be stopped by mistake.

---

## ADR-0023 — One path for changing files

**Context.** `write_file`, `edit_file`, and `apply_patch` each had their own code for checking, writing, and saving for undo. They had drifted apart, and each had its own ways to damage a file: a lost encoding, a half-applied patch, a file overwritten after only a part of it was read.

**Decision.** Every file tool works out the new content in memory and hands a list of changes to `src/tools/change.ts`. That module checks all of them before the first write, saves the originals, writes, and puts everything back if one write fails. The approval prompt builds its diff from the same planning code, so it shows what will really happen.

**Why.** A safety rule that exists in one place can't be forgotten in another. Encoding, line endings, and file permissions are kept. A file is compared by content instead of by its modification time. A file the model has seen only in part can't be replaced as a whole. A link is never deleted or moved in place of the file it points to.

**Trade-off.** Large files are read and hashed once more before a write.

---

## ADR-0024 — A full-screen interface of our own

**Context.** While Mendit works, people want to see the code it changes and the output of its commands, not only a list of steps. It had to stay inside the terminal, and keep working where a full screen doesn't.

**Options.** A UI library (Ink, OpenTUI, blessed); separate windows through tmux; an own, small screen layer.

**Decision.** An own layer in `src/cli/workspace`: a key decoder, styled cells, and a screen that sends only the rows that changed. The conversation, the code, and the terminal panel are separate parts that each render to a given size. The plain interface from ADR-0005 stays, behind the same two interfaces (`SessionIO` for input, `Output` for text).

**Why.** Three panes and one input box don't need a layout engine, and no dependency was added. Because everything passes through cells, there is one place that keeps control codes out. The panes can be tested without a terminal, and the whole program is tested in a real pseudo-terminal with a small screen emulator. tmux isn't available on Windows by default.

**Start screen and menus.** A new session begins with the title and the input box in the middle, and changes to the panes with the first request. It is another layout of the same parts, not another mode: warnings and questions appear between the title and the box, and if they need more room the start screen gives way. Menus are questions like any other (`pick` in `SessionIO`), so setup, the model menu, and the plain interface share one flow; the plain one prints a numbered list. Lists of models arrive one provider at a time, and the selection stays on its item while they do.

**Trade-off.** The widths of wide characters and emoji come from a table and can differ from what a terminal does. The editor is meant for quick changes: it has no multiple cursors or language features. Screen readers are better served by `--classic`.

---

## ADR-0025 — Keys and fallback models as one route

**Context.** Free and low-cost plans often end a task halfway: a rate limit, an empty quota, or a provider that is down. Retrying (ADR-0011) only helps with short problems.

**Decision.** A route lists every way to reach a model: the chosen model with each of its keys, then each fallback model with each of its keys. The gateway still does all retries. When it gives up, the route marks what failed as resting and moves to the next entry. What rests depends on the error: a rejected key, a provider that can't be reached, or one model with one key. Every new request starts again from the best entry that isn't resting.

**Why.** Keys and models fail in the same way, so one list handles both. Tying the rest to what the error is about avoids trying five models with a key that was just rejected. A switch is always shown, because another model may be weaker and another company receives the code.

**Rejected.** Sending requests to several keys in turn to spread the load: it empties prompt caches and hides which key is in use. Choosing fallback models automatically: where code is sent is the user's decision.

**Trade-off.** Reasoning from the first model can't be read by another one, so it is left out after a switch; the text and the tool results stay.
