# Configuration

Mendit works with zero configuration: run `mendit`, and the setup wizard connects a model. Everything below is optional.

## Files and precedence

Settings merge in this order (later wins):

1. Built-in defaults
2. User config: `~/.mendit/config.yaml` (override the directory with `MENDIT_HOME`)
3. Project config: `<project>/.mendit/config.yaml` — **restrictions only until trusted** (see `docs/security.md`)
4. Environment: `MENDIT_PROVIDER`, `MENDIT_MODEL`, `MENDIT_MODE`
5. Command line: `--provider`, `--model`, `--mode`, `--max-steps`

API keys are read from environment variables first (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`), then from `~/.mendit/credentials.json` (written by the model menu, `mendit setup`, and `mendit keys add`). A provider can have several keys; see [Several keys and fallback models](#several-keys-and-fallback-models).

Change values from the terminal:

```bash
mendit config set mode autonomous
```

```bash
mendit config set agent.max_steps 120
```

## Full example

```yaml
version: 1

# Which model to use. The model menu (F2) and `mendit setup` write these for you.
provider: anthropic          # anthropic | openai | gemini | openrouter | ollama | lmstudio | groq | deepseek | mistral | xai | qwen | together | <custom>
model: claude-opus-5-6

# Permission mode: plan | safe | balanced | autonomous
mode: balanced

# Custom OpenAI-compatible endpoints (or overrides of built-in presets)
providers:
  company-gateway:
    type: openai-compatible
    base_url: https://llm.internal.example.com/v1
    api_key_env: COMPANY_LLM_KEY
    headers: { X-Team: platform }

# What to continue with when the model above fails on every key, in this order
fallback:
  enabled: true
  models:                    # "provider:model"; empty by default
    - gemini:gemini-2.5-flash
    - ollama:qwen3:8b

model_options:
  max_tokens: 32000          # per response
  effort: high               # low | medium | high | xhigh | max (models that support it)
  thinking: auto             # auto | on | off  (Ollama: auto = off; see ADR-0010)
  show_thinking: true        # show "Thought for Ns" / reasoning in --verbose
  context_window: 200000     # override when a provider doesn't report it
  num_ctx: 16384             # Ollama only: context length requested from the runtime
  temperature: 0.2           # 0 to 2; leave it out for the provider's default
  request_timeout_ms: 600000 # longest silence from the model before giving up

agent:
  max_steps: 80              # model steps per request before pausing
  max_verify_retries: 3      # repair attempts in --verify / auto_verify
  auto_verify: false         # run checks after every turn that edits files
  subagent_model: claude-haiku-5-5   # optional cheaper model for explorer subagents
  max_subagents: 4           # 0 disables the explore tool
  nudge_unfinished: true     # re-prompt when the model announces an action but doesn't do it
  evidence: gate             # gate: send the model back when checks are missing, failing, or out of date | report: only tell you

shell:
  program: bash              # bash | powershell | pwsh | cmd | sh | zsh | /path/to/shell (auto-detected)
  timeout_ms: 120000
  max_output_chars: 30000    # full output is saved to a log file
  env_passthrough: [NPM_TOKEN]   # credential-like env vars that commands may see

# Rules: allow | ask | deny. The strictest matching rule wins.
permissions:
  shell:
    "npm install *": allow
    "docker compose up*": allow
    "git push*": deny
  edit:
    "migrations/**": ask
  read:
    "fixtures/private/**": deny
  mcp:
    "github__create_*": ask

protected_paths:
  no_read: ["secrets/**"]    # added to the built-in credential list
  ask_edit: ["infra/**", "deployment/**"]

# Verification commands (auto-detected from package.json, pyproject, Cargo, go.mod, Makefile…)
verify:
  test: npm test
  lint: npm run lint
  typecheck: npx tsc --noEmit
  build: npm run build

compaction:
  enabled: true
  threshold: 0.8             # at 80% full, trim old tool outputs; summarize if that isn't enough

context:
  instructions: true         # load MENDIT.md / AGENTS.md / CLAUDE.md / GEMINI.md
  max_instruction_chars: 24000
  repo_overview: true        # include a directory tree in the system prompt

hooks:
  post_tool:
    - match: "edit_file|write_file"
      command: npx prettier --write "$MENDIT_FILE_PATH"
  pre_tool:
    - match: run_command
      command: ./scripts/check-command.sh   # exit 2 blocks the call; stderr is shown to the model
      timeout_ms: 30000      # default

mcp_servers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" }   # ${NAME} is read from your environment, in env and headers
    cwd: .                   # optional: folder to start the server in
    enabled: true            # false keeps the entry but doesn't connect
  docs:
    url: https://mcp.example.com/mcp
    headers: { Authorization: "Bearer …" }

sandbox:
  mode: none                 # none | docker
  image: node:22-bookworm
  network: none              # none | bridge
  memory: 4g
  cpus: "2"

# Undo for shell-command changes: snapshot the project each turn into ~/.mendit/snapshots (needs git)
snapshots: true

# Language servers: diagnostics after each edit and the lsp navigation tool
lsp:
  enabled: true
  diagnostics_timeout_ms: 6000
  servers:
    python: { command: ["basedpyright-langserver", "--stdio"] }    # override a built-in
    zig: { command: ["zls"], extensions: [".zig"] }                # add a new language
    rust: { enabled: false }                                       # turn one off

# Auto-format after edits. Without commands, Mendit uses the formatter the project
# already has (biome, prettier, ruff/black, gofmt, rustfmt, clang-format).
format:
  enabled: true
  commands:
    "*.sql": "sqlfluff fix $FILE"

# Web access for web_fetch / web_search
web:
  enabled: true
  search_provider: auto      # auto | tavily | brave | exa | duckduckgo
  allow_domains: [docs.internal.example.com]   # fetched without asking (added to the built-in docs list)

tools:
  apply_patch: auto          # auto (GPT-family models) | on | off

# USD per million tokens, for cost estimates of models without built-in prices
pricing:
  my-model: { input: 0.5, output: 1.5, cache_read: 0.05, cache_write: 0.6 }   # the cache prices are optional

ui:
  color: auto                # auto | always | never   (NO_COLOR is respected)
  unicode: auto
  screen: auto               # auto | full | classic   (auto: full screen where the terminal can show it)
  mouse: true                # false leaves the mouse to the terminal
```

## Several keys and fallback models

Add keys with `mendit keys add <provider> [name]` (or `/keys add` in a session). Mendit asks for the key, so it never ends up in your shell history. More keys can also come from the environment: `GROQ_API_KEY`, then `GROQ_API_KEY_2` up to `GROQ_API_KEY_9`. Keys from the environment are tried first.

When a request fails, Mendit first retries it as usual. If that doesn't help, it goes on with the next key of the same provider, then with the entries in `fallback.models`, each with all of its keys. What failed rests for a while:

| Failure | What rests | For how long |
|---|---|---|
| key rejected | that key | until you change your keys or start Mendit again |
| rate limit | that model with that key | as long as the provider asks, or a minute |
| out of quota | that model with that key | as long as the provider asks, or an hour |
| provider can't be reached | every model of that provider | two minutes |
| model not found | that model | until you start Mendit again |
| server error, overloaded, no answer | that model | as long as the provider asks, or a minute |

Each new request goes back to the best choice that isn't resting. `/fallback` shows the current state, and `/fallback off` keeps Mendit on the model you chose (its other keys are still used). A fallback list in a project's config only counts after you trusted that project.

## Instruction files

Mendit reads project guidance from, per directory, the first of: `MENDIT.md`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`. It loads the file at the project root, any in directories between the root and your current directory, and `~/.mendit/MENDIT.md` for personal preferences. When the agent reads a file inside a subdirectory that has its own instruction file, that file is added then. Run `/init` to generate one.

## Skills

A skill is a folder with a `SKILL.md`:

```markdown
---
name: release-notes
description: Write release notes from merged PRs in this repo's house style.
---
Steps…
```

Place skills in `.mendit/skills/<name>/` (project) or `~/.mendit/skills/<name>/` (personal); `.claude/skills` and `.agents/skills` are also read. Only names and descriptions are sent to the model; the body loads when relevant.

## Hooks

Hooks receive a JSON payload on stdin and these environment variables: `MENDIT_EVENT`, `MENDIT_TOOL`, `MENDIT_FILE_PATH`, `MENDIT_SESSION_ID`, `MENDIT_PROJECT_DIR`. Events: `session_start`, `user_prompt`, `pre_tool`, `post_tool`, `stop`. For `pre_tool`, exit code 2 blocks the call. Standard output of `user_prompt`, `post_tool`, and `session_start` hooks is added to the model's context. Hooks from a project config only run once the project is trusted. The same applies to `lsp.servers`, `format.commands`, and `web.allow_domains`: an untrusted project config cannot make Mendit run a program or widen network access.

## Files Mendit creates

| Path | Contents |
|---|---|
| `~/.mendit/config.yaml` | user configuration |
| `~/.mendit/credentials.json` | API keys (from `mendit setup` and `mendit keys add`) |
| `~/.mendit/sessions/<project>/<id>.jsonl` | session trajectory (resumable) |
| `~/.mendit/sessions/<project>/<id>/` | checkpoints, full command logs, verification logs |
| `~/.mendit/audit.jsonl` | audit trail |
| `~/.mendit/history` | prompt history |
| `~/.mendit/trusted-projects.json` | trusted project roots |
| `~/.mendit/snapshots/<hash>/` | shadow git repository used for `/undo` (never touches your repo's `.git`) |
| `~/.mendit/lsp/` | language servers installed with `mendit lsp install` |

Mendit never writes into your project except through its tools (and `/init`).
