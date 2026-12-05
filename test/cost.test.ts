import { describe, expect, it } from "vitest";

import {
  CostEngineError,
  USD_DECIMALS,
  computeCost,
  computeCostForModel,
  formatCostBreakdown,
  formatUsd,
  roundUsd,
  stampReceiptCost,
} from "../src/core/cost.js";
import type { CostBreakdown } from "../src/core/cost.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import type { ModelPricing, PricingTable } from "../src/core/pricing.js";
import type { TokenSplit } from "../src/core/schema.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function tokens(partial: Partial<TokenSplit> = {}): TokenSplit {
  return {
    fresh_input: 0,
    cache_read_input: 0,
    cache_write_input: 0,
    reasoning: 0,
    output: 0,
    ...partial,
  };
}

function makePricing(overrides: Partial<ModelPricing> = {}): ModelPricing {
  return {
    input_per_mtok: 3,
    output_per_mtok: 15,
    cache_read_multiplier: 0.1,
    cache_write_multiplier: 1.25,
    reasoning_per_mtok: null,
    effective_from: "2025-09-29",
    effective_until: null,
    notes: null,
    ...overrides,
  };
}

function makeTable(pricing: ModelPricing, version = "2026.12.01"): PricingTable {
  return {
    version,
    updated_at: "2026-12-01",
    providers: {
      anthropic: { display_name: "Anthropic", models: { "claude-sonnet-4-5": pricing } },
    },
  };
}

/* ------------------------------------------------------------------ */
/* Published Anthropic pricing examples                                */
/* ------------------------------------------------------------------ */

