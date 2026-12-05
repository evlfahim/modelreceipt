/**
 * Dashboard report for ModelReceipt.
 *
 * `mr report --html out/receipts.html` turns the receipt ledger (plus any
 * bench scorecards) into ONE self-contained HTML file: no server, no uploads,
 * no external assets — it opens straight from file://.
 *
 * The dashboard carries:
 *  - date / model / agent filters that recompute the summary live
 *  - the derived metrics no chat log has: $ per accepted change, $ per
 *    passing test, tokens per diff line
 *  - the silent-switch list (requested != actual) with plain-language lines
 *  - the bench leaderboard (scorecards with PARETO / WINNER badges)
 *  - the "why it cost this" explanations from the explain heuristics
 *
 * Design: pure and headless. Receipts and scorecards go in; an HTML string
 * comes out. No filesystem, no clock assumptions (generatedAt injectable),
 * no network. The CLI owns paths and ledger reads.
 */

import type { OutcomeStatus, Receipt, TokenSplit } from "./schema.js";
import { roundUsd } from "./cost.js";
import type { BenchResult } from "./bench.js";
import { explainLedger } from "./explain.js";
import type { Explanation } from "./explain.js";

/** Report schema version stamped onto the embedded data blob. */
export const REPORT_SCHEMA_VERSION = 1;

/** Error thrown when a report cannot be built or rendered. */
export class ReportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReportError";
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Derived-metric helpers                                              */
/* ------------------------------------------------------------------ */

/** Total tokens across the split. */
function totalTokens(tokens: TokenSplit): number {
  return tokens.fresh_input + tokens.cache_read_input + tokens.cache_write_input + tokens.reasoning + tokens.output;
}

/**
 * A receipt counts as an "accepted change" when the run succeeded AND a git
 * diff was captured with actual changes (files, insertions or deletions > 0).
 */
export function isAcceptedChange(receipt: Receipt): boolean {
  const diff = receipt.outcome.git_diff;
  if (receipt.outcome.status !== "success" || diff === null) return false;
  return diff.files > 0 || diff.insertions > 0 || diff.deletions > 0;
}

/** Passing tests recorded on a receipt (0 when no test summary). */
function passingTests(receipt: Receipt): number {
  return receipt.outcome.tests?.passed ?? 0;
}

/** Diff lines (insertions + deletions) recorded on a receipt. */
function diffLines(receipt: Receipt): number {
  const diff = receipt.outcome.git_diff;
  return diff === null ? 0 : diff.insertions + diff.deletions;
}

/** Divides safely: null when the denominator is zero. */
function safeDiv(numerator: number, denominator: number): number | null {
  return denominator > 0 ? roundUsd(numerator / denominator) : null;
}

/* ------------------------------------------------------------------ */
/* Report data                                                         */
/* ------------------------------------------------------------------ */

/** One dashboard row per receipt, with derived metrics precomputed. */
export interface ReportReceiptRow {
  id: string;
  ts: string;
  /** YYYY-MM-DD (UTC) of ts — the date filter key. */
  date: string;
  run_id: string;
  agent: string;
  provider: string;
  requested_model: string;
  actual_model: string;
  /** True when requested != actual. */
  silent_switch: boolean;
  tokens: TokenSplit;
  total_tokens: number;
  cost_usd: number;
  latency_ms: number;
  ttft_ms: number | null;
  retries: number;
  fallbacks: string[];
  outcome_status: OutcomeStatus;
  exit_code: number | null;
  tests_passed: number | null;
  tests_total: number | null;
  diff_files: number | null;
  diff_insertions: number | null;
  diff_deletions: number | null;
  /** True when this receipt counts as an accepted change. */
  accepted_change: boolean;
  /** $ per accepted change for this receipt (cost when accepted, else null). */
  usd_per_accepted_change: number | null;
  /** $ per passing test for this receipt (null when no tests passed). */
  usd_per_passing_test: number | null;
  /** Tokens per diff line for this receipt (null when the diff is empty). */
  tokens_per_diff_line: number | null;
  prompt_hash: string | null;
  git_sha: string | null;
}

/** Ledger-wide summary, recomputed by the dashboard on every filter change. */
export interface ReportSummary {
  receipts: number;
  total_cost_usd: number;
  total_tokens: number;
  success: number;
  failure: number;
  aborted: number;
  unknown: number;
  accepted_changes: number;
  passing_tests: number;
  diff_lines: number;
  /** $ per accepted change across the filtered set (null when none accepted). */
  usd_per_accepted_change: number | null;
  /** $ per passing test across the filtered set (null when none passed). */
  usd_per_passing_test: number | null;
  /** Tokens per diff line across the filtered set (null when no diff lines). */
  tokens_per_diff_line: number | null;
  silent_switches: number;
}

