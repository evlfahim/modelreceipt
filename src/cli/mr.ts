#!/usr/bin/env node
/**
 * `mr` CLI placeholder.
 *
 * Real subcommands (verify, price, ingest, run, bench, report, doctor,
 * proxy, emit) are implemented in later steps. This entry point exists so
 * the package bin resolves and the scaffold builds cleanly.
 */
import { coreIdentity } from "../core/index.js";

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--version" || args[0] === "-v") {
  console.log(coreIdentity());
} else {
  console.error(`mr: unknown command "${args[0]}" (commands land in later steps)`);
  process.exitCode = 1;
}