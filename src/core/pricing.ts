/**
 * Versioned local pricing table for ModelReceipt.
 *
 * The table maps provider -> model -> $/Mtok with cache read/write
 * multipliers and effective dates. Cost is always computed locally from
 * this table and stamped onto receipts with the table version, so any
 * number can be recomputed later.
 *
 * Everything here is hand-rolled (no JSON Schema, no runtime deps) and
 * path-free: the caller injects the table content or path. The CLI owns
 * the default path; the core never assumes one.
 */

import { readFile } from "node:fs/promises";

import type { IssueSeverity, ValidationIssue, ValidationResult } from "./schema.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Pricing for a single model, in effect between effective_from/until. */
export interface ModelPricing {
  /** USD per million fresh input tokens. */
  input_per_mtok: number;
  /** USD per million output tokens. */
  output_per_mtok: number;
  /** Multiplier applied to input_per_mtok for cache-read tokens. */
  cache_read_multiplier: number;
  /** Multiplier applied to input_per_mtok for cache-write tokens. */
  cache_write_multiplier: number;
  /**
   * USD per million reasoning tokens. When null/absent, reasoning tokens
   * are billed at output_per_mtok (the usual convention).
   */
  reasoning_per_mtok: number | null;
  /** First day this price is in effect (YYYY-MM-DD, inclusive). */
  effective_from: string;
  /** Last day this price is in effect (YYYY-MM-DD, inclusive), or null. */
  effective_until: string | null;
  /** Free-form note, e.g. "published 2025-09-29". */
  notes: string | null;
}

/** All models known for one provider. */
export interface ProviderPricing {
  display_name: string | null;
  models: Record<string, ModelPricing>;
}

/** A whole pricing table, versioned so receipts can reference it. */
export interface PricingTable {
  /** Table version, e.g. "2026.12.01" (YYYY.MM.DD). */
  version: string;
  /** Date the table was last updated (YYYY-MM-DD), or null. */
  updated_at: string | null;
  providers: Record<string, ProviderPricing>;
}

/** A resolved model lookup: which provider serves it and at what price. */
export interface ModelLookup {
  provider: string;
  model: string;
  pricing: ModelPricing;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Thrown by parsePricingTable when the table fails validation. */
export class PricingTableError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const summary = issues
      .filter((i) => i.severity === "error")
      .map((i) => `${i.path}: ${i.message}`)
      .join("; ");
    super(`Invalid pricing table: ${summary}`);
    this.name = "PricingTableError";
    this.issues = issues;
  }
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}$/;

