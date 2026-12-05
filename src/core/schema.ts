/**
 * Receipt schema for ModelReceipt.
 *
 * One receipt is stamped per AI run and binds: who ran what (agent,
 * provider, requested vs actual model), what it cost (cache-split tokens,
 * cost_usd, price_table_version), how fast it was (latency, ttft), whether
 * anything was retried/fell back, and what the run actually produced
 * (outcome). Privacy fields (prompt_hash, policy) are part of the schema so
 * every receipt states its own storage policy.
 *
 * The validator below is hand-rolled: no JSON Schema library, no runtime
 * dependencies. It returns structured issues (path + code + message) so the
 * CLI (`mr verify`) and adapters can report exactly what is wrong with a
 * ledger line.
 */

/** Current receipt schema version stamped onto every receipt. */
export const RECEIPT_SCHEMA_VERSION = 1;

/** Token split: fresh input, cache reads, cache writes, reasoning, output. */
export interface TokenSplit {
  fresh_input: number;
  cache_read_input: number;
  cache_write_input: number;
  reasoning: number;
  output: number;
}

export type OutcomeStatus = "success" | "failure" | "aborted" | "unknown";

export interface TestSummary {
  command: string;
  passed: number;
  failed: number;
  total: number;
}

export interface GitDiffStats {
  files: number;
  insertions: number;
  deletions: number;
}

/** What the bound run produced. Linked to the receipt by run_id. */
export interface Outcome {
  status: OutcomeStatus;
  /** Process exit code, or null when the run was not a subprocess. */
  exit_code: number | null;
  /** Wall time of the bound command in milliseconds. */
  wall_time_ms: number;
  /** Optional test command result, or null when no tests were run. */
  tests: TestSummary | null;
  /** `git diff --shortstat` stats, or null when not captured. */
  git_diff: GitDiffStats | null;
}

/** Storage / budget policy in effect for this receipt. */
export interface Policy {
  /** Whether prompt text may be stored (hash is always stored). */
  store_prompts: boolean;
  /** Hard cap in USD that was in force, or null when uncapped. */
  budget_cap_usd: number | null;
}

/** One verifiable receipt for a single AI run. */
export interface Receipt {
  schema_version: number;
  /** Unique receipt id (uuid v4 recommended). */
  id: string;
  /** ISO 8601 timestamp (UTC) of when the run finished. */
  ts: string;
  /** Correlation id linking receipt, outcome and bench rows. */
  run_id: string;
  /** Producing agent, e.g. "claude-code", "codex-cli", "mr-run", "mr-proxy". */
  agent: string;
  /** Provider key, e.g. "anthropic", "openai". */
  provider: string;
  /** Model the caller asked for. */
  requested_model: string;
  /** Model the provider actually served (may differ: silent switch). */
  actual_model: string;
  tokens: TokenSplit;
  /** Locally computed cost in USD, stamped with price_table_version. */
  cost_usd: number;
  /** Version of the local pricing table used for cost_usd. */
  price_table_version: string;
  /** Total latency in milliseconds. */
  latency_ms: number;
  /** Time to first token in milliseconds, or null when not measured. */
  ttft_ms: number | null;
  /** Number of retry attempts before success/failure. */
  retries: number;
  /** Models fallen back to, in order. Empty when no fallback happened. */
  fallbacks: string[];
  outcome: Outcome;
  policy: Policy;
  /** sha256 hex of the prompt, or null when prompts are disabled. */
  prompt_hash: string | null;
  /** Full or abbreviated git commit sha, or null outside a repo. */
  git_sha: string | null;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

export type IssueSeverity = "error" | "warning";

export interface ValidationIssue {
  /** Dotted path to the offending field, e.g. "tokens.cache_read_input". */
  path: string;
  /** Stable machine-readable code, e.g. "missing_field". */
  code: string;
  /** Human-readable explanation. */
  message: string;
  severity: IssueSeverity;
}

export interface ValidationResult {
  /** True when there are zero error-severity issues. */
  ok: boolean;
  issues: ValidationIssue[];
}

/** Error thrown by parseReceipt when validation fails. */
export class SchemaValidationError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const summary = issues
      .filter((i) => i.severity === "error")
      .map((i) => `${i.path}: ${i.message}`)
      .join("; ");
    super(`Invalid receipt: ${summary}`);
    this.name = "SchemaValidationError";
    this.issues = issues;
  }
}

