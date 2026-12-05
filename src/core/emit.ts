/**
 * Generic emit API: turns a loosely-typed JSON payload into a receipt draft.
 *
 * `mr emit` reads JSON from stdin (one object, a JSON array, or JSONL) and
 * any agent — a Cursor hook, a shell wrapper, an SDK script — can produce
 * the same payloads. The payload is deliberately forgiving:
 *
 *   {
 *     "agent": "my-agent",            // optional, default "mr-emit"
 *     "run_id": "...",                // optional, generated when absent
 *     "provider": "openai",           // optional, derived from the model id
 *     "model": "gpt-5",               // required: requested model
 *     "actual_model": "gpt-5",        // optional, defaults to model
 *     "tokens": { ... } | { "prompt_tokens": 100, "completion_tokens": 50 },
 *     "latency_ms": 1200,             // optional
 *     "ttft_ms": 300,                 // optional
 *     "retries": 0,                   // optional
 *     "fallbacks": [],                // optional
 *     "prompt": "the prompt text",    // hashed, never stored by default
 *     "prompt_hash": "<sha256 hex>",  // optional, wins over "prompt"
 *     "git_sha": "abc1234",           // optional
 *     "outcome": { "status": "success", "exit_code": 0, ... }
 *   }
 *
 * Cost is computed locally against the injected pricing table. Unknown
 * models are not an error: cost_usd stays 0 and an "unknown_model" issue is
 * reported (same convention as the session-log adapters).
 *
 * Pure: payload in, drafts out. No fs, no network.
 */

import { createHash, randomUUID } from "node:crypto";

import { RECEIPT_SCHEMA_VERSION } from "./schema.js";
import type { Outcome, Policy, Receipt, TokenSplit } from "./schema.js";
import { CostEngineError, computeCostForModel } from "./cost.js";
import type { PricingTable } from "./pricing.js";

/** A receipt with the schema version left unset (the ledger stamps it). */
export type ReceiptDraft = Omit<Receipt, "schema_version">;

/** One problem found while normalising an emit payload. */
export interface EmitIssue {
  /** 0-based index into the payload batch (when the batch is an array). */
  index: number | null;
  /** Stable machine-readable code, e.g. "missing_model". */
  code: string;
  /** Human-readable explanation. */
  message: string;
}

/** Options for emit normalisation. */
export interface EmitOptions {
  /** Pricing table used to compute cost_usd. Omit for cost 0. */
  pricingTable?: PricingTable;
  /** Date (YYYY-MM-DD) for the pricing effective check. Defaults to today, UTC. */
  pricingOn?: string;
  /** Whether prompt text may be stored (policy.store_prompts). Default false. */
  storePrompts?: boolean;
  /** Hard cap in USD recorded on the receipt policy. Default null. */
  budgetCapUsd?: number | null;
  /** Deterministic id/run_id generation. Default: random uuid v4. */
  idFactory?: () => string;
  /** Timestamp stamped onto every receipt. Default: now. */
  now?: Date;
}

/** What an emit batch produced. */
export interface EmitResult {
  /** Fully-formed receipt drafts, in payload order. */
  receipts: ReceiptDraft[];
  /** Problems found (missing fields, unknown models, ...). */
  issues: EmitIssue[];
  /** Number of payloads examined. */
  payloadsSeen: number;
}

/** Error thrown when the stdin payload cannot be parsed at all. */
export class EmitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EmitError";
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** sha256 hex of a string. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Maps a model id to a provider key when the payload does not say. */
export function providerForModel(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3") || model.startsWith("o4")) {
    return "openai";
  }
  return "unknown";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return null;
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value;
  return null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return null;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;

/**
 * Splits stdin text into payload objects. Accepts:
 *  - a single JSON object
 *  - a JSON array of objects
 *  - JSONL (one object per line)
 * Throws EmitError("unparseable") when nothing parses.
 */
export function parseEmitPayloads(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new EmitError("empty_input", "no JSON payload on stdin (expected an object, an array, or JSONL)");
  }

  // Try whole-text JSON first (object or array).
  try {
    const value: unknown = JSON.parse(trimmed);
    if (Array.isArray(value)) return value;
    if (isPlainObject(value)) return [value];
    throw new EmitError("not_object", "payload must be a JSON object (or an array of objects)");
  } catch (err) {
    if (err instanceof EmitError) throw err;
    // Fall through to JSONL.
  }

  const payloads: unknown[] = [];
  let badLines = 0;
  for (const line of trimmed.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isPlainObject(value)) {
        payloads.push(value);
      } else {
        badLines += 1;
      }
    } catch {
      badLines += 1;
    }
  }
  if (payloads.length === 0) {
    throw new EmitError("unparseable", `no parseable JSON objects on stdin (${badLines} bad line(s))`);
  }
  if (badLines > 0) {
    // Partial JSONL: keep what parsed; the caller can report via issues.
    return payloads;
  }
  return payloads;
}

