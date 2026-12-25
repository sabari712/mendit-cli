# Mendit v1.0.0

The first release of Mendit, a terminal AI coding agent that reads, edits, runs, and verifies code under a permission policy you control. Created by Sabarinathan.

## Install

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.ps1 | iex
```

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.sh | bash
```

Then run `mendit` in a project folder. Requires Node.js 22.12+ (the installers set it up when missing).

## Highlights

- **Full-screen terminal interface**: the conversation, the code being changed with its changes marked, and the live output of commands side by side. Open and edit files, search, copy with the mouse, and complete commands and file names. `--classic` keeps plain lines.
- **Start screen and model menu**: Mendit opens with its title and the input box in the middle. `F2` lists every model you can use, local and cloud, and switches in the middle of a conversation; API keys, other servers, and local models are added from the same menu.
- **Several API keys and fallback models**: `/keys` and `/fallback` manage them. When a key is rejected, rate limited, or out of quota, or a provider is down, Mendit says so and continues with the next.
- **Any model**: Anthropic (adaptive thinking, prompt caching), OpenAI, Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Qwen, Together, LM Studio, Ollama, and any OpenAI-compatible endpoint, with a guided `mendit setup` and hardware-aware local model recommendations.
- **Policy engine outside the model**: hard floors (credential files, catastrophic commands, `.git`, cloud metadata URLs), allow/ask/deny rules, four modes (`plan`, `safe`, `balanced`, `autonomous`), project trust, secret scrubbing, and an audit log.
- **Undo that covers commands**: every turn is snapshotted in a private shadow git repository, so `/undo` also reverts files changed by shell commands, even outside git repositories.
- **Feedback in the same step**: after each edit Mendit runs the project's own formatter and reports language-server errors (TypeScript 7's built-in server, typescript-language-server, Pyright, gopls, rust-analyzer, clangd).
- **Editing tools**: tolerant-but-strict `edit_file`, `write_file`, and an all-or-nothing multi-file `apply_patch` for GPT-family models.
- **Code navigation**: ripgrep search, outlines, repo map, and an `lsp` tool for definitions, references, hover, and diagnostics.
- **Web access**: `web_search` (Tavily, Brave, Exa, or DuckDuckGo) and `web_fetch` (pages as Markdown), governed by per-host permissions.
- **Images**: attach screenshots with `@image.png` or let the agent read them, for vision-capable models.
- **Ask the user**: the agent can ask a multiple-choice question mid-task instead of guessing.
- **Honest summaries**: every check result is tied to the exact version of the code it ran on. Mendit sends the model back when checks are missing, failing, or out of date, and ends each turn with *Verified* or *Not verified*; `--verify` runs your checks and repairs failures.
- **Terminal UX**: streaming Markdown, Esc/Ctrl+C interrupts, queued requests while the agent works, approval prompts with diffs, sessions you can resume, slash commands, and a works-everywhere line mode for Git Bash.
- **Automation**: `-p`, `--json`, `--events`, `--ci`, `--verify`, `mendit review`, and documented exit codes.
- **Extensions**: MCP servers (stdio and HTTP), skills, hooks, and an optional Docker sandbox.

## Verified

- Unit and integration tests on Windows 11 and Ubuntu 24.04. The CI workflow also runs them on macOS, with Node 22 and 24.
- Real-terminal end-to-end tests in a pseudo-terminal: the full-screen and the plain interface, interrupts, approvals, editing files, the model menu, switching keys and models, `ask_user`, image attachments, and the first-run setup.
- Benchmarks graded independently of the agent's claims (see `docs/evaluation.md`), and a small pilot on how truthful the agent's final reports are (see `docs/research.md`).

---

Copyright © 2026 Sabarinathan. Released under the MIT License.