const KNOWN_TOP_LEVEL_FIELDS = new Set<string>([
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
]);

const KNOWN_TOKEN_FIELDS = new Set<string>([
  "fresh_input",
  "cache_read_input",
  "cache_write_input",
  "reasoning",
  "output",
]);

const KNOWN_OUTCOME_FIELDS = new Set<string>([
  "status",
  "exit_code",
  "wall_time_ms",
  "tests",
  "git_diff",
]);

const KNOWN_POLICY_FIELDS = new Set<string>(["store_prompts", "budget_cap_usd"]);

const OUTCOME_STATUSES: ReadonlySet<string> = new Set<OutcomeStatus>([
  "success",
  "failure",
  "aborted",
  "unknown",
]);

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

/**
 * Validates an unknown value as a Receipt.
 *
 * - Missing required fields and wrong types are errors.
 * - Unknown fields are warnings (forward compatibility: newer receipts may
 *   add fields that older validators should still accept).
 * - ok is true only when there are no error-severity issues.
 */
export function validateReceipt(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  const error = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message, severity: "error" });
  };
  const warn = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message, severity: "warning" });
  };

  if (!isPlainObject(input)) {
    error("$", "not_object", "Receipt must be a JSON object.");
    return { ok: false, issues };
  }

  // Warn about unknown top-level fields.
  for (const key of Object.keys(input)) {
    if (!KNOWN_TOP_LEVEL_FIELDS.has(key)) {
      warn(key, "unknown_field", `Unknown field "${key}" is not part of the schema.`);
    }
  }

  // --- schema_version ---
  requireNumber(input, "schema_version", error);
  if (
    typeof input["schema_version"] === "number" &&
    input["schema_version"] !== RECEIPT_SCHEMA_VERSION
  ) {
    error(
      "schema_version",
      "unsupported_version",
      `Expected schema_version ${RECEIPT_SCHEMA_VERSION}, got ${String(input["schema_version"])}.`,
    );
  }

  // --- required strings ---
  requireNonEmptyString(input, "id", error);
  requireNonEmptyString(input, "run_id", error);
  requireNonEmptyString(input, "agent", error);
  requireNonEmptyString(input, "provider", error);
  requireNonEmptyString(input, "requested_model", error);
  requireNonEmptyString(input, "actual_model", error);
  requireNonEmptyString(input, "price_table_version", error);

  // --- ts: ISO 8601 ---
  const ts = input["ts"];
  if (ts === undefined) {
    error("ts", "missing_field", 'Required field "ts" is missing.');
  } else if (typeof ts !== "string" || !ISO_8601_RE.test(ts) || Number.isNaN(Date.parse(ts))) {
    error("ts", "invalid_value", '"ts" must be an ISO 8601 timestamp string.');
  }

  // --- tokens ---
  validateTokenSplit(input["tokens"], error, warn);

  // --- cost_usd ---
  requireFiniteNumberAtLeast(input, "cost_usd", 0, error);

  // --- latency / ttft ---
  requireFiniteNumberAtLeast(input, "latency_ms", 0, error);
  validateNullableNumber(input, "ttft_ms", 0, error);

  // --- retries ---
  requireNonNegativeInteger(input, "retries", error);

  // --- fallbacks ---
  const fallbacks = input["fallbacks"];
  if (fallbacks === undefined) {
    error("fallbacks", "missing_field", 'Required field "fallbacks" is missing (use [] for none).');
  } else if (!Array.isArray(fallbacks)) {
    error("fallbacks", "wrong_type", '"fallbacks" must be an array of model strings.');
  } else {
    fallbacks.forEach((f, i) => {
      if (typeof f !== "string" || f.length === 0) {
        error(`fallbacks[${i}]`, "invalid_value", "Fallback entries must be non-empty strings.");
      }
    });
  }

  // --- outcome ---
  validateOutcome(input["outcome"], error, warn);

  // --- policy ---
  validatePolicy(input["policy"], error, warn);

  // --- prompt_hash: sha256 hex or null ---
  validateNullablePattern(input, "prompt_hash", SHA256_HEX_RE, "prompt_hash", error);

  // --- git_sha: 7-40 hex chars or null ---
  validateNullablePattern(input, "git_sha", GIT_SHA_RE, "git_sha", error);

  return { ok: issues.every((i) => i.severity !== "error"), issues };
}

