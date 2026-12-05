import { describe, expect, it } from "vitest";

import {
  EmitError,
  emitBatch,
  emitFromText,
  emitOne,
  parseEmitPayloads,
  providerForModel,
  tokensFromUsage,
} from "../src/core/emit.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { validateReceipt } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";

function asReceipt(draft: ReturnType<typeof emitOne>["draft"]): Receipt {
  return { schema_version: 1, ...(draft as object) } as Receipt;
}

describe("emit: parseEmitPayloads", () => {
  it("accepts a single JSON object", () => {
    const payloads = parseEmitPayloads('{"model":"gpt-5"}');
    expect(payloads).toHaveLength(1);
  });

  it("accepts a JSON array", () => {
    const payloads = parseEmitPayloads('[{"model":"gpt-5"},{"model":"o3"}]');
    expect(payloads).toHaveLength(2);
  });

  it("accepts JSONL", () => {
    const payloads = parseEmitPayloads('{"model":"gpt-5"}\n{"model":"o3"}\n');
    expect(payloads).toHaveLength(2);
  });

  it("throws on empty input", () => {
    expect(() => parseEmitPayloads("   ")).toThrow(EmitError);
    try {
      parseEmitPayloads("");
    } catch (err) {
      expect((err as EmitError).code).toBe("empty_input");
    }
  });

  it("throws when nothing parses", () => {
    expect(() => parseEmitPayloads("hello\nworld")).toThrow(/no parseable JSON/);
  });

  it("throws for a JSON scalar payload", () => {
    expect(() => parseEmitPayloads("42")).toThrow(EmitError);
  });
});

describe("emit: providerForModel", () => {
  it("maps claude models to anthropic", () => {
    expect(providerForModel("claude-sonnet-4-5")).toBe("anthropic");
  });

  it("maps gpt/o-series models to openai", () => {
    expect(providerForModel("gpt-5")).toBe("openai");
    expect(providerForModel("o3")).toBe("openai");
    expect(providerForModel("o4-mini")).toBe("openai");
  });

  it("returns unknown for unmapped models", () => {
    expect(providerForModel("mystery-model")).toBe("unknown");
  });
});

describe("emit: tokensFromUsage", () => {
  it("maps OpenAI usage with cached tokens", () => {
    const tokens = tokensFromUsage({
      prompt_tokens: 1000,
      completion_tokens: 200,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 50 },
    });
    expect(tokens).toEqual({
      fresh_input: 600,
      cache_read_input: 400,
      cache_write_input: 0,
      reasoning: 50,
      output: 150,
    });
  });

  it("maps Anthropic-style usage fields", () => {
    const tokens = tokensFromUsage({
      input_tokens: 100,
      output_tokens: 40,
    });
    expect(tokens.fresh_input).toBe(100);
    expect(tokens.output).toBe(40);
  });

  it("never lets cached exceed prompt", () => {
    const tokens = tokensFromUsage({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 999 } });
    expect(tokens.cache_read_input).toBe(10);
    expect(tokens.fresh_input).toBe(0);
  });
});

