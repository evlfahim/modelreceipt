# ModelReceipt

**One verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency and a bound outcome — stamped into a local, append-only ledger so model choice becomes auditable, comparable and defensible instead of buried in chat logs.**

Everything runs locally: the ledger is a JSONL file on disk, costs are computed against a versioned local pricing table, and `mr doctor` proves no outbound network calls happen during ingest or report. No accounts, no paid services, no server. Zero runtime dependencies.

## Screenshots

No screenshots yet — generate one yourself in 30 seconds:

```bash
node dist/src/cli/mr.js bench --task task.txt --models claude-sonnet-4-5,gpt-5 --out score.json
node dist/src/cli/mr.js report --html out/receipts.html --scorecard score.json
xdg-open out/receipts.html   # one self-contained file, opens over file://
```

## Why ModelReceipt?

| Alternative | What it does well | What it misses |
| --- | --- | --- |
| Raw chat logs / session transcripts | Everything is recorded | Cost, model and retries are buried in prose and unqueryable |
| agent-receipt | Cache economics and hard caps | No outcome binding, no cross-model comparison |
| prompt-receipts | Multi-model prompt runs | No per-run outcome, no cache split, no budget guard |
| CoalFace receipts | End-of-swarm summary | A single summary, not a per-model auditable trail |
| ioannisCC/receipts | Verdict/evidence framing | Audits vendor marketing, not your own runs |
| Provider billing dashboards | Authoritative totals | Lagging, aggregate-only, no per-run outcome, no local control or reproducibility |
| **ModelReceipt** | **Per-run receipts with outcome binding (exit code, tests, git diff), local cache-split cost engine, silent-switch detection, budget guard, bench harness, privacy proof** | — |

## Features

- **Append-only JSONL ledger** with schema versioning, atomic write-temp-then-rename, and `mr verify` integrity checks that report corrupt or out-of-schema lines
- **Receipt schema** binds provider, requested vs actual model, token split (fresh / cache-read / cache-write / reasoning / output), cost, TTFT + total latency, retries, fallbacks and outcome
- **Versioned local pricing table** ($/Mtok per model with cache multipliers) — cost is computed locally and stamped with the table version, so any number can be recomputed later
- **Outcome capture** via `mr run -- <cmd>`: wall time, exit code, `git diff --shortstat` before/after and an optional `--tests <cmd>`, linked to the receipt by `run_id`
- **Derived metrics** no other tool has: $ per accepted change, $ per passing test, tokens per diff line, cost-per-outcome leaderboard
- **Silent model-switch detection** (requested ≠ actual), retry/fallback detection and cache-rewrite-after-idle-gap heuristics, rendered as plain-language "why it cost this" lines (`mr why`)
- **Adapters** for Claude Code, Codex CLI, OpenCode and a Cursor hook, plus a generic `mr emit` stdin JSON API
- **Local OpenAI-compatible proxy** (`mr proxy`) that records a receipt for any SDK/agent call without a paid service in the loop
- **Budget guard** (`mr cap`): pre-flight cost estimate, per-run / per-session / per-project hard caps that stop with an evidence receipt
- **Bench harness** (`mr bench`): the same task hash across a model matrix, producing a scorecard and a cost/latency/quality Pareto frontier
- **Privacy by default**: prompts are hashed not stored, allowlist redaction, `--no-store-prompts`, and `mr doctor` proving zero network calls
- **Single self-contained HTML dashboard** (`mr report --html`) generated from the ledger — opens over `file://`, no server, no uploads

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

## Run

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
xdg-open out/receipts.html

# 6. Prove privacy
node dist/src/cli/mr.js doctor
```

Receipts land in `.modelreceipt/receipts.jsonl` by default; every command takes `--ledger <path>` to override.

### Adapters

| Agent | Adapter | How receipts get in |
| --- | --- | --- |
| Claude Code | `claude-code` | `mr ingest <session.jsonl>` — parses `~/.claude/projects/...` JSONL logs |
| Codex CLI | `codex-cli` | `mr ingest <rollout.jsonl>` — parses rollout files (`session_meta` / `turn_context` / `token_count`) |
| OpenCode | `opencode` | `mr ingest <session.json>` — parses message-info JSON/JSONL |
| Cursor | `cursor` | `scripts/cursor-hook.mjs` wired into Cursor's `afterChatCompletion` hook, piping into `mr emit` |
| Anything else | generic | `mr emit` (stdin JSON), `mr proxy` (OpenAI-compatible recording proxy), `mr run -- <cmd>` (outcome binding) |

`mr ingest` auto-detects the adapter; force one with `--adapter <name>`.

### CLI reference

| Command | Purpose |
| --- | --- |
| `mr ingest <logs...>` | Normalise agent session logs into receipts (`--dry-run` prints counts only) |
| `mr emit` | Generic stdin JSON API for receipts from any script or hook |
| `mr proxy --port <n> --upstream <url>` | Local OpenAI-compatible recording proxy |
| `mr run -- <cmd>` | Wrap a command; bind exit code, git diff and tests to a receipt |
| `mr verify` | Ledger integrity check (corrupt / out-of-schema lines) |
| `mr why` | Plain-language "why it cost this" explanations |
| `mr price <model>` / `mr price check` | Pricing lookup and offline table health check |
| `mr cap` | Budget guard: caps, pre-flight estimates, evidence receipts on halt |
| `mr bench --task <file> --models a,b,c` | Same task across a model matrix; scorecard + Pareto frontier |
| `mr report --html <path>` | One self-contained dashboard file from the ledger |
| `mr doctor` | Privacy proof: no outbound network, no prompt text in the ledger |

## Tests

```bash
npm test           # vitest suite (457 tests across 22 files)
npm run typecheck  # type-check without emitting
npm run build      # compile TypeScript to dist/
npm run clean      # remove dist/
```

The suite covers the schema validator against golden fixtures, ledger atomicity and corruption handling, cost engine against published Anthropic/OpenAI pricing examples, every adapter against committed fixture logs (`fixtures/logs/`), outcome capture, all four "why it cost this" heuristics, budget caps, bench/Pareto logic, dashboard rendering, and the privacy layer including the network guard. Tests create their temp files in the OS temp folder and clean up.

Quick check:

```bash
npm test && npm run build
node dist/src/cli/mr.js --version   # prints modelreceipt-core@schema-v1
```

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

## License

MIT. See `SENTRY-PLAN.md` for the full 14-step build plan and `CHANGELOG.md` for release history.