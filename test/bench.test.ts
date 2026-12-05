import { describe, expect, it } from "vitest";

import {
  BENCH_SCHEMA_VERSION,
  BenchError,
  formatScorecard,
  mockProvider,
  parseTaskFile,
  paretoFrontier,
  pickWinner,
  runBench,
  stringifyScorecard,
  totalTokens,
} from "../src/core/bench.js";
import type { BenchProvider, BenchRow } from "../src/core/bench.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { validateReceipt } from "../src/core/schema.js";

/* ------------------------------------------------------------------ */
/* Task parsing                                                        */
/* ------------------------------------------------------------------ */

describe("parseTaskFile", () => {
  it("hashes plain-text task files", () => {
    const task = parseTaskFile("write a haiku about ledgers");
    expect(task.taskHash).toMatch(/^[0-9a-f]{64}$/);
    expect(task.text).toBe("write a haiku about ledgers");
    expect(task.name).toBeNull();
  });

  it("extracts task/name from a JSON file but still hashes the raw text", () => {
    const raw = JSON.stringify({ name: "haiku", task: "write a haiku about ledgers" });
    const task = parseTaskFile(raw);
    expect(task.name).toBe("haiku");
    expect(task.text).toBe("write a haiku about ledgers");
    // The hash identifies the exact file, not the extracted prompt.
    expect(task.taskHash).toMatch(/^[0-9a-f]{64}$/);
    expect(task.taskHash).not.toBe(parseTaskFile("write a haiku about ledgers").taskHash);
  });

  it("treats broken JSON as plain text", () => {
    const task = parseTaskFile("{not json");
    expect(task.text).toBe("{not json");
    expect(task.name).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Mock provider                                                       */
/* ------------------------------------------------------------------ */

describe("mockProvider", () => {
  it("is deterministic: same task + model yields the same call", async () => {
    const a = await mockProvider("gpt-5", "abc123");
    const b = await mockProvider("gpt-5", "abc123");
    expect(a).toEqual(b);
  });

  it("produces different profiles for different models", async () => {
    const mini = await mockProvider("gpt-5-mini", "task-1");
    const big = await mockProvider("claude-opus-4-1", "task-1");
    expect(mini.tokens.output).toBeLessThan(big.tokens.output);
    expect(mini.latencyMs).toBeLessThan(big.latencyMs);
    // Reasoning models think.
    expect(big.tokens.reasoning).toBeGreaterThan(0);
    expect(mini.tokens.reasoning).toBe(0);
  });

  it("produces different calls for different tasks", async () => {
    const a = await mockProvider("gpt-5", "task-a");
    const b = await mockProvider("gpt-5", "task-b");
    expect(a).not.toEqual(b);
  });
});

/* ------------------------------------------------------------------ */
/* runBench                                                            */
/* ------------------------------------------------------------------ */

describe("runBench", () => {
  const task = parseTaskFile("write a haiku about ledgers");
  const models = ["claude-3-5-haiku", "claude-sonnet-4-5", "gpt-5", "gpt-5-mini"];

  it("rejects an empty matrix", async () => {
    await expect(
      runBench({ task, models: [], pricingTable: DEFAULT_PRICING_TABLE }),
    ).rejects.toBeInstanceOf(BenchError);
  });

  it("produces one row and one receipt per model, priced locally", async () => {
    let n = 0;
    const result = await runBench({
      task,
      models,
      pricingTable: DEFAULT_PRICING_TABLE,
      idFactory: () => `id-${++n}`,
      now: new Date("2026-12-05T12:00:00.000Z"),
    });

    expect(result.schema_version).toBe(BENCH_SCHEMA_VERSION);
    expect(result.taskHash).toBe(task.taskHash);
    expect(result.providerId).toBe("mock");
    expect(result.priceTableVersion).toBe(DEFAULT_PRICING_TABLE.version);
    expect(result.rows).toHaveLength(models.length);
    expect(result.receipts).toHaveLength(models.length);
    expect(result.rows.map((r) => r.model)).toEqual(models);

    for (const [i, row] of result.rows.entries()) {
      // Cost is priced against the bundled table, not zero.
      expect(row.costUsd).toBeGreaterThan(0);
      expect(row.priceTableVersion).toBe(DEFAULT_PRICING_TABLE.version);
      expect(row.provider).not.toBe("unknown");
      expect(row.status).toBe("success");
      expect(row.quality).toBeGreaterThan(0);
      expect(row.quality).toBeLessThanOrEqual(1);
      expect(row.runId).toBe(result.receipts[i]?.run_id);
      expect(row.receiptId).toBe(result.receipts[i]?.id);
      expect(row.silentSwitch).toBe(false);
      // Derived metrics are consistent.
      expect(row.usdPerAcceptedChange).toBe(row.costUsd);
      expect(row.usdPerPassingTest).toBe(row.costUsd);
      expect(row.tokensPerDiffLine).toBe(Math.round((totalTokens(row.tokens) / row.diffLines) * 100) / 100);
    }
  });

  it("stamps schema-valid receipts whose prompt_hash is the task hash", async () => {
    const result = await runBench({
      task,
      models: ["gpt-5"],
      pricingTable: DEFAULT_PRICING_TABLE,
      now: new Date("2026-12-05T12:00:00.000Z"),
    });
    const receipt = result.receipts[0];
    expect(receipt).toBeDefined();
    const validation = validateReceipt({ ...receipt, schema_version: 1 });
    expect(validation.ok).toBe(true);
    expect(receipt?.prompt_hash).toBe(task.taskHash);
    expect(receipt?.agent).toBe("mr-bench");
    expect(receipt?.policy.store_prompts).toBe(false);
    expect(receipt?.outcome.status).toBe("success");
  });

  it("is reproducible: two benches of the same task give identical numbers", async () => {
    const opts = {
      task,
      models,
      pricingTable: DEFAULT_PRICING_TABLE,
      now: new Date("2026-12-05T12:00:00.000Z"),
    };
    const a = await runBench(opts);
    const b = await runBench(opts);
    expect(a.rows.map((r) => [r.costUsd, r.latencyMs, r.quality])).toEqual(
      b.rows.map((r) => [r.costUsd, r.latencyMs, r.quality]),
    );
  });

  it("keeps a failing cell in the scorecard instead of sinking the bench", async () => {
    const provider: BenchProvider = async (model, taskHash) => {
      if (model === "bad-model") throw new Error("upstream exploded");
      return mockProvider(model, taskHash);
    };
    const result = await runBench({
      task,
      models: ["gpt-5", "bad-model"],
      pricingTable: DEFAULT_PRICING_TABLE,
      provider,
    });
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]?.status).toBe("failure");
    expect(result.rows[1]?.quality).toBe(0);
    expect(result.rows[1]?.costUsd).toBe(0);
    expect(result.rows[0]?.status).toBe("success");
    // The winner is never the failure when something succeeded.
    expect(result.winner).toBe(0);
  });

  it("uses an injected grader for quality when supplied", async () => {
    const result = await runBench({
      task,
      models: ["gpt-5", "gpt-5-mini"],
      pricingTable: DEFAULT_PRICING_TABLE,
      grade: (model) => (model === "gpt-5" ? 0.9 : 0.2),
    });
    expect(result.rows[0]?.quality).toBe(0.9);
    expect(result.rows[1]?.quality).toBe(0.2);
    expect(result.winner).toBe(0);
  });

  it("flags silent switches from the provider's actual model", async () => {
    const provider: BenchProvider = async (model, taskHash) => {
      const call = await mockProvider(model, taskHash);
      return { ...call, actualModel: "gpt-5-turbo" };
    };
    const result = await runBench({
      task,
      models: ["gpt-5"],
      pricingTable: DEFAULT_PRICING_TABLE,
      provider,
    });
    expect(result.rows[0]?.silentSwitch).toBe(true);
    expect(result.rows[0]?.actualModel).toBe("gpt-5-turbo");
    // Unknown actual model: cost stays 0 but the row survives.
    expect(result.rows[0]?.costUsd).toBe(0);
  });

  it("prices unknown models at 0 without failing", async () => {
    const result = await runBench({
      task,
      models: ["mystery-model"],
      pricingTable: DEFAULT_PRICING_TABLE,
    });
    expect(result.rows[0]?.costUsd).toBe(0);
    expect(result.rows[0]?.priceTableVersion).toBe(DEFAULT_PRICING_TABLE.version);
    expect(result.rows[0]?.status).toBe("success");
  });
});

/* ------------------------------------------------------------------ */
/* Pareto frontier                                                     */
/* ------------------------------------------------------------------ */

function row(partial: Partial<BenchRow>): BenchRow {
  return {
    model: "m",
    provider: "openai",
    actualModel: "m",
    silentSwitch: false,
    runId: "r",
    receiptId: "i",
    tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 0 },
    costUsd: 1,
    priceTableVersion: "2026.12.01",
    latencyMs: 1000,
    ttftMs: null,
    retries: 0,
    fallbacks: [],
    status: "success",
    quality: 0.5,
    acceptedChanges: 1,
    passedTests: 1,
    diffLines: 1,
    usdPerAcceptedChange: 1,
    usdPerPassingTest: 1,
    tokensPerDiffLine: 0,
    ...partial,
  };
}

describe("paretoFrontier", () => {
  it("keeps rows nothing dominates on cost/latency/quality", () => {
    const rows = [
      row({ model: "cheap-slow", costUsd: 0.1, latencyMs: 5000, quality: 0.5 }),
      row({ model: "fast-pricey", costUsd: 1, latencyMs: 200, quality: 0.5 }),
      // "middle" is dominated by cheap-slow: cheaper (0.1 < 0.5), same latency,
      // better quality (0.5 > 0.3).
      row({ model: "middle", costUsd: 0.5, latencyMs: 5000, quality: 0.3 }),
      // "dominated" is dominated by fast-pricey: cheaper (1 < 1.2), faster
      // (200 < 4000), better quality (0.5 > 0.3).
      row({ model: "dominated", costUsd: 1.2, latencyMs: 4000, quality: 0.3 }),
    ];
    expect(paretoFrontier(rows)).toEqual([0, 1]);
  });

  it("a row equal to another is not dominated by it", () => {
    const rows = [row({ model: "a" }), row({ model: "b" })];
    expect(paretoFrontier(rows)).toEqual([0, 1]);
  });

  it("higher quality can rescue an expensive row", () => {
    const rows = [
      row({ model: "cheap", costUsd: 0.1, latencyMs: 1000, quality: 0.3 }),
      row({ model: "pricey-but-smart", costUsd: 1, latencyMs: 1000, quality: 0.9 }),
    ];
    expect(paretoFrontier(rows)).toEqual([0, 1]);
  });
});

describe("pickWinner", () => {
  it("picks the highest quality, tie-broken by cost then latency", () => {
    const rows = [
      row({ model: "smart", quality: 0.9, costUsd: 1 }),
      row({ model: "dumb", quality: 0.2, costUsd: 0.01 }),
    ];
    expect(pickWinner(rows)).toBe(0);

    const tie = [
      row({ model: "tie-cheap", quality: 0.5, costUsd: 0.1 }),
      row({ model: "tie-pricey", quality: 0.5, costUsd: 0.5 }),
    ];
    expect(pickWinner(tie)).toBe(0);

    const tieLatency = [
      row({ model: "slow", quality: 0.5, costUsd: 0.1, latencyMs: 5000 }),
      row({ model: "fast", quality: 0.5, costUsd: 0.1, latencyMs: 100 }),
    ];
    expect(pickWinner(tieLatency)).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Formatting / serialisation                                          */
/* ------------------------------------------------------------------ */

describe("formatScorecard / stringifyScorecard", () => {
  it("renders an aligned scorecard with PARETO and WINNER notes", async () => {
    const result = await runBench({
      task: parseTaskFile("task"),
      models: ["claude-3-5-haiku", "gpt-5"],
      pricingTable: DEFAULT_PRICING_TABLE,
      now: new Date("2026-12-05T12:00:00.000Z"),
    });
    const text = formatScorecard(result);
    expect(text).toContain("mr bench: task");
    expect(text).toContain("claude-3-5-haiku");
    expect(text).toContain("gpt-5");
    expect(text).toContain("PARETO");
    expect(text).toContain("WINNER");
    expect(text).toContain("Pareto frontier");
    expect(text).toContain("Winner:");
  });

  it("serialises to parseable JSON with rows and pareto indices", async () => {
    const result = await runBench({
      task: parseTaskFile("task"),
      models: ["gpt-5"],
      pricingTable: DEFAULT_PRICING_TABLE,
    });
    const parsed = JSON.parse(stringifyScorecard(result));
    expect(parsed.schema_version).toBe(BENCH_SCHEMA_VERSION);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.pareto).toEqual([0]);
    expect(parsed.winner).toBe(0);
    expect(parsed.taskHash).toBe(result.taskHash);
  });
});