describe("emit: emitOne", () => {
  it("produces a schema-valid receipt from a minimal payload", () => {
    const { draft, issues } = emitOne({ model: "gpt-5" });
    expect(issues).toHaveLength(0);
    expect(draft).not.toBeNull();
    const result = validateReceipt(asReceipt(draft));
    expect(result.ok).toBe(true);
    expect(draft?.agent).toBe("mr-emit");
    expect(draft?.provider).toBe("openai");
    expect(draft?.requested_model).toBe("gpt-5");
    expect(draft?.actual_model).toBe("gpt-5");
    expect(draft?.outcome.status).toBe("unknown");
  });

  it("prices against the bundled table", () => {
    const { draft } = emitOne(
      {
        model: "claude-sonnet-4-5",
        tokens: { fresh_input: 1_000_000, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 0 },
      },
      { pricingTable: DEFAULT_PRICING_TABLE, pricingOn: "2026-12-05" },
    );
    expect(draft?.cost_usd).toBe(3);
    expect(draft?.price_table_version).toBe("2026.12.01");
  });

  it("reports unknown_model without failing", () => {
    const { draft, issues } = emitOne({ model: "mystery-model-9000", provider: "acme" }, { pricingTable: DEFAULT_PRICING_TABLE });
    expect(draft?.cost_usd).toBe(0);
    expect(issues.some((i) => i.code === "unknown_model")).toBe(true);
    expect(validateReceipt(asReceipt(draft)).ok).toBe(true);
  });

  it("requires a model field", () => {
    const { draft, issues } = emitOne({ agent: "x" });
    expect(draft).toBeNull();
    expect(issues[0]?.code).toBe("missing_model");
  });

  it("records silent switches (requested != actual)", () => {
    const { draft } = emitOne({ model: "gpt-5", actual_model: "gpt-5-mini" });
    expect(draft?.requested_model).toBe("gpt-5");
    expect(draft?.actual_model).toBe("gpt-5-mini");
  });

  it("hashes prompts, never stores them", () => {
    const { draft } = emitOne({ model: "gpt-5", prompt: "hello world" });
    expect(draft?.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(draft?.policy.store_prompts).toBe(false);
    // The hash equals sha256("hello world").
    expect(draft?.prompt_hash).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    );
  });

  it("accepts an explicit prompt_hash and rejects malformed ones", () => {
    const hash = "a".repeat(64);
    const ok = emitOne({ model: "gpt-5", prompt_hash: hash });
    expect(ok.draft?.prompt_hash).toBe(hash);
    const bad = emitOne({ model: "gpt-5", prompt_hash: "nope" });
    expect(bad.draft?.prompt_hash).toBeNull();
    expect(bad.issues.some((i) => i.code === "invalid_prompt_hash")).toBe(true);
  });

  it("normalises outcome fields", () => {
    const { draft } = emitOne({
      model: "gpt-5",
      latency_ms: 1500,
      outcome: { status: "success", exit_code: 0, wall_time_ms: 1500, tests: { command: "npm test", passed: 3, failed: 0, total: 3 }, git_diff: { files: 2, insertions: 10, deletions: 1 } },
    });
    expect(draft?.outcome).toEqual({
      status: "success",
      exit_code: 0,
      wall_time_ms: 1500,
      tests: { command: "npm test", passed: 3, failed: 0, total: 3 },
      git_diff: { files: 2, insertions: 10, deletions: 1 },
    });
  });

  it("accepts OpenAI-style usage in the tokens field", () => {
    const { draft } = emitOne({
      model: "gpt-5",
      tokens: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 30 } },
    });
    expect(draft?.tokens.fresh_input).toBe(70);
    expect(draft?.tokens.cache_read_input).toBe(30);
    expect(draft?.tokens.output).toBe(50);
  });

  it("uses the idFactory when injected", () => {
    let n = 0;
    const { draft } = emitOne({ model: "gpt-5" }, { idFactory: () => `id-${n++}` });
    expect(draft?.id).toBe("id-0");
    expect(draft?.run_id).toBe("id-1");
  });

  it("honours a payload run_id", () => {
    const { draft } = emitOne({ model: "gpt-5", run_id: "run-42" });
    expect(draft?.run_id).toBe("run-42");
  });

  it("stamps policy budget cap when given", () => {
    const { draft } = emitOne({ model: "gpt-5" }, { budgetCapUsd: 5 });
    expect(draft?.policy.budget_cap_usd).toBe(5);
  });
});

describe("emit: emitBatch / emitFromText", () => {
  it("normalises a batch and reports per-payload issues", () => {
    const result = emitBatch([{ model: "gpt-5" }, { nope: true }, { model: "claude-sonnet-4-5" }]);
    expect(result.receipts).toHaveLength(2);
    expect(result.payloadsSeen).toBe(3);
    expect(result.issues.some((i) => i.code === "missing_model" && i.index === 1)).toBe(true);
  });

  it("emitFromText parses and normalises in one call", () => {
    const result = emitFromText('{"model":"gpt-5"}\n{"model":"o3"}\n', { pricingTable: DEFAULT_PRICING_TABLE });
    expect(result.receipts).toHaveLength(2);
    for (const draft of result.receipts) {
      expect(validateReceipt(asReceipt(draft)).ok).toBe(true);
    }
  });
});