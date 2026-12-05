/**
 * Cursor hook adapter.
 *
 * Cursor's extension API exposes `onWillReceiveChatCompletionItem` /
 * `onDidReceiveChatCompletionItem` hooks (and `beforeSubmission` on the
 * request). The hook script in `scripts/cursor-hook.mjs` is wired into
 * Cursor's `hooks` config and pipes one JSON object per completed chat
 * completion into `mr emit` on stdin:
 *
 *   {
 *     "agent": "cursor",
 *     "model": "claude-sonnet-4-5",
 *     "actual_model": "claude-sonnet-4-5",
 *     "tokens": { "prompt_tokens": 1200, "completion_tokens": 340,
 *                 "prompt_tokens_details": { "cached_tokens": 800 } },
 *     "latency_ms": 4200,
 *     "prompt": "<the prompt text>",
 *     "git_sha": "abc1234"
 *   }
 *
 * This adapter is a thin wrapper over the generic emit normaliser: it
 * stamps agent="cursor" when the payload does not say, and accepts either
 * a single payload or a JSONL stream of them (Cursor can batch).
 *
 * Pure: hook text in, drafts out. No fs, no network.
 */

import { emitBatch, emitOne, parseEmitPayloads } from "../core/emit.js";
import type { EmitIssue, EmitOptions, EmitResult, ReceiptDraft } from "../core/emit.js";
import type { AdapterOptions, IngestIssue, IngestResult, SessionLogAdapter } from "./types.js";

/** The agent name stamped onto Cursor receipts. */
export const CURSOR_AGENT = "cursor";

/** Stamps agent="cursor" onto payloads that do not carry one. */
function withCursorAgent(payload: unknown): unknown {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (typeof record["agent"] !== "string" || record["agent"].trim() === "") {
      return { ...record, agent: CURSOR_AGENT };
    }
  }
  return payload;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return null;
}

/**
 * Maps Cursor's flat token fields onto the receipt token split.
 *
 * Cursor reports `prompt_tokens` / `completion_tokens` with a flat
 * `cached_tokens` (OpenAI nests it under prompt_tokens_details). The generic
 * emit normaliser only understands the receipt split and the OpenAI usage
 * shape, so the adapter translates first. Native receipt-split fields and
 * OpenAI's nested details pass through untouched.
 */
function normaliseCursorTokens(payload: Record<string, unknown>): Record<string, unknown> {
  const raw = payload["tokens"] ?? payload["usage"];
  if (!isPlainObject(raw)) return payload;

  // Already the receipt split: leave it alone.
  const nativeKeys = ["fresh_input", "cache_read_input", "cache_write_input", "reasoning", "output"];
  if (nativeKeys.some((key) => toCount(raw[key]) !== null)) return payload;

  // OpenAI nested details: let the emit normaliser handle it.
  if (isPlainObject(raw["prompt_tokens_details"])) return payload;

  const prompt = toCount(raw["prompt_tokens"]) ?? toCount(raw["input_tokens"]) ?? 0;
  const completion = toCount(raw["completion_tokens"]) ?? toCount(raw["output_tokens"]) ?? 0;
  const cached = Math.min(toCount(raw["cached_tokens"]) ?? 0, prompt);
  const reasoning = toCount(raw["reasoning_tokens"]) ?? 0;
  return {
    ...payload,
    tokens: {
      fresh_input: Math.max(0, prompt - cached),
      cache_read_input: cached,
      cache_write_input: toCount(raw["cache_write_input"]) ?? 0,
      reasoning,
      output: Math.max(0, completion - reasoning),
    },
  };
}

/** Maps adapter options onto emit options. */
function toEmitOptions(options: AdapterOptions = {}): EmitOptions {
  return {
    ...(options.idFactory !== undefined ? { idFactory: options.idFactory } : {}),
    ...(options.pricingTable !== undefined ? { pricingTable: options.pricingTable } : {}),
    ...(options.pricingOn !== undefined ? { pricingOn: options.pricingOn } : {}),
  };
}

/**
 * Normalises Cursor hook output (one JSON object or JSONL of them) into
 * receipt drafts.
 */
export function ingestCursor(content: string, options: AdapterOptions = {}): IngestResult {
  const issues: IngestIssue[] = [];
  let payloads: unknown[];
  try {
    payloads = parseEmitPayloads(content).map((p) => {
      const stamped = withCursorAgent(p);
      return isPlainObject(stamped) ? normaliseCursorTokens(stamped) : stamped;
    });
  } catch (err) {
    const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "unparseable";
    const message = err instanceof Error ? err.message : String(err);
    return {
      agent: CURSOR_AGENT,
      receipts: [],
      issues: [{ line: null, code, message }],
      linesSeen: content.split("\n").filter((l) => l.trim() !== "").length,
    };
  }

  const emitOptions = toEmitOptions(options);
  const receipts: ReceiptDraft[] = [];
  payloads.forEach((payload, index) => {
    const result = emitOne(payload, emitOptions, payloads.length > 1 ? index : null);
    for (const issue of result.issues) {
      issues.push({
        line: payloads.length > 1 ? (issue.index ?? 0) + 1 : null,
        code: issue.code,
        message: issue.message,
      });
    }
    if (result.draft !== null) receipts.push(result.draft);
  });

  return {
    agent: CURSOR_AGENT,
    receipts,
    issues,
    linesSeen: payloads.length,
  };
}

/** Detects Cursor hook output: JSON (object/array/JSONL) mentioning cursor-ish fields. */
export function detectCursor(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed === "") return false;
  // A payload that names the cursor agent, or carries Cursor's chat-item
  // shape (chatStatus / cursorVersion), is recognised.
  if (/"agent"\s*:\s*"cursor"/.test(trimmed)) return true;
  if (/"cursorVersion"\s*:/.test(trimmed)) return true;
  if (/"chatStatus"\s*:/.test(trimmed)) return true;
  return false;
}

export const cursorAdapter: SessionLogAdapter = {
  id: "cursor",
  agent: CURSOR_AGENT,
  detect: detectCursor,
  ingest: ingestCursor,
};

export type { EmitIssue, EmitOptions, EmitResult };