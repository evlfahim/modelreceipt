/**
 * Cost engine for ModelReceipt.
 *
 * Turns a token split (fresh / cache-read / cache-write / reasoning /
 * output) plus a pricing entry into a per-component USD breakdown, with
 * deterministic currency rounding and the price-table version stamped in
 * so any number on a receipt can be recomputed later.
 *
 * Conventions:
 *  - Prices are USD per million tokens; cache read/write are multipliers
 *    on the fresh input price.
 *  - Reasoning tokens are billed at `reasoning_per_mtok` when set, and at
 *    the output rate when it is null (the usual provider convention).
 *  - Each component is rounded to `decimals` places (default 6, i.e.
 *    sub-micro-cent) and the total is the rounded sum of the rounded
 *    components, so the breakdown always adds up exactly.
 *
 * Hand-rolled, no runtime dependencies, path-free: the caller injects the
 * table and tokens.
 */

import type { TokenSplit } from "./schema.js";
import { lookupModel } from "./pricing.js";
import type { ModelPricing, PricingTable } from "./pricing.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Per-component USD cost of a token split, plus the total. */
export interface CostBreakdown {
  fresh_input: number;
  cache_read_input: number;
  cache_write_input: number;
  reasoning: number;
  output: number;
  /** Rounded sum of the five components above. */
  total_usd: number;
}

/** A breakdown plus the pricing provenance needed to recompute it. */
export interface StampedCost extends CostBreakdown {
  provider: string;
  model: string;
  /** Version of the pricing table the numbers came from. */
  price_table_version: string;
  /** Whether the pricing entry is in effect on the given date. */
  effective: boolean;
}

/** Options for cost computation. */
export interface CostOptions {
  /** Decimal places for currency rounding. Default 6. */
  decimals?: number;
  /** Date (YYYY-MM-DD) for the effective check in `computeCostForModel`. Defaults to today, UTC. */
  on?: string;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type CostErrorCode =
  | "unknown_model"
  | "invalid_tokens"
  | "invalid_pricing"
  | "invalid_options";

/** Thrown by the cost engine with a stable machine-readable code. */
export class CostEngineError extends Error {
  readonly code: CostErrorCode;

