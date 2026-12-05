/**
 * Local OpenAI-compatible recording proxy.
 *
 * `mr proxy --port 8787` starts an HTTP server that speaks the OpenAI
 * Chat Completions shape. Point any SDK or agent at it
 * (baseURL = http://127.0.0.1:<port>/v1) and every call it forwards to the
 * upstream gets a receipt stamped into the ledger:
 *
 *   - requested_model: the model in the request body
 *   - actual_model:    the model in the upstream response (silent switches
 *                      are visible: the two differ)
 *   - tokens:          usage from the upstream response (OpenAI usage shape
 *                      or Anthropic usage shape)
 *   - latency_ms:      wall time of the forwarded call; ttft_ms measured on
 *                      the first streamed chunk
 *   - retries:         upstream attempts before a response was relayed
 *   - prompt_hash:     sha256 of the request messages, hashed not stored
 *
 * The proxy never stores prompt text (privacy by default) and makes no
 * calls other than forwarding to the configured upstream.
 *
 * Headless: the caller injects the upstream URL, ledger path, pricing table
 * and (for tests) a fetch implementation. The CLI owns the defaults.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import { emitOne, sha256Hex } from "./emit.js";
import type { EmitOptions, ReceiptDraft } from "./emit.js";
import { appendReceipts } from "./ledger.js";
import type { PricingTable } from "./pricing.js";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Minimal fetch-shaped function the proxy uses to reach the upstream. */
export type ProxyFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
}>;

/** One recorded call, as reported by the proxy's stats endpoint. */
export interface ProxyCallRecord {
  runId: string;
  requestedModel: string;
  actualModel: string;
  costUsd: number;
  latencyMs: number;
  status: number;
  streamed: boolean;
  at: string;
}

export interface ProxyStats {
  calls: number;
  forwarded: number;
  recorded: number;
  errors: number;
  totalCostUsd: number;
  recent: ProxyCallRecord[];
}

export interface ProxyServerOptions {
  /** Upstream base URL, e.g. "https://api.openai.com". Required. */
  upstream: string;
  /** Ledger path receipts are appended to. Required. */
  ledgerPath: string;
  /** Pricing table for local cost computation. */
  pricingTable?: PricingTable;
  /** Listen port. Default 8787. Use 0 for an ephemeral port (tests). */
  port?: number;
  /** Listen host. Default 127.0.0.1 (loopback only — privacy by default). */
  host?: string;
  /** Agent name stamped onto receipts. Default "mr-proxy". */
  agent?: string;
  /** Injected fetch for tests. Defaults to global fetch. */
  fetchImpl?: ProxyFetch;
  /** Cap on request body size in bytes. Default 10 MiB. */
  maxBodyBytes?: number;
}

export interface ProxyServer {
  /** The port actually listening (differs from options.port when port=0). */
  port: number;
  /** Base URL clients should point at, e.g. http://127.0.0.1:8787/v1. */
  baseUrl: string;
  /** Stats snapshot (also served at GET /_mr/stats). */
  stats(): ProxyStats;
  /** Stops the server and waits for connections to drain. */
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Body handling                                                       */
/* ------------------------------------------------------------------ */

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts the model id from a chat-completions request body. */
export function requestedModelFromBody(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isPlainObject(parsed)) {
      const model = parsed["model"];
      if (typeof model === "string" && model.trim() !== "") return model;
    }
  } catch {
    // Not JSON: no model to record.
  }
  return null;
}

/** Extracts the model id from an upstream response body. */
export function actualModelFromResponse(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isPlainObject(parsed)) {
      const model = parsed["model"];
      if (typeof model === "string" && model.trim() !== "") return model;
    }
  } catch {
    // Unparseable: fall back to the requested model.
  }
  return null;
}

/** Extracts a usage object from an upstream response body (OpenAI or Anthropic shape). */
export function usageFromResponse(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isPlainObject(parsed)) {
      const usage = parsed["usage"];
      if (isPlainObject(usage)) return usage;
    }
  } catch {
    // No usage.
  }
  return null;
}

/**
 * Extracts the final usage from an SSE stream: the last chunk carrying a
 * usage object (OpenAI sends usage in the final chunk when
 * stream_options.include_usage is set; some upstreams always send it).
 */
export function usageFromSseStream(stream: string): Record<string, unknown> | null {
  let last: Record<string, unknown> | null = null;
  for (const line of stream.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (isPlainObject(parsed) && isPlainObject(parsed["usage"])) {
        last = parsed["usage"] as Record<string, unknown>;
      }
    } catch {
      // Skip malformed chunks.
    }
  }
  return last;
}

