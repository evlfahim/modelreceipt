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
 *   mr doctor [--ledger <path>]        privacy check: no network, no prompt text
 *
 * Remaining subcommands land in later steps.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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
import { CostEngineError, formatUsd } from "../core/cost.js";
import {
  DEFAULT_IDLE_GAP_MS,
  explainLedger,
  formatExplanations,
} from "../core/explain.js";
import {
  BudgetConfigError,
  DEFAULT_BUDGET_CONFIG,
  checkBudget,
  estimateRunCost,
  formatBudgetDecision,
  parseBudgetConfig,
  stringifyBudgetConfig,
} from "../core/budget.js";
import type { BudgetConfig } from "../core/budget.js";
import {
  BenchError,
  formatScorecard,
  parseTaskFile,
  runBench,
  stringifyScorecard,
} from "../core/bench.js";
import type { BenchResult } from "../core/bench.js";
import { generateDashboard, ReportError } from "../core/report.js";
import {
  DEFAULT_REDACTION_ALLOWLIST,
  formatDoctorReport,
  redactReceipt,
  runDoctor as runPrivacyDoctor,
} from "../core/privacy.js";
import type { DoctorCheck, RedactionRule } from "../core/privacy.js";
import { ADAPTERS, detectAdapter } from "../adapters/index.js";
import type { ReceiptDraft } from "../adapters/index.js";