  constructor(code: CostErrorCode, message: string) {
    super(message);
    this.name = "CostEngineError";
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Rounding                                                            */
/* ------------------------------------------------------------------ */

/** Default currency rounding: 6 decimal places (sub-micro-cent). */
export const USD_DECIMALS = 6;

/**
 * Rounds a USD amount to `decimals` places, deterministically.
 * Uses half-away-from-zero rounding on the scaled value so results do
 * not depend on toFixed's banker-ish behaviour.
 */
export function roundUsd(amount: number, decimals: number = USD_DECIMALS): number {
  if (!Number.isFinite(amount)) {
    throw new CostEngineError("invalid_options", `cannot round non-finite amount ${amount}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new CostEngineError("invalid_options", `decimals must be an integer in 0..12, got ${decimals}`);
  }
  const factor = 10 ** decimals;
  const scaled = Math.abs(amount) * factor;
  // toPrecision(15) strips binary float noise (e.g. 14.499999999999998
  // becomes 14.5) so rounding is deterministic; Math.round is half-up.
  const rounded = Math.round(Number(scaled.toPrecision(15)));
  const result = rounded / factor;
  return amount < 0 ? -result : result;
}

/* ------------------------------------------------------------------ */
/* Core computation                                                    */
/* ------------------------------------------------------------------ */

const TOKEN_FIELDS: ReadonlyArray<keyof TokenSplit> = [
  "fresh_input",
  "cache_read_input",
  "cache_write_input",
  "reasoning",
  "output",
];

function validateTokens(tokens: TokenSplit): void {
  if (typeof tokens !== "object" || tokens === null) {
    throw new CostEngineError("invalid_tokens", "tokens must be an object");
  }
  for (const field of TOKEN_FIELDS) {
    const v = tokens[field];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      throw new CostEngineError(
        "invalid_tokens",
        `tokens.${field} must be a non-negative integer, got ${String(v)}`,
      );
    }
  }
}

function validatePricing(pricing: ModelPricing): void {
  if (typeof pricing !== "object" || pricing === null) {
    throw new CostEngineError("invalid_pricing", "pricing entry must be an object");
  }
  for (const field of ["input_per_mtok", "output_per_mtok"] as const) {
    const v = pricing[field];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new CostEngineError("invalid_pricing", `${field} must be a non-negative finite number`);
    }
  }
  for (const field of ["cache_read_multiplier", "cache_write_multiplier"] as const) {
    const v = pricing[field];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new CostEngineError("invalid_pricing", `${field} must be a non-negative finite number`);
    }
  }
  const reasoning = pricing.reasoning_per_mtok;
  if (reasoning !== null && (typeof reasoning !== "number" || !Number.isFinite(reasoning) || reasoning < 0)) {
    throw new CostEngineError("invalid_pricing", "reasoning_per_mtok must be a non-negative finite number or null");
  }
}

/** USD per token for one component. */
function perToken(ratePerMtok: number): number {
  return ratePerMtok / 1_000_000;
}

/**
 * Computes the USD cost of a token split under one pricing entry.
 *
 * Components:
 *  - fresh_input:    tokens.fresh_input * input_per_mtok
 *  - cache_read:     tokens.cache_read_input * input_per_mtok * cache_read_multiplier
 *  - cache_write:    tokens.cache_write_input * input_per_mtok * cache_write_multiplier
 *  - reasoning:      tokens.reasoning * (reasoning_per_mtok ?? output_per_mtok)
 *  - output:         tokens.output * output_per_mtok
 *
 * Each component is rounded to `options.decimals` (default 6) and
 * total_usd is the rounded sum of the rounded components.
 */
export function computeCost(
  tokens: TokenSplit,
  pricing: ModelPricing,
  options: CostOptions = {},
): CostBreakdown {
  const decimals = options.decimals ?? USD_DECIMALS;
  validateTokens(tokens);
  validatePricing(pricing);

  const inputRate = perToken(pricing.input_per_mtok);
  const outputRate = perToken(pricing.output_per_mtok);
  const reasoningRate = perToken(
    pricing.reasoning_per_mtok === null ? pricing.output_per_mtok : pricing.reasoning_per_mtok,
  );

  const fresh = roundUsd(tokens.fresh_input * inputRate, decimals);
  const cacheRead = roundUsd(tokens.cache_read_input * inputRate * pricing.cache_read_multiplier, decimals);
  const cacheWrite = roundUsd(tokens.cache_write_input * inputRate * pricing.cache_write_multiplier, decimals);
  const reasoning = roundUsd(tokens.reasoning * reasoningRate, decimals);
  const output = roundUsd(tokens.output * outputRate, decimals);

  const total = roundUsd(fresh + cacheRead + cacheWrite + reasoning + output, decimals);

  return {
    fresh_input: fresh,
    cache_read_input: cacheRead,
    cache_write_input: cacheWrite,
    reasoning,
    output,
    total_usd: total,
  };
}

/**
 * Looks up provider/model in the table and computes the cost, stamping
 * the result with the table version and whether the entry is in effect
 * on `options.on` (defaults to today, UTC).
 *
 * Throws CostEngineError("unknown_model") when the entry is missing.
 */
export function computeCostForModel(
  table: PricingTable,
  provider: string,
  model: string,
  tokens: TokenSplit,
  options: CostOptions = {},
): StampedCost {
  const found = lookupModel(table, provider, model);
  if (found === null) {
    throw new CostEngineError(
      "unknown_model",
      `no pricing entry for ${provider}/${model} in table ${table.version}`,
    );
  }
  const on = options.on ?? new Date().toISOString().slice(0, 10);
  const breakdown = computeCost(tokens, found.pricing, options);
  const effective =
    found.pricing.effective_from <= on &&
    (found.pricing.effective_until === null || on <= found.pricing.effective_until);
  return {
    ...breakdown,
    provider,
    model,
    price_table_version: table.version,
    effective,
  };
}

/**
 * Recomputes cost_usd and price_table_version for a receipt-shaped
 * object from its tokens, provider and actual_model. Pure: returns a
 * new object, never mutates the input.
 *
 * The receipt keeps its requested_model; cost is always priced on the
 * model actually served (a silent switch is priced at what you got).
 */
export function stampReceiptCost<T extends { tokens: TokenSplit; provider: string; actual_model: string }>(
  receipt: T,
  table: PricingTable,
  options: CostOptions = {},
): T & { cost_usd: number; price_table_version: string } {
  const stamped = computeCostForModel(table, receipt.provider, receipt.actual_model, receipt.tokens, options);
  return {
    ...receipt,
    cost_usd: stamped.total_usd,
    price_table_version: stamped.price_table_version,
  };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/** Formats a USD amount with exactly `decimals` places (default 6). */
export function formatUsd(amount: number, decimals: number = USD_DECIMALS): string {
  return `$${amount.toFixed(decimals)}`;
}

/** Renders a breakdown as aligned "why it cost this" lines. */
export function formatCostBreakdown(breakdown: CostBreakdown, decimals: number = USD_DECIMALS): string {
  const lines = [
    `fresh input:    ${formatUsd(breakdown.fresh_input, decimals)}`,
    `cache read:     ${formatUsd(breakdown.cache_read_input, decimals)}`,
    `cache write:    ${formatUsd(breakdown.cache_write_input, decimals)}`,
    `reasoning:      ${formatUsd(breakdown.reasoning, decimals)}`,
    `output:         ${formatUsd(breakdown.output, decimals)}`,
    `total:          ${formatUsd(breakdown.total_usd, decimals)}`,
  ];
  return lines.join("\n");
}