const KNOWN_TABLE_FIELDS = new Set(["version", "updated_at", "providers"]);
const KNOWN_PROVIDER_FIELDS = new Set(["display_name", "models"]);
const KNOWN_MODEL_FIELDS = new Set([
  "input_per_mtok",
  "output_per_mtok",
  "cache_read_multiplier",
  "cache_write_multiplier",
  "reasoning_per_mtok",
  "effective_from",
  "effective_until",
  "notes",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Validates a YYYY-MM-DD string is a real calendar date. */
function isValidCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map((n) => Number(n));
  if (m === undefined || d === undefined || y === undefined) return false;
  if (m < 1 || m > 12) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d >= 1 && d <= daysInMonth;
}

function issue(
  path: string,
  code: string,
  message: string,
  severity: IssueSeverity = "error",
): ValidationIssue {
  return { path, code, message, severity };
}

function validateModelPricing(path: string, value: unknown, issues: ValidationIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push(issue(path, "wrong_type", "model pricing must be an object"));
    return;
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_MODEL_FIELDS.has(key)) {
      issues.push(issue(`${path}.${key}`, "unknown_field", `unknown field "${key}"`, "warning"));
    }
  }

  for (const field of ["input_per_mtok", "output_per_mtok"] as const) {
    const v = value[field];
    if (v === undefined) {
      issues.push(issue(`${path}.${field}`, "missing_field", `required field "${field}" is missing`));
    } else if (!isPositiveNumber(v)) {
      issues.push(issue(`${path}.${field}`, "wrong_type", `"${field}" must be a positive number`));
    }
  }

  for (const field of ["cache_read_multiplier", "cache_write_multiplier"] as const) {
    const v = value[field];
    if (v === undefined) {
      issues.push(issue(`${path}.${field}`, "missing_field", `required field "${field}" is missing`));
    } else if (!isNonNegativeNumber(v)) {
      issues.push(issue(`${path}.${field}`, "wrong_type", `"${field}" must be a non-negative number`));
    }
  }

  const reasoning = value["reasoning_per_mtok"];
  if (reasoning !== undefined && reasoning !== null && !isNonNegativeNumber(reasoning)) {
    issues.push(
      issue(`${path}.reasoning_per_mtok`, "wrong_type", "reasoning_per_mtok must be a non-negative number or null"),
    );
  }

  const from = value["effective_from"];
  if (typeof from !== "string" || !isValidCalendarDate(from)) {
    issues.push(issue(`${path}.effective_from`, "invalid_date", "effective_from must be a YYYY-MM-DD calendar date"));
  }

  const until = value["effective_until"];
  if (until !== undefined && until !== null) {
    if (typeof until !== "string" || !isValidCalendarDate(until)) {
      issues.push(
        issue(`${path}.effective_until`, "invalid_date", "effective_until must be a YYYY-MM-DD calendar date or null"),
      );
    } else if (typeof from === "string" && isValidCalendarDate(from) && until < from) {
      issues.push(
        issue(`${path}.effective_until`, "invalid_range", "effective_until must not be before effective_from"),
      );
    }
  }

  const notes = value["notes"];
  if (notes !== undefined && notes !== null && typeof notes !== "string") {
    issues.push(issue(`${path}.notes`, "wrong_type", "notes must be a string or null"));
  }
}

function validateProviderPricing(path: string, value: unknown, issues: ValidationIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push(issue(path, "wrong_type", "provider pricing must be an object"));
    return;
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_PROVIDER_FIELDS.has(key)) {
      issues.push(issue(`${path}.${key}`, "unknown_field", `unknown field "${key}"`, "warning"));
    }
  }

  const display = value["display_name"];
  if (display !== undefined && display !== null && typeof display !== "string") {
    issues.push(issue(`${path}.display_name`, "wrong_type", "display_name must be a string or null"));
  }

  const models = value["models"];
  if (models === undefined) {
    issues.push(issue(`${path}.models`, "missing_field", 'required field "models" is missing'));
  } else if (!isPlainObject(models)) {
    issues.push(issue(`${path}.models`, "wrong_type", "models must be an object keyed by model id"));
  } else {
    for (const [modelId, modelValue] of Object.entries(models)) {
      validateModelPricing(`${path}.models.${modelId}`, modelValue, issues);
    }
  }
}

/**
 * Validates an unknown value as a PricingTable. Returns structured issues;
 * ok is true when there are no error-severity issues.
 */
export function validatePricingTable(value: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(value)) {
    issues.push(issue("$", "wrong_type", "pricing table must be an object"));
    return { ok: false, issues };
  }

  for (const key of Object.keys(value)) {
    if (!KNOWN_TABLE_FIELDS.has(key)) {
      issues.push(issue(key, "unknown_field", `unknown field "${key}"`, "warning"));
    }
  }

  const version = value["version"];
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    issues.push(issue("version", "invalid_version", 'version must be a string like "2026.12.01" (YYYY.MM.DD)'));
  }

  const updatedAt = value["updated_at"];
  if (updatedAt !== undefined && updatedAt !== null) {
    if (typeof updatedAt !== "string" || !isValidCalendarDate(updatedAt)) {
      issues.push(issue("updated_at", "invalid_date", "updated_at must be a YYYY-MM-DD calendar date or null"));
    }
  }

  const providers = value["providers"];
  if (providers === undefined) {
    issues.push(issue("providers", "missing_field", 'required field "providers" is missing'));
  } else if (!isPlainObject(providers)) {
    issues.push(issue("providers", "wrong_type", "providers must be an object keyed by provider id"));
  } else {
    for (const [providerId, providerValue] of Object.entries(providers)) {
      validateProviderPricing(`providers.${providerId}`, providerValue, issues);
    }
  }

  return { ok: issues.every((i) => i.severity !== "error"), issues };
}

