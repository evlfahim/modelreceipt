/**
 * Adapter registry: auto-detection and dispatch for `mr ingest`.
 *
 * Detection order matters: Claude Code and Codex logs are both JSONL but
 * carry different marker fields, OpenCode messages carry providerID, and
 * Cursor hook payloads name the cursor agent. The registry is pure — the
 * caller injects the log content.
 */

import { claudeCodeAdapter, detectClaudeCode } from "./claude-code.js";
import { codexCliAdapter, detectCodexCli } from "./codex-cli.js";
import { openCodeAdapter, detectOpenCode } from "./opencode.js";
import { cursorAdapter, detectCursor } from "./cursor.js";
import type { SessionLogAdapter } from "./types.js";

/** All built-in session-log adapters, in detection priority order. */
export const ADAPTERS: readonly SessionLogAdapter[] = [claudeCodeAdapter, codexCliAdapter, openCodeAdapter, cursorAdapter];

/**
 * Picks the adapter that recognises the given log content.
 * Returns null when no adapter matches.
 */
export function detectAdapter(content: string): SessionLogAdapter | null {
  for (const adapter of ADAPTERS) {
    if (adapter.detect(content)) return adapter;
  }
  return null;
}

export { claudeCodeAdapter, detectClaudeCode, ingestClaudeCode, providerForModel as claudeProviderForModel } from "./claude-code.js";
export { codexCliAdapter, detectCodexCli, ingestCodexCli } from "./codex-cli.js";
export { openCodeAdapter, detectOpenCode, ingestOpenCode } from "./opencode.js";
export { cursorAdapter, detectCursor, ingestCursor, CURSOR_AGENT } from "./cursor.js";
export {
  contentId,
  defaultPolicy,
  emptyTokens,
  parseJsonLine,
  priceDraft,
  randomId,
  sha256Hex,
  splitLines,
  unknownOutcome,
} from "./types.js";
export type {
  AdapterOptions,
  IngestIssue,
  IngestResult,
  ReceiptDraft,
  SessionLogAdapter,
} from "./types.js";