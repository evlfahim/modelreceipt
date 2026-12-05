/**
 * "Why it cost this" explanations for ModelReceipt.
 *
 * A receipt records facts; this module turns those facts into plain-language
 * explanation lines so a human can audit a surprising number without reading
 * the schema. Three heuristics are implemented:
 *
 *  1. Silent switch   — requested_model != actual_model: the provider served
 *                       a different model than asked for, and cost is priced
 *                       at what was actually served.
 *  2. Retries         — retries > 0: attempts were made before the run
 *                       finished; retries add latency and can re-bill input.
 *  3. Fallbacks       — fallbacks is non-empty: the run fell back to other
 *                       models after the requested one failed.
 *  4. Cache rewrite after idle gap — a receipt with cache_write_input > 0
 *                       whose gap since the previous same-provider receipt
 *                       exceeds the idle threshold: the prompt cache expired
 *                       while idle, so tokens were re-written at the write
 *                       rate instead of read at the discount.
 *
 * Pure and headless: receipts (or receipt-shaped objects) go in, explanation
 * lines come out. No filesystem, no clock, no network.
 */

import type { Receipt } from "./schema.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Stable machine-readable codes for the implemented heuristics. */
export type ExplanationCode =
  | "silent_switch"
  | "retry"
  | "fallback"
  | "cache_rewrite_after_idle_gap";

/** One plain-language explanation line tied to a receipt. */
export interface Explanation {
  /** Which heuristic fired. */
  code: ExplanationCode;
  /** The receipt this line explains. */
  receiptId: string;
  /** run_id of the receipt, for cross-referencing outcomes. */
  runId: string;
  /** Plain-language "why it cost this" line. */
  message: string;
}

/** Options for ledger-wide explanation. */
export interface ExplainOptions {
  /**
   * Idle gap (ms) after which a prompt cache is assumed expired, so a later
   * cache write is a rewrite rather than a fresh write. Default: 5 minutes
   * (300_000 ms), matching the common provider cache TTL.
   */
  idleGapMs?: number;
}

/** Default idle-gap threshold: 5 minutes. */
export const DEFAULT_IDLE_GAP_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */

