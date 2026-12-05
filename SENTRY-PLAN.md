# ModelReceipt

> A local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency, and a bound outcome (exit code, tests, git diff) — so model choice becomes auditable, comparable and defensible instead of buried in chat logs.

Task: ModelReceipt: local-first model receipt per AI run with provider, tokens, cost, latency and outcome; better than chat logs by making model choice auditable and comparable #productivity #vscode #web _(idea from Jarvis)_

## Why it is better than what exists
- Raw chat logs / session transcripts: cost, model and retries are buried in prose and unqueryable
- agent-receipt: excellent cache economics and hard caps, but no outcome binding and no cross-model comparison
- prompt-receipts: multi-model prompt runs, but no per-run outcome, no cache split, no budget guard
- CoalFace receipts: a single end-of-swarm summary, not a per-model auditable trail
- ioannisCC/receipts: borrows its verdict/evidence framing, but it audits vendor marketing, not your own runs
- Provider billing dashboards: lagging, aggregate-only, no per-run outcome, no local control or reproducibility

## Features
- Append-only JSONL receipt ledger with schema versioning, atomic writes and `mr verify` integrity check
- Receipt schema binds provider, requested vs actual model, tokens (fresh / cache-read / cache-write / reasoning / output), cost, TTFT + total latency, retries, fallbacks and outcome
- Versioned local pricing table ($/Mtok per model with cache multipliers) — cost is computed locally and stamped with the table version so any number can be recomputed later
- Outcome capture via `mr run -- <cmd>`: wall time, exit code, git diff stats and an optional test command, linked to the receipt by run_id
- Derived metrics no other tool has: $ per accepted change, $ per passing test, tokens per diff line, cost-per-outcome leaderboard
- Silent model-switch detection (requested != actual) and cache-rewrite-after-idle-gap heuristics, rendered as plain-language 'why it cost this' lines
- Adapters for Claude Code, Codex CLI, OpenCode, Cline and a Cursor hook, plus a generic `mr emit` stdin API
- Local OpenAI-compatible proxy (`mr proxy`) that records a receipt for any SDK/agent call without a paid service in the loop
- Budget guard: pre-flight cost estimate, per-run / per-session / per-project hard caps that stop with an evidence receipt
- `mr bench` comparison harness: same task hash across a model matrix, producing a scorecard and a cost/latency/quality Pareto frontier
- Privacy by default: prompts are hashed not stored, optional allowlist redaction, `--no-store-prompts`, and `mr doctor` proving zero network calls
- Single self-contained HTML dashboard generated from the ledger (opens over file://, no server, no uploads)

## Stack
TypeScript / Node 20+, zero runtime dependencies in core (node:fs, node:sqlite optional, hand-rolled validator), JSONL ledger on disk, vitest for tests, static HTML+vanilla JS dashboard, no paid services required

## Becoming a plugin
Core ships as a headless npm package `modelreceipt-core` (ledger, pricing, cost engine, adapters, outcome capture, bench) with no DOM, no CLI and no filesystem-path assumptions — paths are injected. The CLI and the HTML dashboard are thin wrappers over that API. To wrap as a VS Code extension: depend only on `modelreceipt-core`, register commands (`mr.receiptToday`, `mr.bench`, `mr.cap`), render the generated dashboard in a WebviewPanel via `asWebviewUri`, show live session spend in a StatusBarItem fed by the ledger watcher, add a terminal task that prefixes shell commands with `mr run --`, and read caps from extension settings that map to the core budget-guard config.

## Steps
- [x] 1. Scaffold the repo: `npm init -y`, tsconfig, vitest, src/core, src/adapters, src/cli, src/web, fixtures/; add `npm test` and `npm run build` scripts and make one placeholder test pass
- [x] 2. Define the receipt schema (id, ts, run_id, agent, provider, requested_model, actual_model, token split, cost_usd, price_table_version, latency_ms, ttft_ms, retries, outcome, policy, prompt_hash, git_sha) with a hand-rolled validator and golden-fixture tests
- [x] 3. Implement the append-only JSONL ledger with atomic write-temp-then-rename, schema-version stamping and an `mr verify` command that reports corrupt or out-of-schema lines
- [x] 4. Build the versioned local pricing table (providers.json with $/Mtok, cache read/write multipliers, effective dates) plus `mr price <model>` lookup and `mr price check` that flags stale or missing entries offline
- [x] 5. Implement the cost engine: fresh / cache-read / cache-write / reasoning / output split, currency rounding, price-table version stamping, and unit tests against published Anthropic and OpenAI pricing examples
- [x] 6. Write the Claude Code, Codex CLI and OpenCode session-log adapters that normalise existing logs into receipts, tested against committed fixture logs (`mr ingest --dry-run` prints counts)
- [x] 7. Add the Cursor hook and a generic `mr emit` stdin JSON API, then a local OpenAI-compatible proxy (`mr proxy --port 8787`) that records a receipt for every upstream call it forwards
- [x] 8. Implement outcome capture: `mr run -- <cmd>` records wall time, exit code, `git diff --shortstat` before/after and an optional `--tests <cmd>`, linking the outcome to the receipt by run_id
- [x] 9. Add silent-switch detection, retry/fallback detection and the cache-rewrite-after-idle-gap heuristic, emitting plain-language 'why it cost this' explanation lines with a test per heuristic
- [x] 10. Implement the budget guard: pre-flight cost estimate, per-run / per-session / per-project caps in a config file, and a hard stop that writes an evidence receipt explaining the halt
- [x] 11. Build `mr bench --task <file> --models a,b,c` to run the same task hash across a model matrix (mock provider by default, real keys optional) and emit a scorecard plus cost/latency/outcome Pareto frontier
- [x] 12. Generate the dashboard: `mr report --html out/receipts.html` producing one self-contained file with date/model/agent filters, cost-per-accepted-change, silent-switch list and the bench leaderboard; verify it opens with `file://`
- [x] 13. Add the privacy layer: prompt hashing by default, `--no-store-prompts`, allowlist redaction, and `mr doctor` that asserts no outbound network calls were made during ingest or report
- [ ] 14. Write the README: install, quickstart, adapter table, receipt schema, pricing override, bench usage, and a 'Turn it into a plugin' section documenting the headless core API and the VS Code extension wiring
