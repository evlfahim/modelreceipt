/**
 * Outcome capture for `mr run -- <cmd>`.
 *
 * `mr run` wraps any command (typically an AI agent CLI) and stamps one
 * receipt for the run: wall time, exit code, `git diff --shortstat` stats
 * captured before and after the command, an optional test command, and the
 * git commit sha — all linked to the receipt by run_id.
 *
 * Design:
 *  - The command runner is injectable (`runCommand`), so tests never spawn
 *    real processes and the core stays free of platform assumptions.
 *  - Git capture is best-effort: outside a repo (or when git is missing)
 *    git_diff / git_sha are null and nothing fails.
 *  - The outcome is a pure schema value; building the receipt draft is pure
 *    too (ids/timestamps injectable). Only the CLI touches the ledger.
 *
 * Hand-rolled, no runtime dependencies.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { RECEIPT_SCHEMA_VERSION } from "./schema.js";
import type { GitDiffStats, Outcome, OutcomeStatus, Receipt, TestSummary, TokenSplit } from "./schema.js";
import { CostEngineError, computeCostForModel } from "./cost.js";
import type { PricingTable } from "./pricing.js";

/** A receipt with the schema version left unset (the ledger stamps it). */
export type ReceiptDraft = Omit<Receipt, "schema_version">;

/* ------------------------------------------------------------------ */
/* Command runner                                                      */
/* ------------------------------------------------------------------ */

/** Result of running one command. */
export interface CommandResult {
  /** Process exit code, or null when the process could not be spawned. */
  exitCode: number | null;
  /** Wall time in milliseconds. */
  wallTimeMs: number;
  /** Captured stdout. */
  stdout: string;
  /** Captured stderr. */
  stderr: string;
  /** True when the process was killed by a signal (status null + signal set). */
  signaled: boolean;
  /** Signal name when the process was killed by a signal. */
  signal: string | null;
}

/** Injectable command runner: run a shell command, capture everything. */
export type RunCommand = (command: string, cwd: string) => Promise<CommandResult>;

/**
 * Default runner: executes `command` through the system shell with stdio
 * piped (so test-output parsing can read it) while still echoing to the
 * user's terminal. Measures wall time.
 */
export const spawnCommand: RunCommand = (command, cwd) =>
  new Promise<CommandResult>((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, { shell: true, cwd });
    let stdout = "";
    let stderr = "";
    let signaled = false;
    let signal: string | null = null;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on("error", () => {
      resolve({
        exitCode: null,
        wallTimeMs: Date.now() - startedAt,
        stdout,
        stderr,
        signaled: true,
        signal: null,
      });
    });
    child.on("close", (code, sig) => {
      const wallTimeMs = Date.now() - startedAt;
      if (code === null) {
        signaled = true;
        signal = sig ?? null;
      }
      resolve({ exitCode: code, wallTimeMs, stdout, stderr, signaled, signal });
    });
  });

/* ------------------------------------------------------------------ */
/* Git capture                                                         */
/* ------------------------------------------------------------------ */

/** Injectable git runner: run a git command in cwd, return stdout or null. */
export type GitRunner = (args: string, cwd: string) => Promise<string | null>;

/**
 * Default git runner: spawns `git <args>` capturing stdout. Returns null on
 * any failure (not a repo, git missing, non-zero exit) so callers degrade
 * gracefully.
 */
export const spawnGit: GitRunner = (args, cwd) =>
  new Promise<string | null>((resolve) => {
    const child = spawn("git", args.split(" "), { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    let failed = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      resolve(code === 0 ? out : null);
    });
  });

/**
 * Parses `git diff --shortstat` output into stats.
 *
 * Examples:
 *   " 3 files changed, 12 insertions(+), 5 deletions(-)"
 *   " 1 file changed, 7 insertions(+)"
 *   "" (clean tree) -> null
 */
export function parseShortstat(text: string): GitDiffStats | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const files = /(\d+) files? changed?/.exec(trimmed);
  const insertions = /(\d+) insertion[s]?\(\+\)/.exec(trimmed);
  const deletions = /(\d+) deletion[s]?\(-\)/.exec(trimmed);
  if (files === null) return null;
  return {
    files: Number(files[1]),
    insertions: insertions !== null ? Number(insertions[1]) : 0,
    deletions: deletions !== null ? Number(deletions[1]) : 0,
  };
}

/**
 * Captures `git diff --shortstat` stats for the working tree, or null when
 * not in a repo / git is unavailable / the tree is clean.
 */
