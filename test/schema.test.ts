import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  RECEIPT_SCHEMA_VERSION,
  SchemaValidationError,
  parseReceipt,
  validateReceipt,
} from "../src/core/schema.js";
import type { Receipt } from "../src/core/schema.js";

const FIXTURE_DIR = join(import.meta.dirname, "..", "fixtures", "receipts");

function loadFixture(name: string): unknown {
  const raw = readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8");
  return JSON.parse(raw);
}

/** Deep-clone helper for mutation tests. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("golden fixtures", () => {
  it("accepts the canonical valid receipt", () => {
    const result = validateReceipt(loadFixture("golden-valid"));
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("accepts the silent-switch / fallback receipt with nulls", () => {
    const result = validateReceipt(loadFixture("golden-silent-switch"));
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("parseReceipt returns the fixture typed as a Receipt", () => {
    const receipt = parseReceipt(loadFixture("golden-valid"));
    expect(receipt.schema_version).toBe(RECEIPT_SCHEMA_VERSION);
    expect(receipt.provider).toBe("anthropic");
    expect(receipt.tokens.cache_read_input).toBe(8400);
    expect(receipt.outcome.status).toBe("success");
    expect(receipt.policy.store_prompts).toBe(false);
  });

  it("every committed fixture parses without errors", () => {
    for (const name of ["golden-valid", "golden-silent-switch"]) {
      const result = validateReceipt(loadFixture(name));
      const errors = result.issues.filter((i) => i.severity === "error");
      expect(errors, `fixture ${name} has errors: ${JSON.stringify(errors)}`).toEqual([]);
    }
  });
});

describe("validateReceipt: required fields", () => {
  const base = () => loadFixture("golden-valid");

  it("rejects non-object input", () => {
    const result = validateReceipt("not an object");
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe("not_object");
  });

  it.each([
    "schema_version",
    "id",
    "ts",
    "run_id",
    "agent",
    "provider",
    "requested_model",
    "actual_model",
    "tokens",
    "cost_usd",
    "price_table_version",
    "latency_ms",
    "ttft_ms",
    "retries",
    "fallbacks",
    "outcome",
    "policy",
    "prompt_hash",
    "git_sha",
  ])("flags missing top-level field %s", (field) => {
    const receipt = base() as Record<string, unknown>;
    delete receipt[field];
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === field && i.code === "missing_field")).toBe(true);
  });

  it("flags missing nested token fields", () => {
    const receipt = base() as Record<string, unknown>;
    const tokens = receipt["tokens"] as Record<string, unknown>;
    delete tokens["cache_read_input"];
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "tokens.cache_read_input" && i.code === "missing_field"),
    ).toBe(true);
  });

  it("flags missing nested outcome fields", () => {
    const receipt = base() as Record<string, unknown>;
    const outcome = receipt["outcome"] as Record<string, unknown>;
    delete outcome["exit_code"];
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "outcome.exit_code" && i.code === "missing_field"),
    ).toBe(true);
  });

  it("flags missing nested policy fields", () => {
    const receipt = base() as Record<string, unknown>;
    const policy = receipt["policy"] as Record<string, unknown>;
    delete policy["store_prompts"];
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "policy.store_prompts" && i.code === "missing_field"),
    ).toBe(true);
  });
});

describe("validateReceipt: type and value checks", () => {
  const base = () => loadFixture("golden-valid") as Record<string, unknown>;

  it("rejects a wrong schema_version", () => {
    const receipt = base();
    receipt["schema_version"] = 99;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "schema_version" && i.code === "unsupported_version"),
    ).toBe(true);
  });

  it("rejects a malformed ts", () => {
    const receipt = base();
    receipt["ts"] = "yesterday";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "ts" && i.code === "invalid_value")).toBe(true);
  });

  it("accepts ts with offset instead of Z", () => {
    const receipt = base();
    receipt["ts"] = "2026-12-05T19:30:00+02:00";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(true);
  });

  it("rejects negative token counts", () => {
    const receipt = base();
    (receipt["tokens"] as Record<string, unknown>)["output"] = -5;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "tokens.output" && i.code === "invalid_value"),
    ).toBe(true);
  });

  it("rejects fractional token counts", () => {
    const receipt = base();
    (receipt["tokens"] as Record<string, unknown>)["fresh_input"] = 1.5;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "tokens.fresh_input")).toBe(true);
  });

  it("rejects negative cost", () => {
    const receipt = base();
    receipt["cost_usd"] = -0.01;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "cost_usd" && i.code === "out_of_range")).toBe(true);
  });

  it("rejects an unknown outcome status", () => {
    const receipt = base();
    (receipt["outcome"] as Record<string, unknown>)["status"] = "mostly-fine";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.path === "outcome.status" && i.code === "invalid_value"),
    ).toBe(true);
  });

  it("rejects a non-hex prompt_hash", () => {
    const receipt = base();
    receipt["prompt_hash"] = "sha256:not-really";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "prompt_hash")).toBe(true);
  });

  it("rejects a too-short git_sha", () => {
    const receipt = base();
    receipt["git_sha"] = "abc";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "git_sha")).toBe(true);
  });

  it("rejects non-boolean store_prompts", () => {
    const receipt = base();
    (receipt["policy"] as Record<string, unknown>)["store_prompts"] = "yes";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "policy.store_prompts")).toBe(true);
  });

  it("rejects negative retries", () => {
    const receipt = base();
    receipt["retries"] = -1;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "retries")).toBe(true);
  });

  it("rejects non-string fallback entries", () => {
    const receipt = base();
    receipt["fallbacks"] = [42];
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "fallbacks[0]")).toBe(true);
  });
});

describe("validateReceipt: forward compatibility", () => {
  it("warns (but does not fail) on unknown fields", () => {
    const receipt = loadFixture("golden-valid") as Record<string, unknown>;
    receipt["future_field"] = "hello";
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(true);
    expect(
      result.issues.some(
        (i) => i.path === "future_field" && i.code === "unknown_field" && i.severity === "warning",
      ),
    ).toBe(true);
  });

  it("warns on unknown nested fields", () => {
    const receipt = loadFixture("golden-valid") as Record<string, unknown>;
    (receipt["tokens"] as Record<string, unknown>)["extra_tokens"] = 10;
    const result = validateReceipt(receipt);
    expect(result.ok).toBe(true);
    expect(
      result.issues.some((i) => i.path === "tokens.extra_tokens" && i.severity === "warning"),
    ).toBe(true);
  });
});

describe("parseReceipt", () => {
  it("throws SchemaValidationError with issues on invalid input", () => {
    const receipt = loadFixture("golden-valid") as Record<string, unknown>;
    delete receipt["id"];
    expect(() => parseReceipt(receipt)).toThrow(SchemaValidationError);
    try {
      parseReceipt(receipt);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SchemaValidationError);
      const issues = (err as SchemaValidationError).issues;
      expect(issues.some((i) => i.path === "id" && i.severity === "error")).toBe(true);
    }
  });

  it("returns the receipt unchanged for valid input", () => {
    const receipt: Receipt = loadFixture("golden-valid") as Receipt;
    expect(parseReceipt(receipt)).toEqual(receipt);
  });
});