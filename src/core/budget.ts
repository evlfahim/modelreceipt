/**
 * Budget guard for ModelReceipt.
 *
 * Three enforcement points, all driven by one config file:
 *
 *   1. Pre-flight estimate — `estimateRunCost` prices a planned token split
 *      for a model against the local pricing table, so an agent can ask
 *      "what will this run cost?" before it starts.
 *   2. Caps — per-run / per-session / per-project hard caps in USD, loaded
 *      from a config file (`.modelreceipt/budget.json` by convention; the
 *      core never assumes a path).
 *   3. Hard stop — when a cap would be exceeded, `checkBudget` returns a
 *      `BudgetDecision` with `allowed: false` plus a fully-formed evidence
 *      receipt draft explaining the halt (which cap, what was already spent,
 *      what the projected total would be). The caller appends that receipt
 *      to the ledger, so the halt is auditable like everything else.
 *
 * Design rules (same as the rest of the core):
 *  - Pure: config in, decisions out. No fs, no clock (timestamps and ids are
 *    injectable), no paths. The CLI owns file locations.
 *  - Hand-rolled validator with structured issues, same style as the
 *    pricing table and receipt schema.
 *  - Session/project spend is computed from ledger receipts: session =
 *    receipts sharing a run_id prefix (the run_id links receipt, outcome and
 *    every call of one session); project = all receipts in the ledger.
 */

import { randomUUID } from "node:crypto";

import { RECEIPT_SCHEMA_VERSION } from "./schema.js";
import type { Outcome, Policy, Receipt, TokenSplit } from "./schema.js";
import { CostEngineError, computeCostForModel, formatUsd } from "./cost.js";
import type { PricingTable } from "./pricing.js";

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

/** A budget config: per-run / per-session / per-project hard caps in USD. */
export interface BudgetConfig {
  /** Config version stamp, e.g. "1". */
  version: number;
  /** Hard cap in USD for one run. null/absent = uncapped. */
  per_run_usd: number | null;
  /** Hard cap in USD for one session (receipts sharing a run_id prefix). */
  per_session_usd: number | null;
  /** Hard cap in USD for the whole project (everything in the ledger). */
  per_project_usd: number | null;
  /** Free-form note. */
  notes: string | null;
}

/** A budget config with the version field left unset (defaults to 1). */
export type BudgetConfigDraft = Omit<BudgetConfig, "version">;

/** Default config used when no config file exists: everything uncapped. */
export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  version: 1,
  per_run_usd: null,
  per_session_usd: null,
  per_project_usd: null,
  notes: null,
};

/** Error thrown when a budget config fails validation. */
export class BudgetConfigError extends Error {
  readonly issues: Array<{ path: string; code: string; message: string }>;

  constructor(issues: Array<{ path: string; code: string; message: string }>) {
    const summary = issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    super(`Invalid budget config: ${summary}`);
    this.name = "BudgetConfigError";
    this.issues = issues;
  }
}

const KNOWN_CONFIG_FIELDS = new Set(["version", "per_run_usd", "per_session_usd", "per_project_usd", "notes"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates an unknown value as a BudgetConfig. Structured issues, no throw. */
export function validateBudgetConfig(value: unknown): { ok: boolean; issues: Array<{ path: string; code: string; message: string }> } {
  const issues: Array<{ path: string; code: string; message: string }> = [];
  const error = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message });
  };

  if (!isPlainObject(value)) {
    error("$", "wrong_type", "budget config must be a JSON object");
    return { ok: false, issues };
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_CONFIG_FIELDS.has(key)) {
      error(key, "unknown_field", `unknown field "${key}"`);
    }
  }

  const version = value["version"];
  if (version !== undefined && (typeof version !== "number" || !Number.isInteger(version) || version < 1)) {
    error("version", "invalid_value", "version must be a positive integer");
  }

  for (const field of ["per_run_usd", "per_session_usd", "per_project_usd"] as const) {
    const v = value[field];
    if (v !== undefined && v !== null) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        error(field, "invalid_value", `"${field}" must be a finite number >= 0 or null`);
      }
    }
  }

  const notes = value["notes"];
  if (notes !== undefined && notes !== null && typeof notes !== "string") {
    error("notes", "wrong_type", "notes must be a string or null");
  }

  return { ok: issues.every((i) => i.code !== "unknown_field" && i.code !== "invalid_value" && i.code !== "wrong_type" && i.code !== "unparseable"), issues };
}