/** Parses JSON text into a PricingTable, throwing on validation failure. */
export function parsePricingTable(text: string): PricingTable {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new PricingTableError([
      issue("$", "unparseable", `table is not valid JSON: ${err instanceof Error ? err.message : String(err)}`),
    ]);
  }
  const result = validatePricingTable(value);
  if (!result.ok) {
    throw new PricingTableError(result.issues);
  }
  return value as unknown as PricingTable;
}

/** Reads and parses a pricing table from disk. */
export async function loadPricingTable(path: string): Promise<PricingTable> {
  const text = await readFile(path, "utf8");
  return parsePricingTable(text);
}

/* ------------------------------------------------------------------ */
/* Lookup                                                              */
/* ------------------------------------------------------------------ */

/**
 * Looks up one model under one provider. Returns null when the provider
 * or model is not in the table.
 */
export function lookupModel(table: PricingTable, provider: string, model: string): ModelLookup | null {
  const providerEntry = table.providers[provider];
  if (providerEntry === undefined) return null;
  const pricing = providerEntry.models[model];
  if (pricing === undefined) return null;
  return { provider, model, pricing };
}

/**
 * Searches every provider for a model id. Returns all matches (a model id
 * could in principle exist under more than one provider).
 */
export function findModelAcrossProviders(table: PricingTable, model: string): ModelLookup[] {
  const matches: ModelLookup[] = [];
  for (const [provider, entry] of Object.entries(table.providers)) {
    const pricing = entry.models[model];
    if (pricing !== undefined) {
      matches.push({ provider, model, pricing });
    }
  }
  return matches;
}

/** True when `on` (YYYY-MM-DD) falls inside the entry's effective window. */
export function isEffectiveOn(pricing: ModelPricing, on: string): boolean {
  if (on < pricing.effective_from) return false;
  if (pricing.effective_until !== null && on > pricing.effective_until) return false;
  return true;
}

/**
 * Looks up a model and reports whether it is in effect on `on`
 * (defaults to today, UTC). Returns null when unknown.
 */
export function lookupModelEffective(
  table: PricingTable,
  provider: string,
  model: string,
  on: string = new Date().toISOString().slice(0, 10),
): (ModelLookup & { effective: boolean }) | null {
  const found = lookupModel(table, provider, model);
  if (found === null) return null;
  return { ...found, effective: isEffectiveOn(found.pricing, on) };
}

/* ------------------------------------------------------------------ */
/* Table check (`mr price check`)                                      */
/* ------------------------------------------------------------------ */

export type PricingCheckCode =
  | "stale_entry"
  | "not_yet_effective"
  | "stale_table"
  | "missing_entry"
  | "malformed_table";

export interface PricingCheckIssue {
  path: string;
  code: PricingCheckCode;
  message: string;
}

export interface PricingCheckReport {
  ok: boolean;
  issues: PricingCheckIssue[];
  /** Number of model entries examined. */
  checked: number;
}

export interface CheckOptions {
  /** "Today" for staleness checks (YYYY-MM-DD). Defaults to now, UTC. */
  now?: string;
  /** Flag tables whose updated_at is older than this many days. Default 90. */
  staleDays?: number;
  /** Provider/model pairs actually used (e.g. from the ledger); missing ones are flagged. */
  usedModels?: ReadonlyArray<{ provider: string; model: string }>;
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.floor((b - a) / 86_400_000);
}

