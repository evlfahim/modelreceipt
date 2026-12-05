import { describe, expect, it } from "vitest";

import {
  BUDGET_SCHEMA_VERSION,
  DEFAULT_BUDGET_CONFIG,
  BudgetConfigError,
  checkBudget,
  estimateRunCost,
  formatBudgetDecision,
  parseBudgetConfig,
  providerForModel,
  stringifyBudgetConfig,
  sumSpend,
  validateBudgetConfig,
} from "../src/core/budget.js";
import type { BudgetConfig } from "../src/core/budget.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { validateReceipt } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function receipt(partial: Partial<Receipt> & { run_id: string; cost_usd: number }): Receipt {
  return {
    schema_version: 1,
    id: partial.id ?? `id-${partial.run_id}-${partial.cost_usd}`,
    ts: partial.ts ?? "2026-12-05T12:00:00.000Z",
    run_id: partial.run_id,
    agent: partial.agent ?? "test",
    provider: partial.provider ?? "openai",
    requested_model: partial.requested_model ?? "gpt-5",
    actual_model: partial.actual_model ?? "gpt-5",
    tokens: partial.tokens ?? { fresh_input: 0, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 0 },
    cost_usd: partial.cost_usd,
    price_table_version: partial.price_table_version ?? "2026.12.01",
    latency_ms: partial.latency_ms ?? 100,
    ttft_ms: partial.ttft_ms ?? null,
    retries: partial.retries ?? 0,
    fallbacks: partial.fallbacks ?? [],
    outcome: partial.outcome ?? { status: "success", exit_code: 0, wall_time_ms: 100, tests: null, git_diff: null },
    policy: partial.policy ?? { store_prompts: false, budget_cap_usd: null },
    prompt_hash: partial.prompt_hash ?? null,
    git_sha: partial.git_sha ?? null,
  };
}

const CONFIG: BudgetConfig = {
  version: 1,
  per_run_usd: 1,
  per_session_usd: 5,
  per_project_usd: 10,
  notes: null,
};

/* ------------------------------------------------------------------ */
/* Config parsing / validation                                         */
/* ------------------------------------------------------------------ */

