#!/usr/bin/env node
/**
 * `mr` CLI.
 *
 * Thin wrapper over modelreceipt-core. Implemented subcommands:
 *   mr verify [--ledger <path>]        verify the JSONL receipt ledger
 *   mr price <model> [--provider <p>]  look up local pricing for a model
 *   mr price check [--table <path>]    flag stale/missing pricing entries
 *   mr ingest <log...> [--dry-run]     normalise agent session logs into receipts
 *   mr emit [--agent <name>]           normalise JSON payloads from stdin into receipts
 *   mr proxy --port <n> [--upstream]   local OpenAI-compatible recording proxy
 *
 * Remaining subcommands (run, bench, report, doctor) land in later steps.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { coreIdentity } from "../core/index.js";
import { appendReceipts, formatVerifyReport, readLedger, verifyLedger } from "../core/ledger.js";
import type { Receipt } from "../core/schema.js";
import { DEFAULT_PRICING_TABLE } from "../core/pricing-data.js";
import {
  checkPricingTable,
  findModelAcrossProviders,
  formatCheckReport,
  formatPriceLookup,
  lookupModelEffective,
  parsePricingTable,
} from "../core/pricing.js";
import type { PricingTable } from "../core/pricing.js";
import { emitFromText, EmitError } from "../core/emit.js";
import { startProxy } from "../core/proxy.js";
import { captureOutcome } from "../core/run.js";
import {
  DEFAULT_IDLE_GAP_MS,
  explainLedger,
  formatExplanations,
} from "../core/explain.js";
import { ADAPTERS, detectAdapter } from "../adapters/index.js";
import type { ReceiptDraft } from "../adapters/index.js";

const DEFAULT_LEDGER = ".modelreceipt/receipts.jsonl";
const DEFAULT_TABLE = ".modelreceipt/providers.json";

interface ParsedArgs {
  command: string | undefined;
  /** For `mr price`: the model id, or "check". */
  subcommand: string | undefined;
  ledgerPath: string;
  /** Explicit pricing-table path, or undefined to use the default/bundled table. */
  tablePath: string | undefined;
  provider: string | undefined;
  staleDays: number | undefined;
  /** Override "today" for check (YYYY-MM-DD); used by tests. */
  now: string | undefined;
  /** For `mr ingest`: log file paths. */
  paths: string[];
  /** Force one adapter for `mr ingest` (claude-code, codex-cli, opencode, cursor). */
  adapter: string | undefined;
  /** Print counts without writing to the ledger. */
  dryRun: boolean;
  /** For `mr emit`: agent name stamped onto receipts (default mr-emit). */
  emitAgent: string;
  /** For `mr proxy`: listen port (default 8787). */
  proxyPort: number;
  /** For `mr proxy`: upstream base URL. */
  proxyUpstream: string | undefined;
  /** For `mr run`: the command to wrap (after `--` or as trailing args). */
  runCommand: string | undefined;
  /** For `mr run`: optional test command run after the main command. */
  runTests: string | undefined;
  /** For `mr run`: model id stamped onto the receipt (default unmodelled). */
  runModel: string | undefined;
  /** For `mr why`: idle-gap threshold in ms for the cache-rewrite heuristic. */
  idleGapMs: number;
  help: boolean;
}

