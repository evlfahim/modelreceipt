/**
 * modelreceipt-core entry point.
 *
 * The ledger, pricing, cost engine, adapters, outcome capture and bench
 * land in later steps. This module currently exposes the receipt schema and
 * its hand-rolled validator.
 */

export const PACKAGE_NAME = "modelreceipt-core";

/** Current receipt schema version stamped onto every receipt. */
export const SCHEMA_VERSION = 1;

/**
 * Returns a one-line identity string for the core package.
 * Used by the placeholder test and later by `mr doctor`.
 */
export function coreIdentity(): string {
  return `${PACKAGE_NAME}@schema-v${SCHEMA_VERSION}`;
}

export {
  RECEIPT_SCHEMA_VERSION,
  SchemaValidationError,
  parseReceipt,
  validateReceipt,
} from "./schema.js";

export type {
  GitDiffStats,
  IssueSeverity,
  Outcome,
  OutcomeStatus,
  Policy,
  Receipt,
  TestSummary,
  TokenSplit,
  ValidationIssue,
  ValidationResult,
} from "./schema.js";