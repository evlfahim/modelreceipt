import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli/mr.js";
import { readLedger } from "../src/core/ledger.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

function runCli(args: string[], cwd?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    cwd,
    timeout: 30000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("mr bench argument parsing", () => {
  it("parses --task and --models (comma-separated)", () => {
    const parsed = parseArgs(["bench", "--task", "task.txt", "--models", "gpt-5,gpt-5-mini,claude-sonnet-4-5"]);
    expect(parsed.command).toBe("bench");
    expect(parsed.benchTask).toBe("task.txt");
    expect(parsed.benchModels).toEqual(["gpt-5", "gpt-5-mini", "claude-sonnet-4-5"]);
  });

  it("supports = forms, --json and --out", () => {
    const parsed = parseArgs(["bench", "--task=task.txt", "--models=gpt-5", "--json", "--out=score.json"]);
    expect(parsed.benchTask).toBe("task.txt");
    expect(parsed.benchModels).toEqual(["gpt-5"]);
    expect(parsed.benchJson).toBe(true);
    expect(parsed.benchOut).toBe("score.json");
  });

  it("tolerates a positional task file", () => {
    const parsed = parseArgs(["bench", "task.txt", "--models", "gpt-5"]);
    expect(parsed.benchTask).toBe("task.txt");
    expect(parsed.benchModels).toEqual(["gpt-5"]);
  });

  it("ignores empty model entries", () => {
    const parsed = parseArgs(["bench", "--models", "gpt-5,,gpt-5-mini,"]);
    expect(parsed.benchModels).toEqual(["gpt-5", "gpt-5-mini"]);
  });
});

describe("mr bench (end-to-end)", () => {
  let dir: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "mr-bench-test-"));
    return dir;
  }

  it("runs a matrix with the mock provider and appends receipts", async () => {
    const cwd = await setup();
    const taskPath = join(cwd, "task.txt");
    const ledgerPath = join(cwd, "receipts.jsonl");
    await writeFile(taskPath, "write a haiku about append-only ledgers\n", "utf8");

    const res = runCli(
      [
        "bench",
        "--task", taskPath,
        "--models", "claude-3-5-haiku,gpt-5,gpt-5-mini",
        "--ledger", ledgerPath,
      ],
      cwd,
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("mr bench: task");
    expect(res.stdout).toContain("claude-3-5-haiku");
    expect(res.stdout).toContain("gpt-5");
    expect(res.stdout).toContain("gpt-5-mini");
    expect(res.stdout).toContain("Pareto frontier");
    expect(res.stdout).toContain("Winner:");
    expect(res.stdout).toContain("appended 3 row receipt(s)");

    // The ledger holds three schema-valid bench receipts.
    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.status).toBe("valid");
      expect(line.receipt?.agent).toBe("mr-bench");
      expect(line.receipt?.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(line.receipt?.cost_usd).toBeGreaterThan(0);
    }
    // All rows share the same task hash.
    const hashes = new Set(lines.map((l) => l.receipt?.prompt_hash));
    expect(hashes.size).toBe(1);

    // `mr verify` still passes on the ledger.
    const verify = runCli(["verify", "--ledger", ledgerPath], cwd);
    expect(verify.status).toBe(0);
    expect(verify.stdout).toContain("OK: ledger is intact.");
  });

  it("is reproducible: the same task twice yields identical costs", async () => {
    const cwd = await setup();
    const taskPath = join(cwd, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ name: "haiku", task: "write a haiku about ledgers" }),
      "utf8",
    );

    const first = runCli(["bench", "--task", taskPath, "--models", "gpt-5,gpt-5-mini", "--dry-run", "--json"], cwd);
    const second = runCli(["bench", "--task", taskPath, "--models", "gpt-5,gpt-5-mini", "--dry-run", "--json"], cwd);
    expect(first.status).toBe(0);
    const a = JSON.parse(first.stdout);
    const b = JSON.parse(second.stdout);
    expect(a.taskName).toBe("haiku");
    expect(a.rows.map((r: { costUsd: number; latencyMs: number; quality: number }) => [r.costUsd, r.latencyMs, r.quality])).toEqual(
      b.rows.map((r: { costUsd: number; latencyMs: number; quality: number }) => [r.costUsd, r.latencyMs, r.quality]),
    );
    expect(first.stderr).toContain("dry run");
  });

  it("--out writes the scorecard JSON", async () => {
    const cwd = await setup();
    const taskPath = join(cwd, "task.txt");
    await writeFile(taskPath, "sum this file\n", "utf8");
    const outPath = join(cwd, "nested", "score.json");

    const res = runCli(
      ["bench", "--task", taskPath, "--models", "gpt-5", "--out", outPath, "--dry-run"],
      cwd,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("scorecard:");
    const written = JSON.parse(await readFile(outPath, "utf8"));
    expect(written.rows).toHaveLength(1);
    expect(written.rows[0].model).toBe("gpt-5");
    expect(Array.isArray(written.pareto)).toBe(true);
  });

  it("errors when the task file or models are missing", async () => {
    const cwd = await setup();
    const missing = runCli(["bench", "--task", "nope.txt", "--models", "gpt-5"], cwd);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("task file not found");

    const noModels = runCli(["bench", "--task", "task.txt"], cwd);
    expect(noModels.status).toBe(1);
    expect(noModels.stderr).toContain("missing models");

    const noTask = runCli(["bench", "--models", "gpt-5"], cwd);
    expect(noTask.status).toBe(1);
    expect(noTask.stderr).toContain("missing task");
  });

  it("prices against a custom table via --table", async () => {
    const cwd = await setup();
    const taskPath = join(cwd, "task.txt");
    await writeFile(taskPath, "hello\n", "utf8");
    const tablePath = join(cwd, "providers.json");
    await writeFile(
      tablePath,
      JSON.stringify({
        version: "2026.01.01",
        updated_at: "2026-01-01",
        providers: {
          openai: {
            display_name: "OpenAI",
            models: {
              "gpt-5": {
                input_per_mtok: 100,
                output_per_mtok: 100,
                cache_read_multiplier: 1,
                cache_write_multiplier: 1,
                reasoning_per_mtok: null,
                effective_from: "2025-01-01",
                effective_until: null,
                notes: null,
              },
            },
          },
        },
      }),
      "utf8",
    );

    const res = runCli(
      ["bench", "--task", taskPath, "--models", "gpt-5", "--table", tablePath, "--dry-run", "--json"],
      cwd,
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.priceTableVersion).toBe("2026.01.01");
    // 100 $/Mtok on both sides: cost must be far above the bundled table's.
    expect(parsed.rows[0].costUsd).toBeGreaterThan(0.1);
  });
});