describe("cost engine: published Anthropic pricing", () => {
  // Anthropic published rates: Sonnet 4.5 $3/Mtok in, $15/Mtok out,
  // cache reads at 0.1x input ($0.30/Mtok), cache writes at 1.25x ($3.75/Mtok).
  it("prices 1M fresh Sonnet input tokens at $3.00", () => {
    const b = computeCost(tokens({ fresh_input: 1_000_000 }), makePricing());
    expect(b.fresh_input).toBe(3);
    expect(b.total_usd).toBe(3);
  });

  it("prices 1M cache-read Sonnet tokens at $0.30 (0.1x input)", () => {
    const b = computeCost(tokens({ cache_read_input: 1_000_000 }), makePricing());
    expect(b.cache_read_input).toBe(0.3);
  });

  it("prices 1M cache-write Sonnet tokens at $3.75 (1.25x input)", () => {
    const b = computeCost(tokens({ cache_write_input: 1_000_000 }), makePricing());
    expect(b.cache_write_input).toBe(3.75);
  });

  it("prices 1M output Sonnet tokens at $15.00", () => {
    const b = computeCost(tokens({ output: 1_000_000 }), makePricing());
    expect(b.output).toBe(15);
  });

  it("bills reasoning at the output rate when reasoning_per_mtok is null", () => {
    const b = computeCost(tokens({ reasoning: 1_000_000 }), makePricing());
    expect(b.reasoning).toBe(15);
  });

  // Opus 4.1: $15/Mtok in, $75/Mtok out.
  it("prices Opus 4.1 at published rates ($15 in / $75 out)", () => {
    const opus = makePricing({
      input_per_mtok: 15,
      output_per_mtok: 75,
      effective_from: "2025-08-05",
    });
    const b = computeCost(tokens({ fresh_input: 100_000, output: 10_000 }), opus);
    expect(b.fresh_input).toBe(1.5); // 100k * $15/M
    expect(b.output).toBe(0.75); // 10k * $75/M
    expect(b.total_usd).toBe(2.25);
  });

  // Haiku 3.5: $0.80/Mtok in, $4/Mtok out, cache write 1.25x = $1/Mtok.
  it("prices Haiku 3.5 at published rates ($0.80 in / $4 out)", () => {
    const haiku = makePricing({
      input_per_mtok: 0.8,
      output_per_mtok: 4,
      effective_from: "2024-10-01",
    });
    const b = computeCost(tokens({ fresh_input: 1_000_000, cache_write_input: 1_000_000 }), haiku);
    expect(b.fresh_input).toBe(0.8);
    expect(b.cache_write_input).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Published OpenAI pricing examples                                   */
/* ------------------------------------------------------------------ */

describe("cost engine: published OpenAI pricing", () => {
  // GPT-4.1: $2/Mtok in, $8/Mtok out, cached input at 25% ($0.50/Mtok).
  it("prices 1M cached GPT-4.1 input tokens at $0.50 (0.25x input)", () => {
    const gpt41 = makePricing({
      input_per_mtok: 2,
      output_per_mtok: 8,
      cache_read_multiplier: 0.25,
      cache_write_multiplier: 1,
    });
    const b = computeCost(tokens({ cache_read_input: 1_000_000 }), gpt41);
    expect(b.cache_read_input).toBe(0.5);
  });

  // GPT-5: $1.25/Mtok in, $10/Mtok out, cached input at 90% off ($0.125/Mtok).
  it("prices 1M cached GPT-5 input tokens at $0.125 (0.1x input)", () => {
    const gpt5 = makePricing({
      input_per_mtok: 1.25,
      output_per_mtok: 10,
      cache_read_multiplier: 0.1,
      cache_write_multiplier: 1,
    });
    const b = computeCost(tokens({ cache_read_input: 1_000_000 }), gpt5);
    expect(b.cache_read_input).toBe(0.125);
  });

  it("prices 1M output GPT-5 tokens at $10.00", () => {
    const gpt5 = makePricing({ input_per_mtok: 1.25, output_per_mtok: 10 });
    const b = computeCost(tokens({ output: 1_000_000 }), gpt5);
    expect(b.output).toBe(10);
  });

  it("bills reasoning at a distinct reasoning_per_mtok when set", () => {
    const pricing = makePricing({ reasoning_per_mtok: 5 });
    const b = computeCost(tokens({ reasoning: 1_000_000 }), pricing);
    expect(b.reasoning).toBe(5);
  });

  it("prices o3 at published rates ($2 in / $8 out)", () => {
    const o3 = makePricing({
      input_per_mtok: 2,
      output_per_mtok: 8,
      cache_read_multiplier: 0.25,
      cache_write_multiplier: 1,
    });
    const b = computeCost(tokens({ fresh_input: 500_000, output: 250_000 }), o3);
    expect(b.fresh_input).toBe(1);
    expect(b.output).toBe(2);
    expect(b.total_usd).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* Mixed splits and totals                                             */
/* ------------------------------------------------------------------ */

describe("cost engine: mixed splits", () => {
  it("sums all five components for a realistic Sonnet run", () => {
    const b = computeCost(
      tokens({
        fresh_input: 1000,
        cache_read_input: 2000,
        cache_write_input: 500,
        reasoning: 300,
        output: 400,
      }),
      makePricing(),
    );
    expect(b.fresh_input).toBe(0.003); // 1000 * 3/M
    expect(b.cache_read_input).toBe(0.0006); // 2000 * 3/M * 0.1
    expect(b.cache_write_input).toBe(0.001875); // 500 * 3/M * 1.25
    expect(b.reasoning).toBe(0.0045); // 300 * 15/M
    expect(b.output).toBe(0.006); // 400 * 15/M
    expect(b.total_usd).toBe(0.015975);
  });

  it("total equals the exact sum of the rounded components", () => {
    const b = computeCost(
      tokens({ fresh_input: 12345, cache_read_input: 6789, output: 4321, reasoning: 999 }),
      makePricing(),
    );
    const sum = b.fresh_input + b.cache_read_input + b.cache_write_input + b.reasoning + b.output;
    expect(b.total_usd).toBe(roundUsd(sum));
  });

  it("zero tokens cost zero", () => {
    const b = computeCost(tokens(), makePricing());
    expect(b.total_usd).toBe(0);
    expect(b.fresh_input).toBe(0);
    expect(b.output).toBe(0);
  });

  it("prices against the bundled default table", () => {
    const b = computeCostForModel(
      DEFAULT_PRICING_TABLE,
      "anthropic",
      "claude-sonnet-4-5",
      tokens({ fresh_input: 1_000_000 }),
      { on: "2026-12-05" },
    );
    expect(b.fresh_input).toBe(3);
    expect(b.price_table_version).toBe(DEFAULT_PRICING_TABLE.version);
    expect(b.effective).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Rounding                                                            */
/* ------------------------------------------------------------------ */

describe("cost engine: currency rounding", () => {
  it("defaults to 6 decimal places", () => {
    expect(USD_DECIMALS).toBe(6);
    expect(roundUsd(1.23456789)).toBe(1.234568);
  });

  it("rounds half away from zero", () => {
    expect(roundUsd(0.0000005)).toBe(0.000001);
    expect(roundUsd(1.0000005)).toBe(1.000001);
    expect(roundUsd(1.0000004)).toBe(1);
  });

  it("strips binary float noise deterministically", () => {
    // 14.5 * 1e6 in binary float is 14499999.999999998; must round to 14.5.
    expect(roundUsd(14.5)).toBe(14.5);
    expect(roundUsd(0.1 + 0.2)).toBe(0.3);
  });

  it("honours a custom decimals argument", () => {
    expect(roundUsd(1.23456, 2)).toBe(1.23);
    expect(roundUsd(1.235, 2)).toBe(1.24);
    expect(roundUsd(1.5, 0)).toBe(2);
  });

  it("computeCost honours options.decimals", () => {
    const b = computeCost(tokens({ fresh_input: 1234567 }), makePricing(), { decimals: 2 });
    expect(b.fresh_input).toBe(3.7); // 1234567 * 3/M = 3.703701 -> 3.70
  });

  it("rejects invalid decimals", () => {
    expect(() => roundUsd(1, -1)).toThrow(CostEngineError);
    expect(() => roundUsd(1, 13)).toThrow(CostEngineError);
    expect(() => roundUsd(1, 1.5)).toThrow(CostEngineError);
  });

  it("rejects non-finite amounts", () => {
    expect(() => roundUsd(Number.NaN)).toThrow(CostEngineError);
    expect(() => roundUsd(Number.POSITIVE_INFINITY)).toThrow(CostEngineError);
  });
});

/* ------------------------------------------------------------------ */
/* Table lookup, stamping and errors                                   */
/* ------------------------------------------------------------------ */

describe("cost engine: table lookup and stamping", () => {
  it("stamps provider, model, table version and effective flag", () => {
    const table = makeTable(makePricing(), "2026.12.01");
    const stamped = computeCostForModel(
      table,
      "anthropic",
      "claude-sonnet-4-5",
      tokens({ output: 1000 }),
      { on: "2026-12-05" },
    );
    expect(stamped.provider).toBe("anthropic");
    expect(stamped.model).toBe("claude-sonnet-4-5");
    expect(stamped.price_table_version).toBe("2026.12.01");
    expect(stamped.effective).toBe(true);
    expect(stamped.output).toBe(0.015);
  });

  it("reports effective=false outside the effective window", () => {
    const table = makeTable(makePricing({ effective_from: "2027-01-01" }));
    const stamped = computeCostForModel(
      table,
      "anthropic",
      "claude-sonnet-4-5",
      tokens({ output: 1000 }),
      { on: "2026-12-05" },
    );
    expect(stamped.effective).toBe(false);
  });

  it("throws unknown_model for a missing entry", () => {
    const table = makeTable(makePricing());
    expect(() =>
      computeCostForModel(table, "anthropic", "nope", tokens()),
    ).toThrowError(CostEngineError);
    try {
      computeCostForModel(table, "anthropic", "nope", tokens());
    } catch (err) {
      expect((err as CostEngineError).code).toBe("unknown_model");
    }
  });

  it("throws invalid_tokens for negative or non-integer counts", () => {
    expect(() => computeCost(tokens({ fresh_input: -1 }), makePricing())).toThrowError(CostEngineError);
    expect(() => computeCost(tokens({ output: 1.5 }), makePricing())).toThrowError(CostEngineError);
    try {
      computeCost(tokens({ fresh_input: -5 }), makePricing());
    } catch (err) {
      expect((err as CostEngineError).code).toBe("invalid_tokens");
    }
  });

  it("throws invalid_pricing for a broken pricing entry", () => {
    const bad = makePricing() as unknown as ModelPricing;
    bad.input_per_mtok = -1;
    expect(() => computeCost(tokens(), bad)).toThrowError(CostEngineError);
    try {
      computeCost(tokens(), bad);
    } catch (err) {
      expect((err as CostEngineError).code).toBe("invalid_pricing");
    }
  });
});

describe("cost engine: stampReceiptCost", () => {
  const receipt = {
    tokens: tokens({ fresh_input: 1000, output: 500 }),
    provider: "anthropic",
    requested_model: "claude-sonnet-4-5",
    actual_model: "claude-sonnet-4-5",
    cost_usd: 0,
    price_table_version: "old",
    other: "kept",
  };

  it("sets cost_usd and price_table_version from the table", () => {
    const table = makeTable(makePricing(), "2026.12.01");
    const stamped = stampReceiptCost(receipt, table, { on: "2026-12-05" });
    // 1000 * 3/M + 500 * 15/M = 0.003 + 0.0075 = 0.0105
    expect(stamped.cost_usd).toBe(0.0105);
    expect(stamped.price_table_version).toBe("2026.12.01");
    expect(stamped.other).toBe("kept");
  });

  it("does not mutate the input receipt", () => {
    const table = makeTable(makePricing());
    stampReceiptCost(receipt, table);
    expect(receipt.cost_usd).toBe(0);
    expect(receipt.price_table_version).toBe("old");
  });

  it("prices a silent switch at the model actually served", () => {
    const table: PricingTable = {
      version: "2026.12.01",
      updated_at: "2026-12-01",
      providers: {
        anthropic: {
          display_name: "Anthropic",
          models: {
            "claude-sonnet-4-5": makePricing(),
            "claude-opus-4-1": makePricing({ input_per_mtok: 15, output_per_mtok: 75 }),
          },
        },
      },
    };
    const switched = { ...receipt, actual_model: "claude-opus-4-1" };
    const stamped = stampReceiptCost(switched, table, { on: "2026-12-05" });
    // 1000 * 15/M + 500 * 75/M = 0.015 + 0.0375 = 0.0525
    expect(stamped.cost_usd).toBe(0.0525);
  });
});

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

describe("cost engine: formatting", () => {
  it("formatUsd renders fixed decimals", () => {
    expect(formatUsd(3)).toBe("$3.000000");
    expect(formatUsd(0.015975, 4)).toBe("$0.0160");
  });

  it("formatCostBreakdown lists every component and the total", () => {
    const b: CostBreakdown = {
      fresh_input: 0.003,
      cache_read_input: 0.0006,
      cache_write_input: 0.001875,
      reasoning: 0.0045,
      output: 0.006,
      total_usd: 0.015975,
    };
    const text = formatCostBreakdown(b);
    expect(text).toContain("fresh input:    $0.003000");
    expect(text).toContain("cache read:     $0.000600");
    expect(text).toContain("cache write:    $0.001875");
    expect(text).toContain("reasoning:      $0.004500");
    expect(text).toContain("output:         $0.006000");
    expect(text).toContain("total:          $0.015975");
  });
});