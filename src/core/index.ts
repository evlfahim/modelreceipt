/**
 * modelreceipt-core placeholder entry point.
 *
 * The real core (ledger, pricing, cost engine, adapters, outcome capture,
 * bench) lands in later steps. This module exists so the build has a
 * compilable surface and the placeholder test has something to assert on.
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