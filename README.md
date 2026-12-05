# ModelReceipt

Local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency, and a bound outcome (exit code, tests, git diff) — so model choice becomes auditable, comparable and defensible instead of buried in chat logs.

Everything runs locally: the ledger is a JSONL file on disk, costs are computed against a versioned local pricing table, and `mr doctor` proves no outbound network calls happen during ingest or report. No accounts, no paid services, no server.

## Install

Requires Node.js 20+ (developed on Node 22). Zero runtime dependencies.

```bash
git clone <this repo> modelreceipt
cd modelreceipt
npm install          # dev dependencies only (typescript, vitest)
npm run build        # compile to dist/
npm link             # optional: puts `mr` on your PATH
```

Without `npm link`, invoke the CLI as `node dist/src/cli/mr.js <command>` (that is how every example below is written; if you linked it, drop the prefix and just run `mr ...`).

## Quickstart

```bash
# 1. Ingest an existing agent session log (auto-detects Claude Code / Codex CLI / OpenCode)
node dist/src/cli/mr.js ingest ~/.claude/projects/x/y.jsonl --dry-run   # counts only
node dist/src/cli/mr.js ingest ~/.claude/projects/x/y.jsonl

# 2. Or wrap a command and bind its outcome (exit code, git diff, tests) to a receipt
node dist/src/cli/mr.js run --model claude-sonnet-4-5 -- npm run build --tests "npm test"

# 3. Or point any OpenAI SDK at the local recording proxy
node dist/src/cli/mr.js proxy --port 8787 --upstream https://api.openai.com

# 4. Inspect: verify integrity, explain surprising numbers, check the pricing table
node dist/src/cli/mr.js verify
node dist/src/cli/mr.js why
node dist/src/cli/mr.js price check

# 5. Compare models on one task, then render the dashboard
node dist/src/cli/mr.js bench --task task.txt --models claude-sonnet-4-5,gpt-5 --out score.json
node dist/src/cli/mr.js report --html out/receipts.html --scorecard score.json
xdg-open out/receipts.html        # one self-contained file, opens over file://

# 6. Prove privacy
node dist/src/cli/mr.js doctor
```

Receipts land in `.modelreceipt/receipts.jsonl` by default; every command takes `--ledger <path>` to override.

## Adapter table

| Agent | Adapter | How receipts get in |
| --- | --- | --- |
| Claude Code | `claude-code` | `mr ingest <session.jsonl>` — parses `~/.claude/projects/...` JSONL logs |
| Codex CLI | `codex-cli` | `mr ingest <rollout.jsonl>` — parses rollout files (`session_meta` / `turn_context` / `token_count`) |
| OpenCode | `opencode` | `mr ingest <session.json>` — parses message-info JSON/JSONL |
| Cursor | `cursor` | `scripts/cursor-hook.mjs` wired into Cursor's `afterChatCompletion` hook, piping into `mr emit` |
| Anything else | generic | `mr emit` (stdin JSON), `mr proxy` (OpenAI-compatible recording proxy), `mr run -- <cmd>` (outcome binding) |

`mr ingest` auto-detects the adapter; force one with `--adapter <name>`. Details and payload shapes are in the sections below.

## Receipt schema

One receipt = one AI run. Defined in `src/core/schema.ts`, exported from `modelreceipt-core`:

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

## Cursor hook & `mr emit`

`mr emit` is the generic stdin API: it reads one or more JSON payloads from stdin (a single object, an array, or JSONL), normalises each into a receipt draft and appends them through the ledger. The payload is deliberately forgiving:

```json
{
  "provider": "openai",
  "model": "gpt-5",
  "actual_model": "gpt-5",
  "tokens": { "prompt_tokens": 100, "completion_tokens": 50, "cached_tokens": 20 },
  "prompt": "the raw prompt (hashed, never stored)",
  "latency_ms": 1200,
  "ttft_ms": 300,
  "retries": 0
}
```