/** One entry of the silent-switch list. */
export interface SilentSwitchEntry {
  receiptId: string;
  runId: string;
  ts: string;
  agent: string;
  provider: string;
  requested: string;
  actual: string;
  costUsd: number;
  /** Plain-language line (same wording as `mr why`). */
  message: string;
}

/** Everything the dashboard needs, serialisable as JSON. */
export interface ReportData {
  schema_version: number;
  /** ISO 8601 timestamp of when the report was generated. */
  generated_at: string;
  /** Number of ledger lines skipped as corrupt/out-of-schema (0 by default). */
  skipped_lines: number;
  /** Filter option lists (sorted). */
  filters: {
    dates: string[];
    models: string[];
    agents: string[];
  };
  /** One row per receipt, newest first. */
  receipts: ReportReceiptRow[];
  /** Ledger-wide summary (the dashboard recomputes it per filter). */
  summary: ReportSummary;
  /** Silent switches, newest first. */
  silent_switches: SilentSwitchEntry[];
  /** "Why it cost this" explanation lines. */
  explanations: Explanation[];
  /** Bench scorecards, in the order supplied. */
  scorecards: BenchResult[];
}

/** Options for building report data. */
export interface ReportOptions {
  /** Valid receipts from the ledger. */
  receipts: Receipt[];
  /** Bench scorecards to embed (from `mr bench --out` files). Default: none. */
  scorecards?: BenchResult[];
  /** Corrupt/out-of-schema lines skipped by the caller. Default: 0. */
  skippedLines?: number;
  /** Generation timestamp. Default: now. */
  generatedAt?: Date;
  /** Idle-gap threshold for the cache-rewrite heuristic. Default: explain's. */
  idleGapMs?: number;
}

