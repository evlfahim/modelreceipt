import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli/mr.js";
import { appendReceipts } from "../src/core/ledger.js";
import type { Receipt } from "../src/core/schema.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

function runCli(args: string[], cwd?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    cwd,
    timeout: 30000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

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
    tokens: { fresh_input: 1000, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 200 },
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

/** Extracts and parses the embedded data blob from a rendered dashboard. */
function embeddedData(html: string): Record<string, unknown> {
  const match = /<script id="mr-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (match === null) throw new Error("data blob not found in dashboard");
  return JSON.parse(match[1] as string) as Record<string, unknown>;
}

describe("mr report argument parsing", () => {
  it("parses --html and --scorecard (repeatable)", () => {
    const parsed = parseArgs(["report", "--html", "out/receipts.html", "--scorecard", "a.json", "--scorecard=b.json"]);
    expect(parsed.command).toBe("report");
    expect(parsed.reportHtml).toBe("out/receipts.html");
    expect(parsed.reportScorecards).toEqual(["a.json", "b.json"]);
  });

  it("tolerates a positional output path", () => {
    const parsed = parseArgs(["report", "out/receipts.html"]);
    expect(parsed.reportHtml).toBe("out/receipts.html");
  });
});

describe("mr report (end-to-end)", () => {
  let dir: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "mr-report-test-"));
    return dir;
  }

  it("errors when --html is missing", async () => {
    const cwd = await setup();
    const result = runCli(["report"], cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing output");
  });

  it("generates a dashboard from a ledger and embeds scorecards", async () => {
    const cwd = await setup();
    const ledger = join(cwd, "receipts.jsonl");

    await appendReceipts(ledger, [
      receipt({
        id: "r-accepted",
        ts: "2026-12-02T10:00:00.000Z",
        cost_usd: 0.04,
        outcome: {
          status: "success",
          exit_code: 0,
          wall_time_ms: 100,
          tests: { command: "npm test", passed: 2, failed: 0, total: 2 },
          git_diff: { files: 1, insertions: 3, deletions: 1 },
        },
      }),
      receipt({
        id: "r-switched",
        ts: "2026-12-01T10:00:00.000Z",
        requested_model: "claude-opus-4-1",
        actual_model: "claude-sonnet-4-5",
        retries: 1,
      }),
    ]);

    // A bench scorecard to embed.
    await writeFile(join(cwd, "task.txt"), "sum two numbers", "utf8");
    const bench = runCli(
      ["bench", "--task", "task.txt", "--models", "gpt-5", "--ledger", ledger, "--out", "score.json"],
      cwd,
    );
    expect(bench.status).toBe(0);

    const result = runCli(["report", "--html", "out/receipts.html", "--ledger", ledger, "--scorecard", "score.json"], cwd);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("wrote");
    expect(result.stdout).toContain("file://");

    const html = await readFile(join(cwd, "out", "receipts.html"), "utf8");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    // Self-contained: no external references.
    expect(html).not.toMatch(/(src|href)\s*=\s*"https?:/);
    expect(html).not.toContain("<link");

    const data = embeddedData(html);
    const receipts = data["receipts"] as Array<Record<string, unknown>>;
    expect(receipts).toHaveLength(3); // 2 ledger + 1 bench row receipt
    expect(data["silent_switches"]).toHaveLength(1);
    const scorecards = data["scorecards"] as Array<Record<string, unknown>>;
    expect(scorecards).toHaveLength(1);
    expect(data["summary"]).toMatchObject({ receipts: 3, accepted_changes: 1 });
    expect(data["filters"]).toMatchObject({ agents: ["claude-code", "mr-bench"] });
  });

  it("works with a missing ledger (empty dashboard, not an error)", async () => {
    const cwd = await setup();
    const result = runCli(["report", "--html", "out/receipts.html", "--ledger", "nope.jsonl"], cwd);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no ledger");
    const html = await readFile(join(cwd, "out", "receipts.html"), "utf8");
    const data = embeddedData(html);
    expect(data["receipts"]).toEqual([]);
    expect(data["summary"]).toMatchObject({ receipts: 0 });
  });

  it("skips corrupt lines with a note", async () => {
    const cwd = await setup();
    const ledger = join(cwd, "receipts.jsonl");
    await appendReceipts(ledger, [receipt()]);
    await writeFile(ledger, `${JSON.stringify(receipt())}\nnot json at all\n`, "utf8");

    const result = runCli(["report", "--html", "out/receipts.html", "--ledger", ledger], cwd);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 corrupt/out-of-schema line(s) skipped");
    const data = embeddedData(await readFile(join(cwd, "out", "receipts.html"), "utf8"));
    expect(data["skipped_lines"]).toBe(1);
    expect(data["receipts"]).toHaveLength(1);
  });

  it("rejects an invalid scorecard file", async () => {
    const cwd = await setup();
    await writeFile(join(cwd, "bad.json"), '{"nope": true}', "utf8");
    const result = runCli(["report", "--html", "out/receipts.html", "--scorecard", "bad.json"], cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid scorecard");
  });

  it("errors when a scorecard file does not exist", async () => {
    const cwd = await setup();
    const result = runCli(["report", "--html", "out/receipts.html", "--scorecard", "missing.json"], cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("scorecard not found");
  });
});