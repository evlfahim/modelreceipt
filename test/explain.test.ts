import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_IDLE_GAP_MS,
  detectCacheRewriteAfterIdleGap,
  detectFallbacks,
  detectRetries,
  detectSilentSwitch,
  explainLedger,
  explainReceipt,
  formatExplanations,
  formatGap,
} from "../src/core/explain.js";
import { RECEIPT_SCHEMA_VERSION } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";
import { parseArgs } from "../src/cli/mr.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

/** Builds a minimal valid receipt, overridable per test. */
function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    schema_version: RECEIPT_SCHEMA_VERSION,
    id: "11111111-2222-3333-4444-555555555555",
    ts: "2026-12-05T19:30:00.000Z",
    run_id: "run-test-0001",
    agent: "mr-run",
    provider: "anthropic",
    requested_model: "claude-sonnet-4-5",
    actual_model: "claude-sonnet-4-5",
    tokens: {
      fresh_input: 100,
      cache_read_input: 0,
      cache_write_input: 0,
      reasoning: 0,
      output: 50,
    },
    cost_usd: 0.001,
    price_table_version: "2026.12.01",
    latency_ms: 1000,
    ttft_ms: null,
    retries: 0,
    fallbacks: [],
    outcome: {
      status: "success",
      exit_code: 0,
      wall_time_ms: 1200,
      tests: null,
      git_diff: null,
    },
    policy: { store_prompts: false, budget_cap_usd: null },
    prompt_hash: null,
    git_sha: null,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* Heuristic 1: silent switch                                          */
/* ------------------------------------------------------------------ */

