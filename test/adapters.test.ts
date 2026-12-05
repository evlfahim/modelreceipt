import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ingestClaudeCode, detectClaudeCode, providerForModel } from "../src/adapters/claude-code.js";
import { ingestCodexCli, detectCodexCli } from "../src/adapters/codex-cli.js";
import { ingestOpenCode, detectOpenCode } from "../src/adapters/opencode.js";
import { ADAPTERS, detectAdapter } from "../src/adapters/index.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { validateReceipt } from "../src/core/schema.js";
import type { ReceiptDraft } from "../src/adapters/types.js";

const FIXTURES = new URL("../fixtures/logs/", import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), "utf8");
}

const PRICING_OPTS = { pricingTable: DEFAULT_PRICING_TABLE, pricingOn: "2026-12-06" };

/** Every draft must pass the receipt validator (schema_version is stamped by the ledger). */
function expectValidDrafts(drafts: ReceiptDraft[]): void {
  for (const draft of drafts) {
    const result = validateReceipt({ ...draft, schema_version: 1 });
    expect(result.ok, JSON.stringify(result.issues)).toBe(true);
  }
}

describe("claude-code adapter", () => {
  const content = readFixture("claude-code-session.jsonl");

  it("detects a Claude Code log", () => {
    expect(detectClaudeCode(content)).toBe(true);
    expect(detectClaudeCode("[]\nnot json")).toBe(false);
    expect(detectClaudeCode('{"type":"session_meta"}')).toBe(false);
  });

  it("normalises assistant turns into receipts", () => {
    const result = ingestClaudeCode(content, PRICING_OPTS);
    expect(result.agent).toBe("claude-code");
    expect(result.receipts).toHaveLength(4);
    expectValidDrafts(result.receipts);
  });

  it("maps the usage token split", () => {
    const result = ingestClaudeCode(content, PRICING_OPTS);
    const first = result.receipts[0];
    expect(first?.tokens).toEqual({
      fresh_input: 1200,
      cache_read_input: 8400,
      cache_write_input: 2100,
      reasoning: 0,
      output: 980,
    });
  });

  it("derives the provider from the model id", () => {
    expect(providerForModel("claude-sonnet-4-5")).toBe("anthropic");
    expect(providerForModel("claude-opus-4-1")).toBe("anthropic");
    expect(providerForModel("gpt-5")).toBe("unknown");
    const result = ingestClaudeCode(content, PRICING_OPTS);
    expect(result.receipts.map((r) => r.provider)).toEqual([
      "anthropic",
      "anthropic",
      "anthropic",
      "anthropic",
    ]);
  });

  it("computes cost against the pricing table and stamps the version", () => {
    const result = ingestClaudeCode(content, PRICING_OPTS);
    // Sonnet 4.5: 1200*3 + 8400*0.3 + 2100*3.75 + 980*15 (per Mtok)
    expect(result.receipts[0]?.cost_usd).toBeCloseTo(0.028695, 6);
    expect(result.receipts[0]?.price_table_version).toBe("2026.12.01");
  });

  it("measures latency between consecutive turns in a session", () => {
    const result = ingestClaudeCode(content, PRICING_OPTS);
    expect(result.receipts[0]?.latency_ms).toBe(0); // first turn: no previous
    expect(result.receipts[1]?.latency_ms).toBe(88_000); // 09:00:42 -> 09:02:10
    expect(result.receipts[2]?.latency_ms).toBe(200_000); // 09:02:10 -> 09:05:30
    expect(result.receipts[3]?.latency_ms).toBe(30_000); // 09:05:30 -> 09:06:00
  });

  it("reports issues for unparseable lines but keeps going", () => {
    const result = ingestClaudeCode(content, PRICING_OPTS);
    expect(result.issues.some((i) => i.code === "unparseable_line" && i.line === 8)).toBe(true);
    expect(result.linesSeen).toBe(9);
  });

  it("is deterministic without an idFactory (stable ids across runs)", () => {
    const a = ingestClaudeCode(content, PRICING_OPTS);
    const b = ingestClaudeCode(content, PRICING_OPTS);
    expect(a.receipts.map((r) => r.id)).toEqual(b.receipts.map((r) => r.id));
    expect(a.receipts.map((r) => r.run_id)).toEqual(b.receipts.map((r) => r.run_id));
  });

  it("uses the injected idFactory when given", () => {
    let n = 0;
    const result = ingestClaudeCode(content, { ...PRICING_OPTS, idFactory: () => `fixed-${n++}` });
    expect(result.receipts[0]?.id).toBe("fixed-0");
    expect(result.receipts[0]?.run_id).toBe("fixed-1");
  });

  it("flags unknown models when pricing is missing", () => {
    const log = JSON.stringify({
      type: "assistant",
      sessionId: "s1",
      timestamp: "2026-12-01T00:00:00.000Z",
      model: "mystery-model-9000",
      message: { usage: { input_tokens: 10, output_tokens: 5 } },
    });
    const result = ingestClaudeCode(log, PRICING_OPTS);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]?.cost_usd).toBe(0);
    expect(result.issues.some((i) => i.code === "unknown_model")).toBe(true);
  });

  it("handles an empty log", () => {
    const result = ingestClaudeCode("", PRICING_OPTS);
    expect(result.receipts).toHaveLength(0);
    expect(result.issues).toHaveLength(0);
  });
});

