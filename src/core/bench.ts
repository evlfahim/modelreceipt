/**
 * Bench harness for ModelReceipt.
 *
 * `mr bench --task <file> --models a,b,c` runs the SAME task across a model
 * matrix and produces a scorecard plus a cost/latency/outcome Pareto frontier.
 *
 * Design:
 *  - The task file is hashed (sha256), never stored: every bench row carries
 *    the task_hash so runs are comparable without leaking the prompt.
 *  - Providers are injectable (`BenchProvider`). The default is a deterministic
 *    mock provider: same task hash + same model always yields the same usage,
 *    latency and output, so benches are reproducible offline with no keys.
 *    A real provider (OpenAI-compatible endpoint, etc.) can be injected by the
 *    caller; the core never assumes one.
 *  - Each matrix cell produces a full receipt draft (schema-valid, priced
 *    locally against the injected pricing table) whose run_id links it to the
 *    bench row, plus a scorecard row with derived metrics:
 *      $ per accepted change, $ per passing test, tokens per diff line.
 *  - The Pareto frontier is computed over (cost_usd, latency_ms, quality):
 *    a row is on the frontier when no other row is at least as good on all
 *    three axes and strictly better on at least one.
 *  - Pure and headless: no fs, no network, no clock assumptions (ids and
 *    timestamps injectable). The CLI owns ledger writes and defaults.
 */

import { randomUUID } from "node:crypto";

import type { Outcome, OutcomeStatus, Policy, Receipt, TokenSplit } from "./schema.js";
import { CostEngineError, computeCostForModel, formatUsd } from "./cost.js";
import { sha256Hex } from "./emit.js";
import type { PricingTable } from "./pricing.js";

/** A receipt with the schema version left unset (the ledger stamps it). */
export type ReceiptDraft = Omit<Receipt, "schema_version">;

/** The bench harness schema version stamped onto scorecard JSON. */
export const BENCH_SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------ */
/* Task                                                                */
/* ------------------------------------------------------------------ */

/** A parsed task file. */
export interface BenchTask {
  /** sha256 hex of the raw task text — the comparison key across models. */
  taskHash: string;
  /** Raw task text (kept in memory only; never stored on receipts). */
  text: string;
  /** Optional task name from the file, or null. */
  name: string | null;
}

/**
 * Parses a task file. Accepts plain text or a JSON object with an optional
 * "task"/"prompt" string field (plus optional "name"). The hash is always of
 * the raw file text, so two files with the same prompt but different wrappers
 * hash differently — the hash identifies the exact task file.
 */
export function parseTaskFile(raw: string): BenchTask {
  const taskHash = sha256Hex(raw);
  let name: string | null = null;
  let text = raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>;
        const prompt = rec["task"] ?? rec["prompt"];
        if (typeof prompt === "string") text = prompt;
        const n = rec["name"];
        if (typeof n === "string" && n.trim() !== "") name = n;
      }
    } catch {
      // Not valid JSON: treat the whole file as plain-text task.
    }
  }
  return { taskHash, text, name };
}

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

/** What one provider call produced. */
export interface BenchCallResult {
  /** Model the provider actually served (may differ: silent switch). */
  actualModel: string;
  /** Token split of the call. */
  tokens: TokenSplit;
  /** Total latency in milliseconds. */
  latencyMs: number;
  /** Time to first token in milliseconds, or null when not measured. */
  ttftMs: number | null;
  /** Retry attempts before the response. */
  retries: number;
  /** Models fallen back to, in order. */
  fallbacks: string[];
  /** The model's answer text (kept in memory; hashed into the receipt). */
  output: string;
}

/**
 * Injectable provider: run the task on one model, return the call result.
 * `taskHash` is passed (not the text) so providers that only need a stable
 * key — like the mock — never see the prompt.
 */
export type BenchProvider = (
  model: string,
  taskHash: string,
) => Promise<BenchCallResult>;

/**
 * Deterministic mock provider.
 *
 * Behaviour is derived from sha256(taskHash + model), so:
 *  - the same task on the same model always produces the same numbers
 *    (reproducible benches, no keys, no network);
 *  - different models produce visibly different cost/latency/quality profiles
 *    (cheaper models are faster and terser; pricier models think more), which
 *    makes the scorecard and Pareto frontier meaningful in tests and demos.
 */
