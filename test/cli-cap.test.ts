import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    timeout: 20000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("mr cap argument parsing", () => {
  it("parses --config, --check and projection flags", () => {
    const parsed = parseArgs([
      "cap", "--check", "--config", "budget.json", "--projected", "1.5",
      "--run-id", "r1", "--session", "sess", "--cap-model", "gpt-5",
      "--fresh-input", "1000", "--output-tokens", "500",
    ]);
    expect(parsed.command).toBe("cap");
    expect(parsed.subcommand).toBe("check");
    expect(parsed.configPath).toBe("budget.json");
    expect(parsed.capProjected).toBe(1.5);
    expect(parsed.capRunId).toBe("r1");
    expect(parsed.capSession).toBe("sess");
    expect(parsed.capModel).toBe("gpt-5");
    expect(parsed.capFreshInput).toBe(1000);
    expect(parsed.capOutput).toBe(500);
  });

  it("supports = forms and --estimate-only", () => {
    const parsed = parseArgs(["cap", "--check", "--projected=2", "--cap-model=gpt-5", "--estimate-only"]);
    expect(parsed.capProjected).toBe(2);
    expect(parsed.capModel).toBe("gpt-5");
    expect(parsed.capEstimateOnly).toBe(true);
  });

  it("rejects a negative --projected", () => {
    expect(() => parseArgs(["cap", "--check", "--projected=-1"])).toThrow(/non-negative/);
  });
});

describe("mr cap (end-to-end)", () => {
  let dir: string;
  let ledgerPath: string;
  let configPath: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "mr-cap-test-"));
    ledgerPath = join(dir, "receipts.jsonl");
    configPath = join(dir, "budget.json");
    return dir;
  }

  async function seedLedger(lines: Array<{ run_id: string; cost_usd: number }>): Promise<void> {
    const receipts = lines.map((l, i) => ({
      schema_version: 1,
      id: `seed-${i}`,
      ts: "2026-12-05T12:00:00.000Z",
      run_id: l.run_id,
      agent: "test",
      provider: "openai",
      requested_model: "gpt-5",
      actual_model: "gpt-5",
      tokens: { fresh_input: 0, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 0 },
      cost_usd: l.cost_usd,
      price_table_version: "2026.12.01",
      latency_ms: 100,
      ttft_ms: null,
      retries: 0,
      fallbacks: [],
      outcome: { status: "success", exit_code: 0, wall_time_ms: 100, tests: null, git_diff: null },
      policy: { store_prompts: false, budget_cap_usd: null },
      prompt_hash: null,
      git_sha: null,
    }));
    const text = receipts.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await writeFile(ledgerPath, text, "utf8");
  }

  it("writes a default config when none exists and shows the caps", async () => {
    const cwd = await setup();
    const res = runCli(["cap", "--config", configPath, "--ledger", ledgerPath], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("wrote defaults");
    expect(res.stdout).toContain("per-run:     uncapped");
    expect(res.stdout).toContain("per-project: uncapped");
  });

  it("shows an existing config", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_run_usd: 2, per_session_usd: null, per_project_usd: 20, notes: "team" }), "utf8");
    const res = runCli(["cap", "--config", configPath, "--ledger", ledgerPath], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("per-run:     $2");
    expect(res.stdout).toContain("per-session: uncapped");
    expect(res.stdout).toContain("per-project: $20");
    expect(res.stdout).toContain("notes:       team");
  });

  it("errors on a missing explicit config path during --check (never writes)", async () => {
    const cwd = await setup();
    const res = runCli(["cap", "--check", "--config", join(dir, "nope.json"), "--ledger", ledgerPath], cwd);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("not found");
    // The check must not have created the file.
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "nope.json"))).toBe(false);
  });

  it("pre-flight allows a run within caps (exit 0)", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_run_usd: 5, per_session_usd: 10, per_project_usd: 50 }), "utf8");
    await seedLedger([{ run_id: "sess-a", cost_usd: 1 }]);
    const res = runCli(["cap", "--check", "--config", configPath, "--ledger", ledgerPath, "--projected", "2"], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("OK: within all caps.");
  });

  it("hard-stops on a cap breach: exit 2 and an evidence receipt in the ledger", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_run_usd: 1, per_session_usd: 5, per_project_usd: 50 }), "utf8");
    await seedLedger([{ run_id: "r1", cost_usd: 0.8 }]);
    const res = runCli(
      ["cap", "--check", "--config", configPath, "--ledger", ledgerPath, "--projected", "0.5", "--run-id", "r1", "--cap-model", "gpt-5"],
      cwd,
    );
    expect(res.status).toBe(2);
    expect(res.stdout).toContain("HALT");
    expect(res.stdout).toContain("[per_run]");
    expect(res.stdout).toContain("halt recorded");

    // The evidence receipt is in the ledger and passes verification.
    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(2);
    expect(lines[1]!.status).toBe("valid");
    const evidence = lines[1]!.receipt!;
    expect(evidence.agent).toBe("mr-budget");
    expect(evidence.outcome.status).toBe("aborted");
    expect(evidence.policy.budget_cap_usd).toBe(1);
    expect(evidence.run_id).toBe("r1");

    const verify = runCli(["verify", "--ledger", ledgerPath], cwd);
    expect(verify.status).toBe(0);
    expect(verify.stdout).toContain("valid: 2");
  });

  it("estimates from a planned token split with --cap-model", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_run_usd: 10 }), "utf8");
    const res = runCli(
      ["cap", "--check", "--config", configPath, "--ledger", ledgerPath, "--cap-model", "gpt-5", "--fresh-input", "100000", "--output-tokens", "50000", "--estimate-only"],
      cwd,
    );
    expect(res.status).toBe(0);
    // gpt-5: 100k in @ $1.25/M = $0.125 + 50k out @ $10/M = $0.50 -> $0.625
    expect(res.stdout).toContain("estimate for openai/gpt-5: $0.625000");
    expect(res.stdout).toContain("OK: within all caps.");
  });

  it("fails cleanly on an unpriced --cap-model", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_run_usd: 10 }), "utf8");
    const res = runCli(["cap", "--check", "--config", configPath, "--ledger", ledgerPath, "--cap-model", "mystery-model"], cwd);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("cannot estimate");
  });

  it("works with no ledger and no config (defaults, uncapped)", async () => {
    const cwd = await setup();
    const res = runCli(["cap", "--check", "--ledger", ledgerPath, "--projected", "99"], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("defaults");
    expect(res.stdout).toContain("OK: within all caps.");
  });

  it("honours the per-session cap via --session prefix", async () => {
    const cwd = await setup();
    await writeFile(configPath, JSON.stringify({ version: 1, per_session_usd: 3 }), "utf8");
    await seedLedger([
      { run_id: "sess-1-a", cost_usd: 1.5 },
      { run_id: "sess-1-b", cost_usd: 1 },
      { run_id: "sess-2-a", cost_usd: 20 },
    ]);
    const res = runCli(["cap", "--check", "--config", configPath, "--ledger", ledgerPath, "--projected", "1", "--session", "sess-1", "--estimate-only"], cwd);
    expect(res.status).toBe(2);
    expect(res.stdout).toContain("[per_session]");
    // The other session's $20 must not count toward the session scope.
    expect(res.stdout).toContain("session $2.50");
  });
});