describe("codex-cli adapter", () => {
  const content = readFixture("codex-cli-rollout.jsonl");

  it("detects a Codex rollout log", () => {
    expect(detectCodexCli(content)).toBe(true);
    expect(detectCodexCli("[]")).toBe(false);
    expect(detectCodexCli('{"type":"user"}')).toBe(false);
  });

  it("normalises token_count events into receipts", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    expect(result.agent).toBe("codex-cli");
    expect(result.receipts).toHaveLength(4);
    expectValidDrafts(result.receipts);
  });

  it("splits cached input out of input_tokens and keeps reasoning", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    expect(result.receipts[0]?.tokens).toEqual({
      fresh_input: 600, // 1800 - 1200 cached
      cache_read_input: 1200,
      cache_write_input: 0,
      reasoning: 220,
      output: 640,
    });
  });

  it("falls back to total-usage deltas when last_token_usage is absent", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    // Last event has only total_token_usage (2500/1800/1100/220); the
    // previous total was (2370/1740/1045/220), so the delta is:
    const last = result.receipts[3];
    expect(last?.tokens).toEqual({
      fresh_input: 70, // (2500-1800) - (2370-1740) = 700 - 630
      cache_read_input: 60, // 1800 - 1740
      cache_write_input: 0,
      reasoning: 0, // 220 - 220
      output: 55, // 1100 - 1045
    });
  });

  it("tracks requested vs actual model across turn_context switches", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    expect(result.receipts[0]?.requested_model).toBe("gpt-5");
    expect(result.receipts[0]?.actual_model).toBe("gpt-5");
    // After the turn_context switch to gpt-5-mini:
    expect(result.receipts[2]?.requested_model).toBe("gpt-5");
    expect(result.receipts[2]?.actual_model).toBe("gpt-5-mini");
  });

  it("measures latency between token_count events", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    expect(result.receipts[0]?.latency_ms).toBe(0);
    expect(result.receipts[1]?.latency_ms).toBe(35_000); // 14:00:35 -> 14:01:10
    expect(result.receipts[2]?.latency_ms).toBe(30_000); // 14:01:10 -> 14:01:40
    expect(result.receipts[3]?.latency_ms).toBe(20_000); // 14:01:40 -> 14:02:00
  });

  it("reports the broken line as an issue", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    expect(result.issues.some((i) => i.code === "unparseable_line" && i.line === 9)).toBe(true);
  });

  it("prices gpt-5 tokens against the bundled table", () => {
    const result = ingestCodexCli(content, PRICING_OPTS);
    // gpt-5: 600*1.25 + 1200*0.125 + 220*10 + 640*10 (per Mtok)
    expect(result.receipts[0]?.cost_usd).toBeCloseTo(0.0095, 6);
    expect(result.receipts[0]?.price_table_version).toBe("2026.12.01");
  });
});