/** Parses JSON text into a BudgetConfig, throwing BudgetConfigError. */
export function parseBudgetConfig(text: string): BudgetConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new BudgetConfigError([
      { path: "$", code: "unparseable", message: `config is not valid JSON: ${err instanceof Error ? err.message : String(err)}` },
    ]);
  }
  const result = validateBudgetConfig(value);
  if (!result.ok) {
    throw new BudgetConfigError(result.issues);
  }
  const obj = value as Record<string, unknown>;
  return {
    version: typeof obj["version"] === "number" ? obj["version"] : 1,
    per_run_usd: typeof obj["per_run_usd"] === "number" ? (obj["per_run_usd"] as number) : null,
    per_session_usd: typeof obj["per_session_usd"] === "number" ? (obj["per_session_usd"] as number) : null,
    per_project_usd: typeof obj["per_project_usd"] === "number" ? (obj["per_project_usd"] as number) : null,
    notes: typeof obj["notes"] === "string" ? obj["notes"] : null,
  };
}

/** Serialises a config back to JSON text (version included). */
export function stringifyBudgetConfig(config: BudgetConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/* ------------------------------------------------------------------ */
/* Pre-flight estimate                                                 */
/* ------------------------------------------------------------------ */

/** A planned token split for a pre-flight estimate. */
export interface EstimateTokens {
  fresh_input?: number;
  cache_read_input?: number;
  cache_write_input?: number;
  reasoning?: number;
  output?: number;
}

/** The result of a pre-flight cost estimate. */
export interface RunEstimate {
  provider: string;
  model: string;
  tokens: TokenSplit;
  /** Estimated total cost in USD (rounded like the cost engine). */
  estimated_usd: number;
  price_table_version: string;
  /** True when the pricing entry is in effect today. */
  effective: boolean;
}

const ZERO_TOKENS: TokenSplit = {
  fresh_input: 0,
  cache_read_input: 0,
  cache_write_input: 0,
  reasoning: 0,
  output: 0,
};

/** Fills absent token fields with 0. */
function fullTokens(tokens: EstimateTokens): TokenSplit {
  return {
    fresh_input: tokens.fresh_input ?? 0,
    cache_read_input: tokens.cache_read_input ?? 0,
    cache_write_input: tokens.cache_write_input ?? 0,
    reasoning: tokens.reasoning ?? 0,
    output: tokens.output ?? 0,
  };
}

/** Maps a model id to a provider key (same convention as emit/run). */
export function providerForModel(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3") || model.startsWith("o4")) {
    return "openai";
  }
  return "unknown";
}

/**
 * Pre-flight cost estimate: prices a planned token split for one model
 * against the local pricing table. Throws CostEngineError("unknown_model")
 * when the model has no pricing entry.
 */
export function estimateRunCost(
  table: PricingTable,
  model: string,
  tokens: EstimateTokens,
  options: { provider?: string; on?: string } = {},
): RunEstimate {
  const provider = options.provider ?? providerForModel(model);
  const full = fullTokens(tokens);
  const stamped = computeCostForModel(table, provider, model, full, {
    ...(options.on !== undefined ? { on: options.on } : {}),
  });
  return {
    provider,
    model,
    tokens: full,
    estimated_usd: stamped.total_usd,
    price_table_version: stamped.price_table_version,
    effective: stamped.effective,
  };
}

/* ------------------------------------------------------------------ */
/* Spend accounting                                                    */
/* ------------------------------------------------------------------ */

/** Which cap a decision is about. */
export type CapKind = "per_run" | "per_session" | "per_project";

/** Spend totals for the three scopes. */
export interface SpendTotals {
  /** Cost of the receipts in the current run (same run_id). */
  run: number;
  /** Cost of the current session (same run_id prefix). */
  session: number;
  /** Cost of everything in the ledger (the project). */
  project: number;
  /** Number of receipts examined for the project total. */
  receipts: number;
}

/**
 * Sums cost_usd over receipts.
 *
 * - `run`: receipts whose run_id equals `runId` exactly.
 * - `session`: receipts whose run_id starts with `sessionPrefix` (the run_id
 *   links every receipt of one session; adapters and the proxy share it).
 * - `project`: every receipt.
 *
 * Corrupt receipts (cost_usd not a finite number >= 0) are skipped.
 */