/**
 * Offline health check for a pricing table:
 *  - stale_entry: effective_until has passed
 *  - not_yet_effective: effective_from is in the future
 *  - stale_table: updated_at is older than staleDays (default 90)
 *  - missing_entry: a provider/model pair used elsewhere has no pricing
 */
export function checkPricingTable(table: PricingTable, options: CheckOptions = {}): PricingCheckReport {
  const now = options.now ?? new Date().toISOString().slice(0, 10);
  const staleDays = options.staleDays ?? 90;
  const issues: PricingCheckIssue[] = [];
  let checked = 0;

  for (const [providerId, entry] of Object.entries(table.providers)) {
    for (const [modelId, pricing] of Object.entries(entry.models)) {
      checked += 1;
      const path = `providers.${providerId}.models.${modelId}`;
      if (pricing.effective_until !== null && pricing.effective_until < now) {
        issues.push({
          path,
          code: "stale_entry",
          message: `pricing expired on ${pricing.effective_until} (today is ${now}); refresh this entry`,
        });
      } else if (pricing.effective_from > now) {
        issues.push({
          path,
          code: "not_yet_effective",
          message: `pricing starts ${pricing.effective_from} and is not in effect yet`,
        });
      }
    }
  }

  if (table.updated_at !== null) {
    const age = daysBetween(table.updated_at, now);
    if (age > staleDays) {
      issues.push({
        path: "updated_at",
        code: "stale_table",
        message: `table was last updated ${age} days ago (${table.updated_at}); threshold is ${staleDays} days`,
      });
    }
  }

  const seen = new Set<string>();
  for (const used of options.usedModels ?? []) {
    const key = `${used.provider}\u0000${used.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (lookupModel(table, used.provider, used.model) === null) {
      issues.push({
        path: `providers.${used.provider}.models.${used.model}`,
        code: "missing_entry",
        message: `model "${used.model}" under provider "${used.provider}" is used but has no pricing entry`,
      });
    }
  }

  return { ok: issues.length === 0, issues, checked };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

function money(n: number): string {
  return `$${n}`;
}

/** Renders a single lookup for the CLI. */
export function formatPriceLookup(lookup: ModelLookup & { effective: boolean }, tableVersion: string): string {
  const p = lookup.pricing;
  const window =
    p.effective_until === null ? `${p.effective_from} →` : `${p.effective_from} → ${p.effective_until}`;
  const lines = [
    `${lookup.provider}/${lookup.model}  (table ${tableVersion})`,
    `  input:            ${money(p.input_per_mtok)} / Mtok`,
    `  output:           ${money(p.output_per_mtok)} / Mtok`,
    `  cache read:       ${p.cache_read_multiplier}x input (${money(round6(p.input_per_mtok * p.cache_read_multiplier))} / Mtok)`,
    `  cache write:      ${p.cache_write_multiplier}x input (${money(round6(p.input_per_mtok * p.cache_write_multiplier))} / Mtok)`,
    `  reasoning:        ${p.reasoning_per_mtok === null ? `billed at output (${money(p.output_per_mtok)} / Mtok)` : `${money(p.reasoning_per_mtok)} / Mtok`}`,
    `  effective:        ${window}`,
    `  in effect today:  ${lookup.effective ? "yes" : "NO"}`,
  ];
  if (p.notes !== null) {
    lines.push(`  notes:            ${p.notes}`);
  }
  return lines.join("\n");
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Renders a check report for the CLI. */
export function formatCheckReport(report: PricingCheckReport): string {
  if (report.ok) {
    return `OK: pricing table is healthy (${report.checked} model entries checked)`;
  }
  const lines = [`FAIL: ${report.issues.length} pricing issue(s) across ${report.checked} model entries:`];
  for (const issue of report.issues) {
    lines.push(`  [${issue.code}] ${issue.path}: ${issue.message}`);
  }
  return lines.join("\n");
}