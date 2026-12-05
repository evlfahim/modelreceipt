/**
 * Codex CLI session-log adapter.
 *
 * Codex CLI writes rollout files as JSONL: every line is an object with a
 * `timestamp` and a `type`. The lines that matter for receipts:
 *
 *   - {"type":"session_meta", "payload":{"id":..., "model":...}}  — the
 *     session's requested model and id
 *   - {"type":"response_item", "payload":{"type":"message", ...}} — turn
 *     boundaries
 *   - {"type":"event_msg", "payload":{"type":"token_count", "info":{
 *       "total_token_usage": {...}, "last_token_usage": {...}}}} —
 *     cumulative and per-turn token usage
 *   - {"type":"turn_context", "payload":{"model":...}} — the model actually
 *     serving the turn (may differ from session_meta: silent switch)
 *
 * This adapter emits one receipt per `token_count` event:
 *  - provider derived from the model id (gpt-, o-series or chatgpt- prefixed -> openai)
 *  - requested_model from session_meta, actual_model from the most recent
 *    turn_context (falling back to the requested model)
 *  - tokens from `last_token_usage` when present, else the delta of
 *     `total_token_usage` since the previous event
 *  - latency measured between consecutive token_count events
 *  - outcome "unknown" (rollout files do not record subprocess outcomes)
 *
 * Pure: takes log text, returns drafts. No fs, no network.
 */

import {
  contentId,
  defaultPolicy,
  emptyTokens,
  parseJsonLine,
  parseTimestamp,
  priceDraft,
  resolvePromptHash,
  splitLines,
  toIsoUtc,
  toNonEmptyString,
  toTokenCount,
  unknownOutcome,
} from "./types.js";
import type { AdapterOptions, IngestIssue, IngestResult, ReceiptDraft, SessionLogAdapter } from "./types.js";
import type { TokenSplit } from "../core/schema.js";

/** Maps a Codex/OpenAI model id to a provider key. */
export function providerForModel(model: string): string {
  if (model.startsWith("gpt") || model.startsWith("o") || model.startsWith("chatgpt")) {
    return "openai";
  }
  return "unknown";
}

interface TokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

function readUsage(value: unknown): TokenUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const input = toTokenCount(rec["input_tokens"]);
  const output = toTokenCount(rec["output_tokens"]);
  if (input === 0 && output === 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: toTokenCount(rec["cached_input_tokens"]),
    output_tokens: output,
    reasoning_output_tokens: toTokenCount(rec["reasoning_output_tokens"]),
  };
}

function usageToTokens(usage: TokenUsage): TokenSplit {
  const tokens = emptyTokens();
  // Codex reports cached input inside input_tokens; split it out.
  tokens.fresh_input = Math.max(0, usage.input_tokens - usage.cached_input_tokens);
  tokens.cache_read_input = usage.cached_input_tokens;
  tokens.cache_write_input = 0; // OpenAI has no cache-write billing
  tokens.reasoning = usage.reasoning_output_tokens;
  tokens.output = usage.output_tokens;
  return tokens;
}

/**
 * Extracts the text of a Codex user message payload.
 * Content is an array of blocks; input_text blocks contribute their "text".
 * Returns null when there is no usable text.
 */
function userPromptText(payload: Record<string, unknown>): string | null {
  const content = payload["content"];
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null && !Array.isArray(block)) {
      const text = (block as Record<string, unknown>)["text"];
      if (typeof text === "string" && text.trim() !== "") parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function subtractUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input_tokens: Math.max(0, a.input_tokens - b.input_tokens),
    cached_input_tokens: Math.max(0, a.cached_input_tokens - b.cached_input_tokens),
    output_tokens: Math.max(0, a.output_tokens - b.output_tokens),
    reasoning_output_tokens: Math.max(0, a.reasoning_output_tokens - b.reasoning_output_tokens),
  };
}

/**
 * Normalises a Codex CLI rollout log (JSONL) into receipt drafts.
 */