export const mockProvider: BenchProvider = async (model, taskHash) => {
  const seedHex = sha256Hex(`${taskHash}\u0000${model}`);
  const seed = Number.parseInt(seedHex.slice(0, 8), 16);

  // Stable pseudo-random in [0,1) from the seed.
  const rand = (salt: number): number => {
    const h = sha256Hex(`${seedHex}:${salt}`);
    return Number.parseInt(h.slice(0, 8), 16) / 0xffffffff;
  };

  // Model class drives the profile: reasoning models think longer, mini
  // models are cheap and fast, haiku-class is the budget tier.
  const isReasoning = model.startsWith("o") || model.includes("opus");
  const isMini = model.includes("mini") || model.includes("haiku");

  const freshInput = 800 + Math.floor(rand(1) * 400); // 800..1200
  const cacheRead = rand(2) < 0.5 ? Math.floor(freshInput / 2) : 0;
  const cacheWrite = rand(3) < 0.3 ? Math.floor(freshInput / 4) : 0;
  const reasoning = isReasoning ? 300 + Math.floor(rand(4) * 500) : 0;
  const output = isMini ? 120 + Math.floor(rand(5) * 80) : 250 + Math.floor(rand(5) * 350);

  const latencyMs =
    (isMini ? 400 : 900) +
    Math.floor(rand(6) * 600) +
    (isReasoning ? 1500 : 0) +
    Math.floor(output / 10);
  const ttftMs = Math.floor(latencyMs * (0.1 + rand(7) * 0.2));

  const retries = rand(8) < 0.15 ? 1 : 0;
  const fallbacks: string[] = [];

  // Quality proxy: reasoning models and bigger outputs score higher, with a
  // deterministic per-model jitter. Range roughly 0.4..0.95.
  const quality = Math.min(
    0.95,
    0.45 + (isReasoning ? 0.3 : 0) + (isMini ? 0 : 0.1) + rand(9) * 0.15,
  );

  const outputText = `mock answer for ${model} (quality ${quality.toFixed(2)}): ${sha256Hex(taskHash).slice(0, 12)}`;

  return {
    actualModel: model,
    tokens: { fresh_input: freshInput, cache_read_input: cacheRead, cache_write_input: cacheWrite, reasoning, output },
    latencyMs,
    ttftMs,
    retries,
    fallbacks,
    output: outputText,
  };
};

/* ------------------------------------------------------------------ */
/* Bench options and results                                           */
/* ------------------------------------------------------------------ */

/** Options for one bench run. */
export interface BenchOptions {
  /** The task to run across the matrix. Required. */
  task: BenchTask;
  /** Model ids to bench, in order. Required, non-empty. */
  models: string[];
  /** Pricing table for local cost computation. Required. */
  pricingTable: PricingTable;
  /** Injectable provider. Default: deterministic mockProvider. */
  provider?: BenchProvider;
  /** Provider override for pricing lookups (e.g. all models on one gateway). */
  providerKey?: string;
  /** Date (YYYY-MM-DD) for the pricing effective check. Default: today, UTC. */
  pricingOn?: string;
  /** Deterministic id/run_id generation. Default: random uuid v4. */
  idFactory?: () => string;
  /** Timestamp stamped onto receipts. Default: now. */
  now?: Date;
  /** Agent name stamped onto receipts. Default "mr-bench". */
  agent?: string;
  /**
   * Optional grader: scores one model's answer for the task, 0..1.
   * When omitted, the provider's own quality signal is used (mock only).
   */
  grade?: (model: string, output: string, taskHash: string) => Promise<number> | number;
}

