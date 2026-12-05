/**
 * Privacy layer for ModelReceipt.
 *
 * Privacy by default, three guarantees:
 *
 *  1. Prompt hashing: prompt text is never stored. Every ingest path hashes
 *     the prompt (sha256) into `prompt_hash` and drops the text. The
 *     `--no-store-prompts` CLI flag makes the guarantee explicit and stamps
 *     `policy.store_prompts = false` on the receipts it produces.
 *  2. Allowlist redaction: when a receipt carries free-text fields (e.g. a
 *     test command), only allowlisted patterns survive; everything else is
 *     replaced with "[redacted]". The allowlist is injected by the caller.
 *  3. No outbound network: `mr doctor` proves that ingest and report made
 *     zero network calls. The network guard below wraps the process-wide
 *     fetch/http entry points and counts every attempt; the doctor command
 *     runs ingest/report under it and asserts the count is zero.
 *
 * Pure where possible: hashing and redaction are pure functions. The network
 * guard mutates process state but is fully restorable (restore()).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** CJS require for ESM: node:http / node:https are guarded via their CJS exports. */
const require = createRequire(import.meta.url);

/* ------------------------------------------------------------------ */
/* 1. Prompt hashing                                                   */
/* ------------------------------------------------------------------ */

/**
 * Hashes prompt text into the receipt's `prompt_hash` field.
 *
 * The hash is always stored; the text never is. Returns null when the input
 * is not usable text (empty, non-string) so callers can leave prompt_hash
 * null instead of hashing noise.
 */
export function hashPrompt(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return createHash("sha256").update(trimmed, "utf8").digest("hex");
}

/**
 * Strips prompt text from a payload-like object, leaving only the hash.
 *
 * - "prompt" (string) is hashed into "prompt_hash" when no valid hash is
 *   already present, then removed.
 * - "prompt_hash" is kept only when it is a 64-char lowercase sha256 hex
 *   string; anything else is removed (a bogus hash is not a privacy leak,
 *   but it is not a hash either).
 * - "prompt_text", "promptText" and "messages" are removed unconditionally:
 *   raw prompt material must never ride along in a receipt.
 */
export function stripPromptText(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };

  const existing = out["prompt_hash"];
  const validHash = typeof existing === "string" && /^[0-9a-f]{64}$/.test(existing);

  const promptText = out["prompt"];
  const hashed = hashPrompt(promptText);
  if (hashed !== null && !validHash) {
    out["prompt_hash"] = hashed;
  }

  delete out["prompt"];
  delete out["prompt_text"];
  delete out["promptText"];
  delete out["messages"];
  // A malformed prompt_hash that could not be replaced is removed.
  if (!validHash && hashed === null) delete out["prompt_hash"];
  return out;
}

/* ------------------------------------------------------------------ */
/* 2. Allowlist redaction                                              */
/* ------------------------------------------------------------------ */

/** A redaction rule: keep text matching `pattern`, redact everything else. */
export interface RedactionRule {
  /** Human-readable name, e.g. "npm test". Shown in doctor output. */
  name: string;
  /** Pattern the text must match to survive (RegExp, tested with .test). */
  pattern: RegExp;
}

/**
 * Redacts a string against an allowlist of patterns.
 *
 * When the text matches any allowlisted pattern it is returned unchanged.
 * Otherwise it is replaced with `[redacted]` — the replacement never echoes
 * any part of the original, so a rejected value cannot leak through it.
 */
export function redactAllowlisted(text: string, allowlist: readonly RedactionRule[]): string {
  for (const rule of allowlist) {
    if (rule.pattern.test(text)) return text;
  }
  return "[redacted]";
}

/** True when a string survives the allowlist (matches at least one rule). */
export function isAllowlisted(text: string, allowlist: readonly RedactionRule[]): boolean {
  return allowlist.some((rule) => rule.pattern.test(text));
}

/**
 * Default allowlist for free-text fields ModelReceipt itself writes.
 *
 * Only the shapes `mr run` produces are allowlisted: a bare test command
 * (npm/pnpm/yarn/vitest/jest/node/python invocations) and git plumbing.
 * Anything else — URLs, absolute paths, arbitrary shell — is redacted.
 */
export const DEFAULT_REDACTION_ALLOWLIST: readonly RedactionRule[] = [
  { name: "npm/pnpm/yarn/vitest/jest/node/python test command", pattern: /^(?:npm|pnpm|yarn|npx|vitest|jest|node|python3?|pytest)\b[\w\-./:=@ ]*$/ },
  { name: "git plumbing", pattern: /^git\b[\w\-./:=@ ]*$/ },
];

/**
 * Redacts the free-text fields of a receipt in place-safe fashion.
 *
 * Currently the only free-text field is `outcome.tests.command`. The
 * function returns a new object; the input is never mutated.
 */