export function ingestCodexCli(content: string, options: AdapterOptions = {}): IngestResult {
  const lines = splitLines(content);
  const issues: IngestIssue[] = [];
  const drafts: ReceiptDraft[] = [];

  let sessionId: string | null = null;
  let requestedModel: string | null = null;
  let actualModel: string | null = null;
  let lastTotal: TokenUsage | null = null;
  let lastEventTs: Date | null = null;
  let eventIndex = 0;
  // Privacy: the most recent user prompt is hashed onto receipts, never
  // stored. Reset per session_meta boundary.
  let lastPromptText: string | null = null;

  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.trim() === "") return;
    const record = parseJsonLine(raw);
    if (record === null) {
      issues.push({ line: lineNo, code: "unparseable_line", message: "line is not a JSON object" });
      return;
    }

    const type = toNonEmptyString(record["type"]);
    const payload =
      typeof record["payload"] === "object" && record["payload"] !== null
        ? (record["payload"] as Record<string, unknown>)
        : null;
    const ts = parseTimestamp(record["timestamp"]);

    if (type === "session_meta" && payload !== null) {
      sessionId = toNonEmptyString(payload["id"]) ?? sessionId;
      requestedModel = toNonEmptyString(payload["model"]) ?? requestedModel;
      lastPromptText = null;
      return;
    }

    if (type === "response_item" && payload !== null) {
      if (toNonEmptyString(payload["type"]) === "message" && toNonEmptyString(payload["role"]) === "user") {
        const text = userPromptText(payload);
        if (text !== null) lastPromptText = text;
      }
      return;
    }

    if (type === "turn_context" && payload !== null) {
      const model = toNonEmptyString(payload["model"]);
      if (model !== null) actualModel = model;
      return;
    }

    if (type !== "event_msg" || payload === null) return;
    const payloadType = toNonEmptyString(payload["type"]);
    if (payloadType !== "token_count") return;

    const info =
      typeof payload["info"] === "object" && payload["info"] !== null
        ? (payload["info"] as Record<string, unknown>)
        : null;
    if (info === null) {
      issues.push({ line: lineNo, code: "missing_usage", message: "token_count event has no info" });
      return;
    }

    const last = readUsage(info["last_token_usage"]);
    const total = readUsage(info["total_token_usage"]);

    let usage: TokenUsage | null = null;
    if (last !== null) {
      usage = last;
    } else if (total !== null) {
      usage = lastTotal !== null ? subtractUsage(total, lastTotal) : total;
    }
    if (total !== null) lastTotal = total;

    if (usage === null) {
      issues.push({ line: lineNo, code: "empty_usage", message: "token_count event carries no usable tokens" });
      return;
    }

    const model = actualModel ?? requestedModel;
    if (model === null) {
      issues.push({ line: lineNo, code: "missing_model", message: "token_count event before any model was recorded" });
      return;
    }

    const latencyMs =
      ts !== null && lastEventTs !== null ? Math.max(0, ts.getTime() - lastEventTs.getTime()) : 0;
    if (ts !== null) lastEventTs = ts;

    const provider = providerForModel(model);
    if (provider === "unknown") {
      issues.push({ line: lineNo, code: "unknown_provider", message: `no provider mapping for model "${model}"` });
    }

    eventIndex += 1;
    const idSeed = `${sessionId ?? "codex"}:${eventIndex}:${model}`;
    const id = options.idFactory ? options.idFactory() : contentId("cx", idSeed);
    const runId = options.idFactory ? options.idFactory() : contentId("cxrun", idSeed);

    const draft: ReceiptDraft = {
      id,
      ts: ts !== null ? toIsoUtc(ts) : new Date(0).toISOString(),
      run_id: runId,
      agent: "codex-cli",
      provider,
      requested_model: requestedModel ?? model,
      actual_model: model,
      tokens: usageToTokens(usage),
      cost_usd: 0,
      price_table_version: "",
      latency_ms: latencyMs,
      ttft_ms: null,
      retries: 0,
      fallbacks: [],
      outcome: unknownOutcome(latencyMs),
      policy: defaultPolicy(),
      // Privacy: the user prompt is hashed, never stored. An explicit
      // options.promptHash wins over the log-derived prompt text.
      prompt_hash: resolvePromptHash({
        ...(options.promptHash !== undefined ? { promptHash: options.promptHash } : {}),
        promptText: lastPromptText,
      }),
      git_sha: null,
    };

    const priced = priceDraft(draft, options.pricingTable, options.pricingOn);
    draft.cost_usd = priced.cost.cost_usd;
    draft.price_table_version = priced.cost.price_table_version;
    if (priced.error !== null) {
      issues.push({ line: lineNo, code: "unknown_model", message: priced.error });
    }

    drafts.push(draft);
  });

  return { agent: "codex-cli", receipts: drafts, issues, linesSeen: lines.length };
}

/** Detects a Codex rollout log: JSONL with session_meta or token_count events. */
export function detectCodexCli(content: string): boolean {
  for (const line of splitLines(content)) {
    if (line.trim() === "") continue;
    const record = parseJsonLine(line);
    if (record === null) continue;
    const type = record["type"];
    if (type === "session_meta" || type === "turn_context") return true;
    if (type === "event_msg") {
      const payload = record["payload"];
      if (
        typeof payload === "object" &&
        payload !== null &&
        (payload as Record<string, unknown>)["type"] === "token_count"
      ) {
        return true;
      }
    }
  }
  return false;
}

export const codexCliAdapter: SessionLogAdapter = {
  id: "codex-cli",
  agent: "codex-cli",
  detect: detectCodexCli,
  ingest: ingestCodexCli,
};