/** Parses argv into a ParsedArgs. Exported for tests. */
export function parseArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  let subcommand: string | undefined;
  let help = false;
  let ledgerPath = DEFAULT_LEDGER;
  let tablePath: string | undefined;
  let provider: string | undefined;
  let staleDays: number | undefined;
  let now: string | undefined;
  const paths: string[] = [];
  let adapter: string | undefined;
  let dryRun = false;
  let emitAgent = "mr-emit";
  let proxyPort = 8787;
  let proxyUpstream: string | undefined;
  let runCommand: string | undefined;
  let runTests: string | undefined;
  let runModel: string | undefined;
  let idleGapMs = DEFAULT_IDLE_GAP_MS;

  const takeValue = (flag: string, i: number): { value: string; next: number } => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`mr: ${flag} requires a value argument`);
    }
    return { value, next: i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--ledger") {
      const { value, next } = takeValue("--ledger", i);
      command ??= "verify";
      ledgerPath = value;
      i = next;
    } else if (arg.startsWith("--ledger=")) {
      command ??= "verify";
      ledgerPath = arg.slice("--ledger=".length);
    } else if (arg === "--table") {
      const { value, next } = takeValue("--table", i);
      tablePath = value;
      i = next;
    } else if (arg.startsWith("--table=")) {
      tablePath = arg.slice("--table=".length);
    } else if (arg === "--provider") {
      const { value, next } = takeValue("--provider", i);
      provider = value;
      i = next;
    } else if (arg.startsWith("--provider=")) {
      provider = arg.slice("--provider=".length);
    } else if (arg === "--stale-days") {
      const { value, next } = takeValue("--stale-days", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --stale-days requires a non-negative integer");
      }
      staleDays = n;
      i = next;
    } else if (arg.startsWith("--stale-days=")) {
      const n = Number(arg.slice("--stale-days=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --stale-days requires a non-negative integer");
      }
      staleDays = n;
    } else if (arg === "--now") {
      const { value, next } = takeValue("--now", i);
      now = value;
      i = next;
    } else if (arg.startsWith("--now=")) {
      now = arg.slice("--now=".length);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--adapter") {
      const { value, next } = takeValue("--adapter", i);
      adapter = value;
      i = next;
    } else if (arg.startsWith("--adapter=")) {
      adapter = arg.slice("--adapter=".length);
    } else if (arg === "--agent") {
      const { value, next } = takeValue("--agent", i);
      emitAgent = value;
      i = next;
    } else if (arg.startsWith("--agent=")) {
      emitAgent = arg.slice("--agent=".length);
    } else if (arg === "--port") {
      const { value, next } = takeValue("--port", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error("mr: --port requires an integer in 0..65535");
      }
      proxyPort = n;
      i = next;
    } else if (arg.startsWith("--port=")) {
      const n = Number(arg.slice("--port=".length));
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error("mr: --port requires an integer in 0..65535");
      }
      proxyPort = n;
    } else if (arg === "--upstream") {
      const { value, next } = takeValue("--upstream", i);
      proxyUpstream = value;
      i = next;
    } else if (arg.startsWith("--upstream=")) {
      proxyUpstream = arg.slice("--upstream=".length);
    } else if (arg === "--tests") {
      const { value, next } = takeValue("--tests", i);
      runTests = value;
      i = next;
    } else if (arg.startsWith("--tests=")) {
      runTests = arg.slice("--tests=".length);
    } else if (arg === "--model") {
      const { value, next } = takeValue("--model", i);
      runModel = value;
      i = next;
    } else if (arg.startsWith("--model=")) {
      runModel = arg.slice("--model=".length);
    } else if (arg === "--idle-gap") {
      const { value, next } = takeValue("--idle-gap", i);
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("mr: --idle-gap requires a non-negative number of milliseconds");
      }
      idleGapMs = n;
      i = next;
    } else if (arg.startsWith("--idle-gap=")) {
      const n = Number(arg.slice("--idle-gap=".length));
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("mr: --idle-gap requires a non-negative number of milliseconds");
      }
      idleGapMs = n;
    } else if (arg === "--") {
      // Everything after `--` is the wrapped command for `mr run`.
      const rest = argv.slice(i + 1).filter((a) => a !== undefined);
      if (rest.length > 0) {
        runCommand = rest.join(" ");
      }
      break;
    } else if (!arg.startsWith("-")) {
      if (command === undefined) {
        command = arg;
      } else if (command === "price" && subcommand === undefined) {
        subcommand = arg;
      } else if (command === "ingest") {
        paths.push(arg);
      } else if (command === "run" && runCommand === undefined) {
        // Tolerate `mr run <cmd> ...` without the `--` separator.
        runCommand = argv.slice(i).join(" ");
        break;
      }
    }
  }
  return { command, subcommand, ledgerPath, tablePath, provider, staleDays, now, paths, adapter, dryRun, emitAgent, proxyPort, proxyUpstream, runCommand, runTests, runModel, idleGapMs, help };
}