`model` is required; `provider` is derived from the model id when absent (`claude*` → anthropic, `gpt*`/`o*` → openai). Token fields are mapped from either the receipt split (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `reasoning_tokens`, `output_tokens`) or OpenAI-style usage (`prompt_tokens`, `completion_tokens`, `cached_tokens`). Cost is computed locally against the pricing table; unknown models keep `cost_usd: 0` and an `unknown_model` issue instead of failing. Prompts are sha256-hashed into `prompt_hash` and never stored.

```bash
echo '{"model":"gpt-5","tokens":{"prompt_tokens":100,"completion_tokens":50}}' \
  | node dist/src/cli/mr.js emit --agent my-script
node dist/src/cli/mr.js emit --dry-run < payloads.jsonl   # count only, no writes
```

The Cursor hook (`scripts/cursor-hook.mjs`) wraps this: it receives Cursor's `afterChatCompletion` event on stdin, normalises Cursor's token fields onto the receipt split, stamps `agent: "cursor"`, and pipes the result into `mr emit`. Wire it in Cursor's hooks config (Settings → Features → Hooks, or `.cursor/hooks.json`):

```json
{
  "version": 1,
  "hooks": {
    "afterChatCompletion": [
      { "command": "node /path/to/modelreceipt/scripts/cursor-hook.mjs" }
    ]
  }
}
```

It can also run standalone: `cat cursor-event.json | node scripts/cursor-hook.mjs [--mr <path>] [--ledger <path>]`. The script has zero runtime dependencies, never touches the network itself, and locates the built CLI next to the repo (falling back to `mr` on PATH).

## Local OpenAI-compatible proxy

`mr proxy` runs a recording proxy on localhost: point any OpenAI SDK or agent at it (`baseURL = http://127.0.0.1:8787/v1`) and every `/v1/chat/completions` call it forwards — streaming and non-streaming — gets a receipt appended to the ledger before the response reaches the client. No paid service is in the loop: the proxy only forwards to the upstream you name.

```bash
node dist/src/cli/mr.js proxy --port 8787 --upstream https://api.openai.com
# then, e.g. with the OpenAI SDK:
#   client = OpenAI(baseURL="http://127.0.0.1:8787/v1", api_key=...)
```

Flags: `--port <n>` (default 8787), `--upstream <url>` (default `https://api.openai.com`), plus the usual `--ledger` / `--table`. `GET /_mr/stats` returns a JSON snapshot (calls forwarded, receipts recorded, total cost, recent calls) and `GET /_mr/health` a liveness ping. The proxy shuts down cleanly on SIGINT/SIGTERM and prints a final summary.

## Outcome capture: `mr run`

`mr run -- <cmd>` wraps any command (typically an AI agent CLI) and stamps one outcome receipt for the run, linked by `run_id`:

```bash
node dist/src/cli/mr.js run -- npm run build --tests "npm test"
```

What it captures:

