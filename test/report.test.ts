import { describe, expect, it } from "vitest";

import {
  REPORT_SCHEMA_VERSION,
  buildReportData,
  generateDashboard,
  isAcceptedChange,
  renderDashboardHtml,
} from "../src/core/report.js";
import type { ReportData, ReportReceiptRow } from "../src/core/report.js";
import type { Receipt } from "../src/core/schema.js";
import type { BenchResult } from "../src/core/bench.js";

/* ------------------------------------------------------------------ */
/* Fixture helpers                                                     */
/* ------------------------------------------------------------------ */

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    schema_version: 1,
    id: "r1",
    ts: "2026-12-01T10:00:00.000Z",
    run_id: "run-1",
    agent: "claude-code",
    provider: "anthropic",
    requested_model: "claude-sonnet-4-5",
    actual_model: "claude-sonnet-4-5",
    tokens: { fresh_input: 1000, cache_read_input: 500, cache_write_input: 0, reasoning: 0, output: 200 },
    cost_usd: 0.006,
    price_table_version: "2026.12.01",
    latency_ms: 1200,
    ttft_ms: 300,
    retries: 0,
    fallbacks: [],
    outcome: { status: "success", exit_code: 0, wall_time_ms: 1200, tests: null, git_diff: null },
    policy: { store_prompts: false, budget_cap_usd: null },
    prompt_hash: null,
    git_sha: null,
    ...overrides,
  };
}

function scorecardFixture(): BenchResult {
  return {
    schema_version: 1,
    taskHash: "a".repeat(64),
    taskName: "demo task",
    ts: "2026-12-01T11:00:00.000Z",
    providerId: "mock",
    priceTableVersion: "2026.12.01",
    rows: [
      {
        model: "gpt-5",
        provider: "openai",
        actualModel: "gpt-5",
        silentSwitch: false,
        runId: "b1",
        receiptId: "b-r1",
        tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 50 },
        costUsd: 0.001,
        priceTableVersion: "2026.12.01",
        latencyMs: 500,
        ttftMs: 100,
        retries: 0,
        fallbacks: [],
        status: "success",
        quality: 0.9,
        acceptedChanges: 1,
        passedTests: 1,
        diffLines: 3,
        usdPerAcceptedChange: 0.001,
        usdPerPassingTest: 0.001,
        tokensPerDiffLine: 50,
      },
    ],
    receipts: [],
    pareto: [0],
    winner: 0,
  };
}

/* ------------------------------------------------------------------ */
/* isAcceptedChange                                                    */
/* ------------------------------------------------------------------ */