/**
 * Validates and casts an unknown value as a Receipt.
 * Throws SchemaValidationError listing every error-severity issue.
 */
export function parseReceipt(input: unknown): Receipt {
  const result = validateReceipt(input);
  if (!result.ok) {
    throw new SchemaValidationError(result.issues);
  }
  return input as Receipt;
}

/* ------------------------------------------------------------------ */
/* Primitive helpers (hand-rolled, no dependencies)                    */
/* ------------------------------------------------------------------ */

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing.`);
  } else if (typeof value !== "string" || value.length === 0) {
    error(field, "invalid_value", `"${field}" must be a non-empty string.`);
  }
}

function requireNumber(
  obj: Record<string, unknown>,
  field: string,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing.`);
  } else if (typeof value !== "number" || !Number.isFinite(value)) {
    error(field, "wrong_type", `"${field}" must be a finite number.`);
  }
}

function requireFiniteNumberAtLeast(
  obj: Record<string, unknown>,
  field: string,
  min: number,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing.`);
  } else if (typeof value !== "number" || !Number.isFinite(value)) {
    error(field, "wrong_type", `"${field}" must be a finite number.`);
  } else if (value < min) {
    error(field, "out_of_range", `"${field}" must be >= ${min}, got ${value}.`);
  }
}

function requireNonNegativeInteger(
  obj: Record<string, unknown>,
  field: string,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing.`);
  } else if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    error(field, "invalid_value", `"${field}" must be a non-negative integer.`);
  }
}

