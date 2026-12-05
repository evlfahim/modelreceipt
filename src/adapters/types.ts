/**
 * Shared types for session-log adapters.
 *
 * An adapter normalises one agent's session log (Claude Code, Codex CLI,
 * OpenCode, ...) into receipt-shaped objects. Adapters are pure: they take
 * log text and options, never touch the filesystem or the network. The CLI
 * owns paths; the core stays headless.
 */

import type { Receipt } from "../core/schema.js";

/** A receipt with the schema version left unset (the ledger stamps it). */
export type ReceiptDraft = Omit<Receipt, "schema_version">;

/** One problem found while parsing a log. */
export interface IngestIssue {
  /** 1-based line number in the source log (when known). */
  line: number | null;
  /** Stable machine-readable code, e.g. "unparseable_line". */
  code: string;
  /** Human-readable explanation. */
  message: string;
}

/** Options shared by all adapters. */
export interface AdapterOptions {
  /**
   * Deterministic id/run_id generation. When omitted, ids are derived
   * deterministically from the log content (stable across runs, so
   * re-ingesting the same log is idempotent).
   */
  idFactory?: () => string;
  /**
   * Pricing table used to compute cost_usd and price_table_version.
   * When omitted, cost_usd is 0 and price_table_version is "" (the
   * receipt still validates; the CLI always supplies a table).
   */
  pricingTable?: import("../core/pricing.js").PricingTable;
  /** Date (YYYY-MM-DD) used for the pricing effective check. Defaults to today, UTC. */
  pricingOn?: string;
  /**
   * Explicit prompt hash (sha256 hex) stamped onto every receipt from this
   * ingest. Takes precedence over hashing prompt text found in the log.
   * Privacy: adapters never store prompt text — only this hash.
   */
  promptHash?: string | null;
}

/** What an adapter produced from one log. */
export interface IngestResult {
  /** Agent name stamped onto every receipt, e.g. "claude-code". */
  agent: string;
  /** Fully-formed receipt drafts, in log order. */
  receipts: ReceiptDraft[];
  /** Problems found while parsing (unparseable lines, unknown models, ...). */
  issues: IngestIssue[];
  /** Number of log lines examined. */
  linesSeen: number;
}

/** The adapter interface every session-log normaliser implements. */
export interface SessionLogAdapter {
  /** Adapter id, e.g. "claude-code". */
  readonly id: string;
  /** Agent name stamped onto receipts. */
  readonly agent: string;
  /** True when this adapter recognises the given log content. */
  detect(content: string): boolean;
  /** Normalises a log into receipt drafts. Pure: no fs, no network. */
  ingest(content: string, options?: AdapterOptions): IngestResult;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

import { createHash, randomUUID } from "node:crypto";

import { RECEIPT_SCHEMA_VERSION } from "../core/schema.js";
import type { Outcome, Policy, TokenSplit } from "../core/schema.js";
import { CostEngineError, computeCostForModel } from "../core/cost.js";
import type { PricingTable } from "../core/pricing.js";

/** sha256 hex of a string. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic 8-hex-char id derived from content. Used when no idFactory
 * is injected so re-ingesting the same log yields the same ids.
 */
export function contentId(prefix: string, content: string): string {
  return `${prefix}-${sha256Hex(content).slice(0, 8)}`;
}

/** A fresh random uuid v4. */
export function randomId(): string {
  return randomUUID();
}

/** Coerces an unknown value to a non-negative integer, or null. */
export function toCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return null;
}

/** Coerces an unknown value to a non-negative integer token count (0 default). */
export function toTokenCount(value: unknown): number {
  return toCount(value) ?? 0;
}

/** Coerces an unknown value to a non-negative finite number, or null. */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return null;
}

/** Coerces an unknown value to a non-empty string, or null. */
export function toNonEmptyString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  return null;
}

/** Parses an ISO 8601 timestamp or epoch milliseconds into a Date, or null. */
export function parseTimestamp(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const text = toNonEmptyString(value);
  if (text === null) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Formats a Date as an ISO 8601 UTC string (millisecond precision). */
export function toIsoUtc(date: Date): string {
  return date.toISOString();
}

/** Builds a zeroed token split. */
export function emptyTokens(): TokenSplit {
  return {
    fresh_input: 0,
    cache_read_input: 0,
    cache_write_input: 0,
    reasoning: 0,
    output: 0,
  };
}

/** Builds a default outcome for ingested (non-subprocess) runs. */
export function unknownOutcome(wallTimeMs: number): Outcome {
  return {
    status: "unknown",
    exit_code: null,
    wall_time_ms: Math.max(0, Math.round(wallTimeMs)),
    tests: null,
    git_diff: null,
  };
}

/** Builds the default privacy policy for ingested receipts. */
export function defaultPolicy(): Policy {
  return { store_prompts: false, budget_cap_usd: null };
}

/** A 64-char lowercase sha256 hex string. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Resolves the prompt_hash for an ingested receipt.
 *
 * Privacy by default: prompt text found in a session log is hashed, never
 * stored. An explicit `options.promptHash` (a valid sha256 hex string) wins;
 * otherwise `promptText` is hashed. Returns null when there is nothing to
 * hash or the explicit hash is malformed.
 */
export function resolvePromptHash(
  options: { promptHash?: string | null; promptText?: string | null },
): string | null {
  const explicit = options.promptHash;
  if (typeof explicit === "string" && SHA256_HEX_RE.test(explicit)) return explicit;
  const text = options.promptText;
  if (typeof text === "string" && text.trim() !== "") return sha256Hex(text);
  return null;
}

/**
 * Computes cost for a receipt draft's tokens against a pricing table.
 * Returns { cost_usd, price_table_version } or, when no table is supplied
 * or the model is unknown, { cost_usd: 0, price_table_version: "" } plus
 * an issue code the caller can record.
 */
export function priceDraft(
  draft: Pick<ReceiptDraft, "provider" | "actual_model" | "tokens">,
  table: PricingTable | undefined,
  on: string | undefined,
): { cost: { cost_usd: number; price_table_version: string }; error: string | null } {
  if (table === undefined) {
    return { cost: { cost_usd: 0, price_table_version: "" }, error: null };
  }
  try {
    const stamped = computeCostForModel(table, draft.provider, draft.actual_model, draft.tokens, {
      ...(on !== undefined ? { on } : {}),
    });
    return { cost: { cost_usd: stamped.total_usd, price_table_version: stamped.price_table_version }, error: null };
  } catch (err) {
    if (err instanceof CostEngineError && err.code === "unknown_model") {
      return { cost: { cost_usd: 0, price_table_version: table.version }, error: `unknown_model:${draft.provider}/${draft.actual_model}` };
    }
    throw err;
  }
}

/** Splits log content into lines, dropping a trailing empty element. */
export function splitLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/** Parses one JSONL line, returning null when unparseable. */
export function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** The receipt schema version adapters stamp onto drafts. */
export const DRAFT_SCHEMA_VERSION = RECEIPT_SCHEMA_VERSION;