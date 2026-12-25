# Architecture

Mendit is one plain loop around a model, with everything that must be reliable kept outside the model: permissions, retries, limits, and the record of what really happened.

## Layers

Source folders form layers. Imports only point downwards, there are no cycles, and only `src/cli` writes to the terminal. `tests/architecture.test.ts` fails when a change breaks one of these rules.

```mermaid
flowchart TB
    cli["<b>cli</b><br/>terminal UI, slash commands, headless runs, setup"]
    app["<b>review</b> · <b>doctor</b><br/>code review, setup checks"]
    core["<b>core</b><br/>agent loop, conversation, tool executor, completion policies, subagents"]
    ext["<b>extensions</b><br/>MCP servers, skills, hooks"]
    tools["<b>tools</b><br/>files, search, patches, shell, web, language server"]
    mid["<b>evidence</b> · <b>verify</b> · <b>lsp</b> · <b>storage</b><br/>what happened, project checks, diagnostics, sessions"]
    base["<b>models</b> · <b>policy</b> · <b>runtime</b> · <b>workspace</b><br/>providers, permissions, processes, git and snapshots"]
    low["<b>config</b> · <b>util</b>"]
    cli --> app --> core --> ext --> tools --> mid --> base --> low
```

`core` reports to the user through the `AgentUI` interface, so the same loop runs in the full-screen interface, in the plain one, in CI, and in tests.

## A turn, step by step

```mermaid
flowchart TB
    ask([Your request]) --> snap[Snapshot the project]
    snap --> room["Make room: trim old tool output,<br/>summarize only if needed"]
    room --> model["Model step<br/>retries, cut-off and loop detection"]
    model -- tool calls --> policy{"Policy:<br/>allow, ask, or deny"}
    policy -- allowed --> run["Run the tools and<br/>record what they did"]
    policy -- denied --> room
    run --> room
    model -- "says it is done" --> gate{"Does the evidence<br/>support that?"}
    gate -- "no, and it hasn't been<br/>sent back too often" --> room
    gate -- yes --> done(["Answer, changed files,<br/>and what was verified"])
```

1. **Input.** The REPL reads a message, checks it for secrets, attaches `@file` mentions and images, and adds queued notes (mode changes, `!command` output).
2. **Snapshot.** The project is recorded in a private git repository, so everything the turn changes can be undone. The evidence ledger starts empty.
3. **Room in the context window.** When the window fills up, old tool output is replaced by one-line stubs first. Only if that isn't enough does the model summarize the conversation. Your latest request is kept word for word, and a failed summary never replaces the history.
4. **Model step.** `streamStep` sends the request and shows text as it arrives. It retries only while nothing has been shown, waits as long as the provider asks (up to 65 s), and stops a reply that goes in circles. A tool call that was cut off is never run. When the gateway gives up, the model route (`src/models/route.ts`) goes on with the next key or fallback model, and the step is repeated there.
5. **Tool calls.** First every call of the step is decided, in order: check the arguments, evaluate the policy, ask you if needed, run `pre_tool` hooks. Then they run: neighbouring read-only calls at the same time, all others one after another. If you choose "stop", nothing from that step runs. Every call gets exactly one result, because providers reject a history with gaps.
6. **Being stuck.** An identical call that failed twice isn't run a third time unless the code changed in between. After five failures in a row the model is told to step back and reassess.
7. **"Done".** The completion policies compare the answer with the ledger and may send the model back, a limited number of times.
8. **End of the turn.** Files changed by commands are added to the ledger. Statements in the answer that the evidence doesn't support become warnings, and the footer says what was verified and what wasn't.

## Evidence

`src/evidence` answers one question without asking a model: does what the agent says match what happened?

- `ledger.ts` records changed files, commands, and checks (tests, type check, lint, build). Each check stores an identifier of the exact code it ran on: a git tree id from the snapshot repository.
- `checks.ts` recognizes check commands, exit codes hidden behind a pipe or `||`, and test runs that found no tests.
- `claims.ts` recognizes statements such as "all tests pass" or "I fixed it", admissions of failure, and announcements of a next step.
- `assess.ts` combines them. The result is one of `verified`, `failing`, `stale` (the code changed after the check), `inconclusive`, `unchecked`, or `not_needed`, plus a list of mismatches.

`src/core/completion.ts` holds the reasons to send the model back, as a list of small policies with a limit each:

| Policy | Objects when |
|---|---|
| `nudge` | the answer announces a step but doesn't take it |
| `unread_nudge` | you named a file and the model answered without opening anything |
| `verify_nudge` | code changed and no check ran |
| `failed_check_nudge` | the last run of a check failed |
| `stale_check_nudge` | the code changed after the check passed |
| `masked_check_nudge` | the check's result can't be known, or it ran no tests |
| `change_nudge` | you asked for a change and nothing changed |