const DEFAULT_LEDGER = ".modelreceipt/receipts.jsonl";
const DEFAULT_TABLE = ".modelreceipt/providers.json";
const DEFAULT_BUDGET_CONFIG_PATH = ".modelreceipt/budget.json";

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
  /** For `mr cap`: explicit budget-config path. */
  configPath: string | undefined;
  /** For `mr cap --check`: projected cost of the incoming run in USD. */
  capProjected: number;
  /** For `mr cap --check`: run_id of the current run (per-run cap scope). */
  capRunId: string | undefined;
  /** For `mr cap --check`: session prefix (per-session cap scope). */
  capSession: string | undefined;
  /** For `mr cap --check`: model id priced into the projection. */
  capModel: string | undefined;
  /** For `mr cap --check`: provider override for the projection. */
  capProvider: string | undefined;
  /** For `mr cap --check`: planned fresh input tokens. */
  capFreshInput: number | undefined;
  /** For `mr cap --check`: planned output tokens. */
  capOutput: number | undefined;
  /** For `mr cap --check`: planned cache-read tokens. */
  capCacheRead: number | undefined;
  /** For `mr cap --check`: planned cache-write tokens. */
  capCacheWrite: number | undefined;
  /** For `mr cap --check`: planned reasoning tokens. */
  capReasoning: number | undefined;
  /** For `mr cap --check`: print the estimate only, never write. */
  capEstimateOnly: boolean;
  /** For `mr bench`: path to the task file. */
  benchTask: string | undefined;
  /** For `mr bench`: comma-separated model matrix. */
  benchModels: string[];
  /** For `mr bench`: print the scorecard as JSON instead of text. */
  benchJson: boolean;
  /** For `mr bench`: write the scorecard JSON to this path. */
  benchOut: string | undefined;
  /** For `mr report`: output path for the self-contained HTML dashboard. */
  reportHtml: string | undefined;
  /** For `mr report`: bench scorecard JSON files to embed. */
  reportScorecards: string[];
  /** Privacy: explicit --no-store-prompts (hash prompts, never store text). */
  noStorePrompts: boolean;
  /** Privacy: explicit --store-prompts (opt-in; stamps policy.store_prompts). */
  storePrompts: boolean;
  /** Privacy: allowlist file for redaction (JSON array of {name, pattern}). */
  redactAllowlist: string | undefined;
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
  let configPath: string | undefined;
  let capProjected: number | undefined;
  let capRunId: string | undefined;
  let capSession: string | undefined;
  let capModel: string | undefined;
  let capProvider: string | undefined;
  let capFreshInput: number | undefined;
  let capOutput: number | undefined;
  let capCacheRead: number | undefined;
  let capCacheWrite: number | undefined;
  let capReasoning: number | undefined;
  let capEstimateOnly = false;
  let benchTask: string | undefined;
  const benchModels: string[] = [];
  let benchJson = false;
  let benchOut: string | undefined;
  let reportHtml: string | undefined;
  const reportScorecards: string[] = [];
  let noStorePrompts = false;
  let storePrompts = false;
  let redactAllowlist: string | undefined = undefined;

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
    } else if (arg === "--config") {
      const { value, next } = takeValue("--config", i);
      configPath = value;
      i = next;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--projected") {
      const { value, next } = takeValue("--projected", i);
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("mr: --projected requires a non-negative number of USD");
      }
      capProjected = n;
      i = next;
    } else if (arg.startsWith("--projected=")) {
      const n = Number(arg.slice("--projected=".length));
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("mr: --projected requires a non-negative number of USD");
      }
      capProjected = n;
    } else if (arg === "--run-id") {
      const { value, next } = takeValue("--run-id", i);
      capRunId = value;
      i = next;
    } else if (arg.startsWith("--run-id=")) {
      capRunId = arg.slice("--run-id=".length);
    } else if (arg === "--session") {
      const { value, next } = takeValue("--session", i);
      capSession = value;
      i = next;
    } else if (arg.startsWith("--session=")) {
      capSession = arg.slice("--session=".length);
    } else if (arg === "--cap-model") {
      const { value, next } = takeValue("--cap-model", i);
      capModel = value;
      i = next;
    } else if (arg.startsWith("--cap-model=")) {
      capModel = arg.slice("--cap-model=".length);
    } else if (arg === "--cap-provider") {
      const { value, next } = takeValue("--cap-provider", i);
      capProvider = value;
      i = next;
    } else if (arg.startsWith("--cap-provider=")) {
      capProvider = arg.slice("--cap-provider=".length);
    } else if (arg === "--fresh-input") {
      const { value, next } = takeValue("--fresh-input", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --fresh-input requires a non-negative integer");
      }
      capFreshInput = n;
      i = next;
    } else if (arg.startsWith("--fresh-input=")) {
      const n = Number(arg.slice("--fresh-input=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --fresh-input requires a non-negative integer");
      }
      capFreshInput = n;
    } else if (arg === "--output-tokens") {
      const { value, next } = takeValue("--output-tokens", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --output-tokens requires a non-negative integer");
      }
      capOutput = n;
      i = next;
    } else if (arg.startsWith("--output-tokens=")) {
      const n = Number(arg.slice("--output-tokens=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --output-tokens requires a non-negative integer");
      }
      capOutput = n;
    } else if (arg === "--cache-read") {
      const { value, next } = takeValue("--cache-read", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --cache-read requires a non-negative integer");
      }
      capCacheRead = n;
      i = next;
    } else if (arg.startsWith("--cache-read=")) {
      const n = Number(arg.slice("--cache-read=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --cache-read requires a non-negative integer");
      }
      capCacheRead = n;
    } else if (arg === "--cache-write") {
      const { value, next } = takeValue("--cache-write", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --cache-write requires a non-negative integer");
      }
      capCacheWrite = n;
      i = next;
    } else if (arg.startsWith("--cache-write=")) {
      const n = Number(arg.slice("--cache-write=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --cache-write requires a non-negative integer");
      }
      capCacheWrite = n;
    } else if (arg === "--reasoning-tokens") {
      const { value, next } = takeValue("--reasoning-tokens", i);
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --reasoning-tokens requires a non-negative integer");
      }
      capReasoning = n;
      i = next;
    } else if (arg.startsWith("--reasoning-tokens=")) {
      const n = Number(arg.slice("--reasoning-tokens=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("mr: --reasoning-tokens requires a non-negative integer");
      }
      capReasoning = n;
    } else if (arg === "--estimate-only") {
      capEstimateOnly = true;
    } else if (arg === "--task") {
      const { value, next } = takeValue("--task", i);
      benchTask = value;
      i = next;
    } else if (arg.startsWith("--task=")) {
      benchTask = arg.slice("--task=".length);
    } else if (arg === "--models") {
      const { value, next } = takeValue("--models", i);
      for (const m of value.split(",")) {
        if (m.trim() !== "") benchModels.push(m.trim());
      }
      i = next;
    } else if (arg.startsWith("--models=")) {
      for (const m of arg.slice("--models=".length).split(",")) {
        if (m.trim() !== "") benchModels.push(m.trim());
      }
    } else if (arg === "--json") {
      benchJson = true;
    } else if (arg === "--out") {
      const { value, next } = takeValue("--out", i);
      benchOut = value;
      i = next;
    } else if (arg.startsWith("--out=")) {
      benchOut = arg.slice("--out=".length);
    } else if (arg === "--html") {
      const { value, next } = takeValue("--html", i);
      reportHtml = value;
      i = next;
    } else if (arg.startsWith("--html=")) {
      reportHtml = arg.slice("--html=".length);
    } else if (arg === "--scorecard") {
      const { value, next } = takeValue("--scorecard", i);
      reportScorecards.push(value);
      i = next;
    } else if (arg.startsWith("--scorecard=")) {
      reportScorecards.push(arg.slice("--scorecard=".length));
    } else if (arg === "--no-store-prompts") {
      noStorePrompts = true;
    } else if (arg === "--store-prompts") {
      storePrompts = true;
    } else if (arg === "--redact-allowlist") {
      const { value, next } = takeValue("--redact-allowlist", i);
      redactAllowlist = value;
      i = next;
    } else if (arg.startsWith("--redact-allowlist=")) {
      redactAllowlist = arg.slice("--redact-allowlist=".length);
    } else if (arg === "--check") {
      // `--check` is the `mr cap` subcommand in flag form; it also works as
      // the positional `mr cap check`.
      if (command === undefined) command = "cap";
      if (command === "cap" && subcommand === undefined) subcommand = "check";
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
      } else if ((command === "price" || command === "cap") && subcommand === undefined) {
        subcommand = arg;
      } else if (command === "ingest") {
        paths.push(arg);
      } else if (command === "bench" && subcommand === undefined) {
        // Tolerate `mr bench <task-file>` positional form.
        benchTask ??= arg;
      } else if (command === "report" && reportHtml === undefined) {
        // Tolerate `mr report <out.html>` positional form.
        reportHtml = arg;
      } else if (command === "run" && runCommand === undefined) {
        // Tolerate `mr run <cmd> ...` without the `--` separator.
        runCommand = argv.slice(i).join(" ");
        break;
      }
    }
  }
  return { command, subcommand, ledgerPath, tablePath, provider, staleDays, now, paths, adapter, dryRun, emitAgent, proxyPort, proxyUpstream, runCommand, runTests, runModel, idleGapMs, configPath, capProjected, capRunId, capSession, capModel, capProvider, capFreshInput, capOutput, capCacheRead, capCacheWrite, capReasoning, capEstimateOnly, benchTask, benchModels, benchJson, benchOut, reportHtml, reportScorecards, noStorePrompts, storePrompts, redactAllowlist, help } as ParsedArgs;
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
    "  cap [--check] [options]           Show/set budget caps; --check pre-flights a run",
    "  bench --task <f> --models a,b,c   Run one task across a model matrix (mock by default)",
    "  report --html <out.html>          Generate the self-contained HTML dashboard",
    "  doctor [--ledger <path>]          Privacy check: no network calls, no prompt text in the ledger",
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
    "  --config <path>                   Budget config for `cap` (default: .modelreceipt/budget.json)",
    "  --check                           Pre-flight a run against the caps (mr cap --check)",
    "  --projected <usd>                 Projected cost of the incoming run (mr cap --check)",
    "  --run-id <id>                     run_id scope for the per-run cap (mr cap --check)",
    "  --session <prefix>                run_id prefix scope for the per-session cap (mr cap --check)",
    "  --cap-model <id>                  Model priced into the projection (mr cap --check)",
    "  --cap-provider <p>                Provider override for the projection (mr cap --check)",
    "  --fresh-input <n>                 Planned fresh input tokens (mr cap --check)",
    "  --output-tokens <n>               Planned output tokens (mr cap --check)",
    "  --cache-read <n>                  Planned cache-read tokens (mr cap --check)",
    "  --cache-write <n>                 Planned cache-write tokens (mr cap --check)",
    "  --reasoning-tokens <n>            Planned reasoning tokens (mr cap --check)",
    "  --estimate-only                   Print the estimate only; never write (mr cap --check)",
    "  --task <file>                     Task file for `bench` (plain text or JSON with \"task\")",
    "  --models a,b,c                    Model matrix for `bench` (comma-separated)",
    "  --json                            Print the bench scorecard as JSON",
    "  --out <path>                      Write the bench scorecard JSON to a file",
    "  --html <path>                     Output path for `report` (self-contained HTML)",
    "  --scorecard <path>                Bench scorecard JSON to embed in `report` (repeatable)",
    "  --no-store-prompts                Privacy: hash prompts, never store prompt text (default)",
    "  --store-prompts                   Privacy: opt in to storing prompt text (stamped on policy)",
    "  --redact-allowlist <path>         JSON allowlist file for redaction: [{name, pattern}]",
    "  --version, -v                     Print package identity",
    "  --help, -h                        Print this help",
    "",
    "Privacy: prompts are hashed (sha256), never stored. `mr doctor` proves",
    "ingest and report made zero outbound network calls.",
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