export function redactReceipt<T extends { outcome?: { tests?: { command?: string } | null } | null }>(
  receipt: T,
  allowlist: readonly RedactionRule[] = DEFAULT_REDACTION_ALLOWLIST,
): T {
  const tests = receipt.outcome?.tests;
  if (tests === undefined || tests === null || typeof tests.command !== "string") {
    return receipt;
  }
  const command = redactAllowlisted(tests.command, allowlist);
  if (command === tests.command) return receipt;
  return {
    ...receipt,
    outcome: {
      ...(receipt.outcome as Record<string, unknown>),
      tests: { ...tests, command },
    },
  } as T;
}

/* ------------------------------------------------------------------ */
/* 3. Network guard (used by `mr doctor`)                              */
/* ------------------------------------------------------------------ */

/** One attempted outbound network call, as recorded by the guard. */
export interface NetworkAttempt {
  /** Which entry point was hit: "fetch", "http.request", "https.request", ... */
  via: string;
  /** The URL or host that was reached for. */
  target: string;
  /** ISO 8601 timestamp of the attempt. */
  at: string;
}

export interface NetworkGuard {
  /** Number of outbound attempts recorded so far. */
  readonly attempts: number;
  /** All recorded attempts, in order. */
  readonly log: readonly NetworkAttempt[];
  /** True while the guard is installed. */
  readonly installed: boolean;
  /** Installs the guard (idempotent). */
  install(): void;
  /** Restores the original functions. Idempotent. */
  restore(): void;
  /** Removes every recorded attempt (keeps the guard installed). */
  reset(): void;
}

type FetchLike = (...args: unknown[]) => Promise<unknown>;

interface GuardedModule {
  mod: object;
  key: string;
  original: unknown;
}

/**
 * Creates a network guard that wraps the process-wide outbound entry points:
 *
 *   - globalThis.fetch
 *   - node:http  .request / .get
 *   - node:https .request / .get
 *
 * Every call is recorded (via + target) and then rejected with an Error:
 * ingest and report must never reach the network, and a rejected call fails
 * loudly instead of silently leaking. `restore()` puts everything back.
 */
