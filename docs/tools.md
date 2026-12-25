# Tools

The tools Mendit's model can call. Every call is validated against its schema and checked by the permission engine before it runs (see `docs/security.md`). The tool list is fixed for a session; modes restrict tools through policy rather than by hiding them.

| Tool | Kind | What it does | Notes |
|---|---|---|---|
| `read_file` | read | Read a file with line numbers (500 lines by default; `offset`/`limit` for more) | Reading a directory lists it. Reading an image (PNG, JPEG, GIF, WebP) shows it to vision-capable models. Suggests similar names when a path doesn't exist. Loads subdirectory instruction files on first access. |
| `write_file` | edit | Create a file or completely replace one | Existing files must have been read first (and not changed since). Preserves line endings and BOM. Runs the project's formatter, syntax-checks JSON/YAML/Python, and reports language-server errors. |
| `edit_file` | edit | Replace an exact snippet (`old_string` → `new_string`, or `replace_all`) | Must match one location; tolerates whitespace/indentation/smart-quote differences without guessing between candidates; repairs indentation of inline multi-line replacements; returns the updated region plus formatter and language-server results. |
| `apply_patch` | edit | Apply a multi-file patch (`*** Begin Patch` format or a unified diff): add, update, delete, and move files in one step | All-or-nothing: every hunk is matched (by context, not line numbers) before anything is written. Offered to GPT-family models by default (`tools.apply_patch`). |
| `delete_file` | edit | Delete one file | Undoable. Refuses links, so the file behind a link isn't deleted by mistake. |
| `move_file` | edit | Move/rename a file | Undoable. Refuses links. |
| `list_dir` | read | Compact directory tree | Dependency/build folders are summarized, not expanded. |
| `glob` | read | Find files by pattern (`src/**/*.ts`) | Honors `.gitignore`; secret files never listed. |
| `grep` | read | Regex search, grouped by file, with optional context | ripgrep when installed, JS fallback otherwise; secret files never searched. |
| `outline` | read | Symbols (classes, functions, methods, types) in a file with line numbers | TS/JS, Python, Go, Rust, Java/Kotlin/C#/Swift/Dart, C/C++, Ruby, PHP. |
| `find_symbol` | read | Where a symbol is defined or referenced | Language-aware definition patterns. |
| `repo_map` | read | Source files with their top-level symbols | Good first step in an unfamiliar repo. |
| `lsp` | read | Language-server navigation: `definition`, `references`, `hover`, `symbols`, `diagnostics` | Compiler-accurate. TypeScript/JavaScript (TS 7's built-in server or typescript-language-server), Python (Pyright/basedpyright/pylsp), Go (gopls), Rust (rust-analyzer), C/C++ (clangd), plus any server configured in `lsp.servers`. Falls back to `find_symbol` hints when no server is installed. |
| `web_fetch` | network | Fetch a URL and return it as Markdown (or text/HTML) | Documentation sites are allowed; other hosts ask once per host; local/private addresses ask; cloud metadata addresses are always blocked. 5 MB download cap. Content is marked untrusted. |
| `web_search` | network | Web search returning titles, URLs, and snippets | Tavily, Brave, or Exa when their API key is set (`TAVILY_API_KEY`, `BRAVE_API_KEY`, `EXA_API_KEY`); DuckDuckGo otherwise. |
| `run_command` | shell | Run a shell command; returns exit code and output | Non-interactive (no stdin). Output capped with the full log saved to disk; failure lines extracted. `background: true` for servers. Credential env vars removed. |
| `process` | meta | List, read, or stop background processes | Background processes are killed when Mendit exits. |
| `git_status`, `git_diff`, `git_log` | read | Read-only git inspection | Writes (commit, push) go through `run_command` and policy. |
| `update_plan` | meta | Record/update a step checklist shown to the user | |
| `load_skill` | meta | Load a skill's full instructions | Only skill names/descriptions are in the prompt until loaded. |
| `explore` | meta | Delegate a read-only investigation to a subagent | Own context window; plan-mode permissions; runs in parallel when called several times. |
| `ask_user` | meta | Ask the user a question (with optional choices) and wait for the answer | Interactive sessions only; in headless runs the model is told to state its assumption and continue. |
| `mcp__<server>__<tool>` | mcp | Tools from configured MCP servers | Ask by default; read-only-annotated tools are allowed; results scrubbed of secrets. |

## Design notes

- **Bounded outputs.** Every result is sized for a model's context; larger results are truncated in the middle (keeping the head and the error-rich tail), and the harness further caps results relative to the model's context window.
- **Actionable errors.** Failures say what to do next: "read it first", "include more surrounding lines (matches at lines 2, 5)", "use background: true", "Did you mean src/config.ts?".
- **Feedback in the same step.** After every write the project's formatter runs (only one the project already uses), then the language server is asked for errors in that file. The model sees "Language server reports 2 errors … after this change" in the same tool result that caused them, instead of discovering them at the end.
- **Undo covers commands.** Each turn snapshots the project into a private shadow git repository (outside your repo, ignoring `node_modules`, build output, and secrets), so `/undo` also reverts files changed by commands such as code generators or `sed`, not just by Mendit's own edit tools. Your own edits stay: if you changed the same file, `/undo` reports a conflict, and it lists anything it left alone.
- **Evidence.** Every edit and command is recorded in the turn's ledger, which drives the end-of-turn summary and the warnings when the model's claims don't match what happened.
