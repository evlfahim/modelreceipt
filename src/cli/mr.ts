#!/usr/bin/env node
/**
 * `mr` CLI.
 *
 * Thin wrapper over modelreceipt-core. Implemented subcommands:
 *   mr verify [--ledger <path>]        verify the JSONL receipt ledger
 *   mr price <model> [--provider <p>]  look up local pricing for a model
 *   mr price check [--table <path>]    flag stale/missing pricing entries
 *
 * Remaining subcommands (ingest, run, bench, report, doctor, proxy,
 * emit) land in later steps.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { coreIdentity } from "../core/index.js";
import { formatVerifyReport, verifyLedger } from "../core/ledger.js";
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
    } else if (!arg.startsWith("-")) {
      if (command === undefined) {
        command = arg;
      } else if (command === "price" && subcommand === undefined) {
        subcommand = arg;
      }
    }
  }
  return { command, subcommand, ledgerPath, tablePath, provider, staleDays, now, help };
}

function usage(): string {
  return [
    "Usage: mr <command> [options]",
    "",
    "Commands:",
    `  verify [--ledger <path>]          Verify the receipt ledger (default: ${DEFAULT_LEDGER})`,
    "  price <model> [--provider <p>]    Look up local pricing for a model",
    "  price check [options]             Flag stale or missing pricing entries (offline)",
    "",
    "Options:",
    "  --table <path>                    Pricing table (default: .modelreceipt/providers.json, else bundled)",
    "  --provider <p>                    Restrict price lookup to one provider",
    "  --stale-days <n>                  Table staleness threshold for `price check` (default: 90)",
    "  --now <YYYY-MM-DD>                Override today for `price check` (testing)",
    "  --version, -v                     Print package identity",
    "  --help, -h                        Print this help",
    "",
    "More commands (ingest, run, bench, report, doctor, proxy, emit) land in later steps.",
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