/** One scorecard row: one model's result on one task. */
export interface BenchRow {
  /** Model id that was requested. */
  model: string;
  /** Provider key used for pricing. */
  provider: string;
  /** Model the provider actually served. */
  actualModel: string;
  /** True when requested != actual (silent switch). */
  silentSwitch: boolean;
  /** run_id linking this row to its receipt in the ledger. */
  runId: string;
  /** Receipt id of the row's receipt. */
  receiptId: string;
  /** Token split of the call. */
  tokens: TokenSplit;
  /** Locally computed cost in USD. */
  costUsd: number;
  /** Pricing table version the cost was stamped with. */
  priceTableVersion: string;
  /** Total latency in milliseconds. */
  latencyMs: number;
  /** Time to first token in milliseconds, or null. */
  ttftMs: number | null;
  /** Retry attempts. */
  retries: number;
  /** Fallback models, in order. */
  fallbacks: string[];
  /** Outcome status of the call. */
  status: OutcomeStatus;
  /** Quality score in 0..1 (grader or provider signal). */
  quality: number;
  /** Accepted changes attributed to this row (0 or 1). */
  acceptedChanges: number;
  /** Passing tests attributed to this row. */
  passedTests: number;
  /** Diff lines (insertions + deletions) attributed to this row. */
  diffLines: number;
  /** $ per accepted change, or null when no change was accepted. */
  usdPerAcceptedChange: number | null;
  /** $ per passing test, or null when no test passed. */
  usdPerPassingTest: number | null;
  /** Tokens per diff line, or null when the diff is empty. */
  tokensPerDiffLine: number | null;
}

/** A full bench result: scorecard + frontier + provenance. */
export interface BenchResult {
  /** Bench harness schema version. */
  schema_version: number;
  /** sha256 of the task file — the comparison key. */
  taskHash: string;
  /** Task name from the file, or null. */
  taskName: string | null;
  /** When the bench ran (ISO 8601). */
  ts: string;
  /** Provider id used ("mock" for the default). */
  providerId: string;
  /** Pricing table version stamped onto every row. */
  priceTableVersion: string;
  /** One row per model, in matrix order. */
  rows: BenchRow[];
  /** run_ids of the row receipts, in matrix order (append these to the ledger). */
  receipts: ReceiptDraft[];
  /** Indices into `rows` that are on the Pareto frontier. */
  pareto: number[];
  /** Index of the best row by quality, tie-broken by cost. */
  winner: number;
}

/** Error thrown when a bench cannot run. */
export class BenchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BenchError";
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

function providerForModel(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3") || model.startsWith("o4")) {
    return "openai";
  }
  return "unknown";
}

/** Total tokens across the split. */
export function totalTokens(tokens: TokenSplit): number {
  return tokens.fresh_input + tokens.cache_read_input + tokens.cache_write_input + tokens.reasoning + tokens.output;
}

/**
 * Runs the task across the model matrix and returns the scorecard.
 *
 * A model that fails (provider throws, or returns a failure-shaped result)
 * still produces a row: status "failure", quality 0, cost priced from whatever
 * tokens were billed (zero when nothing was). One bad cell never sinks the
 * bench.
 */