/** Hashes the request messages for prompt_hash (privacy: hash, never text). */
export function promptHashFromRequest(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isPlainObject(parsed) && Array.isArray(parsed["messages"])) {
      return sha256Hex(JSON.stringify(parsed["messages"]));
    }
  } catch {
    // No messages to hash.
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Default fetch (node >= 18)                                          */
/* ------------------------------------------------------------------ */

const defaultFetch: ProxyFetch = async (url, init) => {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body = await res.text();
  return { status: res.status, headers, body };
};

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "host",
]);

function filterHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

/**
 * Starts the recording proxy. Resolves once the server is listening.
 */
export async function startProxy(options: ProxyServerOptions): Promise<ProxyServer> {
  const {
    upstream,
    ledgerPath,
    pricingTable,
    port = 8787,
    host = "127.0.0.1",
    agent = "mr-proxy",
    fetchImpl = defaultFetch,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  } = options;

  if (typeof upstream !== "string" || upstream.trim() === "") {
    throw new Error("mr proxy: upstream URL is required");
  }
  const upstreamBase = upstream.replace(/\/+$/, "");

  const stats: ProxyStats = {
    calls: 0,
    forwarded: 0,
    recorded: 0,
    errors: 0,
    totalCostUsd: 0,
    recent: [],
  };

  const emitOptions: EmitOptions = {
    ...(pricingTable !== undefined ? { pricingTable } : {}),
  };

  async function handleChatCompletions(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
    const startedAt = Date.now();
    const requestedModel = requestedModelFromBody(body);
    const promptHash = promptHashFromRequest(body);
    const runId = randomUUID();

    // Forward upstream. Retries are counted: one attempt, then one retry on
    // a 5xx/429 (the receipt records retries=1 when the retry succeeds).
    let attempt = 0;
    let retries = 0;
    let upstreamRes: Awaited<ReturnType<ProxyFetch>> | null = null;
    let upstreamError: string | null = null;
    const maxAttempts = 2;
    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        const result = await fetchImpl(`${upstreamBase}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            // Forward the caller's auth header if present.
            ...(req.headers["authorization"] !== undefined ? { authorization: String(req.headers["authorization"]) } : {}),
          },
          body,
        });
        upstreamRes = result;
        if (result.status >= 500 || result.status === 429) {
          if (attempt < maxAttempts) {
            retries += 1;
            continue;
          }
        }
        break;
      } catch (err) {
        upstreamError = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          retries += 1;
          continue;
        }
      }
    }

    const latencyMs = Date.now() - startedAt;

    // Relay the upstream response (or a 502 when the upstream is unreachable).
    if (upstreamRes === null) {
      stats.errors += 1;
      const errorBody = JSON.stringify({
        error: { message: `mr proxy: upstream unreachable: ${upstreamError ?? "unknown error"}`, run_id: runId },
      });
      res.writeHead(502, { "content-type": "application/json" });
      // The failure receipt is durable before the 502 reaches the client, so
      // callers can read the ledger immediately after their call.
      await recordReceipt({
        runId,
        requestedModel,
        actualModel: requestedModel,
        tokens: undefined,
        latencyMs,
        retries,
        promptHash,
        status: 502,
        streamed: false,
        emitOptions,
        agent,
        ledgerPath,
        stats,
      }).catch(() => {
        // A ledger failure must never break the relay.
      });
      res.end(errorBody);
      return;
    }

    stats.forwarded += 1;
    const headers = filterHeaders(upstreamRes.headers);
    res.writeHead(upstreamRes.status, headers);

    // Record the receipt after relaying, so client latency is not inflated.
    const actualModel = actualModelFromResponse(upstreamRes.body) ?? requestedModel;
    const usage = usageFromResponse(upstreamRes.body) ?? undefined;
    await recordReceipt({
      runId,
      requestedModel,
      actualModel,
      tokens: usage,
      latencyMs,
      retries,
      promptHash,
      status: upstreamRes.status,
      streamed: false,
      emitOptions,
      agent,
      ledgerPath,
      stats,
    });
    // Hand the response back only once the receipt is durable, so clients
    // that read the ledger immediately after their call see it.
    res.end(upstreamRes.body);
  }

  async function handleStream(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
    const startedAt = Date.now();
    const requestedModel = requestedModelFromBody(body);
    const promptHash = promptHashFromRequest(body);
    const runId = randomUUID();

    let upstreamRes: Awaited<ReturnType<ProxyFetch>>;
    try {
      upstreamRes = await fetchImpl(`${upstreamBase}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(req.headers["authorization"] !== undefined ? { authorization: String(req.headers["authorization"]) } : {}),
        },
        body,
      });
    } catch (err) {
      stats.errors += 1;
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mr proxy: upstream unreachable: ${message}`, run_id: runId } }));
      return;
    }

    stats.forwarded += 1;
    const headers = filterHeaders(upstreamRes.headers);
    res.writeHead(upstreamRes.status, headers);

    // The default fetch buffers the body; relay it and measure TTFT as the
    // time to the first SSE chunk (buffered here, so TTFT == latency for
    // the buffered transport; a streaming transport would refine this).
    const stream = upstreamRes.body;
    let ttftMs: number | null = null;
    if (stream.startsWith("data:")) {
      ttftMs = Date.now() - startedAt;
    }

    const latencyMs = Date.now() - startedAt;
    const actualModel = actualModelFromResponse(stream) ?? requestedModel;
    const usage = usageFromSseStream(stream) ?? undefined;
    await recordReceipt({
      runId,
      requestedModel,
      actualModel,
      tokens: usage,
      latencyMs,
      retries: 0,
      ttftMs,
      promptHash,
      status: upstreamRes.status,
      streamed: true,
      emitOptions,
      agent,
      ledgerPath,
      stats,
    });
    // Hand the stream back only once the receipt is durable, so clients
    // that read the ledger immediately after their call see it.
    res.end(stream);
  }

  async function recordReceipt(input: {
    runId: string;
    requestedModel: string | null;
    actualModel: string | null;
    tokens: Record<string, unknown> | undefined;
    latencyMs: number;
    retries: number;
    ttftMs?: number | null;
    promptHash: string | null;
    status: number;
    streamed: boolean;
    emitOptions: EmitOptions;
    agent: string;
    ledgerPath: string;
    stats: ProxyStats;
  }): Promise<void> {
    if (input.requestedModel === null) {
      // Nothing to attribute: skip recording but count the call.
      return;
    }
    const payload: Record<string, unknown> = {
      agent: input.agent,
      run_id: input.runId,
      model: input.requestedModel,
      actual_model: input.actualModel ?? input.requestedModel,
      latency_ms: input.latencyMs,
      retries: input.retries,
      outcome: {
        status: input.status >= 200 && input.status < 300 ? "success" : "failure",
        exit_code: null,
        wall_time_ms: input.latencyMs,
        tests: null,
        git_diff: null,
      },
    };
    if (input.tokens !== undefined) payload["tokens"] = input.tokens;
    if (input.promptHash !== null) payload["prompt_hash"] = input.promptHash;
    if (input.ttftMs !== null && input.ttftMs !== undefined) payload["ttft_ms"] = input.ttftMs;

    const { draft, issues } = emitOne(payload, input.emitOptions);
    if (draft === null) {
      stats.errors += 1;
      return;
    }
    try {
      await appendReceipts(input.ledgerPath, [draft]);
      stats.recorded += 1;
      stats.totalCostUsd += draft.cost_usd;
      stats.recent.push({
        runId: draft.run_id,
        requestedModel: draft.requested_model,
        actualModel: draft.actual_model,
        costUsd: draft.cost_usd,
        latencyMs: draft.latency_ms,
        status: input.status,
        streamed: input.streamed,
        at: draft.ts,
      });
      if (stats.recent.length > 50) stats.recent.shift();
    } catch (err) {
      stats.errors += 1;
      // Ledger failures are surfaced via stats.errors; the relay is unaffected.
      void issues;
    }
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";

      // Health/stats endpoints (not forwarded upstream, not counted as calls).
      if (method === "GET" && (url === "/_mr/stats" || url === "/_mr/health")) {
        const body = url === "/_mr/stats" ? JSON.stringify(stats) : JSON.stringify({ ok: true, upstream: upstreamBase });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
        return;
      }

      stats.calls += 1;

      if (method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "mr proxy: only POST /v1/chat/completions is forwarded" } }));
        return;
      }

      if (url !== "/v1/chat/completions" && url !== "/chat/completions") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `mr proxy: no route for ${method} ${url}` } }));
        return;
      }

      let body: string;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (err) {
        stats.errors += 1;
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
        return;
      }

      const wantsStream = (() => {
        try {
          const parsed: unknown = JSON.parse(body);
          return isPlainObject(parsed) && parsed["stream"] === true;
        } catch {
          return false;
        }
      })();

      try {
        if (wantsStream) {
          await handleStream(req, res, body);
        } else {
          await handleChatCompletions(req, res, body);
        }
      } catch (err) {
        stats.errors += 1;
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;

  return {
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}/v1`,
    stats: () => ({ ...stats, recent: [...stats.recent] }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // Force-close keep-alive sockets so close() always resolves.
        server.closeAllConnections?.();
      }),
  };
}