export function sumSpend(receipts: Receipt[], runId: string | null, sessionPrefix: string | null): SpendTotals {
  let run = 0;
  let session = 0;
  let project = 0;
  for (const receipt of receipts) {
    const cost = typeof receipt.cost_usd === "number" && Number.isFinite(receipt.cost_usd) && receipt.cost_usd >= 0 ? receipt.cost_usd : 0;
    project += cost;
    if (sessionPrefix !== null && typeof receipt.run_id === "string" && receipt.run_id.startsWith(sessionPrefix)) {
      session += cost;
    }
    if (runId !== null && typeof receipt.run_id === "string" && receipt.run_id === runId) {
      run += cost;
    }
  }
  return { run, session, project, receipts: receipts.length };
}

/* ------------------------------------------------------------------ */
/* Decisions                                                           */
/* ------------------------------------------------------------------ */

/** Why a decision blocked the run. */
export interface CapBreach {
  kind: CapKind;
  /** The cap in USD. */
  cap_usd: number;
  /** What was already spent against this cap. */
  spent_usd: number;
  /** What the projected total would be (spent + projected cost). */
  projected_usd: number;
  /** Plain-language explanation. */
  message: string;
}

/** The outcome of a budget check. */
export interface BudgetDecision {
  /** True when the run may proceed (no cap would be exceeded). */
  allowed: boolean;
  /** The config the decision was made against. */
  config: BudgetConfig;
  /** Spend totals at decision time. */
  spend: SpendTotals;
  /** The cost the caller projected for the incoming run. */
  projected_cost_usd: number;
  /** Every cap that would be exceeded, in per_run -> per_session -> per_project order. */
  breaches: CapBreach[];
  /**
   * Fully-formed evidence receipt draft explaining the halt, or null when
   * the run is allowed. The caller appends it to the ledger so the stop is
   * auditable.
   */
  evidence: ReceiptDraft | null;
}

/** A receipt with the schema version left unset (the ledger stamps it). */
export type ReceiptDraft = Omit<Receipt, "schema_version">;

/** Options for checkBudget. */
export interface BudgetCheckOptions {
  /** The loaded config. Defaults to DEFAULT_BUDGET_CONFIG (all uncapped). */
  config?: BudgetConfig;
  /** Ledger receipts to account against. Default: none. */
  receipts?: Receipt[];
  /** run_id of the current run, for the per-run cap. */
  runId?: string | null;
  /** run_id prefix of the current session, for the per-session cap. */
  sessionPrefix?: string | null;
  /** Projected cost of the incoming run in USD. Default 0. */
  projectedCostUsd?: number;
  /** Provider/model stamped onto the evidence receipt. */
  provider?: string;
  model?: string;
  /** Agent name stamped onto the evidence receipt. Default "mr-budget". */
  agent?: string;
  /** Deterministic id/run_id generation. Default: random uuid v4. */
  idFactory?: () => string;
  /** Timestamp stamped onto the evidence receipt. Default: now. */
  now?: Date;
  /** Whether prompt text may be stored on the evidence receipt. Default false. */
  storePrompts?: boolean;
}

function capLabel(kind: CapKind): string {
  switch (kind) {
    case "per_run":
      return "per-run";
    case "per_session":
      return "per-session";
    case "per_project":
      return "per-project";
  }
}

/**
 * The budget guard's core decision function.
 *
 * Checks the projected cost of an incoming run against the per-run,
 * per-session and per-project caps. When any cap would be exceeded, the
 * decision is `allowed: false` with one breach per exceeded cap and a
 * fully-formed evidence receipt draft (agent "mr-budget", outcome
 * "aborted", policy.budget_cap_usd set to the tightest breached cap) that
 * the caller can append to the ledger.
 */