export async function captureGitDiff(runGit: GitRunner, cwd: string): Promise<GitDiffStats | null> {
  const out = await runGit("diff --shortstat", cwd);
  if (out === null) return null;
  return parseShortstat(out);
}

/** Captures the current HEAD commit sha (7-40 hex chars), or null. */
export async function captureGitSha(runGit: GitRunner, cwd: string): Promise<string | null> {
  const out = await runGit("rev-parse HEAD", cwd);
  if (out === null) return null;
  const sha = out.trim();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/* ------------------------------------------------------------------ */
/* Test-command parsing                                                */
/* ------------------------------------------------------------------ */

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Parses test-runner output into a TestSummary.
 *
 * Recognised formats (first match wins):
 *   - vitest / jest:  "Tests  3 passed | 1 failed (4)"
 *   - pytest:         "= 3 passed, 1 failed in 0.42s ="
 *   - node --test:    "# pass 3" / "# fail 1"
 *   - go test:        ignored (no counts) -> null
 *
 * Returns null when no counts can be extracted (the caller still records
 * the command and its exit code via the outcome status).
 */
export function parseTestOutput(stdout: string, stderr: string): TestSummary | null {
  const text = `${stdout}\n${stderr}`;

  // vitest / jest: "Tests  3 passed | 1 failed (4)" or "Tests  4 passed (4)"
  const vitest = /Tests\s+(\d+)\s+passed(?:\s*\|\s*(\d+)\s+failed)?/.exec(text);
  if (vitest !== null) {
    const passed = Number(vitest[1]);
    const failed = vitest[2] !== undefined ? Number(vitest[2]) : 0;
    return { command: "", passed, failed, total: passed + failed };
  }

  // pytest: "= 3 passed, 1 failed, 2 skipped in 0.42s ="
  const pytest = /=\s*(?:(\d+)\s+passed)?(?:,\s*(\d+)\s+failed)?/.exec(text);
  if (pytest !== null && (pytest[1] !== undefined || pytest[2] !== undefined)) {
    const passed = pytest[1] !== undefined ? Number(pytest[1]) : 0;
    const failed = pytest[2] !== undefined ? Number(pytest[2]) : 0;
    return { command: "", passed, failed, total: passed + failed };
  }

  // node --test TAP summary: "# tests 4" / "# pass 3" / "# fail 1"
  const tapPass = /^# pass (\d+)$/m.exec(text);
  const tapFail = /^# fail (\d+)$/m.exec(text);
  if (tapPass !== null || tapFail !== null) {
    const passed = tapPass !== null ? Number(tapPass[1]) : 0;
    const failed = tapFail !== null ? Number(tapFail[1]) : 0;
    return { command: "", passed, failed, total: passed + failed };
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Outcome building                                                    */
/* ------------------------------------------------------------------ */

/** Options for outcome capture. */
export interface CaptureOptions {
  /** Working directory for git commands and the wrapped command. Default cwd. */
  cwd?: string;
  /** Injectable command runner. Default: spawn through the system shell. */
  runCommand?: RunCommand;
  /** Injectable git runner. Default: spawn git. */
  runGit?: GitRunner;
  /** Optional test command run after the main command. */
  testsCommand?: string;
  /** Deterministic id/run_id generation. Default: random uuid v4. */
  idFactory?: () => string;
  /** Timestamp stamped onto the receipt. Default: now. */
  now?: Date;
  /** Pricing table used to compute cost_usd. Omit for cost 0. */
  pricingTable?: PricingTable;
  /** Date (YYYY-MM-DD) for the pricing effective check. Default: today, UTC. */
  pricingOn?: string;
  /** Model id for the receipt. Default: "unmodelled" (mr run binds outcomes, not models). */
  model?: string;
  /** Provider key for the receipt. Default: derived from the model id. */
  provider?: string;
  /** Agent name stamped onto the receipt. Default: "mr-run". */
  agent?: string;
  /** Whether prompt text may be stored (policy.store_prompts). Default false. */
  storePrompts?: boolean;
  /** Hard cap in USD recorded on the receipt policy. Default null. */
  budgetCapUsd?: number | null;
}

/** Everything outcome capture produced for one run. */
export interface CaptureResult {
  /** The bound outcome (status, exit code, wall time, tests, git diff). */
  outcome: Outcome;
  /** Git diff stats before the command ran, or null. */
  diffBefore: GitDiffStats | null;
  /** Git diff stats after the command ran, or null. */
  diffAfter: GitDiffStats | null;
  /** HEAD sha at capture time, or null outside a repo. */
  gitSha: string | null;
  /** The wrapped command's result. */
  command: CommandResult;
  /** Test command result, or null when no tests ran. */
  tests: { result: CommandResult; summary: TestSummary | null } | null;
  /** Fully-formed receipt draft with the outcome bound by run_id. */
  draft: ReceiptDraft;
}

/** Maps a model id to a provider key (same convention as the emit API). */
function providerForModel(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3") || model.startsWith("o4")) {
    return "openai";
  }
  return "unknown";
}

const EMPTY_TOKENS: TokenSplit = {
  fresh_input: 0,
  cache_read_input: 0,
  cache_write_input: 0,
  reasoning: 0,
  output: 0,
};

/**
 * Runs the wrapped command and captures the full outcome: wall time, exit
 * code, git diff before/after, optional test command, git sha — and builds
 * a receipt draft whose run_id links them together.
 *
 * The wrapped command's own exit code never throws: a failing command is a
 * captured outcome (status "failure"), not an error.
 */
export async function captureOutcome(command: string, options: CaptureOptions = {}): Promise<CaptureResult> {
  const cwd = options.cwd ?? process.cwd();
  const runCommand = options.runCommand ?? spawnCommand;
  const runGit = options.runGit ?? spawnGit;

  const diffBefore = await captureGitDiff(runGit, cwd);
  const gitSha = await captureGitSha(runGit, cwd);

  const cmdResult = await runCommand(command, cwd);

  let tests: CaptureResult["tests"] = null;
  if (options.testsCommand !== undefined && options.testsCommand.trim() !== "") {
    const testResult = await runCommand(options.testsCommand, cwd);
    const summary = parseTestOutput(testResult.stdout, testResult.stderr);
    tests = {
      result: testResult,
      summary: summary !== null ? { ...summary, command: options.testsCommand } : null,
    };
  }

  const diffAfter = await captureGitDiff(runGit, cwd);

  // Status: signal -> aborted; exit 0 -> success; anything else -> failure.
  let status: OutcomeStatus;
  if (cmdResult.signaled || cmdResult.exitCode === null) {
    status = "aborted";
  } else if (cmdResult.exitCode === 0) {
    status = "success";
  } else {
    status = "failure";
  }

  const outcome: Outcome = {
    status,
    exit_code: cmdResult.exitCode,
    wall_time_ms: Math.max(0, Math.round(cmdResult.wallTimeMs)),
    tests: tests !== null ? tests.summary : null,
    git_diff: diffAfter,
  };

  const id = options.idFactory ? options.idFactory() : randomUUID();
  const runId = options.idFactory ? options.idFactory() : randomUUID();
  const model = options.model ?? "unmodelled";
  const provider = options.provider ?? providerForModel(model);
  const ts = (options.now ?? new Date()).toISOString();

  const draft: ReceiptDraft = {
    id,
    ts,
    run_id: runId,
    agent: options.agent ?? "mr-run",
    provider,
    requested_model: model,
    actual_model: model,
    tokens: { ...EMPTY_TOKENS },
    cost_usd: 0,
    // "unpriced" marks receipts with no pricing table (same convention as emit).
    price_table_version: "unpriced",
    latency_ms: outcome.wall_time_ms,
    ttft_ms: null,
    retries: 0,
    fallbacks: [],
    outcome,
    policy: {
      store_prompts: options.storePrompts ?? false,
      budget_cap_usd: options.budgetCapUsd ?? null,
    },
    prompt_hash: null,
    git_sha: gitSha,
  };

  // Price locally when a table is injected (tokens are zero for plain runs,
  // but a caller-supplied model with real pricing still gets a stamped cost).
  if (options.pricingTable !== undefined) {
    try {
      const stamped = computeCostForModel(options.pricingTable, provider, model, draft.tokens, {
        ...(options.pricingOn !== undefined ? { on: options.pricingOn } : {}),
      });
      draft.cost_usd = stamped.total_usd;
      draft.price_table_version = stamped.price_table_version;
    } catch (err) {
      if (err instanceof CostEngineError && err.code === "unknown_model") {
        draft.price_table_version = options.pricingTable.version;
      } else {
        throw err;
      }
    }
  }

  return { outcome, diffBefore, diffAfter, gitSha, command: cmdResult, tests, draft };
}

/** The receipt schema version run drafts are stamped with by the ledger. */
export const RUN_SCHEMA_VERSION = RECEIPT_SCHEMA_VERSION;

/** Re-exported for convenience: sha256 of a string, same as the emit API. */
export { sha256Hex as runSha256Hex } from "./emit.js";