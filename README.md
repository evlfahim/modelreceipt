# ModelReceipt

Local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency, and a bound outcome (exit code, tests, git diff) — so model choice becomes auditable, comparable and defensible instead of buried in chat logs.

## Status

Step 2 of the build plan: receipt schema with a hand-rolled validator and golden-fixture tests (on top of the Step 1 scaffold).

## Receipt schema (v1)

Defined in `src/core/schema.ts`, exported from `modelreceipt-core`:

| Field | Type | Notes |
| --- | --- | --- |
| `schema_version` | number | must equal `RECEIPT_SCHEMA_VERSION` (1) |
| `id` | string | unique receipt id |
| `ts` | string | ISO 8601 timestamp |
| `run_id` | string | correlates receipt, outcome and bench rows |
| `agent` | string | e.g. `claude-code`, `mr-proxy` |
| `provider` | string | e.g. `anthropic`, `openai` |
| `requested_model` / `actual_model` | string | mismatch = silent switch |
| `tokens` | object | `fresh_input`, `cache_read_input`, `cache_write_input`, `reasoning`, `output` (non-negative integers) |
| `cost_usd` | number | locally computed, >= 0 |
| `price_table_version` | string | pricing table stamp |
| `latency_ms` | number | >= 0 |
| `ttft_ms` | number \| null | null when unmeasured |
| `retries` | integer | >= 0 |
| `fallbacks` | string[] | models fallen back to, in order |
| `outcome` | object | `status` (success/failure/aborted/unknown), `exit_code`, `wall_time_ms`, `tests`, `git_diff` |
| `policy` | object | `store_prompts` (bool), `budget_cap_usd` (number \| null) |
| `prompt_hash` | string \| null | sha256 hex |
| `git_sha` | string \| null | 7–40 hex chars |

API: `validateReceipt(unknown): { ok, issues }` (structured issues with path/code/severity; unknown fields are warnings for forward compatibility) and `parseReceipt(unknown): Receipt` (throws `SchemaValidationError`). Golden fixtures live in `fixtures/receipts/`.

## Layout

```
src/core/      headless core API (ledger, pricing, cost engine, bench) — no DOM, no CLI
src/adapters/  session-log adapters (Claude Code, Codex CLI, OpenCode, Cursor hook)
src/cli/       `mr` command-line wrapper over the core
src/web/       static HTML dashboard assets
fixtures/      committed fixture logs and golden receipts for tests
test/          vitest suites
```

## Requirements

- Node.js 20+ (developed on Node 22)
- No runtime dependencies; dev dependencies are `typescript` and `vitest`

## Commands

```bash
npm install        # install dev dependencies
npm run build      # compile TypeScript to dist/
npm test           # run the vitest suite
npm run typecheck  # type-check without emitting
npm run clean      # remove dist/
```

## Quick check

```bash
npm test
npm run build
node dist/src/cli/mr.js --version   # prints modelreceipt-core@schema-v1
```

## Roadmap

See `SENTRY-PLAN.md` for the full 14-step plan (receipt schema, JSONL ledger, pricing table, cost engine, adapters, outcome capture, budget guard, bench harness, dashboard, privacy layer).