describe("isAcceptedChange", () => {
  it("is false without a git diff", () => {
    expect(isAcceptedChange(receipt())).toBe(false);
  });

  it("is false for a non-success outcome even with a diff", () => {
    const r = receipt({
      outcome: {
        status: "failure",
        exit_code: 1,
        wall_time_ms: 10,
        tests: null,
        git_diff: { files: 1, insertions: 2, deletions: 0 },
      },
    });
    expect(isAcceptedChange(r)).toBe(false);
  });

  it("is false for an empty diff", () => {
    const r = receipt({
      outcome: {
        status: "success",
        exit_code: 0,
        wall_time_ms: 10,
        tests: null,
        git_diff: { files: 0, insertions: 0, deletions: 0 },
      },
    });
    expect(isAcceptedChange(r)).toBe(false);
  });

  it("is true for a successful run with actual changes", () => {
    const r = receipt({
      outcome: {
        status: "success",
        exit_code: 0,
        wall_time_ms: 10,
        tests: null,
        git_diff: { files: 2, insertions: 5, deletions: 1 },
      },
    });
    expect(isAcceptedChange(r)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* buildReportData                                                     */
/* ------------------------------------------------------------------ */

describe("buildReportData", () => {
  it("stamps the schema version and generation timestamp", () => {
    const data = buildReportData({ receipts: [], generatedAt: new Date("2026-12-05T00:00:00Z") });
    expect(data.schema_version).toBe(REPORT_SCHEMA_VERSION);
    expect(data.generated_at).toBe("2026-12-05T00:00:00.000Z");
    expect(data.receipts).toEqual([]);
    expect(data.scorecards).toEqual([]);
  });

  it("orders rows newest first and derives the date key", () => {
    const older = receipt({ id: "old", ts: "2026-11-01T08:00:00.000Z" });
    const newer = receipt({ id: "new", ts: "2026-12-02T09:00:00.000Z" });
    const data = buildReportData({ receipts: [older, newer] });
    expect(data.receipts.map((r) => r.id)).toEqual(["new", "old"]);
    expect(data.receipts[0]?.date).toBe("2026-12-02");
    expect(data.filters.dates).toEqual(["2026-12-02", "2026-11-01"]);
  });

  it("builds sorted, deduplicated filter option lists", () => {
    const a = receipt({ id: "a", agent: "zeta-agent", actual_model: "gpt-5" });
    const b = receipt({ id: "b", agent: "alpha-agent", requested_model: "gpt-5" });
    const data = buildReportData({ receipts: [a, b] });
    expect(data.filters.agents).toEqual(["alpha-agent", "zeta-agent"]);
    // gpt-5 appears as requested on one and actual on the other: listed once.
    expect(data.filters.models).toEqual(["claude-sonnet-4-5", "gpt-5"]);
  });

  it("computes the ledger-wide summary", () => {
    const accepted = receipt({
      id: "acc",
      cost_usd: 0.04,
      tokens: { fresh_input: 1000, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 1000 },
      outcome: {
        status: "success",
        exit_code: 0,
        wall_time_ms: 10,
        tests: { command: "npm test", passed: 2, failed: 0, total: 2 },
        git_diff: { files: 1, insertions: 3, deletions: 1 },
      },
    });
    const failed = receipt({
      id: "fail",
      cost_usd: 0.01,
      tokens: { fresh_input: 500, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 100 },
      outcome: { status: "failure", exit_code: 1, wall_time_ms: 5, tests: null, git_diff: null },
    });
    const data = buildReportData({ receipts: [accepted, failed] });
    expect(data.summary.receipts).toBe(2);
    expect(data.summary.total_cost_usd).toBe(0.05);
    expect(data.summary.total_tokens).toBe(2600);
    expect(data.summary.success).toBe(1);
    expect(data.summary.failure).toBe(1);
    expect(data.summary.accepted_changes).toBe(1);
    expect(data.summary.passing_tests).toBe(2);
    expect(data.summary.diff_lines).toBe(4);
    expect(data.summary.usd_per_accepted_change).toBe(0.05);
    expect(data.summary.usd_per_passing_test).toBe(0.025);
    expect(data.summary.tokens_per_diff_line).toBe(650);
  });

  it("leaves derived metrics null when nothing was accepted or passed", () => {
    const data = buildReportData({ receipts: [receipt()] });
    expect(data.summary.usd_per_accepted_change).toBeNull();
    expect(data.summary.usd_per_passing_test).toBeNull();
    expect(data.summary.tokens_per_diff_line).toBeNull();
  });

  it("derives per-receipt metrics", () => {
    const r = receipt({
      cost_usd: 0.03,
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 100 },
      outcome: {
        status: "success",
        exit_code: 0,
        wall_time_ms: 10,
        tests: { command: "npm test", passed: 3, failed: 0, total: 3 },
        git_diff: { files: 1, insertions: 4, deletions: 6 },
      },
    });
    const data = buildReportData({ receipts: [r] });
    const row = data.receipts[0] as ReportReceiptRow;
    expect(row.accepted_change).toBe(true);
    expect(row.usd_per_accepted_change).toBe(0.03);
    expect(row.usd_per_passing_test).toBe(0.01);
    expect(row.tokens_per_diff_line).toBe(20);
    expect(row.total_tokens).toBe(200);
  });

  it("flags silent switches and lists them with plain-language messages", () => {
    const switched = receipt({
      id: "sw",
      requested_model: "claude-opus-4-1",
      actual_model: "claude-sonnet-4-5",
    });
    const data = buildReportData({ receipts: [switched, receipt({ id: "same" })] });
    expect(data.summary.silent_switches).toBe(1);
    expect(data.receipts.find((r) => r.id === "sw")?.silent_switch).toBe(true);
    expect(data.silent_switches).toHaveLength(1);
    expect(data.silent_switches[0]?.requested).toBe("claude-opus-4-1");
    expect(data.silent_switches[0]?.actual).toBe("claude-sonnet-4-5");
    expect(data.silent_switches[0]?.message).toContain("Silent switch");
  });

  it("embeds the explain heuristics", () => {
    const switched = receipt({
      id: "sw",
      requested_model: "claude-opus-4-1",
      actual_model: "claude-sonnet-4-5",
      retries: 2,
    });
    const data = buildReportData({ receipts: [switched] });
    const codes = data.explanations.map((e) => e.code);
    expect(codes).toContain("silent_switch");
    expect(codes).toContain("retry");
  });

  it("embeds scorecards and reports skipped lines", () => {
    const sc = scorecardFixture();
    const data = buildReportData({ receipts: [], scorecards: [sc], skippedLines: 3 });
    expect(data.scorecards).toHaveLength(1);
    expect(data.scorecards[0]?.taskName).toBe("demo task");
    expect(data.skipped_lines).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* renderDashboardHtml                                                 */
/* ------------------------------------------------------------------ */

describe("renderDashboardHtml", () => {
  function data(): ReportData {
    return buildReportData({
      receipts: [
        receipt({
          id: "r1",
          requested_model: "claude-opus-4-1",
          actual_model: "claude-sonnet-4-5",
          outcome: {
            status: "success",
            exit_code: 0,
            wall_time_ms: 10,
            tests: { command: "npm test", passed: 1, failed: 0, total: 1 },
            git_diff: { files: 1, insertions: 2, deletions: 0 },
          },
        }),
      ],
      scorecards: [scorecardFixture()],
      generatedAt: new Date("2026-12-05T00:00:00Z"),
    });
  }

  it("produces a complete HTML document", () => {
    const html = renderDashboardHtml(data());
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("</html>");
    expect(html).toContain("<title>ModelReceipt dashboard</title>");
  });

  it("is self-contained: no external references", () => {
    const html = renderDashboardHtml(data());
    expect(html).not.toMatch(/(src|href)\s*=\s*"https?:/);
    expect(html).not.toContain("<link");
    expect(html).not.toContain("@import");
    expect(html).not.toContain("fetch(");
    expect(html).not.toContain("XMLHttpRequest");
  });

  it("embeds the data as a parseable JSON blob", () => {
    const html = renderDashboardHtml(data());
    const match = /<script id="mr-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    const parsed = JSON.parse((match as RegExpExecArray)[1] as string) as ReportData;
    expect(parsed.receipts).toHaveLength(1);
    expect(parsed.scorecards).toHaveLength(1);
    expect(parsed.silent_switches).toHaveLength(1);
  });

  it("escapes '<' in the embedded blob so it cannot break out of the script tag", () => {
    const evil = receipt({ id: "</script><script>alert(1)</script>" });
    const html = renderDashboardHtml(buildReportData({ receipts: [evil] }));
    // The raw sequence must never appear inside the data blob.
    const match = /<script id="mr-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    expect((match as RegExpExecArray)[1]).not.toContain("</script>");
    expect((match as RegExpExecArray)[1]).toContain("\\u003c/script>");
    // And the blob still round-trips.
    const parsed = JSON.parse((match as RegExpExecArray)[1] as string) as ReportData;
    expect(parsed.receipts[0]?.id).toBe("</script><script>alert(1)</script>");
  });

  it("carries the required dashboard sections", () => {
    const html = renderDashboardHtml(data());
    expect(html).toContain("id=\"f-date\"");
    expect(html).toContain("id=\"f-model\"");
    expect(html).toContain("id=\"f-agent\"");
    expect(html).toContain("id=\"summary-cards\"");
    expect(html).toContain("id=\"receipts-table\"");
    expect(html).toContain("Silent switches");
    expect(html).toContain("Bench leaderboard");
    expect(html).toContain("Why it cost this");
  });

  it("generateDashboard is build + render in one call", () => {
    const html = generateDashboard({ receipts: [receipt()], generatedAt: new Date("2026-12-05T00:00:00Z") });
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("mr-data");
  });
});