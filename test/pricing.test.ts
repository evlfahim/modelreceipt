import { describe, expect, it } from "vitest";

import {
  PricingTableError,
  checkPricingTable,
  findModelAcrossProviders,
  formatCheckReport,
  formatPriceLookup,
  isEffectiveOn,
  lookupModel,
  lookupModelEffective,
  parsePricingTable,
  validatePricingTable,
} from "../src/core/pricing.js";
import type { PricingTable } from "../src/core/pricing.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";

function makeTable(overrides: Partial<PricingTable> = {}): PricingTable {
  return {
    version: "2026.12.01",
    updated_at: "2026-12-01",
    providers: {
      anthropic: {
        display_name: "Anthropic",
        models: {
          "claude-sonnet-4-5": {
            input_per_mtok: 3,
            output_per_mtok: 15,
            cache_read_multiplier: 0.1,
            cache_write_multiplier: 1.25,
            reasoning_per_mtok: null,
            effective_from: "2025-09-29",
            effective_until: null,
            notes: null,
          },
        },
      },
    },
    ...overrides,
  };
}

describe("pricing table validation", () => {
  it("accepts a well-formed table", () => {
    const result = validatePricingTable(makeTable());
    expect(result.ok).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("accepts the bundled default table", () => {
    const result = validatePricingTable(DEFAULT_PRICING_TABLE);
    expect(result.ok).toBe(true);
  });

  it("rejects a non-object", () => {
    const result = validatePricingTable("nope");
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe("wrong_type");
  });

  it("requires a YYYY.MM.DD version", () => {
    const result = validatePricingTable({ ...makeTable(), version: "latest" });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "version" && i.code === "invalid_version")).toBe(true);
  });

  it("requires providers", () => {
    const { providers: _drop, ...rest } = makeTable();
    const result = validatePricingTable(rest);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "providers" && i.code === "missing_field")).toBe(true);
  });

  it("flags missing required model fields", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    delete (model as unknown as Record<string, unknown>)["output_per_mtok"];
    const result = validatePricingTable(table);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (i) => i.path === "providers.anthropic.models.claude-sonnet-4-5.output_per_mtok" && i.code === "missing_field",
      ),
    ).toBe(true);
  });

  it("rejects negative prices and multipliers", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.input_per_mtok = -1;
    model.cache_read_multiplier = -0.5;
    const result = validatePricingTable(table);
    expect(result.ok).toBe(false);
    expect(result.issues.filter((i) => i.code === "wrong_type").length).toBeGreaterThanOrEqual(2);
  });

  it("rejects zero input/output prices", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.input_per_mtok = 0;
    const result = validatePricingTable(table);
    expect(result.ok).toBe(false);
  });

  it("rejects invalid calendar dates", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.effective_from = "2025-02-30";
    const result = validatePricingTable(table);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "invalid_date")).toBe(true);
  });

  it("rejects effective_until before effective_from", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.effective_until = "2024-01-01";
    const result = validatePricingTable(table);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "invalid_range")).toBe(true);
  });

  it("treats unknown fields as warnings, not errors", () => {
    const table = makeTable() as unknown as Record<string, unknown>;
    table["extra_top"] = 1;
    const result = validatePricingTable(table);
    expect(result.ok).toBe(true);
    expect(result.issues.some((i) => i.severity === "warning" && i.code === "unknown_field")).toBe(true);
  });

  it("parsePricingTable throws PricingTableError with issues", () => {
    expect(() => parsePricingTable("{ not json")).toThrow(PricingTableError);
    expect(() => parsePricingTable(JSON.stringify({ version: "x" }))).toThrow(PricingTableError);
  });

  it("parsePricingTable returns the table when valid", () => {
    const table = parsePricingTable(JSON.stringify(makeTable()));
    expect(table.version).toBe("2026.12.01");
  });
});

