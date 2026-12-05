# ModelReceipt

Local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency, and a bound outcome (exit code, tests, git diff) — so model choice becomes auditable, comparable and defensible instead of buried in chat logs.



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

## Pricing table

Versioned local pricing table (`src/core/pricing.ts` + bundled data in `src/core/pricing-data.ts`): provider → model → $/Mtok with cache read/write multipliers and effective dates. Cost is always computed locally and stamped with the table version so any number can be recomputed later.

Table shape:

```json
{
  "version": "2026.12.01",
  "updated_at": "2026-12-01",
  "providers": {
    "anthropic": {
      "display_name": "Anthropic",
      "models": {
        "claude-sonnet-4-5": {
          "input_per_mtok": 3,
          "output_per_mtok": 15,
          "cache_read_multiplier": 0.1,
          "cache_write_multiplier": 1.25,
          "reasoning_per_mtok": null,
          "effective_from": "2025-09-29",
          "effective_until": null,
          "notes": null
        }
      }
    }
  }
}
```

- `reasoning_per_mtok: null` means reasoning tokens are billed at the output rate.
- The CLI resolves the table as: `--table <path>` → `.modelreceipt/providers.json` (your override) → bundled default.
- Core API: `parsePricingTable`, `validatePricingTable`, `loadPricingTable`, `lookupModel`, `findModelAcrossProviders`, `isEffectiveOn`, `checkPricingTable` — all path-free; the caller injects content or path.

```bash
node dist/src/cli/mr.js price claude-sonnet-4-5          # look up a model (searches all providers)
node dist/src/cli/mr.js price gpt-5 --provider openai    # restrict to one provider
node dist/src/cli/mr.js price check                      # offline health check of the table
```

`mr price check` flags, fully offline: `stale_entry` (effective_until passed), `not_yet_effective`, `stale_table` (updated_at older than `--stale-days`, default 90) and `missing_entry` for provider/model pairs seen in the ledger but absent from the table. Exit 0 when healthy, 2 when issues are found.

## Cost engine

`src/core/cost.ts` turns a token split into USD from a pricing entry, with deterministic currency rounding (default 6 decimal places, half-away-from-zero with float-noise stripping) and price-table version stamping:

- `computeCost(tokens, pricing, { decimals? })` → per-component `CostBreakdown` (`fresh_input`, `cache_read_input`, `cache_write_input`, `reasoning`, `output`, `total_usd`). Cache read/write are multipliers on the input price; reasoning is billed at `reasoning_per_mtok` when set, else at the output rate. The total is the rounded sum of the rounded components, so the breakdown always adds up exactly.
- `computeCostForModel(table, provider, model, tokens, { on?, decimals? })` → `StampedCost` with `price_table_version` and an `effective` flag for the given date.
- `stampReceiptCost(receipt, table)` → new receipt object with `cost_usd` and `price_table_version` recomputed from its tokens (priced on `actual_model`, so a silent switch is priced at what you actually got). Never mutates the input.
- `roundUsd`, `formatUsd`, `formatCostBreakdown` for rounding and "why it cost this" rendering.

Errors are `CostEngineError` with stable codes: `unknown_model`, `invalid_tokens`, `invalid_pricing`, `invalid_options`. Unit tests check published Anthropic (Sonnet 4.5 $3/$15, cache read 0.1x, cache write 1.25x; Opus 4.1 $15/$75; Haiku 3.5 $0.80/$4) and OpenAI (GPT-5 $1.25/$10, GPT-4.1 $2/$8 with cached input at 0.25x, o3 $2/$8) pricing examples.

## Session-log adapters

`src/adapters/` normalises existing agent session logs into receipt drafts. Adapters are pure (log text in, drafts out — no fs, no network); the CLI owns paths.

| Adapter | Agent | Log format | Key fields |
| --- | --- | --- | --- |
| `claude-code` | `claude-code` | JSONL (`~/.claude/projects/...`) | `type:"assistant"` lines with `message.model` + `message.usage` (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`) |
| `codex-cli` | `codex-cli` | JSONL rollout files | `session_meta` (requested model), `turn_context` (actual model), `event_msg`/`token_count` with `last_token_usage` or `total_token_usage` deltas |
| `opencode` | `opencode` | JSON array or JSONL of message-info files | `role:"assistant"` with `providerID`, `model`, `tokens.{input,output,reasoning,cache.{read,write}}` |

Each adapter exposes `detect(content)` and `ingest(content, options)`; `detectAdapter(content)` picks the right one automatically. Conventions:

- Provider is derived from the model id (`claude*` → anthropic, `gpt*`/`o*` → openai) or taken from the log's provider field (OpenCode).
- Cost is computed locally against the pricing table and stamped with `price_table_version`; unknown models get `cost_usd: 0` plus an `unknown_model` issue.
- Latency is measured between consecutive turns/events in the same session (logs don't record per-turn latency); outcome is `unknown` with `exit_code: null` — binding subprocess outcomes is `mr run`'s job (step 8).
- Ids are deterministic (content-derived) unless an `idFactory` is injected, so re-ingesting the same log is idempotent.
- Corrupt lines, missing models and unknown providers are reported as structured issues (`{line, code, message}`) without aborting the ingest.

```bash
node dist/src/cli/mr.js ingest ~/.claude/projects/x/y.jsonl --dry-run   # print counts only
node dist/src/cli/mr.js ingest log1.jsonl log2.json --ledger .modelreceipt/receipts.jsonl
node dist/src/cli/mr.js ingest log.jsonl --adapter codex-cli            # force an adapter
```

`mr ingest` appends normalised receipts through the ledger (atomic, schema-stamped, validated), so `mr verify` passes on the result. Committed fixture logs live in `fixtures/logs/`.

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