function validateNullableNumber(
  obj: Record<string, unknown>,
  field: string,
  min: number,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing (use null when unmeasured).`);
  } else if (value === null) {
    return; // allowed
  } else if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    error(field, "invalid_value", `"${field}" must be a finite number >= ${min} or null.`);
  }
}

function validateNullablePattern(
  obj: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  label: string,
  error: (path: string, code: string, message: string) => void,
): void {
  const value = obj[field];
  if (value === undefined) {
    error(field, "missing_field", `Required field "${field}" is missing (use null when absent).`);
  } else if (value === null) {
    return; // allowed
  } else if (typeof value !== "string" || !pattern.test(value)) {
    error(field, "invalid_value", `"${field}" must be ${label} or null.`);
  }
}

function validateTokenSplit(
  value: unknown,
  error: (path: string, code: string, message: string) => void,
  warn: (path: string, code: string, message: string) => void,
): void {
  if (value === undefined) {
    error("tokens", "missing_field", 'Required field "tokens" is missing.');
    return;
  }
  if (!isPlainObject(value)) {
    error("tokens", "wrong_type", '"tokens" must be an object.');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_TOKEN_FIELDS.has(key)) {
      warn(`tokens.${key}`, "unknown_field", `Unknown token field "${key}".`);
    }
  }
  for (const key of KNOWN_TOKEN_FIELDS) {
    const v = value[key];
    if (v === undefined) {
      error(`tokens.${key}`, "missing_field", `Required token field "tokens.${key}" is missing.`);
    } else if (
      typeof v !== "number" ||
      !Number.isInteger(v) ||
      v < 0
    ) {
      error(`tokens.${key}`, "invalid_value", `"tokens.${key}" must be a non-negative integer.`);
    }
  }
}

function validateOutcome(
  value: unknown,
  error: (path: string, code: string, message: string) => void,
  warn: (path: string, code: string, message: string) => void,
): void {
  if (value === undefined) {
    error("outcome", "missing_field", 'Required field "outcome" is missing.');
    return;
  }
  if (!isPlainObject(value)) {
    error("outcome", "wrong_type", '"outcome" must be an object.');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_OUTCOME_FIELDS.has(key)) {
      warn(`outcome.${key}`, "unknown_field", `Unknown outcome field "${key}".`);
    }
  }

  const status = value["status"];
  if (status === undefined) {
    error("outcome.status", "missing_field", 'Required field "outcome.status" is missing.');
  } else if (typeof status !== "string" || !OUTCOME_STATUSES.has(status)) {
    error(
      "outcome.status",
      "invalid_value",
      '"outcome.status" must be one of: success, failure, aborted, unknown.',
    );
  }

  // exit_code: integer or null
  const exitCode = value["exit_code"];
  if (exitCode === undefined) {
    error("outcome.exit_code", "missing_field", 'Required field "outcome.exit_code" is missing (use null for non-subprocess runs).');
  } else if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
    error("outcome.exit_code", "invalid_value", '"outcome.exit_code" must be an integer or null.');
  }

  requireFiniteNumberAtLeast(value, "wall_time_ms", 0, (path, code, message) =>
    error(`outcome.${path}`, code, message),
  );

  // tests: object or null
  const tests = value["tests"];
  if (tests === undefined) {
    error("outcome.tests", "missing_field", 'Required field "outcome.tests" is missing (use null when no tests ran).');
  } else if (tests === null) {
    // allowed
  } else if (!isPlainObject(tests)) {
    error("outcome.tests", "wrong_type", '"outcome.tests" must be an object or null.');
  } else {
    requireNonEmptyString(tests, "command", (path, code, message) =>
      error(`outcome.tests.${path}`, code, message),
    );
    for (const key of ["passed", "failed", "total"]) {
      const v = tests[key];
      if (v === undefined) {
        error(`outcome.tests.${key}`, "missing_field", `Required field "outcome.tests.${key}" is missing.`);
      } else if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
        error(`outcome.tests.${key}`, "invalid_value", `"outcome.tests.${key}" must be a non-negative integer.`);
      }
    }
  }

  // git_diff: object or null
  const gitDiff = value["git_diff"];
  if (gitDiff === undefined) {
    error("outcome.git_diff", "missing_field", 'Required field "outcome.git_diff" is missing (use null when not captured).');
  } else if (gitDiff === null) {
    // allowed
  } else if (!isPlainObject(gitDiff)) {
    error("outcome.git_diff", "wrong_type", '"outcome.git_diff" must be an object or null.');
  } else {
    for (const key of ["files", "insertions", "deletions"]) {
      const v = gitDiff[key];
      if (v === undefined) {
        error(`outcome.git_diff.${key}`, "missing_field", `Required field "outcome.git_diff.${key}" is missing.`);
      } else if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
        error(`outcome.git_diff.${key}`, "invalid_value", `"outcome.git_diff.${key}" must be a non-negative integer.`);
      }
    }
  }
}

function validatePolicy(
  value: unknown,
  error: (path: string, code: string, message: string) => void,
  warn: (path: string, code: string, message: string) => void,
): void {
  if (value === undefined) {
    error("policy", "missing_field", 'Required field "policy" is missing.');
    return;
  }
  if (!isPlainObject(value)) {
    error("policy", "wrong_type", '"policy" must be an object.');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_POLICY_FIELDS.has(key)) {
      warn(`policy.${key}`, "unknown_field", `Unknown policy field "${key}".`);
    }
  }

  const storePrompts = value["store_prompts"];
  if (storePrompts === undefined) {
    error("policy.store_prompts", "missing_field", 'Required field "policy.store_prompts" is missing.');
  } else if (typeof storePrompts !== "boolean") {
    error("policy.store_prompts", "wrong_type", '"policy.store_prompts" must be a boolean.');
  }

  const cap = value["budget_cap_usd"];
  if (cap === undefined) {
    error("policy.budget_cap_usd", "missing_field", 'Required field "policy.budget_cap_usd" is missing (use null when uncapped).');
  } else if (cap !== null && (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0)) {
    error("policy.budget_cap_usd", "invalid_value", '"policy.budget_cap_usd" must be a finite number >= 0 or null.');
  }
}