export function createNetworkGuard(): NetworkGuard {
  let installed = false;
  const attempts: NetworkAttempt[] = [];
  const saved: GuardedModule[] = [];

  const record = (via: string, target: string): void => {
    attempts.push({ via, target, at: new Date().toISOString() });
  };

  const deny = (via: string, target: string): Error =>
    new Error(`mr doctor: outbound network call blocked (${via} -> ${target}); ingest and report must stay offline`);

  const guardFetch = (): FetchLike => {
    return function guardedFetch(...args: unknown[]): Promise<unknown> {
      const first = args[0];
      let target = "unknown";
      try {
        if (typeof first === "string") target = first;
        else if (first instanceof URL) target = first.href;
        else if (typeof first === "object" && first !== null && "url" in first) {
          const url = (first as { url: unknown }).url;
          target = typeof url === "string" ? url : String(url);
        }
      } catch {
        // Target extraction must never throw; "unknown" is fine.
      }
      record("fetch", target);
      return Promise.reject(deny("fetch", target));
    };
  };

  const guardHttpMethod = (mod: object, key: string, via: string): void => {
    const original = (mod as Record<string, unknown>)[key];
    if (typeof original !== "function") return;
    saved.push({ mod, key, original });
    (mod as Record<string, unknown>)[key] = function guarded(...args: unknown[]): never {
      const first = args[0];
      let target = "unknown";
      try {
        if (typeof first === "string") target = first;
        else if (typeof first === "object" && first !== null) {
          const opts = first as { host?: unknown; hostname?: unknown; href?: unknown; path?: unknown };
          target = String(opts.host ?? opts.hostname ?? opts.href ?? opts.path ?? "unknown");
        }
      } catch {
        // ignore
      }
      record(via, target);
      throw deny(via, target);
    };
  };

  return {
    get attempts(): number {
      return attempts.length;
    },
    get log(): readonly NetworkAttempt[] {
      return attempts;
    },
    get installed(): boolean {
      return installed;
    },
    install(): void {
      if (installed) return;
      installed = true;

      // globalThis.fetch
      const g = globalThis as Record<string, unknown>;
      if (typeof g["fetch"] === "function") {
        saved.push({ mod: g, key: "fetch", original: g["fetch"] });
        g["fetch"] = guardFetch();
      }

      // node:http and node:https (require-style access; ESM namespace objects
      // are frozen, so we guard the underlying CJS module when available).
      try {
        const http = require("node:http") as object;
        guardHttpMethod(http, "request", "http.request");
        guardHttpMethod(http, "get", "http.get");
      } catch {
        // http unavailable: nothing to guard.
      }
      try {
        const https = require("node:https") as object;
        guardHttpMethod(https, "request", "https.request");
        guardHttpMethod(https, "get", "https.get");
      } catch {
        // https unavailable: nothing to guard.
      }
    },
    restore(): void {
      if (!installed) return;
      installed = false;
      while (saved.length > 0) {
        const entry = saved.pop() as GuardedModule;
        (entry.mod as Record<string, unknown>)[entry.key] = entry.original;
      }
    },
    reset(): void {
      attempts.length = 0;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Ledger prompt-text scan (doctor check)                              */
/* ------------------------------------------------------------------ */

/** Fields whose presence in a ledger line means prompt text leaked. */
const PROMPT_TEXT_FIELDS = ["prompt", "prompt_text", "promptText", "messages"];

export interface LedgerScanResult {
  /** Ledger file scanned (or null when the ledger does not exist). */
  path: string | null;
  /** Number of lines examined. */
  lines: number;
  /** Lines that carry raw prompt text (field name -> count). */
  leaks: Array<{ line: number; fields: string[] }>;
  /** True when no line carries prompt text. */
  ok: boolean;
}

/**
 * Scans a ledger file for raw prompt text.
 *
 * A receipt schema never carries prompt text — only `prompt_hash` — so any
 * line with a "prompt", "prompt_text", "promptText" or "messages" field is
 * a privacy leak. Corrupt (unparseable) lines are reported as leaks too:
 * unknown content cannot be proven clean.
 */
export function scanLedgerForPromptText(ledgerPath: string): LedgerScanResult {
  if (!existsSync(ledgerPath)) {
    return { path: null, lines: 0, leaks: [], ok: true };
  }
  const content = readFileSync(ledgerPath, "utf8");
  const rawLines = content.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  const leaks: Array<{ line: number; fields: string[] }> = [];
  rawLines.forEach((raw, i) => {
    if (raw.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      leaks.push({ line: i + 1, fields: ["<unparseable>"] });
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      leaks.push({ line: i + 1, fields: ["<not-an-object>"] });
      return;
    }
    const rec = parsed as Record<string, unknown>;
    const found = PROMPT_TEXT_FIELDS.filter((f) => f in rec);
    if (found.length > 0) leaks.push({ line: i + 1, fields: found });
  });

  return { path: ledgerPath, lines: rawLines.length, leaks, ok: leaks.length === 0 };
}

/* ------------------------------------------------------------------ */
/* Doctor report                                                       */
/* ------------------------------------------------------------------ */

export interface DoctorCheck {
  /** Stable machine-readable check id. */
  id: string;
  /** True when the check passed. */
  ok: boolean;
  /** One-line human-readable result. */
  detail: string;
}

export interface DoctorReport {
  /** True when every check passed. */
  ok: boolean;
  checks: DoctorCheck[];
}

/** Formats a doctor report as plain text for the CLI. */
export function formatDoctorReport(report: DoctorReport): string {
  const out: string[] = ["mr doctor:"];
  for (const check of report.checks) {
    out.push(`  ${check.ok ? "PASS" : "FAIL"}  ${check.id}: ${check.detail}`);
  }
  out.push(report.ok ? "  OK: privacy checks all passed." : "  FAIL: privacy checks failed.");
  return out.join("\n");
}

/* ------------------------------------------------------------------ */
/* Doctor: run ingest/report under the network guard                   */
/* ------------------------------------------------------------------ */

export interface DoctorRunOptions {
  /** Ledger path to scan for prompt-text leaks. */
  ledgerPath: string;
  /**
   * Runs the operations under test (e.g. an ingest + report cycle). Any
   * outbound call made inside is recorded and rejected by the guard.
   */
  run: () => Promise<void> | void;
  /** Extra checks the caller wants folded into the report. */
  extraChecks?: DoctorCheck[];
}

/**
 * Runs `mr doctor`: installs the network guard, executes the given ingest/
 * report operations, asserts zero outbound calls, and scans the ledger for
 * prompt-text leaks. The guard is always restored, even when `run` throws.
 */
export async function runDoctor(options: DoctorRunOptions): Promise<DoctorReport> {
  const guard = createNetworkGuard();
  const checks: DoctorCheck[] = [];

  guard.install();
  let runError: string | null = null;
  try {
    await options.run();
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
  } finally {
    guard.restore();
  }

  checks.push({
    id: "no_outbound_network",
    ok: guard.attempts === 0 && runError === null,
    detail:
      guard.attempts === 0
        ? runError === null
          ? "0 outbound network calls during ingest/report"
          : `operation failed: ${runError}`
        : `${guard.attempts} outbound call(s) attempted: ${guard.log.map((a) => `${a.via} -> ${a.target}`).join(", ")}`,
  });

  const scan = scanLedgerForPromptText(options.ledgerPath);
  checks.push({
    id: "no_prompt_text_in_ledger",
    ok: scan.ok,
    detail:
      scan.path === null
        ? `no ledger at ${options.ledgerPath} (nothing to scan)`
        : scan.ok
          ? `${scan.lines} ledger line(s), 0 prompt-text leaks`
          : `${scan.leaks.length} line(s) carry prompt text: ${scan.leaks.map((l) => `line ${l.line} [${l.fields.join(", ")}]`).join("; ")}`,
  });

  if (options.extraChecks !== undefined) checks.push(...options.extraChecks);

  return { ok: checks.every((c) => c.ok), checks };
}

/* ------------------------------------------------------------------ */
/* Small filesystem helper used by the CLI doctor                      */
/* ------------------------------------------------------------------ */

/** True when `path` exists and is a regular file. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Lists the files in a directory (non-recursive), [] when missing. */
export function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** Joins path segments (re-exported so the CLI does not need node:path). */
export function joinPath(...segments: string[]): string {
  return join(...segments);
}