/**
 * Resolves the prompt-storage policy from the privacy flags.
 *
 * Default (no flags): store_prompts = false — prompts are hashed, never
 * stored. --no-store-prompts makes the default explicit. --store-prompts is
 * the opt-in that stamps policy.store_prompts = true. The two flags are
 * mutually exclusive.
 */
function resolveStorePrompts(parsed: ParsedArgs): boolean {
  if (parsed.noStorePrompts && parsed.storePrompts) {
    throw new Error("mr: --no-store-prompts and --store-prompts are mutually exclusive");
  }
  return parsed.storePrompts;
}

/**
 * Loads a redaction allowlist file: a JSON array of {name, pattern} objects.
 * Returns undefined when no allowlist was requested. Throws on invalid files.
 */
async function loadRedactionAllowlist(path: string | undefined): Promise<RedactionRule[] | undefined> {
  if (path === undefined) return undefined;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const message = code === "ENOENT" ? `allowlist not found: ${path}` : `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`;
    throw new Error(`mr: ${message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`mr: invalid allowlist ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`mr: allowlist ${path} must be a JSON array of {name, pattern} objects`);
  }
  const rules: RedactionRule[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`mr: allowlist ${path} entry ${index} must be an object`);
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec["name"] === "string" ? rec["name"] : `rule-${index}`;
    const pattern = typeof rec["pattern"] === "string" ? rec["pattern"] : null;
    if (pattern === null) {
      throw new Error(`mr: allowlist ${path} entry ${index} needs a "pattern" string`);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      throw new Error(`mr: allowlist ${path} entry ${index} has an invalid pattern: ${err instanceof Error ? err.message : String(err)}`);
    }
    rules.push({ name, pattern: regex });
  });
  return rules;
}

