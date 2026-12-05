/**
 * OpenCode session-log adapter.
 *
 * OpenCode stores sessions as JSON files under
 * `~local/share/opencode/project/<project>/storage/session/message/info/<msg>.json`
 * (message metadata) and `.../message/part/<part>.json` (message parts).
 * The info file carries the model, provider and a `tokens` object:
 *
 *   {"tokens":{"input":1200,"output":340,"reasoning":80,"cache":{"read":8400,"write":2100}}}
 *
 * This adapter emits one receipt per assistant message info file:
 *  - provider comes from the log's `providerID`/`provider` field
 *  - requested_model and actual_model both come from the message's model
 *    (OpenCode records what served the turn; a requested/actual mismatch
 *    is detected in a later step)
 *  - tokens map: input -> fresh_input, cache.read -> cache_read_input,
 *    cache.write -> cache_write_input, reasoning -> reasoning,
 *    output -> output
 *  - latency is measured between consecutive assistant messages by
 *    timestamp; outcome is "unknown" (message logs do not record
 *    subprocess outcomes)
 *
 * The adapter accepts either a JSON array of message-info objects or a
 * JSONL stream of them, so both the on-disk layout and an exported dump
 * can be ingested. Pure: takes log text, returns drafts. No fs, no network.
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

interface OpenCodeMessage {
  line: number;
  ts: Date | null;
  id: string;
  sessionId: string;
  provider: string;
  model: string;
  /**
   * Text of the most recent user message in the same session, when the log
   * carries one. Hashed onto the receipt's prompt_hash, never stored.
   */
  promptText: string | null;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

/**
 * Extracts the text of an OpenCode user message. The text lives under
 * "text", "content" (string) or a "parts" array with text parts.
 * Returns null when there is no usable text.
 */