describe("opencode adapter", () => {
  const content = readFixture("opencode-session.json");

  it("detects an OpenCode log (JSON array form)", () => {
    expect(detectOpenCode(content)).toBe(true);
    expect(detectOpenCode("[]")).toBe(false);
    expect(detectOpenCode('{"role":"user"}')).toBe(false);
  });

  it("detects an OpenCode log (JSONL form)", () => {
    const records = JSON.parse(content) as unknown[];
    const jsonl = records.map((r) => JSON.stringify(r)).join("\n");
    expect(detectOpenCode(jsonl)).toBe(true);
    const result = ingestOpenCode(jsonl, PRICING_OPTS);
    expect(result.receipts).toHaveLength(4);
  });

  it("normalises assistant messages into receipts", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.agent).toBe("opencode");
    expect(result.receipts).toHaveLength(4);
    expectValidDrafts(result.receipts);
  });

  it("maps the tokens object including the cache split", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.receipts[0]?.tokens).toEqual({
      fresh_input: 1200,
      cache_read_input: 8400,
      cache_write_input: 2100,
      reasoning: 0,
      output: 980,
    });
    expect(result.receipts[1]?.tokens).toEqual({
      fresh_input: 640,
      cache_read_input: 512,
      cache_write_input: 0,
      reasoning: 220,
      output: 410,
    });
  });

  it("takes the provider from providerID", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.receipts.map((r) => r.provider)).toEqual([
      "anthropic",
      "openai",
      "anthropic",
      "unknown",
    ]);
  });

  it("skips user messages", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    // 5 records, 1 user message -> 4 assistant receipts
    expect(result.receipts).toHaveLength(4);
  });

  it("measures latency between messages in the same session", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.receipts[0]?.latency_ms).toBe(0); // first in ses_77aa
    expect(result.receipts[1]?.latency_ms).toBe(120_000); // +2 min
    expect(result.receipts[2]?.latency_ms).toBe(0); // first in ses_77bb
    expect(result.receipts[3]?.latency_ms).toBe(60_000); // +1 min
  });

  it("flags messages with no provider and no pricing entry", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.issues.some((i) => i.code === "unknown_provider")).toBe(true);
    expect(result.issues.some((i) => i.code === "unknown_model")).toBe(true);
    const last = result.receipts[3];
    expect(last?.cost_usd).toBe(0);
    expect(last?.provider).toBe("unknown");
  });

  it("prices anthropic tokens against the bundled table", () => {
    const result = ingestOpenCode(content, PRICING_OPTS);
    expect(result.receipts[0]?.cost_usd).toBeCloseTo(0.028695, 6);
  });
});

