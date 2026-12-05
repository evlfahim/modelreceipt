import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LedgerAppendError,
  appendReceipt,
  appendReceipts,
  formatVerifyReport,
  parseLedgerContent,
  readLedger,
  stampSchemaVersion,
  verifyLedger,
} from "../src/core/ledger.js";
import { RECEIPT_SCHEMA_VERSION } from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";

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

describe("ledger (append-only JSONL)", () => {
  let dir: string;
  let ledgerPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mr-ledger-test-"));
    ledgerPath = join(dir, "receipts.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("stampSchemaVersion", () => {
    it("stamps the current schema version, overwriting stale values", () => {
      const stamped = stampSchemaVersion({ id: "x", schema_version: 99 });
      expect(stamped["schema_version"]).toBe(RECEIPT_SCHEMA_VERSION);
    });

    it("adds schema_version when missing", () => {
      const stamped = stampSchemaVersion({ id: "x" });
      expect(stamped["schema_version"]).toBe(RECEIPT_SCHEMA_VERSION);
    });

    it("does not mutate the input object", () => {
      const input = { id: "x" };
      stampSchemaVersion(input);
      expect(input).toEqual({ id: "x" });
    });

    it("rejects non-objects", () => {
      expect(() => stampSchemaVersion("nope")).toThrow(LedgerAppendError);
      expect(() => stampSchemaVersion(null)).toThrow(LedgerAppendError);
    });
  });

  describe("appendReceipt", () => {
    it("creates the ledger and appends one line", async () => {
      const stored = await appendReceipt(ledgerPath, makeReceipt());
      expect(stored.schema_version).toBe(RECEIPT_SCHEMA_VERSION);

      const content = await readFile(ledgerPath, "utf8");
      const lines = content.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toEqual(stored);
      expect(content.endsWith("\n")).toBe(true);
    });

    it("stamps schema_version even when the caller omitted it", async () => {
      const { schema_version: _ignored, ...rest } = makeReceipt();
      const stored = await appendReceipt(ledgerPath, rest);
      expect(stored.schema_version).toBe(RECEIPT_SCHEMA_VERSION);
    });

    it("appends multiple receipts in order without rewriting old lines", async () => {
      const first = makeReceipt({ id: "aaaa", run_id: "run-1" });
      const second = makeReceipt({ id: "bbbb", run_id: "run-2" });
      await appendReceipt(ledgerPath, first);
      const before = await readFile(ledgerPath, "utf8");
      await appendReceipt(ledgerPath, second);
      const after = await readFile(ledgerPath, "utf8");

      // Append-only: the first line is byte-identical.
      expect(after.startsWith(before)).toBe(true);
      const lines = after.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0] as string)["id"]).toBe("aaaa");
      expect(JSON.parse(lines[1] as string)["id"]).toBe("bbbb");
    });

    it("creates parent directories when missing", async () => {
      const nested = join(dir, "deep", "nested", "receipts.jsonl");
      await appendReceipt(nested, makeReceipt());
      const content = await readFile(nested, "utf8");
      expect(content.trim().split("\n")).toHaveLength(1);
    });

    it("repairs a ledger whose last line lacks a trailing newline", async () => {
      await writeFile(ledgerPath, JSON.stringify(makeReceipt()), "utf8"); // no trailing \n
      await appendReceipt(ledgerPath, makeReceipt({ id: "second" }));
      const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1] as string)["id"]).toBe("second");
    });

    it("leaves no temp files behind after a successful append", async () => {
      await appendReceipt(ledgerPath, makeReceipt());
      const { readdir } = await import("node:fs/promises");
      const files = await readdir(dir);
      expect(files).toEqual(["receipts.jsonl"]);
    });

    it("rejects an invalid receipt and leaves the ledger untouched", async () => {
      await appendReceipt(ledgerPath, makeReceipt());
      const before = await readFile(ledgerPath, "utf8");

      const bad = makeReceipt({ cost_usd: -5 });
      await expect(appendReceipt(ledgerPath, bad)).rejects.toThrow(LedgerAppendError);

      const after = await readFile(ledgerPath, "utf8");
      expect(after).toBe(before);
    });

    it("appendReceipts validates all before writing any", async () => {
      const good = makeReceipt({ id: "good" });
      const bad = makeReceipt({ id: "bad", latency_ms: -1 });
      await expect(appendReceipts(ledgerPath, [good, bad])).rejects.toThrow(LedgerAppendError);

      await expect(readFile(ledgerPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("appendReceipts writes all receipts in one atomic pass", async () => {
      const receipts = [
        makeReceipt({ id: "r1", run_id: "run-1" }),
        makeReceipt({ id: "r2", run_id: "run-2" }),
        makeReceipt({ id: "r3", run_id: "run-3" }),
      ];
      const stored = await appendReceipts(ledgerPath, receipts);
      expect(stored).toHaveLength(3);
      const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(3);
    });
  });

  describe("readLedger / parseLedgerContent", () => {
    it("classifies valid, corrupt and out-of-schema lines", () => {
      const valid = JSON.stringify(makeReceipt());
      const corrupt = "{not json at all";
      const outOfSchema = JSON.stringify({ id: "x", schema_version: 1 });

      const lines = parseLedgerContent(`${valid}\n${corrupt}\n${outOfSchema}\n`);
      expect(lines).toHaveLength(3);
      expect(lines[0]?.status).toBe("valid");
      expect(lines[1]?.status).toBe("corrupt");
      expect(lines[1]?.parseError).toBeTruthy();
      expect(lines[2]?.status).toBe("out_of_schema");
      expect(lines[2]?.issues?.some((i) => i.code === "missing_field")).toBe(true);
    });

    it("flags empty lines as corrupt", () => {
      const lines = parseLedgerContent(`${JSON.stringify(makeReceipt())}\n\n`);
      expect(lines).toHaveLength(2);
      expect(lines[1]?.status).toBe("corrupt");
    });

    it("treats a trailing newline as end-of-file, not an extra line", () => {
      const lines = parseLedgerContent(`${JSON.stringify(makeReceipt())}\n`);
      expect(lines).toHaveLength(1);
    });

    it("readLedger throws when the file does not exist", async () => {
      await expect(readLedger(join(dir, "missing.jsonl"))).rejects.toThrow(/Ledger not found/);
    });

    it("round-trips appended receipts", async () => {
      const receipt = makeReceipt();
      await appendReceipt(ledgerPath, receipt);
      const lines = await readLedger(ledgerPath);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.status).toBe("valid");
      expect(lines[0]?.receipt).toEqual(receipt);
    });
  });

  describe("verifyLedger", () => {
    it("reports ok for a clean ledger", async () => {
      await appendReceipt(ledgerPath, makeReceipt());
      await appendReceipt(ledgerPath, makeReceipt({ id: "second", run_id: "run-2" }));
      const report = await verifyLedger(ledgerPath);
      expect(report.ok).toBe(true);
      expect(report.totalLines).toBe(2);
      expect(report.validCount).toBe(2);
      expect(report.corruptCount).toBe(0);
      expect(report.outOfSchemaCount).toBe(0);
      expect(report.problems).toHaveLength(0);
      expect(report.missing).toBe(false);
    });

    it("reports corrupt lines with line numbers", async () => {
      await writeFile(
        ledgerPath,
        `${JSON.stringify(makeReceipt())}\nbroken{{\n`,
        "utf8",
      );
      const report = await verifyLedger(ledgerPath);
      expect(report.ok).toBe(false);
      expect(report.corruptCount).toBe(1);
      expect(report.problems[0]?.line).toBe(2);
      expect(report.problems[0]?.status).toBe("corrupt");
    });

    it("reports out-of-schema lines with structured issues", async () => {
      const stale = { ...makeReceipt(), schema_version: 99 };
      await writeFile(ledgerPath, `${JSON.stringify(stale)}\n`, "utf8");
      const report = await verifyLedger(ledgerPath);
      expect(report.ok).toBe(false);
      expect(report.outOfSchemaCount).toBe(1);
      expect(report.problems[0]?.issues?.some((i) => i.code === "unsupported_version")).toBe(true);
    });

    it("counts forward-compat warnings without failing the ledger", async () => {
      const withExtra = { ...makeReceipt(), future_field: "hello" };
      await writeFile(ledgerPath, `${JSON.stringify(withExtra)}\n`, "utf8");
      const report = await verifyLedger(ledgerPath);
      expect(report.ok).toBe(true);
      expect(report.warningCount).toBe(1);
      expect(report.validCount).toBe(1);
    });

    it("handles a missing ledger gracefully", async () => {
      const report = await verifyLedger(join(dir, "nope.jsonl"));
      expect(report.missing).toBe(true);
      expect(report.ok).toBe(true);
      expect(report.totalLines).toBe(0);
    });

    it("handles an empty ledger file", async () => {
      await writeFile(ledgerPath, "", "utf8");
      const report = await verifyLedger(ledgerPath);
      expect(report.ok).toBe(true);
      expect(report.totalLines).toBe(0);
    });
  });

  describe("formatVerifyReport", () => {
    it("formats a missing ledger", () => {
      const text = formatVerifyReport({
        path: "/tmp/x.jsonl",
        ok: true,
        totalLines: 0,
        validCount: 0,
        corruptCount: 0,
        outOfSchemaCount: 0,
        warningCount: 0,
        problems: [],
        missing: true,
      });
      expect(text).toContain("no ledger");
    });

    it("formats corrupt and out-of-schema problems", async () => {
      await writeFile(
        ledgerPath,
        `broken{{\n${JSON.stringify({ id: "x" })}\n`,
        "utf8",
      );
      const report = await verifyLedger(ledgerPath);
      const text = formatVerifyReport(report);
      expect(text).toContain("CORRUPT");
      expect(text).toContain("OUT-OF-SCHEMA");
      expect(text).toContain("FAIL");
      expect(text).toContain("line 1");
      expect(text).toContain("line 2");
    });
  });
});