export function checkBudget(options: BudgetCheckOptions = {}): BudgetDecision {
  const config = options.config ?? DEFAULT_BUDGET_CONFIG;
  const receipts = options.receipts ?? [];
  const projected = options.projectedCostUsd ?? 0;
  const spend = sumSpend(receipts, options.runId ?? null, options.sessionPrefix ?? null);

  const breaches: CapBreach[] = [];
  const consider = (kind: CapKind, cap: number | null | undefined, spent: number): void => {
    if (cap === null || cap === undefined) return;
    const projectedTotal = spent + projected;
    if (projectedTotal > cap) {
      breaches.push({
        kind,
        cap_usd: cap,
        spent_usd: spent,
        projected_usd: projectedTotal,
        message: `${capLabel(kind)} cap of ${formatUsd(cap, 2)} would be exceeded: ${formatUsd(spent, 2)} already spent + ${formatUsd(projected, 2)} projected = ${formatUsd(projectedTotal, 2)}.`,
      });
    }
  };
  consider("per_run", config.per_run_usd, spend.run);
  consider("per_session", config.per_session_usd, spend.session);
  consider("per_project", config.per_project_usd, spend.project);

  if (breaches.length === 0) {
    return { allowed: true, config, spend, projected_cost_usd: projected, breaches: [], evidence: null };
  }

  // Tightest breached cap goes on the evidence receipt's policy.
  const tightest = breaches.reduce((a, b) => (a.cap_usd <= b.cap_usd ? a : b));

  const id = options.idFactory ? options.idFactory() : randomUUID();
  const runId = options.runId ?? (options.idFactory ? options.idFactory() : randomUUID());
  const ts = (options.now ?? new Date()).toISOString();
  const provider = options.provider ?? "unknown";
  const model = options.model ?? "unmodelled";

  const lines = breaches.map((b) => `${capLabel(b.kind)}: ${formatUsd(b.spent_usd, 2)} spent of ${formatUsd(b.cap_usd, 2)} cap; projected ${formatUsd(b.projected_usd, 2)} exceeds it.`);
  const haltReason = `Budget guard halted the run: ${breaches.map((b) => capLabel(b.kind)).join(", ")} cap${breaches.length > 1 ? "s" : ""} exceeded. ${lines.join(" ")}`;

  const outcome: Outcome = {
    status: "aborted",
    exit_code: null,
    wall_time_ms: 0,
    tests: null,
    git_diff: null,
  };

  const policy: Policy = {
    store_prompts: options.storePrompts ?? false,
    budget_cap_usd: tightest.cap_usd,
  };

  const evidence: ReceiptDraft & { halt_reason: string; breaches: Array<{ kind: CapKind; cap_usd: number; spent_usd: number; projected_usd: number }> } = {
    id,
    ts,
    run_id: runId,
    agent: options.agent ?? "mr-budget",
    provider,
    requested_model: model,
    actual_model: model,
    tokens: { ...ZERO_TOKENS },
    cost_usd: 0,
    price_table_version: "unpriced",
    latency_ms: 0,
    ttft_ms: null,
    retries: 0,
    fallbacks: [],
    outcome,
    policy,
    prompt_hash: null,
    git_sha: null,
    // Forward-compat: unknown fields are warnings, so newer receipts can
    // carry the full breach detail without breaking older validators.
    halt_reason: haltReason,
    breaches: breaches.map((b) => ({
      kind: b.kind,
      cap_usd: b.cap_usd,
      spent_usd: b.spent_usd,
      projected_usd: b.projected_usd,
    })),
  };

  return { allowed: false, config, spend, projected_cost_usd: projected, breaches, evidence };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/** Formats a decision as plain text for the CLI. */
export function formatBudgetDecision(decision: BudgetDecision): string {
  const out: string[] = [];
  const caps = [
    decision.config.per_run_usd !== null ? `per-run ${formatUsd(decision.config.per_run_usd, 2)}` : "per-run uncapped",
    decision.config.per_session_usd !== null ? `per-session ${formatUsd(decision.config.per_session_usd, 2)}` : "per-session uncapped",
    decision.config.per_project_usd !== null ? `per-project ${formatUsd(decision.config.per_project_usd, 2)}` : "per-project uncapped",
  ];
  out.push(`budget: caps — ${caps.join(", ")}`);
  out.push(
    `  spend: run ${formatUsd(decision.spend.run, 2)}, session ${formatUsd(decision.spend.session, 2)}, project ${formatUsd(decision.spend.project, 2)} (${decision.spend.receipts} receipt(s))`,
  );
  out.push(`  projected: ${formatUsd(decision.projected_cost_usd, 2)}`);
  if (decision.allowed) {
    out.push("  OK: within all caps.");
  } else {
    out.push("  HALT: cap(s) exceeded —");
    for (const breach of decision.breaches) {
      out.push(`    [${breach.kind}] ${breach.message}`);
    }
    if (decision.evidence !== null) {
      out.push(`  evidence receipt: ${decision.evidence.id} (append to the ledger to record the halt)`);
    }
  }
  return out.join("\n");
}

/** The receipt schema version budget evidence is stamped with by the ledger. */
export const BUDGET_SCHEMA_VERSION = RECEIPT_SCHEMA_VERSION;

/** Re-exported so callers can price evidence-adjacent numbers consistently. */
export { CostEngineError };