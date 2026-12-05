/**
 * Claude Code session-log adapter.
 *
 * Claude Code writes one JSON object per line to
 * `~/.claude/projects/<project>/<session>.jsonl`. Each line carries a type
 * ("user", "assistant", "system", "summary", ...), a timestamp, a session
 * id and — on assistant lines — the model that served the turn plus a
 * `message.usage` token split.
 *
 * This adapter normalises each assistant turn into a receipt draft:
 *  - provider is derived from the model id (claude* -> anthropic)
 *  - requested_model is the model the session asked for; when the log
 *    shows a different model served the turn, actual_model differs
 *    (silent switch — detected in a later step, but the fields are here)
 *  - usage maps: input_tokens -> fresh_input, cache_read_input_tokens ->
 *    cache_read_input, cache_creation_input_tokens -> cache_write_input,
 *    output_tokens -> output. Reasoning tokens are not reported by Claude
 *    Code and stay 0.
 *  - latency is measured between consecutive assistant turns in the same
 *    session (null when there is no previous turn to measure from)
 *  - outcome is "unknown" with exit_code null: session logs do not record
 *    subprocess outcomes (that is `mr run`'s job, step 8)
 *
 * Pure: takes log text, returns drafts. No fs, no network.
 */

import { RECEIPT_SCHEMA_VERSION } from "../core/schema.js";
import type { Receipt } from "../core/schema.js";
import {
  contentId,
  defaultPolicy,
  emptyTokens,
  parseJsonLine,
  parseTimestamp,
  priceDraft,
  randomId,
  resolvePromptHash,
  sha256Hex,
  splitLines,
  toCount,
  toIsoUtc,
  toNonEmptyString,
  toNumber,
  toTokenCount,
  unknownOutcome,
} from "./types.js";
import type { AdapterOptions, IngestIssue, IngestResult, ReceiptDraft, SessionLogAdapter } from "./types.js";

/** Maps a Claude model id to a provider key. */
export function providerForModel(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  return "unknown";
}

interface AssistantTurn {
  line: number;
  ts: Date;
  sessionId: string;
  model: string;
  usage: Record<string, unknown>;
  requestId: string | null;
  /**
   * Text of the most recent user prompt seen *before* this turn. Captured
   * during the first pass so each receipt binds the prompt that actually
   * preceded it (hashed onto prompt_hash, never stored).
   */
  promptText: string | null;
}

/**
 * Extracts the text of a Claude Code user line's message content.
 * Content is either a plain string or an array of content blocks; text
 * blocks contribute their "text" field. Returns null when there is no
 * usable text (tool results, images, ...).
 */
