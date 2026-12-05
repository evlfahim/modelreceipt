import { describe, expect, it } from "vitest";

import { cursorAdapter, detectCursor, ingestCursor, CURSOR_AGENT } from "../src/adapters/cursor.js";
import { ADAPTERS, detectAdapter } from "../src/adapters/index.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { validateReceipt } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";
import { cursorEventToEmitPayload } from "../scripts/cursor-hook.mjs";

function asReceipt(draft: unknown): Receipt {
  return { schema_version: 1, ...(draft as object) } as Receipt;
}

const CURSOR_EVENT = {
  chatStatus: "done",
  cursorVersion: "1.7.0",
  model: "claude-sonnet-4-5",
  tokens: { prompt_tokens: 1200, completion_tokens: 340, cached_tokens: 800 },
  latency_ms: 4200,
  prompt: "refactor the ledger module",
  git_sha: "abc1234",
};

describe("cursor hook script: cursorEventToEmitPayload", () => {
  it("maps a Cursor event onto an emit payload", () => {
    const payload = cursorEventToEmitPayload(CURSOR_EVENT);
    expect(payload).not.toBeNull();
    expect(payload?.agent).toBe("cursor");
    expect(payload?.model).toBe("claude-sonnet-4-5");
    expect(payload?.tokens).toEqual({
      fresh_input: 1200,
      cache_read_input: 800,
      cache_write_input: 0,
      reasoning: 0,
      output: 340,
    });
    expect(payload?.latency_ms).toBe(4200);
    expect(payload?.git_sha).toBe("abc1234");
    // Prompt is hashed, never stored.
    expect(payload?.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(payload?.prompt).toBeUndefined();
  });

  it("returns null when the event has no model", () => {
    expect(cursorEventToEmitPayload({ chatStatus: "done" })).toBeNull();
    expect(cursorEventToEmitPayload(null)).toBeNull();
  });

  it("keeps an explicit actual_model (silent switch)", () => {
    const payload = cursorEventToEmitPayload({ ...CURSOR_EVENT, actual_model: "claude-opus-4-1" });
    expect(payload?.actual_model).toBe("claude-opus-4-1");
  });
});

describe("cursor adapter: detect", () => {
  it("detects a cursor agent payload", () => {
    expect(detectCursor(JSON.stringify({ agent: "cursor", model: "gpt-5" }))).toBe(true);
  });

  it("detects Cursor chat-item shape", () => {
    expect(detectCursor('{"cursorVersion":"1.7.0","chatStatus":"done"}')).toBe(true);
  });

  it("does not detect claude-code logs", () => {
    const claudeLine = JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4-5", usage: {} } });
    expect(detectCursor(claudeLine)).toBe(false);
  });

  it("does not detect empty content", () => {
    expect(detectCursor("")).toBe(false);
    expect(detectCursor("   ")).toBe(false);
  });

  it("is registered in the adapter registry", () => {
    expect(ADAPTERS.map((a) => a.id)).toContain("cursor");
    expect(cursorAdapter.id).toBe("cursor");
    expect(cursorAdapter.agent).toBe(CURSOR_AGENT);
  });

  it("auto-detection finds cursor for cursor payloads", () => {
    const cursorPayload = JSON.stringify({ agent: "cursor", model: "gpt-5" });
    expect(detectAdapter(cursorPayload)?.id).toBe("cursor");
  });
});

describe("cursor adapter: ingest", () => {
  it("normalises a single event into a valid receipt", () => {
    const result = ingestCursor(JSON.stringify(CURSOR_EVENT), { pricingTable: DEFAULT_PRICING_TABLE, pricingOn: "2026-12-05" });
    expect(result.agent).toBe("cursor");
    expect(result.receipts).toHaveLength(1);
    const draft = result.receipts[0]!;
    expect(draft.agent).toBe("cursor");
    expect(draft.provider).toBe("anthropic");
    // The hook maps Cursor's flat token fields onto the receipt split:
    // prompt_tokens is the total input, cached_tokens is the cached part of
    // it, so fresh_input = prompt_tokens - cached_tokens.
    expect(draft.tokens.fresh_input).toBe(400);
    expect(draft.tokens.cache_read_input).toBe(800);
    expect(draft.tokens.output).toBe(340);
    expect(draft.latency_ms).toBe(4200);
    expect(draft.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(draft.git_sha).toBe("abc1234");
    // 400 fresh input @ $3/Mtok + 800 cache read @ 0.1x + 340 output @ $15/Mtok
    expect(draft.cost_usd).toBeCloseTo(400 * 3e-6 + 800 * 0.3e-6 + 340 * 15e-6, 6);
    expect(validateReceipt(asReceipt(draft)).ok).toBe(true);
  });

  it("normalises a JSONL stream of events", () => {
    const stream = `${JSON.stringify(CURSOR_EVENT)}\n${JSON.stringify({ ...CURSOR_EVENT, model: "gpt-5" })}\n`;
    const result = ingestCursor(stream);
    expect(result.receipts).toHaveLength(2);
    expect(result.receipts[0]!.agent).toBe("cursor");
    expect(result.receipts[1]!.provider).toBe("openai");
  });

  it("stamps agent=cursor even when the payload omits it", () => {
    const result = ingestCursor(JSON.stringify({ model: "gpt-5" }));
    expect(result.receipts[0]!.agent).toBe("cursor");
  });

  it("keeps an explicit agent from the payload", () => {
    const result = ingestCursor(JSON.stringify({ agent: "my-wrapper", model: "gpt-5" }));
    expect(result.receipts[0]!.agent).toBe("my-wrapper");
  });

  it("reports issues for payloads without a model", () => {
    const result = ingestCursor(JSON.stringify({ chatStatus: "done" }));
    expect(result.receipts).toHaveLength(0);
    expect(result.issues.some((i) => i.code === "missing_model")).toBe(true);
  });

  it("reports unparseable input as an issue, not a throw", () => {
    const result = ingestCursor("not json at all");
    expect(result.receipts).toHaveLength(0);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("prices unknown models at 0 with an issue", () => {
    const result = ingestCursor(JSON.stringify({ model: "mystery-model-9000" }), { pricingTable: DEFAULT_PRICING_TABLE });
    expect(result.receipts[0]!.cost_usd).toBe(0);
    expect(result.issues.some((i) => i.code === "unknown_model")).toBe(true);
  });
});