describe("adapter registry", () => {
  it("detects each fixture with the right adapter", () => {
    expect(detectAdapter(readFixture("claude-code-session.jsonl"))?.id).toBe("claude-code");
    expect(detectAdapter(readFixture("codex-cli-rollout.jsonl"))?.id).toBe("codex-cli");
    expect(detectAdapter(readFixture("opencode-session.json"))?.id).toBe("opencode");
  });

  it("returns null for unrecognised content", () => {
    expect(detectAdapter("hello world")).toBeNull();
    expect(detectAdapter("")).toBeNull();
  });

  it("exposes all four adapters (including cursor)", () => {
    expect(ADAPTERS.map((a) => a.id)).toEqual(["claude-code", "codex-cli", "opencode", "cursor"]);
  });
});
describe("adapter privacy: prompt hashing", () => {
  const SHA256_RE = /^[0-9a-f]{64}$/;

  it("claude-code hashes the most recent user line into prompt_hash", () => {
    const content = readFixture("claude-code-session.jsonl");
    const result = ingestClaudeCode(content, PRICING_OPTS);
    // The fixture's first user line is "refactor the ledger writer".
    const expected = createHash("sha256").update("refactor the ledger writer", "utf8").digest("hex");
    expect(result.receipts[0]?.prompt_hash).toBe(expected);
    // No receipt ever carries prompt text.
    for (const draft of result.receipts) {
      expect(draft).not.toHaveProperty("prompt");
      expect(draft).not.toHaveProperty("prompt_text");
      expect(draft).not.toHaveProperty("messages");
    }
  });

  it("codex-cli hashes the user response_item into prompt_hash", () => {
    const content = readFixture("codex-cli-rollout.jsonl");
    const result = ingestCodexCli(content, PRICING_OPTS);
    // The fixture's user message is "fix the flaky test".
    const expected = createHash("sha256").update("fix the flaky test", "utf8").digest("hex");
    expect(result.receipts[0]?.prompt_hash).toBe(expected);
    for (const draft of result.receipts) {
      expect(draft).not.toHaveProperty("prompt");
    }
  });

  it("opencode hashes the session's user message into prompt_hash", () => {
    const content = JSON.stringify([
      { id: "m1", sessionID: "s1", role: "user", time: { created: 1795795200000 }, text: "ship the privacy layer" },
      {
        id: "m2",
        sessionID: "s1",
        role: "assistant",
        providerID: "anthropic",
        model: "claude-sonnet-4-5",
        time: { created: 1795795260000 },
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    ]);
    const result = ingestOpenCode(content, PRICING_OPTS);
    const expected = createHash("sha256").update("ship the privacy layer", "utf8").digest("hex");
    expect(result.receipts[0]?.prompt_hash).toBe(expected);
    for (const draft of result.receipts) {
      expect(draft).not.toHaveProperty("prompt");
    }
  });

  it("opencode leaves prompt_hash null when the user message has no text", () => {
    const result = ingestOpenCode(readFixture("opencode-session.json"), PRICING_OPTS);
    expect(result.receipts[0]?.prompt_hash).toBeNull();
  });

  it("an explicit options.promptHash wins over log-derived text", () => {
    const explicit = "a".repeat(64);
    const cc = ingestClaudeCode(readFixture("claude-code-session.jsonl"), { ...PRICING_OPTS, promptHash: explicit });
    expect(cc.receipts[0]?.prompt_hash).toBe(explicit);
    const cx = ingestCodexCli(readFixture("codex-cli-rollout.jsonl"), { ...PRICING_OPTS, promptHash: explicit });
    expect(cx.receipts[0]?.prompt_hash).toBe(explicit);
    const oc = ingestOpenCode(readFixture("opencode-session.json"), { ...PRICING_OPTS, promptHash: explicit });
    expect(oc.receipts[0]?.prompt_hash).toBe(explicit);
  });

  it("a malformed explicit promptHash falls back to hashing the log text", () => {
    const cc = ingestClaudeCode(readFixture("claude-code-session.jsonl"), { ...PRICING_OPTS, promptHash: "not-a-hash" });
    expect(cc.receipts[0]?.prompt_hash).toMatch(SHA256_RE);
  });

  it("prompt_hash is null when the log carries no user prompt", () => {
    const log = [
      JSON.stringify({
        type: "assistant",
        sessionId: "s1",
        message: { model: "claude-sonnet-4-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 10, output_tokens: 5 } },
        timestamp: "2026-12-01T09:00:00.000Z",
      }),
    ].join("\n");
    const result = ingestClaudeCode(log, PRICING_OPTS);
    expect(result.receipts[0]?.prompt_hash).toBeNull();
  });
});