/** Normalises an OpenAI-style usage object into the receipt token split. */
export function tokensFromUsage(usage: Record<string, unknown>): TokenSplit {
  const tokens: TokenSplit = {
    fresh_input: 0,
    cache_read_input: 0,
    cache_write_input: 0,
    reasoning: 0,
    output: 0,
  };
  const prompt = toCount(usage["prompt_tokens"]) ?? toCount(usage["input_tokens"]) ?? 0;
  const completion = toCount(usage["completion_tokens"]) ?? toCount(usage["output_tokens"]) ?? 0;
  const details = isPlainObject(usage["completion_tokens_details"])
    ? (usage["completion_tokens_details"] as Record<string, unknown>)
    : null;
  const reasoningFromDetails = details !== null ? toCount(details["reasoning_tokens"]) : null;
  const promptDetails = isPlainObject(usage["prompt_tokens_details"])
    ? (usage["prompt_tokens_details"] as Record<string, unknown>)
    : null;
  const cachedFromDetails = promptDetails !== null ? toCount(promptDetails["cached_tokens"]) : null;

  const cached = Math.min(cachedFromDetails ?? 0, prompt);
  tokens.fresh_input = Math.max(0, prompt - cached);
  tokens.cache_read_input = cached;
  tokens.output = Math.max(0, completion - (reasoningFromDetails ?? 0));
  tokens.reasoning = reasoningFromDetails ?? 0;
  return tokens;
}

/** Normalises a payload's tokens field (split or usage-style) into a TokenSplit. */
function normaliseTokens(value: unknown): TokenSplit {
  const tokens: TokenSplit = {
    fresh_input: 0,
    cache_read_input: 0,
    cache_write_input: 0,
    reasoning: 0,
    output: 0,
  };
  if (!isPlainObject(value)) return tokens;

  // Native split fields.
  let anyNative = false;
  for (const key of Object.keys(tokens) as Array<keyof TokenSplit>) {
    const v = toCount(value[key]);
    if (v !== null) {
      tokens[key] = v;
      anyNative = true;
    }
  }
  if (anyNative) return tokens;

  // OpenAI-style usage.
  if ("prompt_tokens" in value || "completion_tokens" in value || "input_tokens" in value || "output_tokens" in value) {
    return tokensFromUsage(value);
  }
  return tokens;
}

/** Normalises a payload's outcome field, filling schema defaults. */
function normaliseOutcome(value: unknown, latencyMs: number): Outcome {
  const base: Outcome = {
    status: "unknown",
    exit_code: null,
    wall_time_ms: Math.max(0, Math.round(latencyMs)),
    tests: null,
    git_diff: null,
  };
  if (!isPlainObject(value)) return base;

  const status = toNonEmptyString(value["status"]);
  if (status === "success" || status === "failure" || status === "aborted" || status === "unknown") {
    base.status = status;
  }
  const exitCode = value["exit_code"];
  if (exitCode === null) {
    base.exit_code = null;
  } else if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
    base.exit_code = exitCode;
  }
  const wall = toNumber(value["wall_time_ms"]);
  if (wall !== null) base.wall_time_ms = Math.round(wall);
  if (isPlainObject(value["tests"])) {
    const t = value["tests"] as Record<string, unknown>;
    const command = toNonEmptyString(t["command"]);
    const passed = toCount(t["passed"]);
    const failed = toCount(t["failed"]);
    const total = toCount(t["total"]);
    if (command !== null && passed !== null && failed !== null && total !== null) {
      base.tests = { command, passed, failed, total };
    }
  }
  if (isPlainObject(value["git_diff"])) {
    const g = value["git_diff"] as Record<string, unknown>;
    const files = toCount(g["files"]);
    const insertions = toCount(g["insertions"]);
    const deletions = toCount(g["deletions"]);
    if (files !== null && insertions !== null && deletions !== null) {
      base.git_diff = { files, insertions, deletions };
    }
  }
  return base;
}

/* ------------------------------------------------------------------ */
/* Core normalisation                                                  */
/* ------------------------------------------------------------------ */