function messageText(info: Record<string, unknown>): string | null {
  const direct = toNonEmptyString(info["text"]) ?? toNonEmptyString(info["content"]);
  if (direct !== null) return direct;
  const parts = info["parts"];
  if (Array.isArray(parts)) {
    const texts: string[] = [];
    for (const part of parts) {
      if (typeof part === "object" && part !== null && !Array.isArray(part)) {
        const text = (part as Record<string, unknown>)["text"];
        if (typeof text === "string" && text.trim() !== "") texts.push(text);
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  return null;
}

function isAssistantMessage(record: Record<string, unknown>): boolean {
  const role = record["role"];
  if (role === "assistant") return true;
  // Some dumps nest the role: {"info":{"role":"assistant",...}}
  const info = record["info"];
  return typeof info === "object" && info !== null && (info as Record<string, unknown>)["role"] === "assistant";
}

function readMessage(record: Record<string, unknown>, lineNo: number): OpenCodeMessage | null {
  const info =
    typeof record["info"] === "object" && record["info"] !== null
      ? (record["info"] as Record<string, unknown>)
      : record;

  const model = toNonEmptyString(info["model"]) ?? toNonEmptyString(info["modelID"]);
  if (model === null) return null;

  const provider =
    toNonEmptyString(info["providerID"]) ??
    toNonEmptyString(info["provider"]) ??
    toNonEmptyString(info["provider_id"]) ??
    "unknown";

  const tokensRec =
    typeof info["tokens"] === "object" && info["tokens"] !== null
      ? (info["tokens"] as Record<string, unknown>)
      : {};
  const cacheRec =
    typeof tokensRec["cache"] === "object" && tokensRec["cache"] !== null
      ? (tokensRec["cache"] as Record<string, unknown>)
      : {};

  const timeRec =
    typeof info["time"] === "object" && info["time"] !== null
      ? (info["time"] as Record<string, unknown>)
      : {};

  return {
    line: lineNo,
    ts: parseTimestamp(timeRec["created"] ?? info["createdAt"] ?? info["created"]),
    id: toNonEmptyString(info["id"]) ?? `line-${lineNo}`,
    sessionId: toNonEmptyString(info["sessionID"]) ?? toNonEmptyString(info["session_id"]) ?? "opencode",
    provider,
    model,
    promptText: null,
    tokens: {
      input: toTokenCount(tokensRec["input"]),
      output: toTokenCount(tokensRec["output"]),
      reasoning: toTokenCount(tokensRec["reasoning"]),
      cacheRead: toTokenCount(cacheRec["read"]),
      cacheWrite: toTokenCount(cacheRec["write"]),
    },
  };
}

/**
 * Normalises an OpenCode session log into receipt drafts.
 * Accepts a JSON array of message-info objects or JSONL of the same.
 */
export function ingestOpenCode(content: string, options: AdapterOptions = {}): IngestResult {
  const issues: IngestIssue[] = [];
  const drafts: ReceiptDraft[] = [];

  // Collect candidate records: try JSON array first, then JSONL.
  const records: Array<{ record: Record<string, unknown>; line: number }> = [];
  const trimmed = content.trim();
  if (trimmed.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (Array.isArray(value)) {
        value.forEach((item, i) => {
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            records.push({ record: item as Record<string, unknown>, line: i + 1 });
          }
        });
      }
    } catch {
      // Fall through to JSONL parsing.
    }
  }
  if (records.length === 0) {
    splitLines(content).forEach((raw, index) => {
      const lineNo = index + 1;
      if (raw.trim() === "") return;
      const record = parseJsonLine(raw);
      if (record === null) {
        issues.push({ line: lineNo, code: "unparseable_line", message: "line is not a JSON object" });
        return;
      }
      records.push({ record, line: lineNo });
    });
  }

  const messages: OpenCodeMessage[] = [];
  // Privacy: the most recent user prompt per session is hashed onto the
  // assistant receipts, never stored.
  const lastPromptBySession = new Map<string, string>();
  for (const { record, line } of records) {
    if (!isAssistantMessage(record)) {
      const info =
        typeof record["info"] === "object" && record["info"] !== null
          ? (record["info"] as Record<string, unknown>)
          : record;
      if (toNonEmptyString(info["role"]) === "user") {
        const sessionId = toNonEmptyString(info["sessionID"]) ?? toNonEmptyString(info["session_id"]) ?? "opencode";
        const text = messageText(info);
        if (text !== null) lastPromptBySession.set(sessionId, text);
      }
      continue;
    }
    const message = readMessage(record, line);
    if (message === null) {
      issues.push({ line, code: "missing_model", message: "assistant message has no model" });
      continue;
    }
    message.promptText = lastPromptBySession.get(message.sessionId) ?? null;
    messages.push(message);
  }

  // Latency: gap since the previous assistant message in the same session,
  // in log order (the on-disk layout is already chronological).
  const lastTsBySession = new Map<string, Date>();
  const latencyByMessage = new Map<OpenCodeMessage, number>();
  for (const message of messages) {
    const prev = lastTsBySession.get(message.sessionId);
    const latency =
      message.ts !== null && prev !== undefined ? Math.max(0, message.ts.getTime() - prev.getTime()) : 0;
    latencyByMessage.set(message, latency);
    if (message.ts !== null) lastTsBySession.set(message.sessionId, message.ts);
  }

  for (const message of messages) {
    const latencyMs = latencyByMessage.get(message) ?? 0;

    if (message.provider === "unknown") {
      issues.push({
        line: message.line,
        code: "unknown_provider",
        message: `no provider recorded for model "${message.model}"`,
      });
    }

    const idSeed = `${message.sessionId}:${message.id}:${message.model}`;
    const id = options.idFactory ? options.idFactory() : contentId("oc", idSeed);
    const runId = options.idFactory ? options.idFactory() : contentId("ocrun", idSeed);

    const draft: ReceiptDraft = {
      id,
      ts: message.ts !== null ? toIsoUtc(message.ts) : new Date(0).toISOString(),
      run_id: runId,
      agent: "opencode",
      provider: message.provider,
      requested_model: message.model,
      actual_model: message.model,
      tokens: {
        fresh_input: message.tokens.input,
        cache_read_input: message.tokens.cacheRead,
        cache_write_input: message.tokens.cacheWrite,
        reasoning: message.tokens.reasoning,
        output: message.tokens.output,
      },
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
        promptText: message.promptText,
      }),
      git_sha: null,
    };

    const priced = priceDraft(draft, options.pricingTable, options.pricingOn);
    draft.cost_usd = priced.cost.cost_usd;
    draft.price_table_version = priced.cost.price_table_version;
    if (priced.error !== null) {
      issues.push({ line: message.line, code: "unknown_model", message: priced.error });
    }

    drafts.push(draft);
  }

  return { agent: "opencode", receipts: drafts, issues, linesSeen: records.length };
}

/** Detects an OpenCode log: assistant messages with providerID/model fields. */
export function detectOpenCode(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (Array.isArray(value)) {
        return value.some(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            isAssistantMessage(item as Record<string, unknown>),
        );
      }
    } catch {
      // fall through
    }
  }
  for (const line of splitLines(content)) {
    if (line.trim() === "") continue;
    const record = parseJsonLine(line);
    if (record === null) continue;
    if (isAssistantMessage(record)) return true;
  }
  return false;
}

export const openCodeAdapter: SessionLogAdapter = {
  id: "opencode",
  agent: "opencode",
  detect: detectOpenCode,
  ingest: ingestOpenCode,
};