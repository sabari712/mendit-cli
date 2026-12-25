<div align="center">

# Mendit

**An AI coding agent for your terminal.**
It reads your code, makes focused edits, runs your tests, and shows you what was really checked, under a permission policy you control.

Created by **[Sabarinathan](https://github.com/sabari712)**

[![CI](https://github.com/sabari712/mendit-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/sabari712/mendit-cli/actions/workflows/ci.yml)
![Node.js 22.12+](https://img.shields.io/badge/node-%E2%89%A522.12-3fb950)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-58a6ff)
![License: MIT](https://img.shields.io/badge/license-MIT-a371f7)

<img src="docs/images/terminal.svg" alt="Mendit in a terminal: the conversation on the left, the changed file on the right with the old and new lines marked, and the test output below it" width="100%">

</div>

Mendit works with Claude, OpenAI, Gemini, OpenRouter, and other cloud models, or fully offline with local models through Ollama or LM Studio. Type `mendit` in any project folder and describe what you want.

---

## Contents

- [Why Mendit](#why-mendit)
- [What Mendit can do](#what-mendit-can-do)
- [Download and install](#download-and-install)
- [Quick start](#quick-start)
- [The complete workflow](#the-complete-workflow)
- [How it works inside](#how-it-works-inside)
- [Using Mendit](#using-mendit)
- [API keys and fallback](#api-keys-and-fallback)
- [Safety](#safety)
- [Non-interactive and CI use](#non-interactive-and-ci-use)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Author, copyright, and license](#author-copyright-and-license)

---

## Why Mendit

| | |
|---|---|
| ✅ **Honest results** | Mendit ties every test, type check, lint, and build result to the exact version of the code it ran on. If the model says "tests pass" but they failed, never ran, or ran before the last edit, Mendit sends it back to check, and each turn ends with a plain *Verified* or *Not verified* line. `--verify` runs your real test suite and lets Mendit repair failures. |
| 🪟 **See the code while it works** | The conversation, the file being changed, and the output of its commands side by side, all inside your terminal. Open any file, read it with syntax colors, and make a quick edit yourself without leaving Mendit. |
| 🔁 **Keeps going when a key runs out** | Save several API keys per provider and a list of backup models. When one is rejected, rate limited, or unreachable, Mendit tells you and continues with the next. |
| 🛡️ **Safe by design** | Every edit, command, and web request passes a policy engine *before* it runs. Credential files are never read, catastrophic commands are blocked, and anything destructive, outside your project, or on the network asks first. |
| ↩️ **Undo a whole turn** | Every turn is snapshotted. `/undo` reverts the files it changed, including changes made by shell commands, even in folders that aren't git repositories. Your own edits are kept. Ignored files such as `node_modules`, and anything outside the project, are not covered. |
| 🧠 **Catches its own mistakes** | After every edit Mendit runs your project's formatter and asks the language server for errors, so a type error is fixed in the same step that caused it. |
| 🌐 **Up-to-date knowledge** | Web search and page fetching for current library docs and error messages, with documentation sites allowed and everything else asking first. |
| 🖼️ **Sees screenshots** | Attach `@screenshot.png` to show a UI bug or an error dialog to vision-capable models. |
| 🔌 **Any model** | Anthropic, OpenAI, Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Qwen, Together, LM Studio, Ollama, or any OpenAI-compatible endpoint. Local models get hardware-aware setup. |
| 💻 **Built for real terminals** | Windows (PowerShell, cmd, Git Bash), macOS, and Linux; works without colors, over SSH, and in CI. |

---

## What Mendit can do

| You want to | Type something like | What Mendit does |
|---|---|---|
| Fix a bug | `why does login fail when the cookie is missing? fix it` | finds the cause, edits the code, runs your tests |
| Add a feature | `add a --json flag to the export command and a test for it` | writes the code and the test, and runs both |
| Understand a project | `explain how a request gets from the router to the database` | searches and reads the code, and answers with file names and lines |
| Plan before changing | `/plan move the dates from moment to date-fns` | only reads, and proposes the steps |
| Refactor | `rename getUser to findUser everywhere` | changes every file that uses it, then checks for errors |
| Fix failing tests | `/test` | runs them and offers to repair what fails |
| Review your changes | `/review` or `/security` | lists bugs or security problems in your uncommitted changes |
| Fix something you can see | `the button overlaps the text @screenshot.png` | looks at the picture (needs a vision model) and changes the code |
| Look something up | `how do I set a timeout in the current version of this library?` | searches the web and reads the documentation |
| Run commands | `!npm test`, or let Mendit do it | shows the output live in the terminal panel, also for servers in the background |
| Edit a file yourself | `Ctrl+P`, then `e` | opens it beside the conversation, with syntax colors |
| Take changes back | `/undo` | restores the files the last request changed |
| Change the model | `F2` | switches between local and cloud models in the middle of a conversation |
| Keep working at a limit | `/keys add groq`, `/fallback add …` | continues with your next key or backup model |
| Continue tomorrow | `mendit -c` | reopens the last conversation |
| Automate | `mendit --ci --verify "fix the failing tests"` | runs without questions, with JSON output and exit codes |
| Extend it | MCP servers, skills, hooks | adds your own tools, instructions, and checks |

**Languages.** Mendit can read and edit any text file. It finds functions and classes in TypeScript, JavaScript, Python, Go, Rust, Java, Kotlin, C#, Swift, Dart, C, C++, Ruby, and PHP, and gets compiler errors after each edit for TypeScript, JavaScript, Python, Go, Rust, C, and C++ when a language server is installed.

**Limits worth knowing.** This is version 1.0, a new project without a long record of use, so read its changes before you rely on them. Results depend mostly on the model: small local models handle small, clear tasks and can lose track of large ones. A command you approve runs with your own rights unless you turn on the Docker sandbox.

---

## Download and install

### What you need

| | |
|---|---|
| System | Windows 10 or 11, macOS, or Linux |
| [Node.js](https://nodejs.org) | 22.12 or newer. The installer adds it when it's missing, with winget on Windows or Homebrew on macOS |
| A model | an API key (Anthropic, OpenAI, Gemini, OpenRouter, Groq, …), or [Ollama](https://ollama.com) for free local models |
| [Git](https://git-scm.com) | recommended: `/undo` needs it to take back changes made by commands, and `/diff` and `/review` use it |

### Step 1: install

**Windows.** Open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.ps1 | iex
```

**macOS or Linux.** Open a terminal and run:

```bash
curl -fsSL https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.sh | bash
```

### Step 2: check it

Open a **new** terminal and run:

```bash
mendit --version
```

```text
mendit 1.0.0
Copyright (c) 2026 Sabarinathan. MIT License.
```

### Step 3: start it

Go to a project folder and type `mendit`. The first start helps you connect a model.

```bash
cd your-project
```

```bash
mendit
```

### Other ways to download

| Way | How |
|---|---|
| npm, any system | `npm install -g https://github.com/sabari712/mendit-cli/releases/latest/download/mendit-cli.tgz` |
| Package file | download `mendit-cli.tgz` from the [latest release](https://github.com/sabari712/mendit-cli/releases/latest), then `npm install -g ./mendit-cli.tgz` in that folder |
| Source as ZIP | [download the ZIP](https://github.com/sabari712/mendit-cli/archive/refs/heads/main.zip), unpack it, and run the installer inside (below) |
| Git | `git clone https://github.com/sabari712/mendit-cli.git`, then run the installer inside (below) |

The installer in the source folder builds and installs that copy. On Windows:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

On macOS or Linux:

```bash
bash install.sh
```

```mermaid
flowchart LR
    A[Run the installer] --> B{"Node.js 22.12+?"}
    B -- no --> C["Install Node.js<br/>winget or Homebrew"] --> D
    B -- yes --> D{Where from?}
    D -- source folder --> E[Build this copy]
    D -- GitHub release --> F[Download release package]
    D -- no release yet --> G[Download and build the source]
    E --> H[npm install -g]
    F --> H
    G --> H
    H --> I["✓ mendit --version"]
```

### Update or remove

To update, run the install command from step 1 again. Your keys, settings, and conversations stay.

To remove Mendit:

```bash
npm uninstall -g mendit-cli
```

Your API keys, settings, and conversations are in the `.mendit` folder in your home folder. Delete that folder too if you don't want to keep them.

---

## Quick start

```bash
cd your-project
```

```bash
mendit
```

The first run opens a short setup: pick a provider, paste an API key (or pick a local model), choose a model. After that Mendit starts like this:

<img src="docs/images/start.svg" alt="Mendit's start screen: the title, the input box in the middle, and below it the mode and the model in use" width="100%">

Describe what you want:

```text
❯ add a --json flag to the export command and a test for it
❯ why does login fail when the session cookie is missing? @src/auth/session.ts
❯ this page looks broken on mobile @screenshots/checkout.png
❯ /plan migrate the date handling from moment to date-fns
```

```mermaid
flowchart LR
    S1["1 · mendit setup<br/>choose a provider"] --> S2["2 · paste an API key<br/>or pick a local model"] --> S3["3 · choose a model"] --> S4["4 · describe the task"]
```

Check your environment any time with `mendit doctor`.

### Changing the model or the API key

Press `F2` (or type `/model`, or click the model's name) at any time:

<img src="docs/images/models.svg" alt="The model menu: models on this computer with their size and whether they fit the GPU, the models of two cloud providers, and a line for adding an API key" width="100%">

- The list has every model you can use now: local ones from Ollama and LM Studio, and those of each provider you have a key for. Type to search; `Enter` switches.
- **+ Add an API key** connects another provider, replaces a key (the old one stays as a backup), downloads a local model, or takes the address of any OpenAI-compatible server. `/connect` goes there directly.
- The conversation goes on with the new model, and Mendit starts with it from then on. For a single run, use `mendit --model <name>` instead.

If you go from a local model to a cloud model in the middle of a conversation, that provider receives the conversation so far, including the code in it.

### Using a local model (free, private)

Install [Ollama](https://ollama.com), then press `F2` in Mendit (or run `mendit setup`) and choose Ollama — Mendit starts it if needed, detects your GPU and recommends models that fit (for example `qwen3:8b` on an 8 GB GPU). Pick a model with tool-calling support (qwen3, qwen2.5-coder, llama3.1+); for screenshots use a vision model such as `qwen2.5vl`. Local models are slower and less capable than frontier cloud models, so use them for smaller, well-scoped tasks.

---

## The complete workflow

From an idea to a checked change:

```mermaid
flowchart TD
    A["1 · Open a project<br/><code>cd your-project</code>, then <code>mendit</code>"] --> B{"A model connected?"}
    B -- no --> C["2 · Connect one<br/>API key or local model"] --> D
    B -- yes --> D["3 · Describe the task<br/>attach files or screenshots with @"]
    D --> E{"Big or risky?"}
    E -- yes --> F["4 · /plan<br/>read the plan, change it, agree to it"] --> G
    E -- no --> G["5 · Mendit works<br/>reads, edits, runs commands"]
    G --> H{"Needs your approval?"}
    H -- yes --> I[/"yes · yes for this session · no"/] --> G
    H -- no --> J["6 · Mendit checks<br/>tests, types, lint, build"]
    J -- something fails --> G
    J --> K["7 · Summary<br/>Verified, or Not verified and why"]
    K --> L{"8 · Happy with it?"}
    L -- "no" --> M["/undo, or say what to change"] --> D
    L -- "yes" --> N["9 · /review, then commit"]
```

1. **Open a project.** Run `mendit` in its folder. For a project you use often, `/init` writes a `MENDIT.md` with its commands and conventions, which Mendit reads every time.
2. **Connect a model.** Once only. Press `F2` later to change it.
3. **Describe the task.** Say what should be different when it's done. Attach files or pictures with `@`.
4. **Plan, if it's big.** `/plan` only reads and proposes. Nothing changes until you agree.
5. **Watch it work.** The changed file and the command output appear beside the conversation. `Esc` stops it, and a new message waits its turn. Mendit asks before anything destructive, outside your project, or on an unknown website.
6. **It checks itself.** After each edit it runs your formatter and looks for errors, then your tests. When a check fails, it tries again.
7. **Read the summary.** *Verified* means the checks passed on the final code. *Not verified* says what is missing.
8. **Look at the changes.** `/diff` shows them, `/undo` takes them back, or type what should be different.
9. **Finish.** `/review` looks for bugs in your changes, and `/security` for security problems. Then commit them yourself, or ask Mendit to. It always asks before `git push`.

---

## How it works inside

Each request runs a loop: the model chooses a tool, the **policy engine** decides whether it may run, the tool runs, and the result (with formatter and language-server feedback) goes back to the model. The loop ends when the task is done, verified, or blocked.

```mermaid
flowchart TD
    U(["You: describe a task"]) --> CTX["Build context<br/>instructions · project layout · @files · images"]
    CTX --> M[Model decides the next step]
    M -->|tool call| P{Policy engine}
    P -- allow --> T[Run the tool]
    P -- ask --> Q[/"You approve or decline"/]
    Q -- yes --> T
    Q -- no --> M
    P -- deny --> M
    T --> FB["Formatter · language-server errors · output"]
    FB --> L[("Evidence ledger<br/>files changed · checks run, and on which code")]
    FB --> M
    M -->|done| V{"Does the evidence back it up?"}
    L -.-> V
    V -- yes --> R(["Summary: Verified"])
    V -- "no (up to twice)" --> M
    V -- still no --> W(["Summary: Not verified, and why"])
```

What happens on disk during a turn:

```mermaid
sequenceDiagram
    participant You
    participant Mendit
    participant Snap as Snapshot store
    participant Project
    You->>Mendit: "fix the failing test"
    Mendit->>Snap: snapshot before the turn
    Mendit->>Project: read · edit · run tests
    Mendit->>Snap: snapshot after the turn
    Mendit-->>You: changed files · commands · verification
    You->>Mendit: /undo
    Mendit->>Snap: diff the two snapshots
    Snap->>Project: restore exactly the changed files
```

### Tools the model can use

| Area | Tools |
|---|---|
| Explore | `read_file`, `list_dir`, `glob`, `grep`, `outline`, `find_symbol`, `repo_map`, `lsp` (definition, references, hover, symbols, diagnostics) |
| Change | `edit_file`, `write_file`, `apply_patch` (multi-file), `delete_file`, `move_file` |
| Run | `run_command` (with background processes), `process` |
| Learn | `web_search`, `web_fetch` |
| Coordinate | `update_plan`, `ask_user`, `explore` (parallel read-only subagents), `load_skill`, MCP tools |

Details: [docs/tools.md](docs/tools.md).

---

## Using Mendit

### The screen

```text
┌ conversation ───────────────┬ code ────────────────────────┐
│ ❯ fix the discount          │ cart.js  prices.js           │
│ ● Edit src/cart.js  +1 -1   │   - return sum - sum * pct;  │
│ ● Run  node test.js  ✓      │ 13 + return sum - sum * …;   │
│ Fixed. The discount is …    ├ terminal ────────────────────┤
│                             │ $ node test.js               │
│                             │ 3 passed                     │
├─────────────────────────────┴──────────────────────────────┤
│ ❯ your next request                                        │
└ mode · model · context used ────────────────── useful keys ┘
```

Mendit opens with its title and the input box in the middle. This view appears with your first request:

- **Code** shows each file Mendit reads or changes, with changed lines marked `+` and removed lines `-`.
- **Terminal** shows the commands Mendit runs, and yours (`!npm test`), with their output as it arrives.
- In a window narrower than 100 columns you see one side at a time; `Ctrl+O` switches.

| Key | What it does |
|---|---|
| `Tab` | go to the code and back (with suggestions open: complete) |
| `Ctrl+P` | open a file |
| `Ctrl+O` | hide or show the code |
| `Ctrl+T` | make the terminal panel larger, hide it, or bring it back |
| `F2` | change the model: local, cloud, or a new API key |
| `Shift+Tab` | switch between plan, safe, and balanced mode |
| `Ctrl+J`, `Alt+Enter`, or `\` then `Enter` | new line |
| `↑` `↓` | earlier requests |
| `PgUp` `PgDn` or the mouse wheel | scroll |
| drag with the mouse | select and copy (`/copy` copies the last answer) |
| `Ctrl+L` | redraw the screen |

In the code: `e` edit · `Ctrl+S` save · `Esc` done · `Ctrl+Z` / `Ctrl+Y` undo and redo · `/` find text, or `:120` for a line · `n` next match · `c` / `C` next and previous change · `[` `]` other files · `x` close. If a file changed on disk while you were editing it, Mendit asks before it writes over anything.

Prefer plain lines, use a screen reader, or want everything in the scrollback? Start with `mendit --classic`, or keep it that way with `mendit config set ui.screen classic`. Mendit does this by itself in terminals that can't show the full screen, such as Git Bash's own window or one smaller than 60 × 16.

### What you can type

| You type | What happens |
|---|---|
| plain text | Mendit works on the request, streaming progress |
| `/` | lists the commands; keep typing to narrow it down |
| `@path/to/file` | attaches that file to your message (images too: `@shot.png`) |
| `!command` | runs a shell command yourself; output is shared with Mendit |
| a request while Mendit works | waits, and is sent when the current one is done |
| `Esc` or `Ctrl+C` | interrupt Mendit (`Ctrl+C` twice to force quit) |
| `Ctrl+D` | exit (sessions are saved; resume with `mendit -c`) |

### Slash commands

| Command | Purpose |
|---|---|
| `/help` | commands and tips |
| `/mode [plan\|safe\|balanced\|autonomous]` | change how much Mendit may do without asking |
| `/plan [task]` | read-only planning mode |
| `/diff`, `/undo`, `/checkpoints`, `/restore <n>` | review and revert changes |
| `/verify [test\|lint\|typecheck\|build]`, `/test` | run the project's checks; offer to fix failures |
| `/review [base]`, `/security [base]` | structured code review / security review of your changes |
| `/model [name]` | change the model from a menu, or by name (`/model groq:llama-3.3-70b-versatile`) |
| `/connect` | add a provider or an API key, or set up a local model |
| `/models` | list the models of the current provider |
| `/keys`, `/fallback` | manage API keys and backup models ([more](#api-keys-and-fallback)) |
| `/open <path[:line]>`, `/code`, `/copy` | open a file / hide or show the code / copy the last answer |
| `/status`, `/cost` | session, context usage, tokens, estimated cost |
| `/compact`, `/clear` | summarize the conversation / start fresh |
| `/sessions`, `/resume [id]` | list and resume sessions |
| `/init` | generate a `MENDIT.md` with your project's commands and conventions |
| `/permissions`, `/trust` | show rules and approvals / trust this project's config |
| `/mcp`, `/skills` | extensions |
| `/doctor`, `/config` | diagnostics and settings |
| `/verbose`, `/exit` | show full tool output / quit |

### Permission modes

| Mode | Behavior |
|---|---|
| `plan` | read-only: investigates and proposes a plan |
| `safe` | asks before every edit and every non-read-only command |
| `balanced` *(default)* | edits and routine commands (tests, builds, git status) run automatically; deletes, installs, unknown websites, and unfamiliar commands ask |
| `autonomous` | runs without asking, except pushes, publishing, sudo, and writes outside the project |

When Mendit asks, pick an answer with the arrow keys or its number: yes, yes for similar actions in this session, or no. You can also type what it should do instead; `Esc` stops. In the plain interface, answer `y`, `a`, `n`, or `s` (stop). When Mendit asks *you* a question (for example, which of two approaches you prefer), pick an answer or type your own.

### Language servers

Mendit uses a language server when one is installed: TypeScript 7's built-in server or typescript-language-server, Pyright/basedpyright/pylsp, gopls, rust-analyzer, and clangd. `mendit lsp` shows what's available; `mendit lsp install typescript` or `mendit lsp install python` installs one into `~/.mendit/lsp`.

---

## API keys and fallback

Free and low-cost plans run into limits quickly. Give Mendit more than one key, and models to continue with, and a limit no longer stops your work.

```text
❯ /keys add groq             asks for the key and hides what you type
❯ /keys add groq work        a second one, with a name
❯ /fallback add gemini:gemini-2.5-flash
❯ /fallback add ollama:qwen3:8b
```

```mermaid
flowchart LR
    R([Your request]) --> K1["Your model<br/>key 1"]
    K1 -- "limit, rejected,<br/>or no answer" --> K2["Your model<br/>key 2"]
    K2 -- fails too --> F1["Fallback 1"]
    F1 -- fails too --> F2["Fallback 2,<br/>e.g. a local model"]
    F2 -. "next request: back to<br/>the first that works" .-> K1
```

| Command | What it does |
|---|---|
| `/keys` | lists your keys (only the last characters) and which one is in use |
| `/keys add <provider> [name]` | adds a key; it is checked before it is saved |
| `/keys first <provider> <number or name>` | uses that key first |
| `/keys remove <provider> <number or name>` | deletes a key |
| `/keys test [provider]` | tries every key |
| `/fallback` | shows the order, and what is resting after a failure and for how long |
| `/fallback add <provider:model>`, `remove <n>`, `move <from> <to>` | changes the list |
| `/fallback test`, `on`, `off` | tries every model / turns fallback models on or off |

They also work outside a session, for example `mendit keys add groq` and `mendit fallback list`.

- Mendit always says when it switches and why, and the status line shows `(fallback)`.
- A short hiccup is retried with the same key first. A switch happens when that didn't help.
- The conversation so far goes to the fallback model, so only list providers you are happy to share your code with. The list is empty until you add something, and a project's config can't change it unless you trust that project.
- Keys are stored in `~/.mendit/credentials.json`, or read from variables such as `GROQ_API_KEY`, `GROQ_API_KEY_2`, `GROQ_API_KEY_3`.

---

## Safety

```mermaid
flowchart LR
    A[Tool call from the model] --> B{"Hard floors<br/>always enforced"}
    B -->|"secret file · rm -rf ~ · metadata URL"| X[Denied]
    B --> C{"Your rules<br/>allow · ask · deny"}
    C --> D{"Mode<br/>plan · safe · balanced · autonomous"}
    D -- allow --> E[Runs]
    D -- ask --> F[/Approval prompt/]
    F --> E
    E --> G[("Audit log<br/>~/.mendit/audit.jsonl")]
```

- **Never**: reading credential files (`.env`, keys, cloud credentials), deleting a drive/home/the workspace, editing `.git`, fetching cloud metadata addresses.
- **Always asks**: `git push`, publishing and deploying, `sudo`, `curl … | sh`, writes outside the project, fetching `localhost`/private addresses.
- **Secrets stay out of the model**: credential env vars are stripped from commands; known keys and secret patterns are scrubbed from output; pasted keys trigger a warning.
- **Untrusted repositories** can only make Mendit stricter until you run `mendit trust`.

Full model: [docs/security.md](docs/security.md).

---

## Non-interactive and CI use

```bash
mendit -p "update the changelog for the last three commits"
```

```bash
mendit --ci --verify "fix the failing tests"
```

```bash
cat issue.md | mendit -p --json
```

```bash
mendit review main --security
```

- `-p/--print` prints the answer to stdout (activity goes to stderr).
- `--json` prints a result object: status, changed files, commands with exit codes, whether the checks back up the result (`evidence`), verification results, usage, cost. An error also prints this object, with `status: "error"` and a message in `error`.
- `--events` streams JSONL events for tooling.
- `--verify` runs the project's checks after the task and lets Mendit repair failures (up to `agent.max_verify_retries`).
- Actions that would need approval are denied in non-interactive mode; allow them with rules in your config (e.g. `permissions.shell: {"npm install *": allow}`).

| Exit code | Meaning |
|---|---|
| 0 | success |
| 1 | task failed (step limit reached, the model refused or gave no answer, or a review found serious issues or could not finish) |
| 2 | configuration or setup error |
| 3 | stopped by permissions (actions denied and nothing changed) |
| 4 | verification failed after repair attempts |
| 5 | runtime error |
| 6 | model provider error (auth, quota, network) |
| 7 | aborted |
| 8 | blocked for security (e.g. prompt contained a secret) |

---

## Configuration

Optional — see [docs/configuration.md](docs/configuration.md). Common settings:

```bash
mendit config set mode autonomous
```

```bash
mendit config set model claude-sonnet-5-6
```

```bash
mendit config set web.search_provider tavily
```

Add project guidance in `MENDIT.md` (or `AGENTS.md`/`CLAUDE.md`) at your repository root: build and test commands, conventions, and things not to touch. `/init` writes a first draft.

Extend Mendit with [MCP servers](https://modelcontextprotocol.io), skills (`.mendit/skills/<name>/SKILL.md`), and hooks. MCP tools go through the same permission policy as the built-in ones. Hooks are your own commands and run without asking, so a project's hooks stay off until you run `mendit trust`.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "No API key" / "rejected the API key" | press `F2` and choose *Add an API key*, or run `mendit setup` |
| Ollama not reachable | start the Ollama app or `ollama serve`, then `mendit doctor` |
| Local model ignores tools or loops | use a tool-capable model (`qwen3:8b`, `qwen2.5-coder:7b`); `mendit doctor` checks hardware fit |
| Claude rejects the request because of data retention | Claude Opus 5.6 needs 30-day data retention. With zero data retention, use `mendit config set model claude-opus-5-5` |
| "can't view images" | switch to a vision model (`/model`), e.g. Claude, GPT-4o/5, Gemini, or `qwen2.5vl` on Ollama |
| No language-server errors after edits | `mendit lsp` shows what's missing; `mendit lsp install typescript` |
| Web fetch "connection timed out" | you're offline or a proxy is required; set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` (supported by recent Node.js releases) |
| Rate limited (429) | Mendit waits and retries automatically; free tiers allow only a few requests per minute. Add a second key or a backup model: [API keys and fallback](#api-keys-and-fallback) |
| Colors or symbols look wrong | `--no-color`, or set `ui.unicode: never` |
| The full screen looks broken, or is slow over SSH | `Ctrl+L` redraws it; `mendit --classic` uses plain lines |
| Selecting text with the mouse doesn't work as usual | hold `Shift` while selecting, or give the mouse back to the terminal with `mendit config set ui.mouse false` |
| PowerShell says "running scripts is disabled on this system" | Windows blocks script files by default, and npm adds one for every command. Type `mendit.cmd`, or allow local scripts with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. The installer avoids this for you. |
| `npm install -g github:…` installs a broken `mendit` | npm can't build a package while installing it globally from git. Use one of the commands under [Download and install](#download-and-install). |
| Something went wrong | `mendit --debug`, and check the session log in `~/.mendit/sessions/` |

---

## Development

```bash
npm install
```

```bash
npm run check
```

```bash
npm run test:e2e
```

```bash
npm run dev -- --provider mock
```

- `npm run check` — type checker plus unit tests (policy, providers, agent loop, tools, language servers, patches, web, images) using a scripted mock model.
- `npm run test:e2e` — builds, then drives the real binary in a pseudo-terminal: the full-screen interface, the plain one, Esc/Ctrl+C, approvals, editing, the model menu, key fallback, and the first-run setup.
- `npm run bench -- --provider ollama --model qwen3:8b` — benchmark tasks in `benchmarks/`, graded independently of what the agent claims.

Architecture: [docs/architecture.md](docs/architecture.md) · Decisions and trade-offs: [docs/architecture-decisions.md](docs/architecture-decisions.md) · Evaluation: [docs/evaluation.md](docs/evaluation.md) · Research question: [docs/research.md](docs/research.md)

---

## Author, copyright, and license

Mendit was designed and created by **Sabarinathan** ([@sabari712](https://github.com/sabari712)).

Copyright © 2026 Sabarinathan.

Mendit is open source under the [MIT License](LICENSE). You may use, change, and share it, also commercially, as long as the copyright notice with the author's name and the license text stay with every copy.
