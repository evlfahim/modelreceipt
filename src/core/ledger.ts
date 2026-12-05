/**
 * Append-only JSONL receipt ledger.
 *
 * Design rules (from the project plan):
 * - One receipt per line, JSON, newline-delimited. The ledger is append-only:
 *   existing lines are never rewritten or reordered.
 * - Writes are atomic: the full new content is written to a temp file in the
 *   same directory, fsync'ed, then renamed over the ledger. A crash can never
 *   leave a half-written line in the ledger.
 * - Every appended receipt is stamped with the current schema version and
 *   validated before it is allowed into the ledger.
 * - `verifyLedger` reads the ledger back and classifies every line as valid,
 *   corrupt (not parseable JSON) or out-of-schema (parses, but fails the
 *   receipt validator), reporting structured issues per line.
 *
 * No filesystem-path assumptions live here: callers inject the ledger path.
 */

import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  stat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { RECEIPT_SCHEMA_VERSION, validateReceipt } from "./schema.js";
import type { Receipt, ValidationIssue } from "./schema.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type LineStatus = "valid" | "corrupt" | "out_of_schema";

/** Per-line classification produced by readLedger / verifyLedger. */
export interface LedgerLine {
  /** 1-based line number in the file. */
  line: number;
  status: LineStatus;
  /** Parsed receipt when status is "valid". */
  receipt?: Receipt;
  /** Validation issues when status is "out_of_schema" (errors + warnings). */
  issues?: ValidationIssue[];
  /** Parse failure message when status is "corrupt". */
  parseError?: string;
  /** Raw line text (truncated to 200 chars) for corrupt lines. */
  raw?: string;
}

/** Full verification report for one ledger file. */
export interface VerifyReport {
  path: string;
  /** True when the ledger file exists and has zero corrupt/out-of-schema lines. */
  ok: boolean;
  /** Number of non-empty lines examined. */
  totalLines: number;
  validCount: number;
  corruptCount: number;
  outOfSchemaCount: number;
  /** Warning-severity issues across all valid lines (forward-compat fields). */
  warningCount: number;
  /** Only the problem lines, in file order. */
  problems: LedgerLine[];
  /** True when the ledger file does not exist yet (nothing to verify). */
  missing: boolean;
}

/** Error thrown when a receipt cannot be appended to the ledger. */
export class LedgerAppendError extends Error {
  readonly issues: ValidationIssue[];

  constructor(message: string, issues: ValidationIssue[]) {
    super(message);
    this.name = "LedgerAppendError";
    this.issues = issues;
  }
}

/* ------------------------------------------------------------------ */
/* Schema-version stamping                                             */
/* ------------------------------------------------------------------ */

/**
 * Returns a copy of a receipt-like object with `schema_version` stamped to
 * the current version. Any existing value is overwritten: the ledger only
 * ever accepts receipts written by the current writer.
 */
export function stampSchemaVersion(receipt: unknown): Record<string, unknown> {
  if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) {
    throw new LedgerAppendError(
      "Cannot stamp schema version: receipt must be a JSON object.",
      [{ path: "$", code: "not_object", message: "Receipt must be a JSON object.", severity: "error" }],
    );
  }
  return { ...(receipt as Record<string, unknown>), schema_version: RECEIPT_SCHEMA_VERSION };
}

/* ------------------------------------------------------------------ */
/* Atomic append                                                       */
/* ------------------------------------------------------------------ */

/**
 * Atomically appends lines to a JSONL file:
 * read existing content, write existing + new lines to a temp file in the
 * same directory, fsync, then rename over the target. The rename is atomic
 * on POSIX and Windows, so readers never observe a partial line.
 */