export async function runBench(options: BenchOptions): Promise<BenchResult> {
  const { task, models, pricingTable } = options;
  if (models.length === 0) {
    throw new BenchError("no_models", "bench requires at least one model");
  }
  const provider = options.provider ?? mockProvider;
  const agent = options.agent ?? "mr-bench";
  const ts = (options.now ?? new Date()).toISOString();

  const rows: BenchRow[] = [];
  const receipts: ReceiptDraft[] = [];

  for (const model of models) {
    const id = options.idFactory ? options.idFactory() : randomUUID();
    const runId = options.idFactory ? options.idFactory() : randomUUID();

    let call: BenchCallResult | null = null;
    let status: OutcomeStatus = "success";
    try {
      call = await provider(model, task.taskHash);
    } catch {
      // A failing cell is a captured outcome, not a bench error.
      status = "failure";
    }

    const actualModel = call?.actualModel ?? model;
    const providerKey = options.providerKey ?? providerForModel(model);
    const tokens: TokenSplit = call?.tokens ?? {
      fresh_input: 0,
      cache_read_input: 0,
      cache_write_input: 0,
      reasoning: 0,
      output: 0,
    };

    // Price locally; unknown models are not an error (cost 0, table version
    // still stamped — same convention as emit/run).
    let costUsd = 0;
    let priceTableVersion = pricingTable.version;
    try {
      const stamped = computeCostForModel(pricingTable, providerKey, actualModel, tokens, {
        ...(options.pricingOn !== undefined ? { on: options.pricingOn } : {}),
      });
      costUsd = stamped.total_usd;
      priceTableVersion = stamped.price_table_version;
    } catch (err) {
      if (err instanceof CostEngineError && err.code === "unknown_model") {
        // Leave cost at 0; the row still shows up in the scorecard.
      } else {
        throw err;
      }
    }

    // Quality: grader wins when supplied; otherwise the provider's own
    // signal (mock encodes it in the output text); failures score 0.
    let quality = 0;
    if (status === "success" && call !== null) {
      if (options.grade !== undefined) {
        const graded = await options.grade(model, call.output, task.taskHash);
        quality = Number.isFinite(graded) ? Math.max(0, Math.min(1, graded)) : 0;
      } else {
        const m = /quality (\d\.\d+)/.exec(call.output);
        quality = m !== null ? Number(m[1]) : 0;
      }
    }

    // Outcome binding: the bench treats a successful call with a non-empty
    // answer as one accepted change with one passing test (the mock's
    // contract); a real harness can override via grade()/provider results.
    const acceptedChanges = status === "success" && call !== null && call.output.trim() !== "" ? 1 : 0;
    const passedTests = acceptedChanges;
    const diffLines = acceptedChanges > 0 ? 1 + (totalTokens(tokens) % 5) : 0;

    const outcome: Outcome = {
      status,
      exit_code: status === "success" ? 0 : status === "failure" ? 1 : null,
      wall_time_ms: call?.latencyMs ?? 0,
      tests:
        passedTests > 0
          ? { command: `mr bench ${task.taskHash.slice(0, 8)}`, passed: passedTests, failed: status === "success" ? 0 : 1, total: 1 }
          : null,
      git_diff: null,
    };

    const policy: Policy = { store_prompts: false, budget_cap_usd: null };

    const receipt: ReceiptDraft = {
      id,
      ts,
      run_id: runId,
      agent,
      provider: providerKey,
      requested_model: model,
      actual_model: actualModel,
      tokens,
      cost_usd: costUsd,
      price_table_version: priceTableVersion,
      latency_ms: call?.latencyMs ?? 0,
      ttft_ms: call?.ttftMs ?? null,
      retries: call?.retries ?? 0,
      fallbacks: call?.fallbacks ?? [],
      outcome,
      policy,
      prompt_hash: task.taskHash,
      git_sha: null,
    };

    const total = totalTokens(tokens);
    rows.push({
      model,
      provider: providerKey,
      actualModel,
      silentSwitch: actualModel !== model,
      runId,
      receiptId: id,
      tokens,
      costUsd,
      priceTableVersion,
      latencyMs: call?.latencyMs ?? 0,
      ttftMs: call?.ttftMs ?? null,
      retries: call?.retries ?? 0,
      fallbacks: call?.fallbacks ?? [],
      status,
      quality,
      acceptedChanges,
      passedTests,
      diffLines,
      usdPerAcceptedChange: acceptedChanges > 0 ? costUsd / acceptedChanges : null,
      usdPerPassingTest: passedTests > 0 ? costUsd / passedTests : null,
      tokensPerDiffLine: diffLines > 0 ? Math.round((total / diffLines) * 100) / 100 : null,
    });
    receipts.push(receipt);
  }

  const pareto = paretoFrontier(rows);
  const winner = pickWinner(rows);

  return {
    schema_version: BENCH_SCHEMA_VERSION,
    taskHash: task.taskHash,
    taskName: task.name,
    ts,
    providerId: options.provider === undefined ? "mock" : "custom",
    priceTableVersion: pricingTable.version,
    rows,
    receipts,
    pareto,
    winner,
  };
}

/* ------------------------------------------------------------------ */
/* Pareto frontier                                                     */
/* ------------------------------------------------------------------ */

/**
 * Computes the Pareto frontier over (cost_usd, latency_ms, quality), all
 * "lower is better" except quality (higher is better).
 *
 * Row i is dominated when some other row j has cost_j <= cost_i,
 * latency_j <= latency_i and quality_j >= quality_i with at least one strict.
 * Returns the indices of the non-dominated rows, in matrix order.
 */
