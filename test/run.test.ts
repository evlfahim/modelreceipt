import { describe, expect, it } from "vitest";

import {
  captureOutcome,
  parseShortstat,
  parseTestOutput,
} from "../src/core/run.js";
import type { CommandResult, GitRunner, RunCommand } from "../src/core/run.js";
import { validateReceipt } from "../src/core/schema.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function cmdResult(partial: Partial<CommandResult> = {}): CommandResult {
  return {
    exitCode: 0,
    wallTimeMs: 123,
    stdout: "",
    stderr: "",
    signaled: false,
    signal: null,
    ...partial,
  };
}

/** A git runner backed by a scripted map of "args" -> stdout (null = failure). */
function scriptedGit(map: Record<string, string | null>): GitRunner {
  return async (args) => (args in map ? (map[args] ?? null) : null);
}

function scriptedRunner(results: CommandResult[]): RunCommand {
  let i = 0;
  return async () => {
    const r = results[Math.min(i, results.length - 1)]!;
    i += 1;
    return r;
  };
}

/* ------------------------------------------------------------------ */
/* parseShortstat                                                      */
/* ------------------------------------------------------------------ */

describe("parseShortstat", () => {
  it("parses the full three-part form", () => {
    expect(parseShortstat(" 3 files changed, 12 insertions(+), 5 deletions(-)")).toEqual({
      files: 3,
      insertions: 12,
      deletions: 5,
    });
  });

  it("parses insertions-only form", () => {
    expect(parseShortstat(" 1 file changed, 7 insertions(+)")).toEqual({
      files: 1,
      insertions: 7,
      deletions: 0,
    });
  });

  it("parses deletions-only form", () => {
    expect(parseShortstat(" 2 files changed, 4 deletions(-)")).toEqual({
      files: 2,
      insertions: 0,
      deletions: 4,
    });
  });

  it("returns null for a clean tree (empty output)", () => {
    expect(parseShortstat("")).toBeNull();
    expect(parseShortstat("   \n")).toBeNull();
  });

  it("returns null for unparseable output", () => {
    expect(parseShortstat("fatal: not a git repository")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* parseTestOutput                                                     */
/* ------------------------------------------------------------------ */

describe("parseTestOutput", () => {
  it("parses vitest/jest summary lines", () => {
    const out = "Tests  3 passed | 1 failed (4)\n";
    expect(parseTestOutput(out, "")).toEqual({ command: "", passed: 3, failed: 1, total: 4 });
  });

  it("parses an all-passing vitest summary", () => {
    expect(parseTestOutput("Tests  4 passed (4)\n", "")).toEqual({
      command: "",
      passed: 4,
      failed: 0,
      total: 4,
    });
  });

  it("parses pytest summaries", () => {
    expect(parseTestOutput("", "= 3 passed, 1 failed in 0.42s =")).toEqual({
      command: "",
      passed: 3,
      failed: 1,
      total: 4,
    });
  });

  it("parses node --test TAP summaries", () => {
    expect(parseTestOutput("# pass 3\n# fail 1\n", "")).toEqual({
      command: "",
      passed: 3,
      failed: 1,
      total: 4,
    });
  });

  it("returns null when no counts are present", () => {
    expect(parseTestOutput("hello world", "some error")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* captureOutcome                                                      */
/* ------------------------------------------------------------------ */

describe("captureOutcome", () => {
  const baseOptions = {
    cwd: "/tmp/whatever",
    runGit: scriptedGit({
      "diff --shortstat": "",
      "rev-parse HEAD": "abc1234def5678\n",
    }),
    idFactory: (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
    now: new Date("2026-12-05T00:00:00.000Z"),
  };

  it("captures a successful run: exit code, wall time, git sha", async () => {
    const result = await captureOutcome("echo hi", {
      ...baseOptions,
      runCommand: scriptedRunner([cmdResult({ exitCode: 0, wallTimeMs: 250 })]),
    });
    expect(result.outcome.status).toBe("success");
    expect(result.outcome.exit_code).toBe(0);
    expect(result.outcome.wall_time_ms).toBe(250);
    expect(result.gitSha).toBe("abc1234def5678");
    expect(result.draft.outcome).toEqual(result.outcome);
    expect(result.draft.run_id).toBe("id-2");
    expect(result.draft.agent).toBe("mr-run");
  });

  it("marks a non-zero exit as failure without throwing", async () => {
    const result = await captureOutcome("false", {
      ...baseOptions,
      runCommand: scriptedRunner([cmdResult({ exitCode: 1, wallTimeMs: 10 })]),
    });
    expect(result.outcome.status).toBe("failure");
    expect(result.outcome.exit_code).toBe(1);
  });

  it("marks a signal-killed run as aborted", async () => {
    const result = await captureOutcome("sleep 100", {
      ...baseOptions,
      runCommand: scriptedRunner([cmdResult({ exitCode: null, signaled: true, signal: "SIGKILL", wallTimeMs: 5 })]),
    });
    expect(result.outcome.status).toBe("aborted");
    expect(result.outcome.exit_code).toBeNull();
  });

  it("captures git diff before/after and stamps it onto the outcome", async () => {
    let diffCalls = 0;
    const runGit: GitRunner = async (args) => {
      if (args === "rev-parse HEAD") return "deadbeef1234567\n";
      if (args === "diff --shortstat") {
        diffCalls += 1;
        return diffCalls === 1
          ? " 1 file changed, 2 insertions(+)\n"
          : " 2 files changed, 9 insertions(+), 3 deletions(-)\n";
      }
      return null;
    };
    const result = await captureOutcome("make build", {
      ...baseOptions,
      runGit,
      runCommand: scriptedRunner([cmdResult({ exitCode: 0, wallTimeMs: 40 })]),
    });
    expect(result.diffBefore).toEqual({ files: 1, insertions: 2, deletions: 0 });
    expect(result.diffAfter).toEqual({ files: 2, insertions: 9, deletions: 3 });
    expect(result.outcome.git_diff).toEqual(result.diffAfter);
  });

  it("degrades gracefully outside a git repo", async () => {
    const noGit: GitRunner = async () => null;
    const result = await captureOutcome("echo hi", {
      ...baseOptions,
      runGit: noGit,
      runCommand: scriptedRunner([cmdResult({ exitCode: 0, wallTimeMs: 7 })]),
    });
    expect(result.diffBefore).toBeNull();
    expect(result.diffAfter).toBeNull();
    expect(result.gitSha).toBeNull();
    expect(result.draft.git_sha).toBeNull();
    expect(result.outcome.git_diff).toBeNull();
  });

  it("runs the test command and parses its summary, stamping the command", async () => {
    const result = await captureOutcome("agent do-thing", {
      ...baseOptions,
      testsCommand: "npm test",
      runCommand: scriptedRunner([
        cmdResult({ exitCode: 0, wallTimeMs: 100 }),
        cmdResult({ exitCode: 0, wallTimeMs: 50, stdout: "Tests  5 passed | 2 failed (7)\n" }),
      ]),
    });
    expect(result.tests).not.toBeNull();
    expect(result.outcome.tests).toEqual({
      command: "npm test",
      passed: 5,
      failed: 2,
      total: 7,
    });
  });

  it("records a test command with no parseable counts as null summary", async () => {
    const result = await captureOutcome("agent", {
      ...baseOptions,
      testsCommand: "go test ./...",
      runCommand: scriptedRunner([
        cmdResult({ exitCode: 0, wallTimeMs: 10 }),
        cmdResult({ exitCode: 1, wallTimeMs: 20, stdout: "ok  pkg  0.001s" }),
      ]),
    });
    expect(result.tests).not.toBeNull();
    expect(result.outcome.tests).toBeNull();
  });

  it("produces a schema-valid receipt draft with zero tokens and unpriced cost", async () => {
    const result = await captureOutcome("echo hi", {
      ...baseOptions,
      runCommand: scriptedRunner([cmdResult()]),
    });
    const validation = validateReceipt({ schema_version: 1, ...result.draft });
    expect(validation.ok).toBe(true);
    expect(result.draft.cost_usd).toBe(0);
    expect(result.draft.price_table_version).toBe("unpriced");
    expect(result.draft.tokens).toEqual({
      fresh_input: 0,
      cache_read_input: 0,
      cache_write_input: 0,
      reasoning: 0,
      output: 0,
    });
  });

  it("stamps pricing when a table and a known model are given", async () => {
    const result = await captureOutcome("agent", {
      ...baseOptions,
      model: "claude-sonnet-4-5",
      pricingTable: DEFAULT_PRICING_TABLE,
      pricingOn: "2026-12-05",
      runCommand: scriptedRunner([cmdResult()]),
    });
    expect(result.draft.provider).toBe("anthropic");
    expect(result.draft.price_table_version).toBe(DEFAULT_PRICING_TABLE.version);
    // Zero tokens -> zero cost, but the table version is stamped.
    expect(result.draft.cost_usd).toBe(0);
  });

  it("keeps an unknown model unpriced but valid when a table is given", async () => {
    const result = await captureOutcome("agent", {
      ...baseOptions,
      model: "mystery-model-9000",
      pricingTable: DEFAULT_PRICING_TABLE,
      runCommand: scriptedRunner([cmdResult()]),
    });
    expect(result.draft.price_table_version).toBe(DEFAULT_PRICING_TABLE.version);
    expect(result.draft.cost_usd).toBe(0);
    const validation = validateReceipt({ schema_version: 1, ...result.draft });
    expect(validation.ok).toBe(true);
  });
});