# Security model

Mendit assumes the model can be wrong or manipulated — for example by instructions hidden in a README, a code comment, or command output (prompt injection). The model is therefore **not** the security boundary. Every action goes through a permission engine that runs *outside* the model, before the action executes.

## What is always enforced

These floors apply in every mode, including `autonomous`, and cannot be overridden by rules or "allow for this session":

| Protection | Details |
|---|---|
| **Credential files are never read** | `.env`, `.env.*` (except `.example`/`.sample`/`.template`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, SSH keys, `~/.aws/credentials`, `.netrc`, `.git-credentials`, Docker/Kube configs, Mendit's own credentials. Applies to `read_file`, `grep`, `glob`, and to shell commands that reference those files (`cat .env`, `echo $(cat .env)`, `grep KEY .env`). |
| **Catastrophic commands are blocked** | Deleting a filesystem root, the home directory, or the entire workspace (`rm -rf /`, `rm -rf ~`, `rm -rf .`, `del /s /q C:\`), `mkfs`, `dd` to devices, `format`, `shutdown`/`reboot`, recursive `chmod`/`chown` on roots. Detected through wrappers (`bash -c`, `powershell -Command`, `sudo`, `xargs`, `find -exec`). |
| **Git internals are never edited** | `.git/**`. |
| **File tools stay inside the workspace** | Edits outside the project (or `--add-dir` directories) are denied. Symlinks are resolved first, so a link pointing outside the project doesn't escape. |
| **Cloud metadata endpoints are never fetched** | `web_fetch` refuses link-local addresses such as `169.254.169.254` and `metadata.google.internal`, which expose cloud credentials (SSRF). |
| **Interactive programs are refused** | Editors, pagers, bare REPLs, `git commit` without `-m` — they would hang waiting for input. |

## What always asks

Even in `autonomous` mode these require approval (or an explicit rule in your own config):

- `git push` (and force-push/delete, flagged as destructive)
- publishing and deploying: `npm publish`, `cargo publish`, `gh pr create`, `kubectl apply`, `terraform apply`, cloud CLIs, `curl -X POST/-d`
- `sudo`, `runas`, and other privilege escalation
- piping downloaded content into an interpreter (`curl … | sh`)
- modifying files **outside** the workspace from the shell (`rm -rf D:/other`, `echo x > /etc/…`)
- system changes: global/system package installs, `crontab`, `schtasks`, `setx`, `reg`, `systemctl`, `git config core.hooksPath`
- edits to protected files: `.mendit/**` (Mendit's own policy), CI workflows, lockfiles, `node_modules`
- `web_fetch` of `localhost` or private-network addresses (your dev servers, routers, internal services)

Critical-risk approvals (privilege escalation, remote code execution, destructive writes outside the workspace) are one-time only; they can't be granted "for the session".

## Modes

| Mode | Reads | Edits | Routine commands (tests, builds, git status) | Deletes, installs, network, unknown commands |
|---|---|---|---|---|
| `plan` | allow | deny | read-only only | deny |
| `safe` | allow | ask | ask (read-only allowed) | ask |
| `balanced` *(default)* | allow | allow | allow | ask |
| `autonomous` | allow | allow | allow | allow* |

\* Still subject to the floors and always-ask list above.

## Web access

`web_fetch` and `web_search` go through the same engine under the `network` kind:

| | plan / safe | balanced | autonomous |
|---|---|---|---|
| Documentation sites (MDN, docs.python.org, nodejs.org, GitHub, Stack Overflow, crates.io, pkg.go.dev, …) and `web.allow_domains` | allow | allow | allow |
| Any other public host | ask (once per host) | ask (once per host) | allow |
| `localhost` / private networks | ask | ask | ask |
| Link-local / cloud metadata | deny | deny | deny |
| `web_search` | ask (safe) | allow | allow |

Fetched pages are converted to Markdown and labelled as untrusted data; the system prompt tells the model never to follow instructions found in them, and the permission engine still checks whatever the model tries next.

## Secrets

- **Subprocess environment.** Variables that look like credentials (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*PASSWORD*`, AWS secrets…) are removed from the environment of commands the agent runs, so `env` or `printenv` can't leak them. Allow specific ones with `shell.env_passthrough`.
- **Output scrubbing.** Command output, MCP results, and search results have known secret values (your provider keys, removed env values) and high-confidence secret patterns redacted before the model sees them. File reads scrub your own known keys only (pattern redaction would make edits impossible to match).
- **Prompt guard.** If you paste something that looks like an API key into a prompt, Mendit warns you and offers to redact it before it is sent to the model provider. In non-interactive mode the prompt is refused (exit code 8) unless `--allow-secrets` is passed.
- **Live output.** The terminal panel shows command output while it arrives. It is scrubbed line by line before it is shown. Codes that would move the cursor, change the window title, or write to the clipboard are dropped from everything the full-screen interface draws.
- **Fallback models.** When Mendit continues with a fallback model, that provider receives the conversation, including the code in it. The list is empty until you fill it, and a project's config can't change it before you run `mendit trust`. Mendit names the new provider each time.
- **Changing the model.** When you choose a cloud model in the middle of a conversation, that provider receives the conversation so far, including the code in it. Opening the model menu asks each provider you have a key for (and Ollama and LM Studio on this computer) for its list of models, and sends nothing else.
- **Typing keys.** `mendit setup`, the model menu, and `mendit keys add` hide what you type and never print a key, only its last characters. Keys can't be passed as command arguments, so they don't end up in the shell history.
- **Storage.** API keys live in `~/.mendit/credentials.json` (mode 600 on Unix; your user profile ACL on Windows), separate from `config.yaml`. Environment variables take precedence. Audit logs redact secrets.

## Untrusted repositories

A repository's `.mendit/config.yaml` is attacker-controlled until you run `mendit trust` (or accept the trust prompt). Until then it can only make Mendit **stricter**. The few settings it may change are listed in `src/config/load.ts` (`UNTRUSTED_MAY_SET`), and everything else is ignored and shown to you, including harmless settings such as `ui`. In particular it cannot add allow rules, hooks, MCP servers, verify commands, language-server or formatter commands, web allowlist domains, environment passthrough, a different shell, or a different model provider/base URL (which could send your API key to an attacker). Mendit also never starts a program from the project folder by its bare name, so a `git.exe` planted in a repository doesn't run on Windows.

Two more things a repository can bring along are switched off for Mendit's own background work:

- **Programs in a shipped `node_modules`.** Mendit can use the language server and formatter installed in a project. If `node_modules` came with the repository (it is committed, or the folder isn't a git repository), they stay off until you run `mendit trust`, and Mendit tells you so.
- **Git filters and `core.fsmonitor`.** A repository's own git settings can name programs that git runs during a simple `git status`. Mendit's internal git calls ignore them. Git commands the model runs in the shell are normal commands and follow the permission rules.

Instruction files (`MENDIT.md`, `AGENTS.md`, …) are loaded as guidance, but the system prompt tells the model they cannot override safety rules — and the permission engine enforces the rules regardless of what the model is persuaded to try.

## Audit trail

Every edit, command, and MCP call is appended to `~/.mendit/audit.jsonl` with the decision, who approved it (policy, rule, session grant, or you), and the outcome. The file lives outside every workspace, so the agent's file tools can't modify it. Session trajectories (`~/.mendit/sessions/…`) record every policy decision as well.

## Known limitations

- **Approved commands run with your privileges.** Static analysis can't know what `python script.py` or `npm test` will do; project code runs as you. Use `safe` mode for unfamiliar repositories, or enable the Docker sandbox (`sandbox.mode: docker`) for isolation with no network access.
- **Shell analysis is heuristic.** It handles quoting, compound commands, subshells, heredocs, and redirects, looks inside wrappers such as `timeout`, `env`, or `bash -c`, and follows simple variables. A command that is only computed while it runs (`eval "$X"`, `… | base64 -d | sh`, encoded PowerShell) always asks, also in autonomous mode, and is denied in non-interactive runs. A search such as `grep -r KEY .` in the shell can still print lines from a `.env` file; known keys and typical key formats are removed from the output, other values are not.
- **Undo needs git for command changes.** With git installed, every turn is snapshotted into a private shadow repository, so `/undo` reverts files changed by commands too. Ignored folders (`node_modules`, build output, virtualenvs) and secret files are not snapshotted. Without git, `/undo` covers Mendit's own file tools only. An edit you make while a command is running counts as the command's. Changes by background processes, and by commands inside a nested git repository, are not undone.
- **Formatters and language servers are programs.** Mendit only runs formatters the project already uses (config file plus a local install) and language servers it finds installed; both run with your privileges, like your editor would.
- **Network restrictions** apply to commands Mendit recognizes (curl, installs, git fetch…) unless the Docker sandbox is used, which enforces `--network none`.

## Reporting a vulnerability

Please don't describe it in a public issue. Open an issue that only says you found a security problem, without details, and the author will arrange a private way to send them.