describe("budget config parsing", () => {
  it("parses a full config", () => {
    const config = parseBudgetConfig(
      JSON.stringify({ version: 1, per_run_usd: 2.5, per_session_usd: 10, per_project_usd: 50, notes: "team cap" }),
    );
    expect(config).toEqual({ version: 1, per_run_usd: 2.5, per_session_usd: 10, per_project_usd: 50, notes: "team cap" });
  });

  it("defaults missing fields to null caps and version 1", () => {
    const config = parseBudgetConfig(JSON.stringify({}));
    expect(config).toEqual(DEFAULT_BUDGET_CONFIG);
  });

  it("rejects unparseable JSON", () => {
    expect(() => parseBudgetConfig("{not json")).toThrow(BudgetConfigError);
    try {
      parseBudgetConfig("{not json");
    } catch (err) {
      expect((err as BudgetConfigError).issues[0]!.code).toBe("unparseable");
    }
  });

  it("rejects negative or non-finite caps", () => {
    expect(() => parseBudgetConfig(JSON.stringify({ per_run_usd: -1 }))).toThrow(BudgetConfigError);
    expect(() => parseBudgetConfig(JSON.stringify({ per_project_usd: "ten" }))).toThrow(BudgetConfigError);
  });

  it("rejects a non-object config", () => {
    expect(() => parseBudgetConfig("[1,2,3]")).toThrow(BudgetConfigError);
  });

  it("validateBudgetConfig reports structured issues without throwing", () => {
    const result = validateBudgetConfig({ per_run_usd: 1, bogus: true });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "bogus" && i.code === "unknown_field")).toBe(true);
  });

  it("stringifyBudgetConfig round-trips", () => {
    const text = stringifyBudgetConfig(CONFIG);
    expect(parseBudgetConfig(text)).toEqual(CONFIG);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("DEFAULT_BUDGET_CONFIG is all uncapped", () => {
    expect(DEFAULT_BUDGET_CONFIG.per_run_usd).toBeNull();
    expect(DEFAULT_BUDGET_CONFIG.per_session_usd).toBeNull();
    expect(DEFAULT_BUDGET_CONFIG.per_project_usd).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Pre-flight estimate                                                 */
/* ------------------------------------------------------------------ */

describe("estimateRunCost (pre-flight)", () => {
  it("prices a planned token split against the bundled table", () => {
    // gpt-5: $1.25/Mtok in, $10/Mtok out.
    const estimate = estimateRunCost(DEFAULT_PRICING_TABLE, "gpt-5", {
      fresh_input: 100_000,
      output: 50_000,
    });
    expect(estimate.provider).toBe("openai");
    expect(estimate.model).toBe("gpt-5");
    expect(estimate.estimated_usd).toBeCloseTo(0.125 + 0.5, 6);
    expect(estimate.price_table_version).toBe(DEFAULT_PRICING_TABLE.version);
    expect(estimate.effective).toBe(true);
  });

  it("fills absent token fields with zero and honours cache multipliers", () => {
    // claude-sonnet-4-5: $3/Mtok in, cache read 0.1x, cache write 1.25x.
    const estimate = estimateRunCost(DEFAULT_PRICING_TABLE, "claude-sonnet-4-5", {
      cache_read_input: 1_000_000,
      cache_write_input: 1_000_000,
    });
    expect(estimate.provider).toBe("anthropic");
    expect(estimate.tokens.fresh_input).toBe(0);
    expect(estimate.estimated_usd).toBeCloseTo(3 * 0.1 + 3 * 1.25, 6);
  });

  it("accepts an explicit provider override", () => {
    const estimate = estimateRunCost(DEFAULT_PRICING_TABLE, "gpt-5", { output: 1000 }, { provider: "openai" });
    expect(estimate.provider).toBe("openai");
  });

  it("throws unknown_model for unpriced models", () => {
    expect(() => estimateRunCost(DEFAULT_PRICING_TABLE, "mystery-model", { output: 1 })).toThrow(/unknown_model|no pricing entry/);
  });

  it("providerForModel maps model prefixes", () => {
    expect(providerForModel("claude-opus-4-1")).toBe("anthropic");
    expect(providerForModel("gpt-5")).toBe("openai");
    expect(providerForModel("o3")).toBe("openai");
    expect(providerForModel("mystery")).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ */
/* Spend accounting                                                    */
/* ------------------------------------------------------------------ */

describe("sumSpend", () => {
  const receipts = [
    receipt({ run_id: "sess-1-call-1", cost_usd: 1 }),
    receipt({ run_id: "sess-1-call-2", cost_usd: 2 }),
    receipt({ run_id: "sess-2-call-1", cost_usd: 4 }),
  ];

  it("sums run, session and project scopes", () => {
    const totals = sumSpend(receipts, "sess-1-call-2", "sess-1");
    expect(totals.run).toBe(2);
    expect(totals.session).toBe(3);
    expect(totals.project).toBe(7);
    expect(totals.receipts).toBe(3);
  });

  it("handles null scopes", () => {
    const totals = sumSpend(receipts, null, null);
    expect(totals.run).toBe(0);
    expect(totals.session).toBe(0);
    expect(totals.project).toBe(7);
  });

  it("skips receipts with non-finite or negative cost", () => {
    const bad = receipt({ run_id: "x", cost_usd: 1 });
    (bad as { cost_usd: number }).cost_usd = Number.NaN;
    const totals = sumSpend([bad, ...receipts], null, null);
    expect(totals.project).toBe(7);
  });
});

/* ------------------------------------------------------------------ */
/* checkBudget decisions                                               */
/* ------------------------------------------------------------------ */

describe("checkBudget", () => {
  it("allows a run within all caps", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "sess-1-a", cost_usd: 0.5 })],
      runId: "sess-1-a",
      sessionPrefix: "sess-1",
      projectedCostUsd: 0.25,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.breaches).toEqual([]);
    expect(decision.evidence).toBeNull();
    expect(decision.spend.project).toBe(0.5);
  });

  it("defaults to uncapped when no config is given", () => {
    const decision = checkBudget({ projectedCostUsd: 1000 });
    expect(decision.allowed).toBe(true);
  });

  it("blocks when the per-run cap would be exceeded", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "r1", cost_usd: 0.8 })],
      runId: "r1",
      projectedCostUsd: 0.5,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.breaches).toHaveLength(1);
    expect(decision.breaches[0]!.kind).toBe("per_run");
    expect(decision.breaches[0]!.cap_usd).toBe(1);
    expect(decision.breaches[0]!.spent_usd).toBe(0.8);
    expect(decision.breaches[0]!.projected_usd).toBeCloseTo(1.3, 6);
  });

  it("blocks when the per-session cap would be exceeded", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [
        receipt({ run_id: "s1-a", cost_usd: 3 }),
        receipt({ run_id: "s1-b", cost_usd: 1.5 }),
        receipt({ run_id: "s2-a", cost_usd: 1 }),
      ],
      runId: "s1-b",
      sessionPrefix: "s1",
      projectedCostUsd: 1,
    });
    expect(decision.allowed).toBe(false);
    // Both per_run (1.5 + 1 > 1) and per_session (4.5 + 1 > 5) are breached.
    expect(decision.breaches.map((b) => b.kind)).toEqual(["per_run", "per_session"]);
    const session = decision.breaches.find((b) => b.kind === "per_session")!;
    expect(session.spent_usd).toBe(4.5);
  });

  it("blocks when the per-project cap would be exceeded", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "s1-a", cost_usd: 9.5 })],
      runId: "s1-a",
      sessionPrefix: "s1",
      projectedCostUsd: 1,
    });
    expect(decision.allowed).toBe(false);
    const kinds = decision.breaches.map((b) => b.kind);
    expect(kinds).toContain("per_project");
    const project = decision.breaches.find((b) => b.kind === "per_project")!;
    expect(project.spent_usd).toBe(9.5);
    expect(project.projected_usd).toBeCloseTo(10.5, 6);
  });

  it("does not block at exactly the cap (caps are exclusive on exceedance)", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [],
      runId: "r1",
      projectedCostUsd: 1,
    });
    expect(decision.allowed).toBe(true);
  });

  it("produces a schema-valid evidence receipt on a halt", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "r1", cost_usd: 0.9 })],
      runId: "r1",
      projectedCostUsd: 0.5,
      model: "gpt-5",
      provider: "openai",
      idFactory: (() => {
        let n = 0;
        return () => `fixed-id-${n++}`;
      })(),
      now: new Date("2026-12-05T12:00:00.000Z"),
    });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).not.toBeNull();
    const evidence = decision.evidence!;
    expect(evidence.agent).toBe("mr-budget");
    expect(evidence.outcome.status).toBe("aborted");
    expect(evidence.outcome.exit_code).toBeNull();
    expect(evidence.cost_usd).toBe(0);
    expect(evidence.policy.budget_cap_usd).toBe(1);
    expect(evidence.policy.store_prompts).toBe(false);
    expect(evidence.id).toBe("fixed-id-0");
    // run_id defaults to the caller's run scope when given.
    expect(evidence.run_id).toBe("r1");
    expect(evidence.ts).toBe("2026-12-05T12:00:00.000Z");
    // The evidence must pass the receipt validator (extra fields are warnings).
    const result = validateReceipt({ ...evidence, schema_version: 1 });
    expect(result.ok).toBe(true);
    expect(result.issues.every((i) => i.severity === "warning")).toBe(true);
  });

  it("stamps the tightest breached cap on the evidence policy", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "s1-a", cost_usd: 9.6 })],
      runId: "s1-a",
      sessionPrefix: "s1",
      projectedCostUsd: 1,
    });
    expect(decision.allowed).toBe(false);
    // per_run (1), per_session (5) and per_project (10) all breached; tightest is per_run.
    expect(decision.breaches.length).toBe(3);
    expect(decision.evidence!.policy.budget_cap_usd).toBe(1);
  });

  it("evidence carries halt_reason and breach detail as forward-compat fields", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "r1", cost_usd: 0.9 })],
      runId: "r1",
      projectedCostUsd: 0.5,
    });
    const evidence = decision.evidence as unknown as Record<string, unknown>;
    expect(typeof evidence["halt_reason"]).toBe("string");
    expect(String(evidence["halt_reason"])).toContain("per-run");
    expect(Array.isArray(evidence["breaches"])).toBe(true);
    expect((evidence["breaches"] as unknown[]).length).toBe(1);
  });

  it("BUDGET_SCHEMA_VERSION matches the receipt schema", () => {
    expect(BUDGET_SCHEMA_VERSION).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

describe("formatBudgetDecision", () => {
  it("renders an allowed decision", () => {
    const decision = checkBudget({ config: CONFIG, projectedCostUsd: 0.1 });
    const text = formatBudgetDecision(decision);
    expect(text).toContain("per-run $1.00");
    expect(text).toContain("OK: within all caps.");
  });

  it("renders a halted decision with breaches and the evidence id", () => {
    const decision = checkBudget({
      config: CONFIG,
      receipts: [receipt({ run_id: "r1", cost_usd: 0.9 })],
      runId: "r1",
      projectedCostUsd: 0.5,
      idFactory: (() => {
        let n = 0;
        return () => `ev-${n++}`;
      })(),
    });
    const text = formatBudgetDecision(decision);
    expect(text).toContain("HALT");
    expect(text).toContain("[per_run]");
    expect(text).toContain("ev-0");
  });

  it("renders uncapped configs", () => {
    const decision = checkBudget({ projectedCostUsd: 0 });
    const text = formatBudgetDecision(decision);
    expect(text).toContain("per-run uncapped");
  });
});