export function paretoFrontier(rows: BenchRow[]): number[] {
  const frontier: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    let dominated = false;
    for (let j = 0; j < rows.length && !dominated; j++) {
      if (i === j) continue;
      const a = rows[i] as BenchRow;
      const b = rows[j] as BenchRow;
      const atLeastAsGood =
        b.costUsd <= a.costUsd && b.latencyMs <= a.latencyMs && b.quality >= a.quality;
      const strictlyBetter =
        b.costUsd < a.costUsd || b.latencyMs < a.latencyMs || b.quality > a.quality;
      if (atLeastAsGood && strictlyBetter) dominated = true;
    }
    if (!dominated) frontier.push(i);
  }
  return frontier;
}

/**
 * Picks the winner: highest quality; ties broken by lower cost, then lower
 * latency. Failures (quality 0) never win unless everything failed.
 */
export function pickWinner(rows: BenchRow[]): number {
  let best = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i] as BenchRow;
    const b = rows[best] as BenchRow;
    if (
      a.quality > b.quality ||
      (a.quality === b.quality && a.costUsd < b.costUsd) ||
      (a.quality === b.quality && a.costUsd === b.costUsd && a.latencyMs < b.latencyMs)
    ) {
      best = i;
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

function pad(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : " ".repeat(width - text.length) + text;
}

/** Formats a bench result as the CLI scorecard (plain text, aligned columns). */
export function formatScorecard(result: BenchResult): string {
  const out: string[] = [];
  const label = result.taskName !== null ? `${result.taskName} (${result.taskHash.slice(0, 12)}…)` : `${result.taskHash.slice(0, 16)}…`;
  out.push(`mr bench: task ${label}`);
  out.push(`  provider: ${result.providerId}   table: ${result.priceTableVersion}   models: ${result.rows.length}`);
  out.push("");

  const header =
    `  ${pad("model", 22)}${padLeft("cost", 12)}${padLeft("latency", 10)}${padLeft("ttft", 9)}${padLeft("tokens", 8)}${padLeft("quality", 9)}${padLeft("status", 10)}${padLeft("$/change", 11)}${padLeft("$/test", 10)}${padLeft("tok/line", 10)}  notes`;
  out.push(header);
  out.push(`  ${"-".repeat(Math.max(0, header.length - 2))}`);

  result.rows.forEach((row, i) => {
    const notes: string[] = [];
    if (result.pareto.includes(i)) notes.push("PARETO");
    if (i === result.winner) notes.push("WINNER");
    if (row.silentSwitch) notes.push(`silent switch -> ${row.actualModel}`);
    if (row.retries > 0) notes.push(`${row.retries} retr${row.retries === 1 ? "y" : "ies"}`);
    if (row.fallbacks.length > 0) notes.push(`fallback: ${row.fallbacks.join(",")}`);
    out.push(
      `  ${pad(row.model, 22)}` +
        `${padLeft(formatUsd(row.costUsd, 4), 12)}` +
        `${padLeft(`${row.latencyMs}ms`, 10)}` +
        `${padLeft(row.ttftMs === null ? "-" : `${row.ttftMs}ms`, 9)}` +
        `${padLeft(String(totalTokens(row.tokens)), 8)}` +
        `${padLeft(row.quality.toFixed(2), 9)}` +
        `${padLeft(row.status, 10)}` +
        `${padLeft(row.usdPerAcceptedChange === null ? "-" : formatUsd(row.usdPerAcceptedChange, 4), 11)}` +
        `${padLeft(row.usdPerPassingTest === null ? "-" : formatUsd(row.usdPerPassingTest, 4), 10)}` +
        `${padLeft(row.tokensPerDiffLine === null ? "-" : String(row.tokensPerDiffLine), 10)}` +
        `  ${notes.join("; ")}`,
    );
  });

  out.push("");
  const frontierModels = result.pareto.map((i) => (result.rows[i] as BenchRow).model).join(", ");
  out.push(`  Pareto frontier (cost/latency/quality): ${frontierModels === "" ? "—" : frontierModels}`);
  const winnerRow = result.rows[result.winner];
  if (winnerRow !== undefined) {
    out.push(`  Winner: ${winnerRow.model} (quality ${winnerRow.quality.toFixed(2)}, ${formatUsd(winnerRow.costUsd, 4)}, ${winnerRow.latencyMs}ms)`);
  }
  return out.join("\n");
}

/** Serialises a bench result as scorecard JSON (for --json / the dashboard). */
export function stringifyScorecard(result: BenchResult): string {
  return JSON.stringify(result, null, 2);
}