describe("detectSilentSwitch", () => {
  it("fires when requested != actual and names both models", () => {
    const receipt = makeReceipt({
      requested_model: "gpt-4o",
      actual_model: "gpt-4o-mini",
    });
    const explanation = detectSilentSwitch(receipt);
    expect(explanation).not.toBeNull();
    expect(explanation!.code).toBe("silent_switch");
    expect(explanation!.receiptId).toBe(receipt.id);
    expect(explanation!.runId).toBe(receipt.run_id);
    expect(explanation!.message).toContain("gpt-4o");
    expect(explanation!.message).toContain("gpt-4o-mini");
    expect(explanation!.message).toMatch(/Silent switch/i);
  });

  it("does not fire when the models match", () => {
    expect(detectSilentSwitch(makeReceipt())).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Heuristic 2: retries                                                */
/* ------------------------------------------------------------------ */

describe("detectRetries", () => {
  it("fires when retries > 0 and uses the right plural", () => {
    const one = detectRetries(makeReceipt({ retries: 1 }));
    expect(one).not.toBeNull();
    expect(one!.code).toBe("retry");
    expect(one!.message).toContain("1 time");
    expect(one!.message).not.toContain("1 times");

    const many = detectRetries(makeReceipt({ retries: 3 }));
    expect(many!.message).toContain("3 times");
  });

  it("does not fire when retries is 0", () => {
    expect(detectRetries(makeReceipt({ retries: 0 }))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Heuristic 3: fallbacks                                              */
/* ------------------------------------------------------------------ */

describe("detectFallbacks", () => {
  it("fires when fallbacks is non-empty and renders the chain", () => {
    const receipt = makeReceipt({
      requested_model: "claude-opus-4-6",
      actual_model: "claude-sonnet-4-5",
      fallbacks: ["claude-sonnet-4-5"],
    });
    const explanation = detectFallbacks(receipt);
    expect(explanation).not.toBeNull();
    expect(explanation!.code).toBe("fallback");
    expect(explanation!.message).toContain("claude-opus-4-6 -> claude-sonnet-4-5");
  });

  it("does not fire when fallbacks is empty", () => {
    expect(detectFallbacks(makeReceipt({ fallbacks: [] }))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Heuristic 4: cache rewrite after idle gap                           */
/* ------------------------------------------------------------------ */

describe("detectCacheRewriteAfterIdleGap", () => {
  it("fires when a cache write follows an idle gap longer than the threshold", () => {
    const first = makeReceipt({
      id: "aaaa",
      ts: "2026-12-05T10:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    // 10 minutes later: default threshold is 5 minutes, so this fires.
    const second = makeReceipt({
      id: "bbbb",
      ts: "2026-12-05T10:10:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    const explanations = detectCacheRewriteAfterIdleGap([first, second]);
    expect(explanations).toHaveLength(1);
    expect(explanations[0]!.code).toBe("cache_rewrite_after_idle_gap");
    expect(explanations[0]!.receiptId).toBe("bbbb");
    expect(explanations[0]!.message).toContain("10m");
    expect(explanations[0]!.message).toContain("800");
  });

  it("does not fire when the gap is within the threshold", () => {
    const first = makeReceipt({
      id: "aaaa",
      ts: "2026-12-05T10:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    const second = makeReceipt({
      id: "bbbb",
      ts: "2026-12-05T10:02:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    expect(detectCacheRewriteAfterIdleGap([first, second])).toHaveLength(0);
  });

  it("does not fire without a cache write, even after a long gap", () => {
    const first = makeReceipt({
      id: "aaaa",
      ts: "2026-12-05T10:00:00.000Z",
    });
    const second = makeReceipt({
      id: "bbbb",
      ts: "2026-12-05T20:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 10 },
    });
    expect(detectCacheRewriteAfterIdleGap([first, second])).toHaveLength(0);
  });

  it("does not fire on the first receipt of a provider (no prior context)", () => {
    const only = makeReceipt({
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 900, reasoning: 0, output: 10 },
    });
    expect(detectCacheRewriteAfterIdleGap([only])).toHaveLength(0);
  });

  it("tracks the idle gap per provider", () => {
    const anthropicEarly = makeReceipt({
      id: "a1",
      provider: "anthropic",
      ts: "2026-12-05T10:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    const openaiEarly = makeReceipt({
      id: "o1",
      provider: "openai",
      ts: "2026-12-05T10:09:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    // Anthropic's own last receipt was 1 minute ago: no idle gap for it.
    const anthropicLate = makeReceipt({
      id: "a2",
      provider: "anthropic",
      ts: "2026-12-05T10:01:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    // OpenAI's last receipt was 10 minutes ago: fires.
    const openaiLate = makeReceipt({
      id: "o2",
      provider: "openai",
      ts: "2026-12-05T10:19:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    const explanations = detectCacheRewriteAfterIdleGap([
      anthropicEarly,
      openaiEarly,
      anthropicLate,
      openaiLate,
    ]);
    expect(explanations).toHaveLength(1);
    expect(explanations[0]!.receiptId).toBe("o2");
  });

  it("honours a custom idleGapMs", () => {
    const first = makeReceipt({
      id: "aaaa",
      ts: "2026-12-05T10:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    const second = makeReceipt({
      id: "bbbb",
      ts: "2026-12-05T10:02:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    // 2 minutes apart: silent at the default, fires at a 60s threshold.
    expect(detectCacheRewriteAfterIdleGap([first, second])).toHaveLength(0);
    expect(detectCacheRewriteAfterIdleGap([first, second], { idleGapMs: 60_000 })).toHaveLength(1);
  });

  it("sorts receipts by ts before comparing gaps", () => {
    // Ledger order is out of ts order; the heuristic must still see the gap.
    const early = makeReceipt({
      id: "early",
      ts: "2026-12-05T10:00:00.000Z",
      tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
    });
    const late = makeReceipt({
      id: "late",
      ts: "2026-12-05T10:10:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
    });
    const explanations = detectCacheRewriteAfterIdleGap([late, early]);
    expect(explanations).toHaveLength(1);
    expect(explanations[0]!.receiptId).toBe("late");
  });

  it("rejects a negative idleGapMs", () => {
    expect(() => detectCacheRewriteAfterIdleGap([], { idleGapMs: -1 })).toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* Combined entry points + formatting                                  */
/* ------------------------------------------------------------------ */

describe("explainReceipt / explainLedger", () => {
  it("explainReceipt stacks silent switch, retry and fallback lines", () => {
    const receipt = makeReceipt({
      requested_model: "claude-opus-4-6",
      actual_model: "claude-sonnet-4-5",
      retries: 2,
      fallbacks: ["claude-sonnet-4-5"],
    });
    const explanations = explainReceipt(receipt);
    expect(explanations.map((e) => e.code)).toEqual([
      "silent_switch",
      "retry",
      "fallback",
    ]);
  });

  it("explainReceipt returns nothing for a clean receipt", () => {
    expect(explainReceipt(makeReceipt())).toHaveLength(0);
  });

  it("explainLedger includes per-receipt and cache-rewrite explanations", () => {
    const clean = makeReceipt({ id: "clean", ts: "2026-12-05T10:00:00.000Z" });
    const switched = makeReceipt({
      id: "switched",
      ts: "2026-12-05T10:01:00.000Z",
      requested_model: "gpt-4o",
      actual_model: "gpt-4o-mini",
      provider: "openai",
    });
    const rewrite = makeReceipt({
      id: "rewrite",
      ts: "2026-12-05T10:20:00.000Z",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 1200, reasoning: 0, output: 10 },
    });
    const explanations = explainLedger([clean, switched, rewrite]);
    expect(explanations.map((e) => e.code)).toEqual(["silent_switch", "cache_rewrite_after_idle_gap"]);
  });

  it("DEFAULT_IDLE_GAP_MS is 5 minutes", () => {
    expect(DEFAULT_IDLE_GAP_MS).toBe(300_000);
  });

  it("formatGap renders human-readable durations", () => {
    expect(formatGap(45_000)).toBe("45s");
    expect(formatGap(600_000)).toBe("10m");
    expect(formatGap(625_000)).toBe("10m 25s");
    expect(formatGap(3_600_000)).toBe("1h");
    expect(formatGap(5_400_000)).toBe("1h 30m");
  });

  it("formatExplanations renders one line per explanation and a clean message", () => {
    const explanations = explainReceipt(
      makeReceipt({ requested_model: "gpt-4o", actual_model: "gpt-4o-mini" }),
    );
    const text = formatExplanations(explanations);
    expect(text).toContain("[silent_switch]");
    expect(text).toContain("11111111-2222-3333-4444-555555555555");
    expect(formatExplanations([])).toMatch(/nothing unusual/);
  });
});

/* ------------------------------------------------------------------ */
/* CLI: mr why                                                         */
/* ------------------------------------------------------------------ */

describe("mr why (CLI)", () => {
  let dir: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "mr-why-test-"));
    return join(dir, "receipts.jsonl");
  }

  function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      cwd: dir,
      timeout: 20000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it("parses --idle-gap in both forms and validates it", () => {
    const parsed = parseArgs(["why", "--idle-gap", "60000"]);
    expect(parsed.command).toBe("why");
    expect(parsed.idleGapMs).toBe(60_000);
    expect(parseArgs(["why", "--idle-gap=120000"]).idleGapMs).toBe(120_000);
    expect(() => parseArgs(["why", "--idle-gap", "-5"])).toThrow();
    expect(() => parseArgs(["why", "--idle-gap=abc"])).toThrow();
  });

  it("explains a ledger with a silent switch, retries and a cache rewrite", async () => {
    const ledgerPath = await setup();
    const receipts = [
      makeReceipt({
        id: "r1",
        run_id: "run-1",
        ts: "2026-12-05T10:00:00.000Z",
        tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
      }),
      makeReceipt({
        id: "r2",
        run_id: "run-2",
        ts: "2026-12-05T10:10:00.000Z",
        requested_model: "claude-opus-4-6",
        actual_model: "claude-sonnet-4-5",
        retries: 2,
        tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
      }),
    ];
    await writeFile(ledgerPath, receipts.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const res = runCli(["why", "--ledger", ledgerPath]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("mr why:");
    expect(res.stdout).toContain("2 examined");
    expect(res.stdout).toContain("[silent_switch]");
    expect(res.stdout).toContain("claude-sonnet-4-5");
    expect(res.stdout).toContain("[retry]");
    expect(res.stdout).toContain("2 times");
    expect(res.stdout).toContain("[cache_rewrite_after_idle_gap]");
    expect(res.stdout).toContain("10m");
  });

  it("reports nothing unusual for a clean ledger", async () => {
    const ledgerPath = await setup();
    await writeFile(ledgerPath, JSON.stringify(makeReceipt()) + "\n");
    const res = runCli(["why", "--ledger", ledgerPath]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("nothing unusual");
  });

  it("honours a custom --idle-gap", async () => {
    const ledgerPath = await setup();
    const receipts = [
      makeReceipt({
        id: "r1",
        ts: "2026-12-05T10:00:00.000Z",
        tokens: { fresh_input: 100, cache_read_input: 0, cache_write_input: 500, reasoning: 0, output: 10 },
      }),
      makeReceipt({
        id: "r2",
        ts: "2026-12-05T10:02:00.000Z",
        tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 800, reasoning: 0, output: 10 },
      }),
    ];
    await writeFile(ledgerPath, receipts.map((r) => JSON.stringify(r)).join("\n") + "\n");

    // 2 minutes apart: silent at the default threshold.
    const silent = runCli(["why", "--ledger", ledgerPath]);
    expect(silent.stdout).toContain("nothing unusual");
    // Fires at a 60s threshold.
    const loud = runCli(["why", "--ledger", ledgerPath, "--idle-gap", "60000"]);
    expect(loud.stdout).toContain("[cache_rewrite_after_idle_gap]");
  });

  it("errors cleanly when the ledger is missing", async () => {
    const ledgerPath = await setup();
    const res = runCli(["why", "--ledger", ledgerPath]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no ledger at");
  });

  it("skips corrupt lines with a note", async () => {
    const ledgerPath = await setup();
    await writeFile(ledgerPath, `${JSON.stringify(makeReceipt())}\nnot json\n`);
    const res = runCli(["why", "--ledger", ledgerPath]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("1 corrupt/out-of-schema line(s) skipped");
  });
});