With `agent.evidence: report`, the evidence policies stay silent and only you see the mismatches. The reason for having both modes is in [research.md](research.md).

## The interface

```mermaid
flowchart LR
    agent["Agent loop"] -- AgentUI --> ui["TerminalUI<br/>what to say"]
    ui -- Output --> plain["ConsoleOutput<br/>plain lines"]
    ui -- Output --> chat
    subgraph workspace ["Workspace (full screen)"]
        chat["Conversation"]
        code["Code pane"]
        term["Terminal panel"]
        chat & code & term --> cells["Cells"] --> screen["Screen<br/>sends only what changed"]
    end
    ui -. "files, diffs, live output" .-> code & term
    repl["REPL and commands"] -- SessionIO --> workspace
    repl -- SessionIO --> tio["TerminalIO<br/>readline"]
```

The REPL and the renderer don't know which interface is in use. Everything the workspace draws is turned into cells first, and only colours survive that step, so text from a model, a file, or a command can't move the cursor or change the terminal. The terminal is given back on every way out, with the conversation left in its scrollback.

## Design rules

- **The harness decides, the model proposes.** Policy runs outside the model on every call, and no mode or project file can remove its floor.
- **History is append-only.** The system prompt and the tool list stay fixed during a session, and mode changes are added as messages. Prompt caches stay warm and signed reasoning stays valid. The two exceptions are trimming and summarizing, when the window is full.
- **Evidence over claims.** Whether work is finished is judged by the ledger and by checks, not by the model saying "done".
- **Tools are written for a model.** Numbered, bounded reads; edits only after a read; clear errors that say what to do next. Small local models depend on this most.
- **Everything is recorded.** Session files hold messages, policy decisions, approvals, tool times, and usage, so a failure can be traced to its cause.

## Source map

| Path | Responsibility |
|---|---|
| `src/cli/main.ts` | arguments, subcommands, interactive or headless |
| `src/cli/repl.ts` | the prompt loop and slash commands |
| `src/cli/render.ts`, `markdown.ts`, `theme.ts` | what is shown for each step, answer, and question |
| `src/cli/terminal.ts`, `console.ts` | plain input and output, and the interfaces both front ends share |
| `src/cli/workspace/*` | the full-screen interface: keys, cells, screen, start screen, conversation, code pane, terminal panel |
| `src/cli/suggest.ts`, `history.ts`, `clipboard.ts` | file suggestions, earlier requests, copying |
| `src/cli/keys.ts` | `/keys` and `/fallback` |
| `src/cli/headless.ts` | non-interactive runs, `--verify`, exit codes |
| `src/cli/setup.ts`, `model-list.ts`, `pick.ts` | the model menu, connecting a provider (also the first-run setup), lists to pick from in both interfaces |
| `src/doctor/*` | setup checks |
| `src/core/agent.ts` | the agent loop, and nothing else |
| `src/core/conversation.ts`, `compaction.ts` | the message history, its size, trimming and summarizing |
| `src/core/tool-executor.ts` | running the tool calls of one step |
| `src/core/completion.ts` | when "done" isn't done |
| `src/core/subagent.ts` | read-only helpers with their own context |
| `src/core/runtime.ts` | wiring: config, provider, tools, policy, session |
| `src/core/prompts.ts` | system prompt and notes to the model |
| `src/evidence/*` | ledger, check recognition, claims, assessment |
| `src/models/gateway.ts` | choosing a provider; the only place that retries |
| `src/models/route.ts`, `keys.ts`, `check-key.ts` | which key and model to use, and what comes next when one fails |
| `src/models/anthropic.ts`, `openai-compat.ts`, `ollama.ts`, `mock.ts` | provider adapters |
| `src/models/repetition.ts`, `thinking.ts`, `errors.ts`, `http.ts`, `text-tools.ts` | loop detection, reasoning sent as text, error kinds, patient connections, tools for models without native tool calls |
| `src/policy/*` | permission engine, shell command analysis, path and secret rules |
| `src/tools/*` | the tools and their registry; `change.ts` is the only place where file tools write files, `edit.ts` and `patch.ts` plan the changes |
| `src/runtime/*` | processes, shell detection, Docker sandbox |
| `src/workspace/*` | files, search (`grep.ts`), git, checkpoints and snapshots, undo (`restore.ts`), project detection, outlines |
| `src/lsp/*` | language servers and diagnostics |
| `src/verify/*`, `src/review/*` | project checks, code review |
| `src/extensions/*` | MCP client, skills, hooks |
| `src/storage/*` | sessions and audit log |
| `src/config/*` | schema, loading, trust, credentials |

Reasons for the main choices, with sources: [architecture-decisions.md](architecture-decisions.md).
