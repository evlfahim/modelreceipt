# ModelReceipt

Local-first ledger that stamps one verifiable receipt per AI run — provider, model actually used, cache-split tokens, cost, latency, and a bound outcome (exit code, tests, git diff) — so model choice becomes auditable, comparable and defensible instead of buried in chat logs.

## Status

Step 1 of the build plan: repository scaffold (TypeScript + vitest, zero runtime dependencies).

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