describe("pricing lookup", () => {
  it("finds a model under its provider", () => {
    const found = lookupModel(makeTable(), "anthropic", "claude-sonnet-4-5");
    expect(found?.pricing.input_per_mtok).toBe(3);
  });

  it("returns null for unknown provider or model", () => {
    expect(lookupModel(makeTable(), "nope", "claude-sonnet-4-5")).toBeNull();
    expect(lookupModel(makeTable(), "anthropic", "gpt-5")).toBeNull();
  });

  it("finds a model across providers", () => {
    const table = makeTable();
    table.providers["openai"] = {
      display_name: null,
      models: {
        "gpt-5": {
          input_per_mtok: 1.25,
          output_per_mtok: 10,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1,
          reasoning_per_mtok: null,
          effective_from: "2025-08-07",
          effective_until: null,
          notes: null,
        },
      },
    };
    const matches = findModelAcrossProviders(table, "gpt-5");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.provider).toBe("openai");
    expect(findModelAcrossProviders(table, "claude-sonnet-4-5")).toHaveLength(1);
    expect(findModelAcrossProviders(table, "mystery-model")).toHaveLength(0);
  });

  it("checks effective windows", () => {
    const found = lookupModel(makeTable(), "anthropic", "claude-sonnet-4-5");
    if (found === null) throw new Error("fixture broken");
    expect(isEffectiveOn(found.pricing, "2025-09-29")).toBe(true);
    expect(isEffectiveOn(found.pricing, "2025-09-28")).toBe(false);
    expect(isEffectiveOn(found.pricing, "2026-12-05")).toBe(true);

    const bounded = { ...found.pricing, effective_until: "2026-01-01" };
    expect(isEffectiveOn(bounded, "2026-01-01")).toBe(true);
    expect(isEffectiveOn(bounded, "2026-01-02")).toBe(false);
  });

  it("lookupModelEffective reports effectiveness and null for unknown", () => {
    const found = lookupModelEffective(makeTable(), "anthropic", "claude-sonnet-4-5", "2026-12-05");
    expect(found?.effective).toBe(true);
    expect(lookupModelEffective(makeTable(), "anthropic", "ghost", "2026-12-05")).toBeNull();
  });
});

describe("pricing table check", () => {
  it("reports OK for a healthy table", () => {
    const report = checkPricingTable(makeTable(), { now: "2026-12-05" });
    expect(report.ok).toBe(true);
    expect(report.checked).toBe(1);
  });

  it("flags stale entries whose effective_until passed", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.effective_until = "2026-06-01";
    const report = checkPricingTable(table, { now: "2026-12-05" });
    expect(report.ok).toBe(false);
    expect(report.issues[0]?.code).toBe("stale_entry");
  });

  it("flags entries not yet effective", () => {
    const table = makeTable();
    const model = table.providers["anthropic"]?.models["claude-sonnet-4-5"];
    if (model === undefined) throw new Error("fixture broken");
    model.effective_from = "2027-01-01";
    const report = checkPricingTable(table, { now: "2026-12-05" });
    expect(report.ok).toBe(false);
    expect(report.issues[0]?.code).toBe("not_yet_effective");
  });

  it("flags a stale table by updated_at age", () => {
    const report = checkPricingTable(makeTable({ updated_at: "2026-01-01" }), {
      now: "2026-12-05",
      staleDays: 90,
    });
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === "stale_table")).toBe(true);
  });

  it("honours a custom staleDays threshold", () => {
    const report = checkPricingTable(makeTable({ updated_at: "2026-11-20" }), {
      now: "2026-12-05",
      staleDays: 90,
    });
    expect(report.ok).toBe(true);
  });

  it("flags missing entries for models used elsewhere", () => {
    const report = checkPricingTable(makeTable(), {
      now: "2026-12-05",
      usedModels: [
        { provider: "anthropic", model: "claude-sonnet-4-5" },
        { provider: "openai", model: "gpt-5" },
      ],
    });
    expect(report.ok).toBe(false);
    const missing = report.issues.filter((i) => i.code === "missing_entry");
    expect(missing).toHaveLength(1);
    expect(missing[0]?.path).toBe("providers.openai.models.gpt-5");
  });

  it("deduplicates repeated used models", () => {
    const report = checkPricingTable(makeTable(), {
      now: "2026-12-05",
      usedModels: [
        { provider: "openai", model: "gpt-5" },
        { provider: "openai", model: "gpt-5" },
      ],
    });
    expect(report.issues.filter((i) => i.code === "missing_entry")).toHaveLength(1);
  });

  it("formats a check report", () => {
    const ok = checkPricingTable(makeTable(), { now: "2026-12-05" });
    expect(formatCheckReport(ok)).toContain("OK");
    const bad = checkPricingTable(makeTable(), {
      now: "2026-12-05",
      usedModels: [{ provider: "openai", model: "gpt-5" }],
    });
    const text = formatCheckReport(bad);
    expect(text).toContain("FAIL");
    expect(text).toContain("[missing_entry]");
  });
});

describe("price lookup formatting", () => {
  it("renders all price lines", () => {
    const found = lookupModel(makeTable(), "anthropic", "claude-sonnet-4-5");
    if (found === null) throw new Error("fixture broken");
    const text = formatPriceLookup({ ...found, effective: true }, "2026.12.01");
    expect(text).toContain("anthropic/claude-sonnet-4-5");
    expect(text).toContain("$3 / Mtok");
    expect(text).toContain("$15 / Mtok");
    expect(text).toContain("0.1x input ($0.3 / Mtok)");
    expect(text).toContain("1.25x input ($3.75 / Mtok)");
    expect(text).toContain("billed at output");
    expect(text).toContain("in effect today:  yes");
  });
});