/** Normalises one emit payload into a receipt draft plus issues. */
export function emitOne(payload: unknown, options: EmitOptions = {}, index: number | null = null): { draft: ReceiptDraft | null; issues: EmitIssue[] } {
  const issues: EmitIssue[] = [];
  const note = (code: string, message: string): void => {
    issues.push({ index, code, message });
  };

  if (!isPlainObject(payload)) {
    note("not_object", "payload is not a JSON object");
    return { draft: null, issues };
  }

  const model = toNonEmptyString(payload["model"]);
  if (model === null) {
    note("missing_model", 'payload has no "model" field (the requested model id)');
    return { draft: null, issues };
  }

  const actualModel = toNonEmptyString(payload["actual_model"]) ?? model;
  if (toNonEmptyString(payload["actual_model"]) === null && actualModel !== model) {
    note("invalid_actual_model", "actual_model must be a non-empty string");
  }

  const provider = toNonEmptyString(payload["provider"]) ?? providerForModel(model);
  if (provider === "unknown") {
    note("unknown_provider", `no provider mapping for model "${model}"; set "provider" in the payload`);
  }

  const tokens = normaliseTokens(payload["tokens"] ?? payload["usage"]);

  const latency = toNumber(payload["latency_ms"]) ?? 0;
  const ttftRaw = payload["ttft_ms"];
  const ttft = ttftRaw === undefined || ttftRaw === null ? null : toNumber(ttftRaw);
  const retries = toCount(payload["retries"]) ?? 0;

  const fallbacksRaw = payload["fallbacks"];
  const fallbacks: string[] = [];
  if (Array.isArray(fallbacksRaw)) {
    for (const f of fallbacksRaw) {
      const s = toNonEmptyString(f);
      if (s !== null) fallbacks.push(s);
    }
  }

  // Prompt hashing: hash is always stored; text is never stored by default.
  let promptHash: string | null = null;
  const explicitHash = toNonEmptyString(payload["prompt_hash"]);
  if (explicitHash !== null) {
    if (SHA256_HEX_RE.test(explicitHash)) {
      promptHash = explicitHash;
    } else {
      note("invalid_prompt_hash", "prompt_hash must be a 64-char lowercase sha256 hex string");
    }
  }
  const promptText = toNonEmptyString(payload["prompt"]);
  if (promptHash === null && promptText !== null) {
    promptHash = sha256Hex(promptText);
  }

  let gitSha: string | null = null;
  const gitRaw = toNonEmptyString(payload["git_sha"]);
  if (gitRaw !== null) {
    if (GIT_SHA_RE.test(gitRaw)) {
      gitSha = gitRaw;
    } else {
      note("invalid_git_sha", "git_sha must be 7-40 lowercase hex chars");
    }
  }

  const id = options.idFactory ? options.idFactory() : randomUUID();
  const runId = toNonEmptyString(payload["run_id"]) ?? (options.idFactory ? options.idFactory() : randomUUID());
  const ts = (options.now ?? new Date()).toISOString();

  const policy: Policy = {
    store_prompts: options.storePrompts ?? false,
    budget_cap_usd: options.budgetCapUsd ?? null,
  };

  const draft: ReceiptDraft = {
    id,
    ts,
    run_id: runId,
    agent: toNonEmptyString(payload["agent"]) ?? "mr-emit",
    provider,
    requested_model: model,
    actual_model: actualModel,
    tokens,
    cost_usd: 0,
    // The schema requires a non-empty string; "unpriced" marks receipts
    // emitted without a pricing table (cost recomputable later via `mr price`).
    price_table_version: "unpriced",
    latency_ms: Math.round(latency),
    ttft_ms: ttft,
    retries,
    fallbacks,
    outcome: normaliseOutcome(payload["outcome"], latency),
    policy,
    prompt_hash: promptHash,
    git_sha: gitSha,
  };

  // Price locally.
  if (options.pricingTable !== undefined) {
    try {
      const stamped = computeCostForModel(options.pricingTable, provider, actualModel, tokens, {
        ...(options.pricingOn !== undefined ? { on: options.pricingOn } : {}),
      });
      draft.cost_usd = stamped.total_usd;
      draft.price_table_version = stamped.price_table_version;
    } catch (err) {
      if (err instanceof CostEngineError && err.code === "unknown_model") {
        draft.price_table_version = options.pricingTable.version;
        note("unknown_model", `no pricing entry for ${provider}/${actualModel}; cost_usd left at 0`);
      } else {
        throw err;
      }
    }
  }

  return { draft, issues };
}

/**
 * Normalises a batch of emit payloads into receipt drafts.
 * Invalid payloads produce issues, not exceptions (except unparseable input,
 * which parseEmitPayloads rejects up front).
 */
export function emitBatch(payloads: unknown[], options: EmitOptions = {}): EmitResult {
  const receipts: ReceiptDraft[] = [];
  const issues: EmitIssue[] = [];
  payloads.forEach((payload, index) => {
    const result = emitOne(payload, options, payloads.length > 1 ? index : null);
    issues.push(...result.issues);
    if (result.draft !== null) receipts.push(result.draft);
  });
  return { receipts, issues, payloadsSeen: payloads.length };
}

/** Convenience: parse stdin text and normalise it in one call. */
export function emitFromText(text: string, options: EmitOptions = {}): EmitResult {
  return emitBatch(parseEmitPayloads(text), options);
}

/** The receipt schema version emit drafts are stamped with by the ledger. */
export const EMIT_SCHEMA_VERSION = RECEIPT_SCHEMA_VERSION;