function userPromptText(record: Record<string, unknown>): string | null {
  const message = record["message"];
  if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") return content.trim() === "" ? null : content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "object" && block !== null && !Array.isArray(block)) {
        const text = (block as Record<string, unknown>)["text"];
        if (typeof text === "string" && text.trim() !== "") parts.push(text);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

/**
 * Normalises a Claude Code session log (JSONL) into receipt drafts.
 */
export function ingestClaudeCode(content: string, options: AdapterOptions = {}): IngestResult {
  const lines = splitLines(content);
  const issues: IngestIssue[] = [];
  const drafts: ReceiptDraft[] = [];

  // First pass: collect assistant turns with their usage. User lines are
  // tracked too: the most recent user prompt per session becomes the
  // receipt's prompt_hash (hashed, never stored — privacy by default).
  const turns: AssistantTurn[] = [];
  const lastPromptBySession = new Map<string, string>();
  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.trim() === "") return;
    const record = parseJsonLine(raw);
    if (record === null) {
      issues.push({ line: lineNo, code: "unparseable_line", message: "line is not a JSON object" });
      return;
    }
    const type = toNonEmptyString(record["type"]);
    if (type === "user") {
      const sessionId = toNonEmptyString(record["sessionId"]) ?? `line-${lineNo}`;
      const text = userPromptText(record);
      if (text !== null) lastPromptBySession.set(sessionId, text);
      return;
    }
    if (type !== "assistant") return;

    const ts = parseTimestamp(record["timestamp"]);
    if (ts === null) {
      issues.push({ line: lineNo, code: "missing_timestamp", message: "assistant line has no usable timestamp" });
      return;
    }
    const message = record["message"];
    const messageObj =
      typeof message === "object" && message !== null && !Array.isArray(message)
        ? (message as Record<string, unknown>)
        : null;
    const model =
      toNonEmptyString(record["model"]) ??
      (messageObj !== null ? toNonEmptyString(messageObj["model"]) : null);
    if (model === null) {
      issues.push({ line: lineNo, code: "missing_model", message: "assistant line has no model" });
      return;
    }
    const usage = messageObj !== null ? messageObj["usage"] : undefined;
    const usageObj =
      typeof usage === "object" && usage !== null && !Array.isArray(usage)
        ? (usage as Record<string, unknown>)
        : {};
    const requestId = toNonEmptyString(record["requestId"]);

    turns.push({
      line: lineNo,
      ts,
      sessionId: toNonEmptyString(record["sessionId"]) ?? `line-${lineNo}`,
      model,
      usage: usageObj,
      requestId,
      // Privacy: bind the prompt that preceded this turn, not the session's
      // final prompt. Hashed onto prompt_hash, never stored.
      promptText: lastPromptBySession.get(toNonEmptyString(record["sessionId"]) ?? `line-${lineNo}`) ?? null,
    });
  });

  // Second pass: build drafts. Latency = gap since the previous assistant
  // turn in the same session (the log does not record per-turn latency).
  const lastTsBySession = new Map<string, Date>();
  for (const turn of turns) {
    const prev = lastTsBySession.get(turn.sessionId);
    const latencyMs = prev !== undefined ? Math.max(0, turn.ts.getTime() - prev.getTime()) : 0;
    lastTsBySession.set(turn.sessionId, turn.ts);

    const tokens = emptyTokens();
    tokens.fresh_input = toTokenCount(turn.usage["input_tokens"]);
    tokens.cache_read_input = toTokenCount(turn.usage["cache_read_input_tokens"]);
    tokens.cache_write_input = toTokenCount(turn.usage["cache_creation_input_tokens"]);
    tokens.output = toTokenCount(turn.usage["output_tokens"]);

    const provider = providerForModel(turn.model);
    if (provider === "unknown") {
      issues.push({
        line: turn.line,
        code: "unknown_provider",
        message: `no provider mapping for model "${turn.model}"`,
      });
    }

    const idSeed = `${turn.sessionId}:${turn.line}:${turn.model}`;
    const id = options.idFactory ? options.idFactory() : contentId("cc", idSeed);
    const runId = options.idFactory ? options.idFactory() : contentId("ccrun", idSeed);

    const draft: ReceiptDraft = {
      id,
      ts: toIsoUtc(turn.ts),
      run_id: runId,
      agent: "claude-code",
      provider,
      requested_model: turn.model,
      actual_model: turn.model,
      tokens,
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
        promptText: turn.promptText,
      }),
      git_sha: null,
    };

    const priced = priceDraft(draft, options.pricingTable, options.pricingOn);
    draft.cost_usd = priced.cost.cost_usd;
    draft.price_table_version = priced.cost.price_table_version;
    if (priced.error !== null) {
      issues.push({ line: turn.line, code: "unknown_model", message: priced.error });
    }

    drafts.push(draft);
  }

  return { agent: "claude-code", receipts: drafts, issues, linesSeen: lines.length };
}

/** Detects a Claude Code log: JSONL with "type":"assistant" + "message.usage". */
export function detectClaudeCode(content: string): boolean {
  for (const line of splitLines(content)) {
    if (line.trim() === "") continue;
    const record = parseJsonLine(line);
    if (record === null) continue;
    if (record["type"] === "assistant" && "message" in record) {
      return true;
    }
  }
  return false;
}

export const claudeCodeAdapter: SessionLogAdapter = {
  id: "claude-code",
  agent: "claude-code",
  detect: detectClaudeCode,
  ingest: ingestClaudeCode,
};