- **Wall time and exit code** of the wrapped command (a signal-killed run is recorded as `aborted`; a failing command is a captured `failure` outcome, and `mr run` propagates the command's exit code to the shell)
- **`git diff --shortstat` before and after** the command, with the after-stats stamped onto `outcome.git_diff` (null outside a repo or on a clean tree — never an error)
- **Optional `--tests <cmd>`**, run after the main command; summaries from vitest/jest, pytest and `node --test` are parsed into `outcome.tests` (passed / failed / total), with the command string recorded even when no counts are parseable
- **`git_sha`** of HEAD at capture time

Flags: `--tests <cmd>`, `--model <id>` (model stamped onto the receipt; default `unmodelled`), plus the usual `--ledger` / `--table`. The core API (`captureOutcome` in `modelreceipt-core`) is injectable — command runner, git runner, ids and clock — so it is fully testable without spawning processes.

## "Why it cost this": `mr why`

`mr why` reads the ledger and explains surprising numbers with plain-language lines, one per heuristic that fires:

```bash
node dist/src/cli/mr.js why --ledger .modelreceipt/receipts.jsonl
```

```
mr why: receipts.jsonl
  receipts: 2 examined, 4 explanation(s)
  [silent_switch] bbbb (run-2): Silent switch: requested claude-opus-4-6 but the provider served claude-sonnet-4-5 — cost is priced at what you actually got, not what you asked for.
  [retry] bbbb (run-2): Retried 2 times before the run finished — retries add latency and can re-bill input tokens.
  [fallback] bbbb (run-2): Fell back after failures (claude-opus-4-6 -> claude-sonnet-4-5) — the last model in the chain (claude-sonnet-4-5) served this run.
  [cache_rewrite_after_idle_gap] bbbb (run-2): Cache expired after a 12m idle gap: 800 tokens were re-written to cache at the write rate instead of read at the discount.
```

The heuristics:

| Code | Fires when |
| --- | --- |
| `silent_switch` | `requested_model != actual_model` — the provider served a different model than asked for |
| `retry` | `retries > 0` — attempts were made before the run finished |
| `fallback` | `fallbacks` is non-empty — the run fell back to other models after failures |
| `cache_rewrite_after_idle_gap` | a receipt with `cache_write_input > 0` follows a same-provider receipt by more than the idle-gap threshold — the prompt cache expired while idle, so tokens were re-written at the write rate instead of read at the discount |

The idle-gap threshold defaults to 5 minutes (`DEFAULT_IDLE_GAP_MS`); override it with `--idle-gap <ms>`. Corrupt/out-of-schema lines are skipped with a note (run `mr verify` for those). The core API is headless: `explainReceipt`, `explainLedger`, `detectSilentSwitch`, `detectRetries`, `detectFallbacks`, `detectCacheRewriteAfterIdleGap` and `formatExplanations` are exported from `modelreceipt-core` and take receipts in, explanations out — no filesystem, no clock.

## Budget guard: `mr cap`

Three enforcement points, all driven by one config file (`.modelreceipt/budget.json` by convention; the core never assumes a path):

1. **Pre-flight estimate** — price a planned token split for a model against the local pricing table before the run starts.
2. **Caps** — per-run / per-session / per-project hard caps in USD. Session scope = receipts sharing a `run_id` prefix; project scope = the whole ledger.
3. **Hard stop** — when a cap would be exceeded, `mr cap --check` exits 2 and appends an evidence receipt (agent `mr-budget`, outcome `aborted`, `policy.budget_cap_usd` = tightest breached cap, plus `halt_reason` and per-cap `breaches` detail) so the halt is auditable like everything else.

```bash
# Show the caps (writes a defaults file if none exists yet)
node dist/src/cli/mr.js cap

# Pre-flight: explicit projected cost
node dist/src/cli/mr.js cap --check --projected 0.5 --run-id sess-1

# Pre-flight: estimate from a planned token split instead
node dist/src/cli/mr.js cap --check --cap-model gpt-5 \
  --fresh-input 100000 --output-tokens 50000 --estimate-only
```

```
mr cap --check: .modelreceipt/budget.json
budget: caps — per-run $2.00, per-session $5.00, per-project $10.00
  spend: run $4.20, session $4.20, project $4.20 (1 receipt(s))
  projected: $2.00
  HALT: cap(s) exceeded —
    [per_run] per-run cap of $2.00 would be exceeded: $4.20 already spent + $2.00 projected = $6.20.
  evidence receipt: f52ad946-... (append to the ledger to record the halt)
  halt recorded: evidence receipt appended to .modelreceipt/receipts.jsonl
```

Config file (`version`, `per_run_usd`, `per_session_usd`, `per_project_usd`, `notes`; `null`/absent = uncapped):

```json
{ "version": 1, "per_run_usd": 2, "per_session_usd": 5, "per_project_usd": 10, "notes": "team guard" }
```

Exit codes: 0 = within all caps, 1 = bad config / unpriced model, 2 = cap breach (halt). `--estimate-only` prints the estimate and decision without ever writing. The core API is headless: `parseBudgetConfig`, `validateBudgetConfig`, `estimateRunCost`, `sumSpend`, `checkBudget` and `formatBudgetDecision` are exported from `modelreceipt-core` — config in, decisions out, no fs, no clock.

## Bench harness: `mr bench`

Run the same task across a model matrix and get an auditable scorecard. The task file is hashed (SHA-256) so every row shares one `taskHash`; each cell produces a schema-valid receipt appended to the ledger, linked by `run_id`.

```bash
# Mock provider by default — deterministic, offline, no keys needed
node dist/src/cli/mr.js bench --task task.txt --models claude-3-5-haiku,gpt-5,gpt-5-mini

# Machine-readable output (progress goes to stderr)
node dist/src/cli/mr.js bench --task task.txt --models gpt-5 --json

# Custom pricing table, custom ledger, dry run (no ledger writes)
node dist/src/cli/mr.js bench --task task.txt --models gpt-5 --table my-prices.json --ledger out.jsonl --dry-run
```

The task file may be plain text or JSON (`{ "name": "haiku", "task": "..." }`); the hash always covers the raw file bytes. The scorecard shows per-model cost (priced locally against the versioned table), latency, TTFT, tokens, quality, status, and the derived metrics ($ per accepted change, $ per passing test, tokens per diff line). Below the table it prints the **Pareto frontier** over cost/latency/quality (a row is on the frontier when no other row is at-least-as-good on all three with a strict improvement on one) and the **winner** (highest quality, tie-broken by cost then latency). A failing cell never sinks the bench — it stays in the scorecard with status `failure`.

The core API is headless: `parseTaskFile`, `mockProvider`, `runBench`, `paretoFrontier`, `pickWinner`, `formatScorecard` and `stringifyScorecard` are exported from `modelreceipt-core`. Providers are injectable (`BenchProvider`), so real keys can be wired in later without touching the harness.

## Dashboard: `mr report`

`mr report --html out/receipts.html` generates ONE self-contained HTML file from the ledger: no server, no uploads, no external assets — open it straight from `file://`.

```bash
# From a ledger (plus any bench scorecards saved with `mr bench --out`)
node dist/src/cli/mr.js bench --task task.txt --models gpt-5,gpt-5-mini --out score.json
node dist/src/cli/mr.js report --html out/receipts.html --scorecard score.json

# Open it (no server needed)
xdg-open out/receipts.html   # or: file:///abs/path/out/receipts.html
```

What the dashboard carries:

- **date / model / agent filters** — dropdowns that recompute the summary cards, receipts table, silent-switch list and explanations live, entirely client-side
- **derived metrics** — total cost, $ per accepted change, $ per passing test, tokens per diff line, success/failure counts, silent-switch count
- **receipts table** — one row per receipt with the cache-split token total, cost, latency, outcome (exit code), per-receipt $/change, $/test and tok/line, plus notes (accepted, retries, fallbacks, test counts)
- **silent-switch list** — every receipt where `requested_model != actual_model`, with the plain-language "why it cost this" line
- **bench leaderboard** — embedded scorecards with PARETO / WINNER badges and the winner line
- **"why it cost this"** — the same explanations `mr why` prints (silent switch, retries, fallbacks, cache rewrite after idle gap)

Flags: `--html <path>` (required; positional form `mr report out.html` also works), `--scorecard <path>` (repeatable; JSON from `mr bench --out`), plus the usual `--ledger`. A missing ledger produces an empty dashboard, not an error; corrupt/out-of-schema lines are skipped with a note (run `mr verify` for those). The file embeds its data as JSON with `<` escaped, so receipt content can never break out of the page.

The core API is headless: `buildReportData(receipts, scorecards)` → a serialisable `ReportData` blob, `renderDashboardHtml(data)` → the HTML string, and `generateDashboard(options)` for both in one call — no filesystem, no DOM. `isAcceptedChange(receipt)` exposes the accepted-change rule (successful outcome + non-empty captured git diff).

## Privacy: hashing, redaction and `mr doctor`

Privacy by default, three guarantees:

1. **Prompt hashing** — prompt text is never stored. Every ingest path (adapters, `mr emit`) hashes the prompt with sha256 into `prompt_hash` and drops the text. `--no-store-prompts` makes the default explicit and stamps `policy.store_prompts = false`; `--store-prompts` is the opt-in that stamps `true` (the two flags are mutually exclusive).
2. **Allowlist redaction** — free-text fields (currently `outcome.tests.command`) are checked against an allowlist: text matching a rule survives, everything else becomes `[redacted]` (the replacement never echoes the original). Without `--redact-allowlist <path>` a built-in default applies (bare `npm`/`pnpm`/`yarn`/`vitest`/`jest`/`node`/`python` test commands and `git` plumbing only — URLs, absolute paths and arbitrary shell are redacted). The allowlist file is a JSON array of `{name, pattern}` objects.
3. **No outbound network** — `mr doctor` installs a guard around the process-wide `fetch` / `http` / `https` entry points, runs an ingest + report cycle under it, and asserts zero outbound calls were made. It also scans the ledger for raw prompt text (`prompt`, `prompt_text`, `promptText`, `messages` fields, or unparseable lines). Exit code 0 when all checks pass, 2 when any fails.

```bash
node dist/src/cli/mr.js ingest session.jsonl --no-store-prompts
node dist/src/cli/mr.js emit --redact-allowlist allowlist.json < payload.json
node dist/src/cli/mr.js doctor --ledger .modelreceipt/receipts.jsonl
# mr doctor:
#   PASS  no_outbound_network: 0 outbound network calls during ingest/report
#   PASS  no_prompt_text_in_ledger: 12 ledger line(s), 0 prompt-text leaks
#   OK: privacy checks all passed.
```

The core API is headless: `hashPrompt(text)`, `stripPromptText(payload)`, `redactAllowlisted(text, rules)`, `redactReceipt(receipt, rules)`, `createNetworkGuard()` (install/restore/reset, records and rejects every attempt), `scanLedgerForPromptText(path)`, `runDoctor(options)` and `formatDoctorReport(report)` — all exported from `modelreceipt-core`.

## Turn it into a plugin

The core ships as a headless npm package, `modelreceipt-core` (`package.json` `exports["."]` → `dist/src/core/index.js`). It has **no DOM, no CLI and no filesystem-path assumptions** — every function takes data in and returns data out; paths, clocks, command runners and id factories are injected by the caller. The `mr` CLI and the HTML dashboard are thin wrappers over exactly this API, so a plugin (VS Code extension, web app, CI job) can depend only on the core.

### Core API surface

| Area | Exports (from `modelreceipt-core`) |
| --- | --- |
| Schema | `validateReceipt`, `parseReceipt`, `RECEIPT_SCHEMA_VERSION`, `SchemaValidationError`, types `Receipt`, `TokenSplit`, `Outcome`, `Policy` |
| Ledger | `appendReceipt`, `appendReceipts`, `readLedger`, `verifyLedger`, `parseLedgerContent`, `formatVerifyReport` (content in / lines out; the caller owns the file) |
| Pricing | `parsePricingTable`, `validatePricingTable`, `loadPricingTable`, `lookupModel`, `findModelAcrossProviders`, `isEffectiveOn`, `checkPricingTable`, `DEFAULT_PRICING_TABLE` |
| Cost | `computeCost`, `computeCostForModel`, `stampReceiptCost`, `roundUsd`, `formatUsd`, `formatCostBreakdown` |
| Adapters | `ADAPTERS`, `detectAdapter`, `claudeCodeAdapter`, `codexCliAdapter`, `openCodeAdapter`, `cursorAdapter` — pure: log text in, receipt drafts + issues out |
| Emit / proxy | `emitFromText`, `emitBatch`, `parseEmitPayloads`, `tokensFromUsage`; `startProxy`, `usageFromResponse`, `usageFromSseStream` |
| Outcome capture | `captureOutcome`, `parseShortstat`, `parseTestOutput`, `spawnCommand`, `spawnGit` — runners injectable, so no subprocesses are required |
| Explanations | `explainReceipt`, `explainLedger`, `detectSilentSwitch`, `detectRetries`, `detectFallbacks`, `detectCacheRewriteAfterIdleGap`, `formatExplanations` |
| Budget guard | `parseBudgetConfig`, `validateBudgetConfig`, `estimateRunCost`, `sumSpend`, `checkBudget`, `formatBudgetDecision`, `DEFAULT_BUDGET_CONFIG` |
| Bench | `parseTaskFile`, `runBench`, `mockProvider`, `paretoFrontier`, `pickWinner`, `formatScorecard`, `stringifyScorecard` — providers injectable (`BenchProvider`) |
| Report | `buildReportData`, `renderDashboardHtml`, `generateDashboard`, `isAcceptedChange` — data in, HTML string out |
| Privacy | `hashPrompt`, `stripPromptText`, `redactAllowlisted`, `redactReceipt`, `createNetworkGuard`, `scanLedgerForPromptText`, `runDoctor`, `formatDoctorReport`, `DEFAULT_REDACTION_ALLOWLIST` |

### VS Code extension wiring

A VS Code extension depends only on `modelreceipt-core` and reuses everything the CLI does:

1. **Commands** — register `mr.receiptToday` (read the ledger via `readLedger`, filter to today, show totals with `formatUsd`), `mr.bench` (call `runBench` with `mockProvider` or a real `BenchProvider`, render `formatScorecard` into an output channel) and `mr.cap` (load the budget config with `parseBudgetConfig`, run `checkBudget`, surface `formatBudgetDecision` as a warning message).
2. **Dashboard in a WebviewPanel** — call `generateDashboard({ receipts })`, write the HTML to a temp file (or pass the string through), and load it with `webview.asWebviewUri(vscode.Uri.file(htmlPath))` so it renders inside the panel with no server.
3. **Live session spend** — a `StatusBarItem` fed by a `FileSystemWatcher` on the ledger file: on change, re-read with `readLedger`, sum `cost_usd` with `sumSpend`, and update the status bar text.
4. **Terminal task** — contribute a task that prefixes shell commands with `mr run --`, e.g. `mr run --model claude-sonnet-4-5 --tests "npm test" -- <your command>`, so every terminal run gets an outcome receipt.
5. **Settings → caps** — map extension settings (`modelreceipt.cap.perRunUsd`, `perSessionUsd`, `perProjectUsd`) onto the core budget config: `parseBudgetConfig(JSON.stringify({ version: 1, ...settings }))`, then `checkBudget` before launching any agent task.

Minimal sketch:

```ts
import * as vscode from "vscode";
import {
  readLedger, sumSpend, formatUsd, generateDashboard,
} from "modelreceipt-core";

const ledgerPath = ".modelreceipt/receipts.jsonl";         // path injected by the extension

async function validReceipts() {
  const lines = await readLedger(ledgerPath);              // async; classifies each line
  return lines.filter((l) => l.status === "valid").map((l) => l.receipt!);
}

export function activate(context: vscode.ExtensionContext) {
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  const refresh = async () => {
    const receipts = await validReceipts();
    bar.text = `$(credit-card) ${formatUsd(sumSpend(receipts, null, null).project)}`;
    bar.show();
  };
  context.subscriptions.push(
    bar,
    vscode.workspace.createFileSystemWatcher("**/.modelreceipt/receipts.jsonl", refresh, refresh, refresh),
    vscode.commands.registerCommand("mr.receiptToday", refresh),
    vscode.commands.registerCommand("mr.dashboard", async () => {
      const html = generateDashboard({ receipts: await validReceipts() }); // HTML string
      const panel = vscode.window.createWebviewPanel("mr", "ModelReceipt", vscode.ViewColumn.Beside, {});
      panel.webview.html = html;                            // or write to a temp file + asWebviewUri
    }),
  );
}
```

The same pattern works for any host: the core never touches `process.cwd()`, `fetch` or the DOM, so a browser extension, a CI step or a web app can embed it unchanged.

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