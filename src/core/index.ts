/**
 * modelreceipt-core entry point.
 *
 * The pricing table, cost engine, adapters, outcome capture and bench land
 * in later steps. This module currently exposes the receipt schema, its
 * hand-rolled validator and the append-only JSONL ledger.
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

export {
  LedgerAppendError,
  appendReceipt,
  appendReceipts,
  formatVerifyReport,
  parseLedgerContent,
  readLedger,
  stampSchemaVersion,
  verifyLedger,
} from "./ledger.js";

export type { LedgerLine, LineStatus, VerifyReport } from "./ledger.js";

export {
  PricingTableError,
  checkPricingTable,
  findModelAcrossProviders,
  formatCheckReport,
  formatPriceLookup,
  isEffectiveOn,
  loadPricingTable,
  lookupModel,
  lookupModelEffective,
  parsePricingTable,
  validatePricingTable,
} from "./pricing.js";

export type {
  CheckOptions,
  ModelLookup,
  ModelPricing,
  PricingCheckCode,
  PricingCheckIssue,
  PricingCheckReport,
  PricingTable,
  ProviderPricing,
} from "./pricing.js";

export { DEFAULT_PRICING_TABLE } from "./pricing-data.js";

export {
  CostEngineError,
  USD_DECIMALS,
  computeCost,
  computeCostForModel,
  formatCostBreakdown,
  formatUsd,
  roundUsd,
  stampReceiptCost,
} from "./cost.js";

export type { CostBreakdown, CostErrorCode, CostOptions, StampedCost } from "./cost.js";

export {
  ADAPTERS,
  claudeCodeAdapter,
  codexCliAdapter,
  detectAdapter,
  detectClaudeCode,
  detectCodexCli,
  detectOpenCode,
  ingestClaudeCode,
  ingestCodexCli,
  ingestOpenCode,
  openCodeAdapter,
} from "../adapters/index.js";

export type {
  AdapterOptions,
  IngestIssue,
  IngestResult,
  ReceiptDraft,
  SessionLogAdapter,
} from "../adapters/index.js";
export { cursorAdapter, detectCursor, ingestCursor, CURSOR_AGENT } from "../adapters/index.js";

export {
  EmitError,
  EMIT_SCHEMA_VERSION,
  emitBatch,
  emitFromText,
  emitOne,
  parseEmitPayloads,
  providerForModel as emitProviderForModel,
  sha256Hex as emitSha256Hex,
  tokensFromUsage,
} from "./emit.js";

export type { EmitIssue, EmitOptions, EmitResult } from "./emit.js";

export {
  actualModelFromResponse,
  promptHashFromRequest,
  requestedModelFromBody,
  startProxy,
  usageFromResponse,
  usageFromSseStream,
} from "./proxy.js";

export {
  RUN_SCHEMA_VERSION,
  captureGitDiff,
  captureGitSha,
  captureOutcome,
  parseShortstat,
  parseTestOutput,
  spawnCommand,
  spawnGit,
} from "./run.js";

export type {
  CaptureOptions,
  CaptureResult,
  CommandResult,
  GitRunner,
  RunCommand,
} from "./run.js";

export {
  DEFAULT_IDLE_GAP_MS,
  detectCacheRewriteAfterIdleGap,
  detectFallbacks,
  detectRetries,
  detectSilentSwitch,
  explainLedger,
  explainReceipt,
  formatExplanations,
  formatGap,
} from "./explain.js";

export type {
  Explanation,
  ExplanationCode,
  ExplainOptions,
} from "./explain.js";

export {
  BUDGET_SCHEMA_VERSION,
  DEFAULT_BUDGET_CONFIG,
  BudgetConfigError,
  checkBudget,
  estimateRunCost,
  formatBudgetDecision,
  parseBudgetConfig,
  providerForModel as budgetProviderForModel,
  stringifyBudgetConfig,
  sumSpend,
  validateBudgetConfig,
} from "./budget.js";

export type {
  BudgetCheckOptions,
  BudgetConfig,
  BudgetConfigDraft,
  BudgetDecision,
  CapBreach,
  CapKind,
  EstimateTokens,
  RunEstimate,
  SpendTotals,
} from "./budget.js";

export type {
  ProxyCallRecord,
  ProxyFetch,
  ProxyServer,
  ProxyServerOptions,
  ProxyStats,
} from "./proxy.js";

export {
  BENCH_SCHEMA_VERSION,
  BenchError,
  formatScorecard,
  mockProvider,
  parseTaskFile,
  paretoFrontier,
  pickWinner,
  runBench,
  stringifyScorecard,
  totalTokens,
} from "./bench.js";

export type {
  BenchCallResult,
  BenchOptions,
  BenchProvider,
  BenchResult,
  BenchRow,
  BenchTask,
} from "./bench.js";

export {
  REPORT_SCHEMA_VERSION,
  ReportError,
  buildReportData,
  generateDashboard,
  isAcceptedChange,
  renderDashboardHtml,
} from "./report.js";

export type {
  ReportData,
  ReportOptions,
  ReportReceiptRow,
  ReportSummary,
  SilentSwitchEntry,
} from "./report.js";

export {
  DEFAULT_REDACTION_ALLOWLIST,
  createNetworkGuard,
  formatDoctorReport,
  hashPrompt,
  isAllowlisted,
  redactAllowlisted,
  redactReceipt,
  runDoctor,
  scanLedgerForPromptText,
  stripPromptText,
} from "./privacy.js";

export type {
  DoctorCheck,
  DoctorReport,
  DoctorRunOptions,
  LedgerScanResult,
  NetworkAttempt,
  NetworkGuard,
  RedactionRule,
} from "./privacy.js";
