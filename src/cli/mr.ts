#!/usr/bin/env node
/**
 * `mr` CLI.
 *
 * Thin wrapper over modelreceipt-core. Implemented subcommands:
 *   mr verify [--ledger <path>]   verify the JSONL receipt ledger
 *
 * Remaining subcommands (price, ingest, run, bench, report, doctor, proxy,
 * emit) land in later steps.
 */
import { pathToFileURL } from "node:url";

import { coreIdentity } from "../core/index.js";
import { formatVerifyReport, verifyLedger } from "../core/ledger.js";

const DEFAULT_LEDGER = ".modelreceipt/receipts.jsonl";

interface ParsedArgs {
  command: string | undefined;
  ledgerPath: string;
  help: boolean;
}

/** Parses argv into { command, ledgerPath, help }. Exported for tests. */
export function parseArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  let help = false;
  let ledgerPath = DEFAULT_LEDGER;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--ledger") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error("mr: --ledger requires a path argument");
      }
      command ??= "verify";
      ledgerPath = value;
      i += 1;
    } else if (arg.startsWith("--ledger=")) {
      command ??= "verify";
      ledgerPath = arg.slice("--ledger=".length);
    } else if (!arg.startsWith("-") && command === undefined) {
      command = arg;
    }
  }
  return { command, ledgerPath, help };
}

function usage(): string {
  return [
    "Usage: mr <command> [options]",
    "",
    "Commands:",
    `  verify [--ledger <path>]   Verify the receipt ledger (default: ${DEFAULT_LEDGER})`,
    "  --version, -v              Print package identity",
    "  --help, -h                 Print this help",
    "",
    "More commands (price, ingest, run, bench, report, doctor, proxy, emit) land in later steps.",
  ].join("\n");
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