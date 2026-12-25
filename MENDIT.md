# Mendit — project instructions

TypeScript (ESM, Node ≥ 22.12, TypeScript 7), no framework. Tests with vitest.

## Commands

- Type check: `npm run typecheck`
- Tests: `npm test` (single file: `npx vitest run tests/policy.test.ts`)
- Both: `npm run check`
- Real-terminal end-to-end tests: `npm run test:e2e` (builds first)
- Build: `npm run build` → `dist/`
- Run from source: `npm run dev -- --provider mock` (offline mock model)
- Benchmarks (needs a real model): `npm run bench -- --provider ollama --model qwen3:8b`

## Layout

- `src/cli` — terminal UI, REPL, slash commands, setup, headless runner. The only layer that writes to the terminal.
- `src/core` — agent loop (`agent.ts`), tool execution, completion policies, subagents, runtime wiring, prompts, compaction, `AgentUI` interface.
- `src/evidence` — what really happened: files changed, checks run and on which version of the code, and whether the model's claims match.
- `src/models` — provider adapters (anthropic, openai-compatible, ollama, mock), gateway retries, pricing.
- `src/policy` — permission engine, shell command analyzer, path/secret rules. Security-critical.
- `src/tools` — tools the model can call; each defines a zod schema, a permission request, and `run`.
- `src/lsp` — language-server client, discovery, and diagnostics.
- `src/runtime`, `src/workspace`, `src/storage`, `src/config`, `src/extensions`, `src/verify`, `src/review`.

## Conventions

- Import with `.js` extensions (nodenext resolution).
- Keep provider-specific code inside `src/models/*`; everything above speaks the neutral types in `src/models/types.ts`.
- History is append-only: never edit or reorder past messages; append notes instead.
- Tool results are for a model: bounded, with line numbers, actionable error messages.
- Any change to `src/policy/*` needs tests in `tests/policy.test.ts`.
- Imports only point down the layers listed in `tests/architecture.test.ts`; that test fails on cycles and on terminal output outside `src/cli`.
- Record architecture changes in `docs/architecture-decisions.md`.

## Don't

- Don't add dependencies without a clear need (see ADRs); prefer Node built-ins.
- Don't weaken the safety floors in `src/policy/permissions.ts`.
