import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  actualModelFromResponse,
  promptHashFromRequest,
  requestedModelFromBody,
  startProxy,
  usageFromResponse,
  usageFromSseStream,
} from "../src/core/proxy.js";
import type { ProxyFetch, ProxyServer } from "../src/core/proxy.js";
import { DEFAULT_PRICING_TABLE } from "../src/core/pricing-data.js";
import { readLedger } from "../src/core/ledger.js";

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe("proxy: body helpers", () => {
  it("extracts the requested model from a request body", () => {
    expect(requestedModelFromBody(JSON.stringify({ model: "gpt-5", messages: [] }))).toBe("gpt-5");
    expect(requestedModelFromBody("not json")).toBeNull();
    expect(requestedModelFromBody(JSON.stringify({ messages: [] }))).toBeNull();
  });

  it("extracts the actual model from a response body", () => {
    expect(actualModelFromResponse(JSON.stringify({ model: "gpt-5-mini" }))).toBe("gpt-5-mini");
    expect(actualModelFromResponse("garbage")).toBeNull();
  });

  it("extracts usage from a response body", () => {
    const usage = usageFromResponse(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    expect(usage).toEqual({ prompt_tokens: 10, completion_tokens: 5 });
    expect(usageFromResponse(JSON.stringify({}))).toBeNull();
  });

  it("extracts the last usage from an SSE stream", () => {
    const stream = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"!"}}],"usage":{"prompt_tokens":7,"completion_tokens":3}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    expect(usageFromSseStream(stream)).toEqual({ prompt_tokens: 7, completion_tokens: 3 });
    expect(usageFromSseStream("data: [DONE]")).toBeNull();
  });

  it("hashes request messages for prompt_hash", () => {
    const hash = promptHashFromRequest(JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(promptHashFromRequest(JSON.stringify({ model: "gpt-5" }))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* End-to-end proxy against a mock upstream                            */
/* ------------------------------------------------------------------ */

interface MockUpstreamCall {
  url: string;
  body: string;
  headers: Record<string, string>;
}

function makeMockUpstream(response: { status?: number; body?: string; failTimes?: number }): {
  fetchImpl: ProxyFetch;
  calls: MockUpstreamCall[];
} {
  const calls: MockUpstreamCall[] = [];
  let failures = response.failTimes ?? 0;
  const fetchImpl: ProxyFetch = async (url, init) => {
    calls.push({ url, body: init.body, headers: init.headers });
    if (failures > 0) {
      failures -= 1;
      throw new Error("mock upstream connection refused");
    }
    return {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
      body:
        response.body ??
        JSON.stringify({
          id: "chatcmpl-mock",
          model: "gpt-5-mini",
          choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 30 } },
        }),
    };
  };
  return { fetchImpl, calls };
}

describe("proxy: end-to-end", () => {
  let dir: string;
  let ledgerPath: string;
  let server: ProxyServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function setup(): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "mr-proxy-test-"));
    ledgerPath = join(dir, "receipts.jsonl");
  }

  it("forwards a chat completion and records a receipt", async () => {
    await setup();
    const { fetchImpl, calls } = makeMockUpstream({});
    server = await startProxy({
      upstream: "https://mock.upstream",
      ledgerPath,
      pricingTable: DEFAULT_PRICING_TABLE,
      port: 0,
      fetchImpl,
    });

    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-key" },
      body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json["model"]).toBe("gpt-5-mini");

    // The upstream saw the forwarded call with the auth header.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://mock.upstream/v1/chat/completions");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer test-key");

    // The ledger has one receipt: requested gpt-5, actual gpt-5-mini (silent switch visible).
    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("valid");
    const receipt = lines[0]!.receipt;
    expect(receipt?.agent).toBe("mr-proxy");
    expect(receipt?.requested_model).toBe("gpt-5");
    expect(receipt?.actual_model).toBe("gpt-5-mini");
    expect(receipt?.tokens.fresh_input).toBe(70);
    expect(receipt?.tokens.cache_read_input).toBe(30);
    expect(receipt?.tokens.output).toBe(40);
    expect(receipt?.outcome.status).toBe("success");
    expect(receipt?.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    // Priced on the actual model: gpt-5-mini $0.25/$2, cache read at 0.1x
    // (the cost engine rounds each component to 6 decimals).
    expect(receipt?.cost_usd).toBeCloseTo(70 * 0.25e-6 + 30 * 0.025e-6 + 40 * 2e-6, 5);

    // Stats reflect the call.
    const stats = server.stats();
    expect(stats.calls).toBe(1);
    expect(stats.forwarded).toBe(1);
    expect(stats.recorded).toBe(1);
    expect(stats.errors).toBe(0);
  });

  it("serves stats and health endpoints without forwarding", async () => {
    await setup();
    const { fetchImpl, calls } = makeMockUpstream({});
    server = await startProxy({ upstream: "https://mock.upstream", ledgerPath, port: 0, fetchImpl });

    const statsRes = await fetch(`${server.baseUrl.replace(/\/v1$/, "")}/_mr/stats`);
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as Record<string, unknown>;
    expect(stats["calls"]).toBe(0);

    const healthRes = await fetch(`${server.baseUrl.replace(/\/v1$/, "")}/_mr/health`);
    expect(healthRes.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it("retries a failing upstream once and records retries=1", async () => {
    await setup();
    const { fetchImpl, calls } = makeMockUpstream({ failTimes: 1 });
    server = await startProxy({ upstream: "https://mock.upstream", ledgerPath, pricingTable: DEFAULT_PRICING_TABLE, port: 0, fetchImpl });

    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);

    const lines = await readLedger(ledgerPath);
    expect(lines[0]!.receipt?.retries).toBe(1);
  });

  it("returns 502 and records a failure receipt when the upstream is unreachable", async () => {
    await setup();
    const { fetchImpl } = makeMockUpstream({ failTimes: 10 });
    server = await startProxy({ upstream: "https://mock.upstream", ledgerPath, pricingTable: DEFAULT_PRICING_TABLE, port: 0, fetchImpl });

    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { message: string; run_id: string } };
    expect(body.error.message).toContain("upstream unreachable");

    const lines = await readLedger(ledgerPath);
    expect(lines[0]!.receipt?.outcome.status).toBe("failure");
    expect(server.stats().errors).toBe(1);
  });

  it("relays SSE streams and records usage from the final chunk", async () => {
    await setup();
    const sseBody = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"!"}}],"model":"gpt-5","usage":{"prompt_tokens":12,"completion_tokens":6}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const { fetchImpl } = makeMockUpstream({ body: sseBody });
    server = await startProxy({ upstream: "https://mock.upstream", ledgerPath, pricingTable: DEFAULT_PRICING_TABLE, port: 0, fetchImpl });

    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5", messages: [], stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("data: [DONE]");

    const lines = await readLedger(ledgerPath);
    expect(lines[0]!.receipt?.tokens.fresh_input).toBe(12);
    expect(lines[0]!.receipt?.tokens.output).toBe(6);
    expect(server.stats().recent[0]?.streamed).toBe(true);
  });

  it("rejects non-POST methods and unknown routes", async () => {
    await setup();
    const { fetchImpl } = makeMockUpstream({});
    server = await startProxy({ upstream: "https://mock.upstream", ledgerPath, port: 0, fetchImpl });

    const getRes = await fetch(`${server.baseUrl}/chat/completions`);
    expect(getRes.status).toBe(405);

    const notFound = await fetch(`${server.baseUrl}/v1/embeddings`, { method: "POST", body: "{}" });
    expect(notFound.status).toBe(404);
  });

  it("requires an upstream URL", async () => {
    await expect(
      startProxy({ upstream: "", ledgerPath: join(tmpdir(), "unused.jsonl") }),
    ).rejects.toThrow(/upstream URL is required/);
  });
});