/**
 * Applies allowlist redaction to receipt drafts (free-text fields only).
 * With no allowlist configured, the built-in default allowlist is used.
 */
function applyRedaction(drafts: ReceiptDraft[], allowlist: readonly RedactionRule[] | undefined): ReceiptDraft[] {
  const rules = allowlist ?? DEFAULT_REDACTION_ALLOWLIST;
  return drafts.map((draft) => redactReceipt(draft, rules));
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

  let allowlist: readonly RedactionRule[] | undefined;
  let storePrompts: boolean;
  try {
    allowlist = await loadRedactionAllowlist(parsed.redactAllowlist);
    storePrompts = resolveStorePrompts(parsed);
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
    // Privacy: prompt text found in the log is hashed by the adapter and
    // never stored; the policy is stamped from the CLI flags, and any
    // free-text field is allowlist-redacted before it reaches the ledger.
    const drafts = result.receipts.map((draft) => ({
      ...draft,
      policy: { ...draft.policy, store_prompts: storePrompts },
    }));
    allReceipts.push(...applyRedaction(drafts, allowlist));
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

  let storePrompts: boolean;
  let allowlist: readonly RedactionRule[] | undefined;
  try {
    storePrompts = resolveStorePrompts(parsed);
    allowlist = await loadRedactionAllowlist(parsed.redactAllowlist);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  let result;
  try {
    result = emitFromText(text, {
      pricingTable: table,
      // Privacy by default: prompt text is hashed, never stored. The flag
      // only controls the policy stamp; emit never keeps prompt text anyway.
      storePrompts,
    });
  } catch (err) {
    if (err instanceof EmitError) {
      console.error(`mr emit: [${err.code}] ${err.message}`);
      return 1;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  // Stamp the requested agent onto every draft, then apply allowlist
  // redaction to free-text fields (privacy: only allowlisted text survives).
  const drafts = applyRedaction(
    result.receipts.map((draft) => ({ ...draft, agent: parsed.emitAgent })),
    allowlist,
  );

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

/**
 * Loads the budget config.
 *
 * - Explicit --config path that exists: parse it (invalid JSON/schema throws).
 * - Explicit --config path that is missing:
 *     - show mode (`mr cap`): write the defaults there so the user has a
 *       file to edit.
 *     - check mode (`mr cap --check`): error — a pre-flight never writes.
 * - No --config: use the default file if present, else in-memory defaults.
 */
async function resolveBudgetConfig(
  configPath: string | undefined,
  options: { allowWrite: boolean },
): Promise<{ config: BudgetConfig; path: string; exists: boolean; wrote: boolean }> {
  const path = configPath ?? DEFAULT_BUDGET_CONFIG_PATH;
  if (existsSync(path)) {
    const text = await readFile(path, "utf8");
    return { config: parseBudgetConfig(text), path, exists: true, wrote: false };
  }
  if (configPath !== undefined) {
    if (!options.allowWrite) {
      throw new Error(`mr cap: budget config not found at ${path}`);
    }
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, stringifyBudgetConfig(DEFAULT_BUDGET_CONFIG), "utf8");
    return { config: DEFAULT_BUDGET_CONFIG, path, exists: true, wrote: true };
  }
  return { config: DEFAULT_BUDGET_CONFIG, path, exists: false, wrote: false };
}

/** Reads valid ledger receipts, tolerating a missing ledger. */
async function validReceipts(ledgerPath: string): Promise<Receipt[]> {
  if (!existsSync(ledgerPath)) return [];
  const lines = await readLedger(ledgerPath);
  const receipts: Receipt[] = [];
  for (const line of lines) {
    if (line.status === "valid" && line.receipt !== undefined) receipts.push(line.receipt);
  }
  return receipts;
}

async function runCap(parsed: ParsedArgs): Promise<number> {
  const isCheck = parsed.subcommand === "check";
  let resolved: { config: BudgetConfig; path: string; exists: boolean; wrote: boolean };
  try {
    resolved = await resolveBudgetConfig(parsed.configPath, { allowWrite: !isCheck });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const { config, path, exists, wrote } = resolved;

  // `mr cap` with no --check: show (or write) the config.
  if (!isCheck) {
    if (!exists || wrote) {
      console.log(`mr cap: no config at ${path}; wrote defaults (all caps uncapped)`);
    }
    console.log(`mr cap: ${path}`);
    console.log(`  per-run:     ${config.per_run_usd === null ? "uncapped" : `$${config.per_run_usd}`}`);
    console.log(`  per-session: ${config.per_session_usd === null ? "uncapped" : `$${config.per_session_usd}`}`);
    console.log(`  per-project: ${config.per_project_usd === null ? "uncapped" : `$${config.per_project_usd}`}`);
    if (config.notes !== null) console.log(`  notes:       ${config.notes}`);
    return 0;
  }

  // `mr cap --check`: pre-flight a run against the caps.
  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  // Projected cost: explicit --projected wins; otherwise estimate from the
  // planned token split for --cap-model against the pricing table.
  let projected = parsed.capProjected;
  if (projected === undefined && parsed.capModel !== undefined) {
    try {
      const estimate = estimateRunCost(
        table,
        parsed.capModel,
        {
          ...(parsed.capFreshInput !== undefined ? { fresh_input: parsed.capFreshInput } : {}),
          ...(parsed.capCacheRead !== undefined ? { cache_read_input: parsed.capCacheRead } : {}),
          ...(parsed.capCacheWrite !== undefined ? { cache_write_input: parsed.capCacheWrite } : {}),
          ...(parsed.capReasoning !== undefined ? { reasoning: parsed.capReasoning } : {}),
          ...(parsed.capOutput !== undefined ? { output: parsed.capOutput } : {}),
        },
        {
          ...(parsed.capProvider !== undefined ? { provider: parsed.capProvider } : {}),
        },
      );
      projected = estimate.estimated_usd;
      console.log(`mr cap: estimate for ${estimate.provider}/${estimate.model}: ${formatUsd(estimate.estimated_usd)} (table ${estimate.price_table_version})`);
    } catch (err) {
      if (err instanceof CostEngineError && err.code === "unknown_model") {
        console.error(`mr cap: cannot estimate — ${err.message}`);
        return 1;
      }
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  if (projected === undefined) projected = 0;

  let receipts: Receipt[];
  try {
    receipts = await validReceipts(parsed.ledgerPath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const decision = checkBudget({
    config,
    receipts,
    ...(parsed.capRunId !== undefined ? { runId: parsed.capRunId } : {}),
    ...(parsed.capSession !== undefined ? { sessionPrefix: parsed.capSession } : {}),
    projectedCostUsd: projected,
    ...(parsed.capModel !== undefined ? { model: parsed.capModel } : {}),
    ...(parsed.capProvider !== undefined ? { provider: parsed.capProvider } : {}),
  });

  console.log(`mr cap --check: ${path}${exists ? "" : " (defaults — no config file)"}`);
  console.log(formatBudgetDecision(decision));

  if (parsed.capEstimateOnly) {
    return decision.allowed ? 0 : 2;
  }

  if (!decision.allowed && decision.evidence !== null) {
    try {
      await appendReceipts(parsed.ledgerPath, [decision.evidence]);
      console.log(`  halt recorded: evidence receipt appended to ${parsed.ledgerPath}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  return decision.allowed ? 0 : 2;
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

async function runBenchCommand(parsed: ParsedArgs): Promise<number> {
  if (parsed.benchTask === undefined) {
    console.error("mr bench: missing task. Try: mr bench --task <file> --models a,b,c");
    return 1;
  }
  if (parsed.benchModels.length === 0) {
    console.error("mr bench: missing models. Try: mr bench --task <file> --models a,b,c");
    return 1;
  }

  let taskText: string;
  try {
    taskText = await readFile(parsed.benchTask, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const message =
      code === "ENOENT" ? `task file not found: ${parsed.benchTask}` : `cannot read ${parsed.benchTask}: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`mr bench: ${message}`);
    return 1;
  }

  let table: PricingTable;
  try {
    table = await resolveTable(parsed.tablePath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  let result;
  try {
    result = await runBench({
      task: parseTaskFile(taskText),
      models: parsed.benchModels,
      pricingTable: table,
    });
  } catch (err) {
    if (err instanceof BenchError) {
      console.error(`mr bench: [${err.code}] ${err.message}`);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }

  // With --json, stdout carries only the scorecard JSON; progress lines go
  // to stderr so the output stays pipeable.
  const note = (line: string): void => {
    if (parsed.benchJson) console.error(line);
    else console.log(line);
  };

  if (parsed.benchJson) {
    console.log(stringifyScorecard(result));
  } else {
    console.log(formatScorecard(result));
  }

  if (parsed.benchOut !== undefined) {
    try {
      const { mkdir, writeFile } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(parsed.benchOut), { recursive: true });
      await writeFile(parsed.benchOut, `${stringifyScorecard(result)}\n`, "utf8");
      note(`  scorecard: ${parsed.benchOut}`);
    } catch (err) {
      console.error(`mr bench: cannot write ${parsed.benchOut}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.dryRun) {
    note("  dry run: receipts not appended to the ledger");
    return 0;
  }

  try {
    await appendReceipts(parsed.ledgerPath, result.receipts);
    note(`  receipts: appended ${result.receipts.length} row receipt(s) to ${parsed.ledgerPath}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  return 0;
}

async function runReport(parsed: ParsedArgs): Promise<number> {
  if (parsed.reportHtml === undefined) {
    console.error("mr report: missing output. Try: mr report --html out/receipts.html [--scorecard score.json]");
    return 1;
  }

  // --- read the ledger (a missing ledger is an empty dashboard, not an error) ---
  let receipts: Receipt[] = [];
  let skipped = 0;
  if (existsSync(parsed.ledgerPath)) {
    let lines;
    try {
      lines = await readLedger(parsed.ledgerPath);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    for (const line of lines) {
      if (line.status === "valid" && line.receipt !== undefined) {
        receipts.push(line.receipt);
      } else {
        skipped += 1;
      }
    }
  } else {
    console.log(`mr report: no ledger at ${parsed.ledgerPath} (empty dashboard)`);
  }

  // --- read bench scorecards ---
  const scorecards: BenchResult[] = [];
  for (const path of parsed.reportScorecards) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const message =
        code === "ENOENT" ? `scorecard not found: ${path}` : `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`mr report: ${message}`);
      return 1;
    }
    try {
      const value: unknown = JSON.parse(text);
      if (
        typeof value !== "object" ||
        value === null ||
        !Array.isArray((value as Record<string, unknown>)["rows"])
      ) {
        throw new Error("not a bench scorecard (missing \"rows\")");
      }
      scorecards.push(value as BenchResult);
    } catch (err) {
      console.error(`mr report: invalid scorecard ${path}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  // --- render and write ---
  let html: string;
  try {
    html = generateDashboard({
      receipts,
      scorecards,
      skippedLines: skipped,
    });
  } catch (err) {
    if (err instanceof ReportError) {
      console.error(`mr report: [${err.code}] ${err.message}`);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }

  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(parsed.reportHtml), { recursive: true });
    await writeFile(parsed.reportHtml, html, "utf8");
  } catch (err) {
    console.error(`mr report: cannot write ${parsed.reportHtml}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  console.log(`mr report: wrote ${parsed.reportHtml}`);
  console.log(`  receipts: ${receipts.length} embedded${skipped > 0 ? `, ${skipped} corrupt/out-of-schema line(s) skipped (run \`mr verify\`)` : ""}`);
  console.log(`  scorecards: ${scorecards.length} embedded`);
  console.log(`  open it with: file://${resolve(parsed.reportHtml)}`);
  return 0;
}

/**
 * `mr doctor`: proves the privacy guarantees.
 *
 * Installs a network guard around an ingest + report cycle (the operations
 * that touch user data), asserts zero outbound network calls were made, and
 * scans the ledger for raw prompt text. Exit code 0 when all checks pass,
 * 2 when any fails.
 */
async function runDoctor(parsed: ParsedArgs): Promise<number> {
  let allowlist: readonly RedactionRule[] | undefined;
  try {
    allowlist = await loadRedactionAllowlist(parsed.redactAllowlist);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const extraChecks: DoctorCheck[] = [];
  if (parsed.redactAllowlist !== undefined) {
    extraChecks.push({
      id: "redaction_allowlist",
      ok: true,
      detail: allowlist !== undefined ? `${allowlist.length} allowlist rule(s) loaded from ${parsed.redactAllowlist}` : "allowlist loaded",
    });
  }

  let report;
  try {
    report = await runPrivacyDoctor({
      ledgerPath: parsed.ledgerPath,
      extraChecks,
      run: async () => {
        // Ingest cycle: read every log the user points at through the
        // adapters (pure, offline) under the network guard.
        for (const path of parsed.paths) {
          const content = await readFile(path, "utf8");
          const adapter = parsed.adapter !== undefined ? ADAPTERS.find((a) => a.id === parsed.adapter) : detectAdapter(content);
          if (adapter === undefined || adapter === null) {
            throw new Error(`no adapter for ${path}`);
          }
          adapter.ingest(content, {});
        }
        // Report cycle: read the ledger and render the dashboard in memory.
        if (existsSync(parsed.ledgerPath)) {
          const lines = await readLedger(parsed.ledgerPath);
          const receipts: Receipt[] = [];
          for (const line of lines) {
            if (line.status === "valid" && line.receipt !== undefined) receipts.push(line.receipt);
          }
          generateDashboard({ receipts, scorecards: [], skippedLines: 0 });
        }
      },
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  console.log(formatDoctorReport(report));
  return report.ok ? 0 : 2;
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
    case "cap":
      return runCap(parsed);
    case "bench":
      return runBenchCommand(parsed);
    case "report":
      return runReport(parsed);
    case "why":
      return runWhy(parsed);
    case "doctor":
      return runDoctor(parsed);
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