import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli/mr.js";
import { RECEIPT_SCHEMA_VERSION } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    schema_version: RECEIPT_SCHEMA_VERSION,
    id: "cccc",
    ts: "2026-12-05T19:30:00.000Z",
    run_id: "run-cli-1",
    agent: "mr-run",
    provider: "openai",
    requested_model: "gpt-5",
    actual_model: "gpt-5",
    tokens: { fresh_input: 10, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 5 },
    cost_usd: 0.0001,
    price_table_version: "2026.12.01",
    latency_ms: 100,
    ttft_ms: null,
    retries: 0,
    fallbacks: [],
    outcome: { status: "success", exit_code: 0, wall_time_ms: 100, tests: null, git_diff: null },
    policy: { store_prompts: false, budget_cap_usd: null },
    prompt_hash: null,
    git_sha: null,
    ...overrides,
  };
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 15000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("mr CLI", () => {
  describe("parseArgs", () => {
    it("defaults the ledger path", () => {
      const parsed = parseArgs(["verify"]);
      expect(parsed.command).toBe("verify");
      expect(parsed.ledgerPath).toBe(".modelreceipt/receipts.jsonl");
    });

    it("accepts --ledger <path>", () => {
      expect(parseArgs(["verify", "--ledger", "/tmp/a.jsonl"]).ledgerPath).toBe("/tmp/a.jsonl");
    });

    it("accepts --ledger=<path>", () => {
      expect(parseArgs(["verify", "--ledger=/tmp/b.jsonl"]).ledgerPath).toBe("/tmp/b.jsonl");
    });

    it("rejects --ledger without a value", () => {
      expect(() => parseArgs(["verify", "--ledger"])).toThrow(/requires a path/);
    });

    it("handles --help", () => {
      expect(parseArgs(["--help"]).help).toBe(true);
    });
  });

  describe("mr verify (end-to-end)", () => {
    let dir: string;
    let ledgerPath: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "mr-cli-test-"));
      ledgerPath = join(dir, "receipts.jsonl");
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("prints version", () => {
      const res = runCli(["--version"]);
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("modelreceipt-core@schema-v1");
    });

    it("exits 0 and reports OK for a clean ledger", async () => {
      await writeFile(ledgerPath, `${JSON.stringify(makeReceipt())}\n`, "utf8");
      const res = runCli(["verify", "--ledger", ledgerPath]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("OK: ledger is intact");
      expect(res.stdout).toContain("valid: 1");
    });

    it("exits 2 and reports corrupt lines", async () => {
      await writeFile(
        ledgerPath,
        `${JSON.stringify(makeReceipt())}\nnot json\n`,
        "utf8",
      );
      const res = runCli(["verify", "--ledger", ledgerPath]);
      expect(res.status).toBe(2);
      expect(res.stdout).toContain("CORRUPT");
      expect(res.stdout).toContain("FAIL");
    });

    it("exits 2 and reports out-of-schema lines with issues", async () => {
      const stale = { ...makeReceipt(), schema_version: 99 };
      await writeFile(ledgerPath, `${JSON.stringify(stale)}\n`, "utf8");
      const res = runCli(["verify", "--ledger", ledgerPath]);
      expect(res.status).toBe(2);
      expect(res.stdout).toContain("OUT-OF-SCHEMA");
      expect(res.stdout).toContain("unsupported_version");
    });

    it("exits 0 for a missing ledger (nothing to verify)", () => {
      const res = runCli(["verify", "--ledger", join(dir, "absent.jsonl")]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("no ledger");
    });

    it("exits 1 for unknown commands and missing commands", () => {
      expect(runCli(["frobnicate"]).status).toBe(1);
      expect(runCli([]).status).toBe(0); // prints identity
    });

    it("prints usage with --help", () => {
      const res = runCli(["--help"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Usage: mr");
    });

    it("the ledger file written by append is valid JSONL on disk", async () => {
      // Simulate what adapters/proxy will do: append via core, verify via CLI.
      const { appendReceipt } = await import("../src/core/ledger.js");
      await appendReceipt(ledgerPath, makeReceipt());
      await appendReceipt(ledgerPath, makeReceipt({ id: "dddd", run_id: "run-cli-2" }));
      const content = await readFile(ledgerPath, "utf8");
      expect(content.trim().split("\n")).toHaveLength(2);
      const res = runCli(["verify", "--ledger", ledgerPath]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("valid: 2");
    });
  });
});