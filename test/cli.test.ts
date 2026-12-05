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
      expect(() => parseArgs(["verify", "--ledger"])).toThrow(/requires a value/);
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

    describe("mr price (end-to-end)", () => {
      it("looks up a bundled model by default", () => {
        const res = runCli(["price", "claude-sonnet-4-5"]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("anthropic/claude-sonnet-4-5");
        expect(res.stdout).toContain("$3 / Mtok");
        expect(res.stdout).toContain("in effect today:  yes");
      });

      it("looks up with an explicit provider", () => {
        const res = runCli(["price", "gpt-5", "--provider", "openai"]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("openai/gpt-5");
      });

      it("exits 1 for an unknown model", () => {
        const res = runCli(["price", "mystery-model-9000"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("no pricing entry");
      });

      it("exits 1 when the provider does not match", () => {
        const res = runCli(["price", "claude-sonnet-4-5", "--provider", "openai"]);
        expect(res.status).toBe(1);
      });

      it("exits 1 when no model is given", () => {
        const res = runCli(["price"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("missing model");
      });

      it("prefers a local override table when present", async () => {
        const dir = await mkdtemp(join(tmpdir(), "mr-price-test-"));
        try {
          const tablePath = join(dir, "providers.json");
          await writeFile(
            tablePath,
            JSON.stringify({
              version: "2026.11.11",
              updated_at: "2026-11-11",
              providers: {
                acme: {
                  display_name: "Acme",
                  models: {
                    "acme-1": {
                      input_per_mtok: 7,
                      output_per_mtok: 21,
                      cache_read_multiplier: 0.5,
                      cache_write_multiplier: 2,
                      reasoning_per_mtok: null,
                      effective_from: "2026-01-01",
                      effective_until: null,
                      notes: null,
                    },
                  },
                },
              },
            }),
            "utf8",
          );
          const res = runCli(["price", "acme-1", "--table", tablePath]);
          expect(res.status).toBe(0);
          expect(res.stdout).toContain("acme/acme-1");
          expect(res.stdout).toContain("$7 / Mtok");
          expect(res.stdout).toContain("table 2026.11.11");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it("exits 1 for a missing explicit table", () => {
        const res = runCli(["price", "gpt-5", "--table", "/nonexistent/providers.json"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("not found");
      });

      it("price check passes on the bundled table", () => {
        const res = runCli(["price", "check"]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("OK");
      });

      it("price check flags a stale entry and a missing used model", async () => {
        const dir = await mkdtemp(join(tmpdir(), "mr-price-check-"));
        try {
          const tablePath = join(dir, "providers.json");
          await writeFile(
            tablePath,
            JSON.stringify({
              version: "2026.01.01",
              updated_at: "2025-01-01",
              providers: {
                anthropic: {
                  display_name: null,
                  models: {
                    "claude-sonnet-4-5": {
                      input_per_mtok: 3,
                      output_per_mtok: 15,
                      cache_read_multiplier: 0.1,
                      cache_write_multiplier: 1.25,
                      reasoning_per_mtok: null,
                      effective_from: "2025-09-29",
                      effective_until: "2026-06-01",
                      notes: null,
                    },
                  },
                },
              },
            }),
            "utf8",
          );
          const ledgerPath = join(dir, "receipts.jsonl");
          await writeFile(
            ledgerPath,
            `${JSON.stringify(makeReceipt({ provider: "openai", requested_model: "gpt-5", actual_model: "gpt-5" }))}\n`,
            "utf8",
          );
          const res = runCli([
            "price",
            "check",
            "--table",
            tablePath,
            "--ledger",
            ledgerPath,
            "--now",
            "2026-12-05",
          ]);
          expect(res.status).toBe(2);
          expect(res.stdout).toContain("FAIL");
          expect(res.stdout).toContain("[stale_entry]");
          expect(res.stdout).toContain("[stale_table]");
          expect(res.stdout).toContain("[missing_entry]");
          expect(res.stdout).toContain("openai");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });

      it("price check exits 0 for a healthy custom table", async () => {
        const dir = await mkdtemp(join(tmpdir(), "mr-price-ok-"));
        try {
          const tablePath = join(dir, "providers.json");
          await writeFile(
            tablePath,
            JSON.stringify({
              version: "2026.12.01",
              updated_at: "2026-12-01",
              providers: {
                acme: {
                  display_name: null,
                  models: {
                    "acme-1": {
                      input_per_mtok: 7,
                      output_per_mtok: 21,
                      cache_read_multiplier: 0.5,
                      cache_write_multiplier: 2,
                      reasoning_per_mtok: null,
                      effective_from: "2026-01-01",
                      effective_until: null,
                      notes: null,
                    },
                  },
                },
              },
            }),
            "utf8",
          );
          const res = runCli(["price", "check", "--table", tablePath, "--now", "2026-12-05"]);
          expect(res.status).toBe(0);
          expect(res.stdout).toContain("OK");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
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

    describe("mr ingest (end-to-end)", () => {
      const FIXTURES = new URL("../fixtures/logs/", import.meta.url);

      it("dry-run prints counts without writing to the ledger", () => {
        const res = runCli([
          "ingest",
          fileURLToPath(new URL("claude-code-session.jsonl", FIXTURES)),
          "--dry-run",
        ]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("dry run");
        expect(res.stdout).toContain("4 receipt(s)");
        expect(res.stdout).toContain("claude-code");
        expect(res.stdout).not.toContain("appended");
      });

      it("dry-run works for codex-cli and opencode fixtures", () => {
        const codex = runCli([
          "ingest",
          fileURLToPath(new URL("codex-cli-rollout.jsonl", FIXTURES)),
          "--dry-run",
        ]);
        expect(codex.status).toBe(0);
        expect(codex.stdout).toContain("4 receipt(s)");
        expect(codex.stdout).toContain("codex-cli");

        const opencode = runCli([
          "ingest",
          fileURLToPath(new URL("opencode-session.json", FIXTURES)),
          "--dry-run",
        ]);
        expect(opencode.status).toBe(0);
        expect(opencode.stdout).toContain("4 receipt(s)");
        expect(opencode.stdout).toContain("opencode");
      });

      it("appends normalised receipts to the ledger and they verify", () => {
        const res = runCli([
          "ingest",
          fileURLToPath(new URL("claude-code-session.jsonl", FIXTURES)),
          "--ledger",
          ledgerPath,
        ]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("appended 4 receipt(s)");
        const verify = runCli(["verify", "--ledger", ledgerPath]);
        expect(verify.status).toBe(0);
        expect(verify.stdout).toContain("valid: 4");
      });

      it("ingests all three fixture logs into one ledger", () => {
        const res = runCli([
          "ingest",
          fileURLToPath(new URL("claude-code-session.jsonl", FIXTURES)),
          fileURLToPath(new URL("codex-cli-rollout.jsonl", FIXTURES)),
          fileURLToPath(new URL("opencode-session.json", FIXTURES)),
          "--ledger",
          ledgerPath,
        ]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("12 receipt(s)");
        const verify = runCli(["verify", "--ledger", ledgerPath]);
        expect(verify.status).toBe(0);
        expect(verify.stdout).toContain("valid: 12");
      });

      it("forces an adapter with --adapter", () => {
        const res = runCli([
          "ingest",
          fileURLToPath(new URL("opencode-session.json", FIXTURES)),
          "--adapter",
          "opencode",
          "--dry-run",
        ]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("opencode");
      });

      it("exits 1 for a missing log file", () => {
        const res = runCli(["ingest", join(dir, "absent.jsonl"), "--dry-run"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("log not found");
      });

      it("exits 1 when no adapter matches", async () => {
        const bogus = join(dir, "bogus.log");
        const { writeFile } = await import("node:fs/promises");
        await writeFile(bogus, "hello world\n", "utf8");
        const res = runCli(["ingest", bogus, "--dry-run"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("no adapter");
      });

      it("exits 1 when no log path is given", () => {
        const res = runCli(["ingest"]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("missing log path");
      });

      it("reports issues for corrupt lines but still ingests the rest", () => {
        const res = runCli([
          "ingest",
          fileURLToPath(new URL("claude-code-session.jsonl", FIXTURES)),
          "--dry-run",
        ]);
        expect(res.status).toBe(0);
        expect(res.stderr).toContain("unparseable_line");
        expect(res.stdout).toContain("1 issue(s)");
      });
    });
  });
});