/** Groups thousands with commas: 1234567 -> "1,234,567". */
function fmtCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** Formats a millisecond gap as "12m 5s" / "45s" / "1h 3m". */
export function formatGap(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/* ------------------------------------------------------------------ */
/* Per-receipt heuristics                                              */
/* ------------------------------------------------------------------ */

/**
 * Heuristic 1: silent model switch.
 * Fires when the provider served a model different from the one requested.
 */
export function detectSilentSwitch(receipt: Receipt): Explanation | null {
  if (receipt.requested_model === receipt.actual_model) return null;
  return {
    code: "silent_switch",
    receiptId: receipt.id,
    runId: receipt.run_id,
    message:
      `Silent switch: requested ${receipt.requested_model} but the provider served ` +
      `${receipt.actual_model} — cost is priced at what you actually got, not what you asked for.`,
  };
}

/**
 * Heuristic 2: retries.
 * Fires when the receipt records one or more retry attempts.
 */
export function detectRetries(receipt: Receipt): Explanation | null {
  if (receipt.retries <= 0) return null;
  const plural = receipt.retries === 1 ? "time" : "times";
  return {
    code: "retry",
    receiptId: receipt.id,
    runId: receipt.run_id,
    message:
      `Retried ${receipt.retries} ${plural} before the run finished — ` +
      `retries add latency and can re-bill input tokens.`,
  };
}

/**
 * Heuristic 3: fallbacks.
 * Fires when the run fell back to other models after the requested one failed.
 */
export function detectFallbacks(receipt: Receipt): Explanation | null {
  if (receipt.fallbacks.length === 0) return null;
  const chain = [receipt.requested_model, ...receipt.fallbacks].join(" -> ");
  return {
    code: "fallback",
    receiptId: receipt.id,
    runId: receipt.run_id,
    message:
      `Fell back after failures (${chain}) — the last model in the chain ` +
      `(${receipt.actual_model}) served this run.`,
  };
}

/* ------------------------------------------------------------------ */
/* Cross-receipt heuristic: cache rewrite after idle gap               */
/* ------------------------------------------------------------------ */

/**
 * Heuristic 4: cache rewrite after idle gap.
 *
 * Given a sequence of receipts, for each receipt with cache_write_input > 0,
 * find the most recent earlier receipt from the same provider (prompt caches
 * are per-provider). If the gap between them exceeds `idleGapMs`, the cache
 * entry expired while idle, so this run re-wrote the prompt at the write rate
 * instead of reading it at the discount.
 *
 * Receipts are ordered by `ts` before comparison; ties keep ledger order.
 * Returns one explanation per firing receipt, in ts order.
 */
export function detectCacheRewriteAfterIdleGap(
  receipts: Receipt[],
  options: ExplainOptions = {},
): Explanation[] {
  const idleGapMs = options.idleGapMs ?? DEFAULT_IDLE_GAP_MS;
  if (!Number.isFinite(idleGapMs) || idleGapMs < 0) {
    throw new Error(`explain: idleGapMs must be a non-negative number, got ${String(idleGapMs)}`);
  }

  // Stable sort by ts so ledger order breaks ties.
  const ordered = receipts
    .map((receipt, index) => ({ receipt, index }))
    .sort((a, b) => {
      const diff = Date.parse(a.receipt.ts) - Date.parse(b.receipt.ts);
      return diff !== 0 ? diff : a.index - b.index;
    });

  const explanations: Explanation[] = [];
  // Last-seen timestamp per provider (the cache lives per provider).
  const lastTsByProvider = new Map<string, number>();

  for (const { receipt } of ordered) {
    const ts = Date.parse(receipt.ts);
    const prevTs = lastTsByProvider.get(receipt.provider);

    if (
      receipt.tokens.cache_write_input > 0 &&
      prevTs !== undefined &&
      !Number.isNaN(ts) &&
      ts - prevTs > idleGapMs
    ) {
      explanations.push({
        code: "cache_rewrite_after_idle_gap",
        receiptId: receipt.id,
        runId: receipt.run_id,
        message:
          `Cache expired after a ${formatGap(ts - prevTs)} idle gap: ` +
          `${fmtCount(receipt.tokens.cache_write_input)} tokens were re-written to cache ` +
          `at the write rate instead of read at the discount.`,
      });
    }

    if (!Number.isNaN(ts)) {
      lastTsByProvider.set(receipt.provider, ts);
    }
  }

  return explanations;
}

/* ------------------------------------------------------------------ */
/* Combined entry points                                               */
/* ------------------------------------------------------------------ */

/**
 * Explains one receipt with the per-receipt heuristics (silent switch,
 * retries, fallbacks). The cache-rewrite heuristic needs ledger context and
 * lives in detectCacheRewriteAfterIdleGap / explainLedger.
 */
export function explainReceipt(receipt: Receipt): Explanation[] {
  const explanations: Explanation[] = [];
  const silentSwitch = detectSilentSwitch(receipt);
  if (silentSwitch !== null) explanations.push(silentSwitch);
  const retries = detectRetries(receipt);
  if (retries !== null) explanations.push(retries);
  const fallbacks = detectFallbacks(receipt);
  if (fallbacks !== null) explanations.push(fallbacks);
  return explanations;
}

/**
 * Explains a whole ledger: per-receipt heuristics for every receipt, plus
 * the cross-receipt cache-rewrite-after-idle-gap heuristic.
 *
 * Returns explanations grouped per receipt (in the input order of the
 * receipts that fired), each group headed by the receipt id.
 */
export function explainLedger(
  receipts: Receipt[],
  options: ExplainOptions = {},
): Explanation[] {
  const perReceipt: Explanation[] = [];
  for (const receipt of receipts) {
    perReceipt.push(...explainReceipt(receipt));
  }
  const cacheRewrites = detectCacheRewriteAfterIdleGap(receipts, options);
  return [...perReceipt, ...cacheRewrites];
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/**
 * Renders explanations as plain text for the CLI: one line per explanation,
 * prefixed with the receipt id and heuristic code.
 */
export function formatExplanations(explanations: Explanation[]): string {
  if (explanations.length === 0) {
    return "no explanations: nothing unusual found in the receipts.";
  }
  return explanations
    .map((e) => `  [${e.code}] ${e.receiptId} (${e.runId}): ${e.message}`)
    .join("\n");
}