/** Builds the full report data blob from receipts and scorecards. */
export function buildReportData(options: ReportOptions): ReportData {
  const receipts = options.receipts;
  const scorecards = options.scorecards ?? [];

  // --- rows (newest first; ties keep ledger order) ---
  const rows: ReportReceiptRow[] = receipts
    .map((receipt, index) => ({ receipt, index }))
    .sort((a, b) => {
      const diff = Date.parse(b.receipt.ts) - Date.parse(a.receipt.ts);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map(({ receipt }) => {
      const accepted = isAcceptedChange(receipt);
      const passed = passingTests(receipt);
      const lines = diffLines(receipt);
      const total = totalTokens(receipt.tokens);
      return {
        id: receipt.id,
        ts: receipt.ts,
        date: receipt.ts.slice(0, 10),
        run_id: receipt.run_id,
        agent: receipt.agent,
        provider: receipt.provider,
        requested_model: receipt.requested_model,
        actual_model: receipt.actual_model,
        silent_switch: receipt.requested_model !== receipt.actual_model,
        tokens: receipt.tokens,
        total_tokens: total,
        cost_usd: receipt.cost_usd,
        latency_ms: receipt.latency_ms,
        ttft_ms: receipt.ttft_ms,
        retries: receipt.retries,
        fallbacks: receipt.fallbacks,
        outcome_status: receipt.outcome.status,
        exit_code: receipt.outcome.exit_code,
        tests_passed: receipt.outcome.tests?.passed ?? null,
        tests_total: receipt.outcome.tests?.total ?? null,
        diff_files: receipt.outcome.git_diff?.files ?? null,
        diff_insertions: receipt.outcome.git_diff?.insertions ?? null,
        diff_deletions: receipt.outcome.git_diff?.deletions ?? null,
        accepted_change: accepted,
        usd_per_accepted_change: accepted ? roundUsd(receipt.cost_usd) : null,
        usd_per_passing_test: passed > 0 ? safeDiv(receipt.cost_usd, passed) : null,
        tokens_per_diff_line: lines > 0 ? Math.round((total / lines) * 100) / 100 : null,
        prompt_hash: receipt.prompt_hash,
        git_sha: receipt.git_sha,
      };
    });

  // --- filter option lists ---
  const dates = new Set<string>();
  const models = new Set<string>();
  const agents = new Set<string>();
  for (const row of rows) {
    dates.add(row.date);
    models.add(row.requested_model);
    models.add(row.actual_model);
    agents.add(row.agent);
  }

  // --- summary ---
  const summary: ReportSummary = {
    receipts: rows.length,
    total_cost_usd: roundUsd(rows.reduce((sum, r) => sum + r.cost_usd, 0)),
    total_tokens: rows.reduce((sum, r) => sum + r.total_tokens, 0),
    success: rows.filter((r) => r.outcome_status === "success").length,
    failure: rows.filter((r) => r.outcome_status === "failure").length,
    aborted: rows.filter((r) => r.outcome_status === "aborted").length,
    unknown: rows.filter((r) => r.outcome_status === "unknown").length,
    accepted_changes: rows.filter((r) => r.accepted_change).length,
    passing_tests: rows.reduce((sum, r) => sum + (r.tests_passed ?? 0), 0),
    diff_lines: rows.reduce((sum, r) => sum + (r.diff_insertions ?? 0) + (r.diff_deletions ?? 0), 0),
    usd_per_accepted_change: null,
    usd_per_passing_test: null,
    tokens_per_diff_line: null,
    silent_switches: rows.filter((r) => r.silent_switch).length,
  };
  summary.usd_per_accepted_change = safeDiv(summary.total_cost_usd, summary.accepted_changes);
  summary.usd_per_passing_test = safeDiv(summary.total_cost_usd, summary.passing_tests);
  summary.tokens_per_diff_line =
    summary.diff_lines > 0 ? Math.round((summary.total_tokens / summary.diff_lines) * 100) / 100 : null;

  // --- silent-switch list ---
  const silentSwitches: SilentSwitchEntry[] = rows
    .filter((r) => r.silent_switch)
    .map((r) => ({
      receiptId: r.id,
      runId: r.run_id,
      ts: r.ts,
      agent: r.agent,
      provider: r.provider,
      requested: r.requested_model,
      actual: r.actual_model,
      costUsd: r.cost_usd,
      message:
        `Silent switch: requested ${r.requested_model} but the provider served ` +
        `${r.actual_model} — cost is priced at what you actually got, not what you asked for.`,
    }));

  // --- explanations ---
  const explanations = explainLedger(receipts, {
    ...(options.idleGapMs !== undefined ? { idleGapMs: options.idleGapMs } : {}),
  });

  return {
    schema_version: REPORT_SCHEMA_VERSION,
    generated_at: (options.generatedAt ?? new Date()).toISOString(),
    skipped_lines: options.skippedLines ?? 0,
    filters: {
      dates: [...dates].sort().reverse(),
      models: [...models].sort(),
      agents: [...agents].sort(),
    },
    receipts: rows,
    summary,
    silent_switches: silentSwitches,
    explanations,
    scorecards,
  };
}

/* ------------------------------------------------------------------ */
/* HTML rendering                                                      */
/* ------------------------------------------------------------------ */

/**
 * Serialises the data blob for embedding in a <script> tag: JSON with every
 * "<" escaped as \u003c so the blob can never terminate the script element
 * (or inject markup), regardless of receipt content.
 */
function embedJson(data: ReportData): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

/**
 * Renders the report data as one self-contained HTML document.
 *
 * The document contains no external references: no <link>, no <script src>,
 * no fetch/XHR, no webfonts — everything (CSS, JS, data) is inline, so the
 * file opens from file:// with zero network access.
 */
export function renderDashboardHtml(data: ReportData): string {
  const json = embedJson(data);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>ModelReceipt dashboard</title>
<style>
:root {
  --bg: #0f1117; --panel: #171a23; --panel2: #1e2230; --text: #e6e8ee;
  --muted: #9aa1b2; --accent: #6ea8fe; --good: #4ade80; --bad: #f87171;
  --warn: #fbbf24; --border: #2a2f3f;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
  font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
header { padding: 20px 24px 8px; }
h1 { margin: 0 0 4px; font-size: 20px; }
h2 { font-size: 15px; margin: 0 0 10px; color: var(--accent); }
.sub { color: var(--muted); font-size: 12px; }
main { padding: 8px 24px 40px; max-width: 1400px; }
section { margin-top: 24px; }
.controls { display: flex; gap: 12px; flex-wrap: wrap; align-items: end; }
.controls label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
select, input { background: var(--panel2); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; padding: 6px 8px; font: inherit; min-width: 160px; }
button { background: var(--panel2); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; padding: 6px 12px; font: inherit; cursor: pointer; }
button:hover { border-color: var(--accent); }
.cards { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px 14px; min-width: 130px; }
.card .v { font-size: 18px; font-weight: 600; }
.card .k { font-size: 11px; color: var(--muted); margin-top: 2px; }
table { border-collapse: collapse; width: 100%; background: var(--panel);
  border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--border);
  font-size: 12.5px; white-space: nowrap; }
th { background: var(--panel2); color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: none; }
td.num, th.num { text-align: right; }
.ok { color: var(--good); } .fail { color: var(--bad); } .warn { color: var(--warn); }
.muted { color: var(--muted); }
.badge { display: inline-block; border-radius: 4px; padding: 0 6px; font-size: 11px;
  border: 1px solid var(--border); }
.badge.pareto { color: var(--good); border-color: var(--good); }
.badge.winner { color: var(--warn); border-color: var(--warn); }
.badge.switch { color: var(--bad); border-color: var(--bad); }
.explain { background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px 14px; margin-bottom: 8px; font-size: 12.5px; }
.explain .code { color: var(--warn); }
.empty { color: var(--muted); font-style: italic; padding: 8px 2px; }
.scroll { overflow-x: auto; }
</style>
</head>
<body>
<header>
  <h1>ModelReceipt dashboard</h1>
  <div class="sub">generated <span id="gen-at"></span> &middot; schema v<span id="schema-v"></span> &middot; self-contained file, no network</div>
</header>
<main>
  <section id="filters-section">
    <h2>Filters</h2>
    <div class="controls">
      <label>date
        <select id="f-date"><option value="">all dates</option></select>
      </label>
      <label>model
        <select id="f-model"><option value="">all models</option></select>
      </label>
      <label>agent
        <select id="f-agent"><option value="">all agents</option></select>
      </label>
      <button id="f-reset" type="button">reset</button>
    </div>
    <div class="cards" id="summary-cards"></div>
  </section>

  <section>
    <h2>Receipts</h2>
    <div class="scroll">
      <table id="receipts-table">
        <thead>
          <tr>
            <th>ts</th><th>agent</th><th>provider</th><th>model</th><th>outcome</th>
            <th class="num">tokens</th><th class="num">cost</th><th class="num">latency</th>
            <th class="num">$/change</th><th class="num">$/test</th><th class="num">tok/line</th><th>notes</th>
          </tr>
        </thead>
        <tbody id="receipts-body"></tbody>
      </table>
    </div>
    <div class="empty" id="receipts-empty" hidden>no receipts match the filters</div>
  </section>

  <section>
    <h2>Silent switches</h2>
    <div id="silent-switches"></div>
  </section>

  <section>
    <h2>Bench leaderboard</h2>
    <div id="scorecards"></div>
  </section>

  <section>
    <h2>Why it cost this</h2>
    <div id="explanations"></div>
  </section>
</main>
<script id="mr-data" type="application/json">${json}</script>
<script>
(function () {
  "use strict";
  var data = JSON.parse(document.getElementById("mr-data").textContent);
  var rows = data.receipts;

  function usd(n) {
    if (n === null || n === undefined) return "-";
    return "$" + Number(n).toFixed(4);
  }
  function num(n) {
    if (n === null || n === undefined) return "-";
    return Number(n).toLocaleString("en-US");
  }
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  document.getElementById("gen-at").textContent = data.generated_at;
  document.getElementById("schema-v").textContent = String(data.schema_version);

  // --- filter controls ---
  function fillSelect(id, values) {
    var sel = document.getElementById(id);
    for (var i = 0; i < values.length; i++) {
      var opt = document.createElement("option");
      opt.value = values[i];
      opt.textContent = values[i];
      sel.appendChild(opt);
    }
  }
  fillSelect("f-date", data.filters.dates);
  fillSelect("f-model", data.filters.models);
  fillSelect("f-agent", data.filters.agents);

  function currentFilter() {
    return {
      date: document.getElementById("f-date").value,
      model: document.getElementById("f-model").value,
      agent: document.getElementById("f-agent").value,
    };
  }
  function matches(row, f) {
    if (f.date !== "" && row.date !== f.date) return false;
    if (f.model !== "" && row.requested_model !== f.model && row.actual_model !== f.model) return false;
    if (f.agent !== "" && row.agent !== f.agent) return false;
    return true;
  }

  // --- summary cards (recomputed on filter) ---
  function renderSummary(filtered) {
    var box = document.getElementById("summary-cards");
    box.textContent = "";
    var cost = 0, tokens = 0, accepted = 0, tests = 0, lines = 0, switches = 0;
    var ok = 0, bad = 0;
    for (var i = 0; i < filtered.length; i++) {
      var r = filtered[i];
      cost += r.cost_usd; tokens += r.total_tokens;
      if (r.accepted_change) accepted++;
      tests += r.tests_passed || 0;
      lines += (r.diff_insertions || 0) + (r.diff_deletions || 0);
      if (r.silent_switch) switches++;
      if (r.outcome_status === "success") ok++;
      else if (r.outcome_status === "failure" || r.outcome_status === "aborted") bad++;
    }
    var cards = [
      ["receipts", String(filtered.length)],
      ["total cost", usd(cost)],
      ["total tokens", num(tokens)],
      ["success / failure", ok + " / " + bad],
      ["accepted changes", String(accepted)],
      ["passing tests", String(tests)],
      ["$/accepted change", accepted > 0 ? usd(cost / accepted) : "-"],
      ["$/passing test", tests > 0 ? usd(cost / tests) : "-"],
      ["tokens / diff line", lines > 0 ? (Math.round((tokens / lines) * 100) / 100).toLocaleString("en-US") : "-"],
      ["silent switches", String(switches)],
    ];
    for (var c = 0; c < cards.length; c++) {
      var card = el("div", "card");
      card.appendChild(el("div", "v", cards[c][1]));
      card.appendChild(el("div", "k", cards[c][0]));
      box.appendChild(card);
    }
  }

  // --- receipts table ---
  function renderTable(filtered) {
    var body = document.getElementById("receipts-body");
    body.textContent = "";
    document.getElementById("receipts-empty").hidden = filtered.length > 0;
    for (var i = 0; i < filtered.length; i++) {
      var r = filtered[i];
      var tr = document.createElement("tr");
      function td(cls, text) { var d = el("td", cls, text); tr.appendChild(d); return d; }

      td(null, r.ts);
      td(null, r.agent);
      td(null, r.provider);
      var modelCell = td(null, r.actual_model);
      if (r.silent_switch) {
        modelCell.appendChild(document.createTextNode(" "));
        var b = el("span", "badge switch", "asked " + r.requested_model);
        modelCell.appendChild(b);
      }
      var oc = td(null, r.outcome_status + (r.exit_code === null ? "" : " (exit " + r.exit_code + ")"));
      oc.className = r.outcome_status === "success" ? "ok" : r.outcome_status === "unknown" ? "" : "fail";
      td("num", num(r.total_tokens));
      td("num", usd(r.cost_usd));
      td("num", num(r.latency_ms) + "ms");
      td("num", r.usd_per_accepted_change === null ? "-" : usd(r.usd_per_accepted_change));
      td("num", r.usd_per_passing_test === null ? "-" : usd(r.usd_per_passing_test));
      td("num", r.tokens_per_diff_line === null ? "-" : String(r.tokens_per_diff_line));
      var notes = [];
      if (r.accepted_change) notes.push("accepted");
      if (r.retries > 0) notes.push(r.retries + " retr" + (r.retries === 1 ? "y" : "ies"));
      if (r.fallbacks.length > 0) notes.push("fallback: " + r.fallbacks.join(","));
      if (r.tests_passed !== null) notes.push(r.tests_passed + "/" + r.tests_total + " tests");
      td("muted", notes.join("; "));
      body.appendChild(tr);
    }
  }

  // --- silent switches ---
  function renderSilentSwitches(filteredIds) {
    var box = document.getElementById("silent-switches");
    box.textContent = "";
    var list = data.silent_switches.filter(function (s) { return filteredIds[s.receiptId] !== undefined; });
    if (list.length === 0) {
      box.appendChild(el("div", "empty", "no silent switches" + (data.silent_switches.length > 0 ? " in the current filter" : " — every run got the model it asked for")));
      return;
    }
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      var d = el("div", "explain");
      d.appendChild(el("span", "code", "[silent_switch] "));
      d.appendChild(document.createTextNode(
        s.ts + " " + s.agent + " " + s.provider + ": asked " + s.requested + ", served " + s.actual +
        " (" + usd(s.costUsd) + ") — " + s.message.split("— ")[1]));
      box.appendChild(d);
    }
  }

  // --- bench leaderboard ---
  function renderScorecards() {
    var box = document.getElementById("scorecards");
    box.textContent = "";
    if (data.scorecards.length === 0) {
      box.appendChild(el("div", "empty", "no bench scorecards embedded (run \`mr bench --task <f> --models a,b,c --out score.json\`, then \`mr report --scorecard score.json\`)"));
      return;
    }
    for (var s = 0; s < data.scorecards.length; s++) {
      var sc = data.scorecards[s];
      var label = sc.task_name !== null && sc.task_name !== undefined ? sc.task_name : sc.taskHash.slice(0, 16) + "…";
      box.appendChild(el("h2", null, "task " + label + " (" + sc.providerId + ", table " + sc.priceTableVersion + ")"));
      var wrap = el("div", "scroll");
      var table = document.createElement("table");
      var head = table.createTHead().insertRow();
      var cols = ["model", "cost", "latency", "quality", "status", "$/change", "$/test", "tok/line", "notes"];
      for (var h = 0; h < cols.length; h++) {
        var th = document.createElement("th");
        th.textContent = cols[h];
        if (h >= 1 && h <= 7) th.className = "num";
        head.appendChild(th);
      }
      var body = table.createTBody();
      for (var i = 0; i < sc.rows.length; i++) {
        var row = sc.rows[i];
        var tr = body.insertRow();
        function tdc(text, cls) { var d = document.createElement("td"); if (cls) d.className = cls; d.textContent = text; tr.appendChild(d); return d; }
        tdc(row.model);
        tdc(usd(row.costUsd), "num");
        tdc(row.latencyMs + "ms", "num");
        tdc(row.quality.toFixed(2), "num");
        tdc(row.status);
        tdc(row.usdPerAcceptedChange === null ? "-" : usd(row.usdPerAcceptedChange), "num");
        tdc(row.usdPerPassingTest === null ? "-" : usd(row.usdPerPassingTest), "num");
        tdc(row.tokensPerDiffLine === null ? "-" : String(row.tokensPerDiffLine), "num");
        var notes = [];
        if (sc.pareto.indexOf(i) !== -1) notes.push("PARETO");
        if (i === sc.winner) notes.push("WINNER");
        if (row.silentSwitch) notes.push("silent switch -> " + row.actualModel);
        var noteCell = tdc("", "muted");
        for (var n = 0; n < notes.length; n++) {
          var badge = el("span", "badge " + (notes[n] === "PARETO" ? "pareto" : notes[n] === "WINNER" ? "winner" : "switch"), notes[n]);
          noteCell.appendChild(badge);
          if (n < notes.length - 1) noteCell.appendChild(document.createTextNode(" "));
        }
      }
      wrap.appendChild(table);
      box.appendChild(wrap);
      var winnerRow = sc.rows[sc.winner];
      if (winnerRow !== undefined) {
        box.appendChild(el("div", "sub", "winner: " + winnerRow.model + " (quality " + winnerRow.quality.toFixed(2) + ", " + usd(winnerRow.costUsd) + ", " + winnerRow.latencyMs + "ms)"));
      }
    }
  }

  // --- explanations ---
  function renderExplanations(filteredIds) {
    var box = document.getElementById("explanations");
    box.textContent = "";
    var list = data.explanations.filter(function (e) { return filteredIds[e.receiptId] !== undefined; });
    if (list.length === 0) {
      box.appendChild(el("div", "empty", "nothing unusual found in the current filter"));
      return;
    }
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var d = el("div", "explain");
      d.appendChild(el("span", "code", "[" + e.code + "] "));
      d.appendChild(document.createTextNode(e.receiptId + " (" + e.runId + "): " + e.message));
      box.appendChild(d);
    }
  }

  // --- wiring ---
  function renderAll() {
    var f = currentFilter();
    var filtered = rows.filter(function (r) { return matches(r, f); });
    var ids = {};
    for (var i = 0; i < filtered.length; i++) ids[filtered[i].id] = true;
    renderSummary(filtered);
    renderTable(filtered);
    renderSilentSwitches(ids);
    renderExplanations(ids);
  }
  ["f-date", "f-model", "f-agent"].forEach(function (id) {
    document.getElementById(id).addEventListener("change", renderAll);
  });
  document.getElementById("f-reset").addEventListener("click", function () {
    document.getElementById("f-date").value = "";
    document.getElementById("f-model").value = "";
    document.getElementById("f-agent").value = "";
    renderAll();
  });

  renderAll();
  renderScorecards();
})();
</script>
</body>
</html>
`;
}

/**
 * Convenience: builds the report data and renders the dashboard HTML in one
 * call. This is what `mr report --html` uses.
 */
export function generateDashboard(options: ReportOptions): string {
  return renderDashboardHtml(buildReportData(options));
}