function usage(): string {
  return [
    "Usage: mr <command> [options]",
    "",
    "Commands:",
    `  verify [--ledger <path>]          Verify the receipt ledger (default: ${DEFAULT_LEDGER})`,
    "  price <model> [--provider <p>]    Look up local pricing for a model",
    "  price check [options]             Flag stale or missing pricing entries (offline)",
    "  ingest <log...> [options]         Normalise agent session logs into receipts",
    "  emit [--agent <name>]             Normalise JSON payloads from stdin into receipts",
    "  proxy [--port <n>] [options]      Local OpenAI-compatible recording proxy",
    "  run -- <cmd> [options]            Run a command and stamp an outcome receipt",
    "  why [--ledger <path>]             Explain 'why it cost this' per receipt",
    "",
    "Options:",
    "  --table <path>                    Pricing table (default: .modelreceipt/providers.json, else bundled)",
    "  --provider <p>                    Restrict price lookup to one provider",
    "  --stale-days <n>                  Table staleness threshold for `price check` (default: 90)",
    "  --now <YYYY-MM-DD>                Override today for `price check` (testing)",
    "  --adapter <name>                  Force an adapter for `ingest` (claude-code, codex-cli, opencode, cursor)",
    "  --dry-run                         Print ingest counts without writing to the ledger",
    "  --agent <name>                    Agent name for `emit` receipts (default: mr-emit)",
    "  --port <n>                        Listen port for `proxy` (default: 8787)",
    "  --upstream <url>                  Upstream base URL for `proxy` (default: https://api.openai.com)",
    "  --tests <cmd>                     Test command for `run`, executed after the main command",
    "  --model <id>                      Model id for `run` receipts (default: unmodelled)",
    "  --idle-gap <ms>                   Idle-gap threshold for `why` cache-rewrite heuristic (default: 300000)",
    "  --version, -v                     Print package identity",
    "  --help, -h                        Print this help",
    "",
    "More commands (bench, report, doctor) land in later steps.",
  ].join("\n");
}

/**
 * Resolves the pricing table: explicit --table path, else the default
 * override file if present, else the bundled table.
 */
async function resolveTable(tablePath: string | undefined): Promise<PricingTable> {
  const candidates = tablePath !== undefined ? [tablePath] : [DEFAULT_TABLE];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const text = await readFile(candidate, "utf8");
      return parsePricingTable(text);
    }
  }
  if (tablePath !== undefined) {
    throw new Error(`mr: pricing table not found at ${tablePath}`);
  }
  return DEFAULT_PRICING_TABLE;
}

/** Collects provider/model pairs used in the ledger, for `price check`. */
async function usedModelsFromLedger(ledgerPath: string): Promise<Array<{ provider: string; model: string }>> {
  const used: Array<{ provider: string; model: string }> = [];
  if (!existsSync(ledgerPath)) return used;
  const text = await readFile(ledgerPath, "utf8");
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (typeof value === "object" && value !== null) {
        const rec = value as Record<string, unknown>;
        const provider = rec["provider"];
        const actual = rec["actual_model"];
        const requested = rec["requested_model"];
        if (typeof provider === "string") {
          for (const model of [actual, requested]) {
            if (typeof model === "string") {
              const key = `${provider}\u0000${model}`;
              if (!seen.has(key)) {
                seen.add(key);
                used.push({ provider, model });
              }
            }
          }
        }
      }
    } catch {
      // Corrupt lines are `mr verify`'s job; ignore them here.
    }
  }
  return used;
}

async function runPrice(parsed: ParsedArgs): Promise<number> {
  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (parsed.subcommand === "check") {
    const usedModels = await usedModelsFromLedger(parsed.ledgerPath);
    const report = checkPricingTable(table, {
      now: parsed.now,
      staleDays: parsed.staleDays,
      usedModels,
    });
    console.log(formatCheckReport(report));
    return report.ok ? 0 : 2;
  }

  const model = parsed.subcommand;
  if (model === undefined) {
    console.error('mr price: missing model. Try: mr price <model> [--provider <p>] or `mr price check`');
    return 1;
  }

  const on = new Date().toISOString().slice(0, 10);
  if (parsed.provider !== undefined) {
    const found = lookupModelEffective(table, parsed.provider, model, on);
    if (found === null) {
      console.error(`mr price: no pricing entry for ${parsed.provider}/${model} in table ${table.version}`);
      return 1;
    }
    console.log(formatPriceLookup(found, table.version));
    return found.effective ? 0 : 2;
  }

  const matches = findModelAcrossProviders(table, model);
  if (matches.length === 0) {
    console.error(`mr price: no pricing entry for model "${model}" in table ${table.version}`);
    return 1;
  }
  let anyEffective = false;
  matches.forEach((match, index) => {
    if (index > 0) console.log("");
    const withEffective = { ...match, effective: match.pricing.effective_from <= on && (match.pricing.effective_until === null || on <= match.pricing.effective_until) };
    console.log(formatPriceLookup(withEffective, table.version));
    if (withEffective.effective) anyEffective = true;
  });
  return anyEffective ? 0 : 2;
}

