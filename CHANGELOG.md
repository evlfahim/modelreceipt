# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [0.1.0] — 2026-12-05

First release. A local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency and a bound outcome — so model choice becomes auditable, comparable and defensible. Zero runtime dependencies; Node.js 20+.

### Added

- **Receipt schema** (`src/core/schema.ts`): versioned schema (id, ts, run_id, agent, provider, requested vs actual model, token split — fresh / cache-read / cache-write / reasoning / output — cost_usd, price_table_version, latency_ms, ttft_ms, retries, fallbacks, outcome, policy, prompt_hash, git_sha) with a hand-rolled validator (`validateReceipt`, `parseReceipt`) and golden-fixture tests.
- **Append-only JSONL ledger** (`src/core/ledger.ts`): atomic write-temp-then-rename appends, schema-version stamping, and `mr verify` reporting corrupt or out-of-schema lines.
- **Versioned local pricing table** (`src/core/pricing.ts`): provider → model → $/Mtok with cache read/write multipliers and effective dates; `mr price <model>` lookup and offline `mr price check` flagging stale, not-yet-effective, stale-table and missing entries. Local override via `--table` or `.modelreceipt/providers.json`.
- **Cost engine** (`src/core/cost.ts`): fresh / cache-read / cache-write / reasoning / output split with deterministic currency rounding and price-table version stamping; unit-tested against published Anthropic and OpenAI pricing examples.
- **Session-log adapters** (`src/adapters/`): Claude Code, Codex CLI and OpenCode normalisers with auto-detection, tested against committed fixture logs; `mr ingest --dry-run` prints counts.
- **Cursor hook and generic emit API**: `scripts/cursor-hook.mjs` for Cursor's `afterChatCompletion` hook, plus `mr emit` reading JSON / JSONL payloads from stdin.
- **Local OpenAI-compatible proxy** (`src/core/proxy.ts`): `mr proxy --port 8787` records a receipt for every `/v1/chat/completions` call it forwards (streaming and non-streaming), with `/_mr/stats` and `/_mr/health` endpoints.
- **Outcome capture** (`src/core/run.ts`): `mr run -- <cmd>` records wall time, exit code, `git diff --shortstat` before/after and an optional `--tests <cmd>` (vitest/jest, pytest and `node --test` summaries parsed), linked to the receipt by run_id; `git_sha` stamped.
- **Explanations** (`src/core/explain.ts`): silent model-switch detection, retry/fallback detection and cache-rewrite-after-idle-gap heuristic, rendered as plain-language "why it cost this" lines via `mr why`.
- **Budget guard** (`src/core/budget.ts`): pre-flight cost estimate, per-run / per-session / per-project hard caps in a config file, and a hard stop that writes an evidence receipt explaining the halt (`mr cap`).
- **Bench harness** (`src/core/bench.ts`): `mr bench --task <file> --models a,b,c` runs one task hash across a model matrix (mock provider by default, real keys optional via injectable `BenchProvider`), emitting a scorecard plus cost/latency/quality Pareto frontier and winner.
- **Dashboard** (`src/core/report.ts`): `mr report --html out/receipts.html` generates one self-contained HTML file with date/model/agent filters, derived metrics ($ per accepted change, $ per passing test, tokens per diff line), silent-switch list and bench leaderboard; opens over `file://` with no server.
- **Privacy layer** (`src/core/privacy.ts`): prompt hashing by default, `--no-store-prompts`, allowlist redaction of free-text fields, and `mr doctor` asserting zero outbound network calls and no prompt text in the ledger.
- **Headless core package**: everything above is exported from `modelreceipt-core` with no DOM, no CLI and no filesystem-path assumptions — paths, clocks, runners and id factories are injected — so the CLI and dashboard are thin wrappers and the core can be embedded in a VS Code extension, CI job or web app.
- **CLI** (`src/cli/mr.ts`): `mr` binary with ingest, emit, proxy, run, verify, why, price, cap, bench, report and doctor commands.
- **Tests**: 457 vitest tests across 22 files covering schema, ledger, pricing, cost, adapters, emit, proxy, run, explain, budget, bench, report, privacy and the CLI.
- **Docs**: README with quickstart, adapter table, CLI reference, receipt schema, pricing override, bench usage and a "Turn it into a plugin" section documenting the headless core API and VS Code extension wiring.