async function atomicAppendLines(path: string, newLines: string[]): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });

  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    // Ledger does not exist yet: this append creates it.
  }

  // Ensure the existing content ends with exactly one newline before appending.
  const base = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  const content = `${base}${newLines.join("\n")}\n`;

  const tmpPath = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomUUID()}`);
  const handle = await open(tmpPath, "w");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmpPath, path);
}

/* ------------------------------------------------------------------ */
/* Append                                                              */
/* ------------------------------------------------------------------ */

/**
 * Validates and appends one receipt to the ledger.
 *
 * The receipt is stamped with the current schema version first, then fully
 * validated. Invalid receipts throw LedgerAppendError and the ledger is left
 * untouched (the write is all-or-nothing).
 *
 * Returns the stamped, validated receipt as stored.
 */
export async function appendReceipt(ledgerPath: string, receipt: unknown): Promise<Receipt> {
  return (await appendReceipts(ledgerPath, [receipt]))[0] as Receipt;
}

/**
 * Validates and appends multiple receipts in a single atomic write.
 * All receipts are validated before anything touches disk: if any receipt is
 * invalid, nothing is appended.
 */
export async function appendReceipts(ledgerPath: string, receipts: unknown[]): Promise<Receipt[]> {
  const stamped: Receipt[] = [];
  for (const [index, receipt] of receipts.entries()) {
    const candidate = stampSchemaVersion(receipt);
    const result = validateReceipt(candidate);
    if (!result.ok) {
      throw new LedgerAppendError(
        `Receipt at index ${index} failed schema validation: ${result.issues
          .filter((i) => i.severity === "error")
          .map((i) => `${i.path}: ${i.message}`)
          .join("; ")}`,
        result.issues,
      );
    }
    stamped.push(candidate as unknown as Receipt);
  }

  const lines = stamped.map((r) => JSON.stringify(r));
  await atomicAppendLines(ledgerPath, lines);
  return stamped;
}

/* ------------------------------------------------------------------ */
/* Read + verify                                                       */
/* ------------------------------------------------------------------ */

const RAW_PREVIEW_LIMIT = 200;

/**
 * Reads a ledger file and classifies every non-empty line.
 *
 * - "valid": parses as JSON and passes the receipt validator.
 * - "corrupt": the line is not parseable JSON (or is empty).
 * - "out_of_schema": parses as JSON but fails the receipt validator.
 *
 * Throws when the file does not exist; use verifyLedger for a report that
 * tolerates a missing ledger.
 */
export async function readLedger(ledgerPath: string): Promise<LedgerLine[]> {
  let content: string;
  try {
    content = await readFile(ledgerPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`Ledger not found: ${ledgerPath}`);
    }
    throw err;
  }
  return parseLedgerContent(content);
}

/** Pure parser: classifies JSONL content into ledger lines. Exported for tests. */
export function parseLedgerContent(content: string): LedgerLine[] {
  const lines: LedgerLine[] = [];
  const rawLines = content.split("\n");
  // A trailing newline produces a final empty element; that is not a line.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  rawLines.forEach((raw, i) => {
    const lineNo = i + 1;
    if (raw.trim().length === 0) {
      lines.push({
        line: lineNo,
        status: "corrupt",
        parseError: "Empty line in ledger.",
        raw: "",
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      lines.push({
        line: lineNo,
        status: "corrupt",
        parseError: err instanceof Error ? err.message : String(err),
        raw: raw.length > RAW_PREVIEW_LIMIT ? `${raw.slice(0, RAW_PREVIEW_LIMIT)}…` : raw,
      });
      return;
    }

    const result = validateReceipt(parsed);
    if (result.ok) {
      lines.push({ line: lineNo, status: "valid", receipt: parsed as Receipt, issues: result.issues });
    } else {
      lines.push({ line: lineNo, status: "out_of_schema", issues: result.issues });
    }
  });

  return lines;
}

/**
 * Verifies a ledger file and returns a full report.
 *
 * A missing ledger is not an error: the report has missing=true, ok=true and
 * zero counts, so `mr verify` can run on a fresh machine.
 */
export async function verifyLedger(ledgerPath: string): Promise<VerifyReport> {
  let exists = true;
  try {
    await stat(ledgerPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    exists = false;
  }

  if (!exists) {
    return {
      path: ledgerPath,
      ok: true,
      totalLines: 0,
      validCount: 0,
      corruptCount: 0,
      outOfSchemaCount: 0,
      warningCount: 0,
      problems: [],
      missing: true,
    };
  }

  const lines = await readLedger(ledgerPath);
  let validCount = 0;
  let corruptCount = 0;
  let outOfSchemaCount = 0;
  let warningCount = 0;
  const problems: LedgerLine[] = [];

  for (const line of lines) {
    const warnings = line.issues?.filter((i) => i.severity === "warning").length ?? 0;
    warningCount += warnings;
    switch (line.status) {
      case "valid":
        validCount += 1;
        break;
      case "corrupt":
        corruptCount += 1;
        problems.push(line);
        break;
      case "out_of_schema":
        outOfSchemaCount += 1;
        problems.push(line);
        break;
    }
  }

  return {
    path: ledgerPath,
    ok: corruptCount === 0 && outOfSchemaCount === 0,
    totalLines: lines.length,
    validCount,
    corruptCount,
    outOfSchemaCount,
    warningCount,
    problems,
    missing: false,
  };
}

/**
 * Formats a verify report as plain text for the CLI.
 * Exported so the CLI stays a thin wrapper and the formatting is testable.
 */
export function formatVerifyReport(report: VerifyReport): string {
  const out: string[] = [];
  if (report.missing) {
    out.push(`mr verify: no ledger at ${report.path} (nothing to verify yet)`);
    return out.join("\n");
  }

  out.push(`mr verify: ${report.path}`);
  out.push(
    `  lines: ${report.totalLines}  valid: ${report.validCount}  corrupt: ${report.corruptCount}  out-of-schema: ${report.outOfSchemaCount}  warnings: ${report.warningCount}`,
  );

  for (const problem of report.problems) {
    if (problem.status === "corrupt") {
      out.push(`  line ${problem.line}: CORRUPT — ${problem.parseError ?? "unparseable"}`);
      if (problem.raw !== undefined && problem.raw.length > 0) {
        out.push(`    raw: ${problem.raw}`);
      }
    } else if (problem.status === "out_of_schema") {
      out.push(`  line ${problem.line}: OUT-OF-SCHEMA`);
      for (const issue of problem.issues ?? []) {
        const marker = issue.severity === "error" ? "error" : "warn ";
        out.push(`    ${marker} ${issue.path} [${issue.code}]: ${issue.message}`);
      }
    }
  }

  out.push(report.ok ? "  OK: ledger is intact." : "  FAIL: ledger has corrupt or out-of-schema lines.");
  return out.join("\n");
}