async function runIngest(parsed: ParsedArgs): Promise<number> {
  if (parsed.paths.length === 0) {
    console.error("mr ingest: missing log path. Try: mr ingest <log.jsonl> [--dry-run] [--adapter <name>]");
    return 1;
  }

  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const on = new Date().toISOString().slice(0, 10);
  const allReceipts: ReceiptDraft[] = [];
  let totalLines = 0;
  let totalIssues = 0;
  const perFile: Array<{ path: string; agent: string; count: number; issues: number }> = [];

  for (const path of parsed.paths) {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const message = code === "ENOENT" ? `log not found: ${path}` : `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`mr ingest: ${message}`);
      return 1;
    }

    const adapter =
      parsed.adapter !== undefined
        ? ADAPTERS.find((a) => a.id === parsed.adapter)
        : detectAdapter(content);
    if (adapter === undefined || adapter === null) {
      const known = parsed.adapter !== undefined ? parsed.adapter : ADAPTERS.map((a) => a.id).join(", ");
      console.error(`mr ingest: no adapter for ${path} (known adapters: ${known})`);
      return 1;
    }

    const result = adapter.ingest(content, { pricingTable: table, pricingOn: on });
    totalLines += result.linesSeen;
    totalIssues += result.issues.length;
    allReceipts.push(...result.receipts);
    perFile.push({ path, agent: result.agent, count: result.receipts.length, issues: result.issues.length });

    for (const issue of result.issues) {
      const where = issue.line !== null ? `line ${issue.line}` : "log";
      console.error(`  [${result.agent}] ${where}: ${issue.code} — ${issue.message}`);
    }
  }

  // Print counts.
  console.log(`mr ingest: ${parsed.dryRun ? "dry run — " : ""}${allReceipts.length} receipt(s) from ${parsed.paths.length} log(s), ${totalLines} line(s) examined`);
  for (const entry of perFile) {
    console.log(`  ${entry.path}: ${entry.count} receipt(s) via ${entry.agent}, ${entry.issues} issue(s)`);
  }
  if (totalIssues > 0) {
    console.log(`  ${totalIssues} issue(s) reported above (unparseable lines, unknown models, ...)`);
  }

  if (parsed.dryRun) {
    return 0;
  }

  if (allReceipts.length === 0) {
    console.log("  nothing to append");
    return 0;
  }

  try {
    await appendReceipts(parsed.ledgerPath, allReceipts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  console.log(`  appended ${allReceipts.length} receipt(s) to ${parsed.ledgerPath}`);
  return 0;
}

/** Reads all of stdin as UTF-8 text. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runEmit(parsed: ParsedArgs): Promise<number> {
  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  let text: string;
  try {
    text = await readStdin();
  } catch (err) {
    console.error(`mr emit: cannot read stdin: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let result;
  try {
    result = emitFromText(text, {
      pricingTable: table,
      storePrompts: false,
    });
  } catch (err) {
    if (err instanceof EmitError) {
      console.error(`mr emit: [${err.code}] ${err.message}`);
      return 1;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  // Stamp the requested agent onto every draft.
  const drafts = result.receipts.map((draft) => ({ ...draft, agent: parsed.emitAgent }));

  for (const issue of result.issues) {
    const where = issue.index !== null ? `payload ${issue.index}` : "payload";
    console.error(`  [${where}] ${issue.code} — ${issue.message}`);
  }

  if (drafts.length === 0) {
    console.error(`mr emit: no receipts produced from ${result.payloadsSeen} payload(s)`);
    return 1;
  }

  if (parsed.dryRun) {
    console.log(`mr emit: dry run — ${drafts.length} receipt(s) from ${result.payloadsSeen} payload(s)`);
    return 0;
  }

  try {
    await appendReceipts(parsed.ledgerPath, drafts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  console.log(`mr emit: appended ${drafts.length} receipt(s) to ${parsed.ledgerPath}`);
  return 0;
}

async function runProxy(parsed: ParsedArgs): Promise<number> {
  const upstream = parsed.proxyUpstream ?? "https://api.openai.com";
  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  let server;
  try {
    server = await startProxy({
      upstream,
      ledgerPath: parsed.ledgerPath,
      pricingTable: table,
      port: parsed.proxyPort,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") {
      console.error(`mr proxy: port ${parsed.proxyPort} is already in use`);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }

  console.log(`mr proxy: listening on http://127.0.0.1:${server.port}/v1`);
  console.log(`  forwarding to: ${upstream}`);
  console.log(`  ledger:        ${parsed.ledgerPath}`);
  console.log("  point your SDK/agent baseURL here; every call gets a receipt.");
  console.log("  press Ctrl+C to stop.");

  const shutdown = (): void => {
    server
      .close()
      .then(() => {
        const stats = server.stats();
        console.log(`mr proxy: stopped after ${stats.calls} call(s), ${stats.recorded} receipt(s) recorded`);
        process.exitCode = 0;
      })
      .catch(() => {
        process.exitCode = 1;
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Keep the event loop alive until a signal arrives.
  await new Promise<void>(() => {
    // Intentionally never resolves; signals drive shutdown.
  });
  return 0;
}

async function runRun(parsed: ParsedArgs): Promise<number> {
  if (parsed.runCommand === undefined || parsed.runCommand.trim() === "") {
    console.error("mr run: missing command. Try: mr run -- <cmd> [--tests <cmd>] [--model <id>]");
    return 1;
  }

  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const result = await captureOutcome(parsed.runCommand, {
    ...(parsed.runTests !== undefined ? { testsCommand: parsed.runTests } : {}),
    ...(parsed.runModel !== undefined ? { model: parsed.runModel } : {}),
    pricingTable: table,
  });

  const { outcome, diffBefore, diffAfter, gitSha, tests } = result;

  // Human-readable summary of what was captured.
  console.log(`mr run: ${parsed.runCommand}`);
  console.log(`  run_id:  ${result.draft.run_id}`);
  console.log(`  status:  ${outcome.status} (exit ${outcome.exit_code === null ? "n/a" : outcome.exit_code}) in ${outcome.wall_time_ms} ms`);
  const fmtDiff = (d: typeof diffAfter): string =>
    d === null ? "not captured" : `${d.files} file(s), +${d.insertions}/-${d.deletions}`;
  console.log(`  git:     ${gitSha ?? "no repo"}  before: ${fmtDiff(diffBefore)}  after: ${fmtDiff(diffAfter)}`);
  if (tests !== null) {
    if (tests.summary !== null) {
      console.log(`  tests:   ${tests.summary.passed} passed, ${tests.summary.failed} failed of ${tests.summary.total} (exit ${tests.result.exitCode === null ? "n/a" : tests.result.exitCode})`);
    } else {
      console.log(`  tests:   ran \`${parsed.runTests}\`, exit ${tests.result.exitCode === null ? "n/a" : tests.result.exitCode} (no counts parsed)`);
    }
  }

  try {
    await appendReceipts(parsed.ledgerPath, [result.draft]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  console.log(`  receipt: appended to ${parsed.ledgerPath} (cost $${result.draft.cost_usd}, table ${result.draft.price_table_version})`);

  // Propagate the wrapped command's exit code; a failing run is a captured
  // outcome, but the shell should still see the failure.
  return outcome.exit_code ?? 1;
}

async function runWhy(parsed: ParsedArgs): Promise<number> {
  if (!existsSync(parsed.ledgerPath)) {
    console.error(`mr why: no ledger at ${parsed.ledgerPath} (nothing to explain yet)`);
    return 1;
  }
  let lines;
  try {
    lines = await readLedger(parsed.ledgerPath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const receipts: Receipt[] = [];
  let skipped = 0;
  for (const line of lines) {
    if (line.status === "valid" && line.receipt !== undefined) {
      receipts.push(line.receipt);
    } else {
      skipped += 1;
    }
  }

  const explanations = explainLedger(receipts, { idleGapMs: parsed.idleGapMs });
  console.log(`mr why: ${parsed.ledgerPath}`);
  console.log(`  receipts: ${receipts.length} examined, ${explanations.length} explanation(s)`);
  if (skipped > 0) {
    console.log(`  note: ${skipped} corrupt/out-of-schema line(s) skipped (run \`mr verify\`)`);
  }
  if (explanations.length > 0) {
    console.log(formatExplanations(explanations));
  } else {
    console.log(formatExplanations([]));
  }
  return 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === "--version" || args[0] === "-v") {
    console.log(coreIdentity());
    return 0;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(args);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (parsed.help) {
    console.log(usage());
    return 0;
  }

  if (parsed.command === undefined) {
    console.error("mr: missing command. Try: mr --help");
    return 1;
  }

  switch (parsed.command) {
    case "verify": {
      const report = await verifyLedger(parsed.ledgerPath);
      console.log(formatVerifyReport(report));
      return report.ok ? 0 : 2;
    }
    case "price":
      return runPrice(parsed);
    case "ingest":
      return runIngest(parsed);
    case "emit":
      return runEmit(parsed);
    case "proxy":
      return runProxy(parsed);
    case "run":
      return runRun(parsed);
    case "why":
      return runWhy(parsed);
    default:
      console.error(`mr: unknown command "${parsed.command}" (commands land in later steps)`);
      return 1;
  }
}

// Only run main() when this file is the entry point (not when imported by tests).
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}