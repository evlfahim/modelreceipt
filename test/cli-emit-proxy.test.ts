import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli/mr.js";
import { readLedger } from "../src/core/ledger.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

function runCli(args: string[], stdin?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    input: stdin,
    timeout: 15000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("mr emit (end-to-end)", () => {
  let dir: string;
  let ledgerPath: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "mr-emit-test-"));
    ledgerPath = join(dir, "receipts.jsonl");
  }

  it("appends a receipt from a stdin payload and it verifies", async () => {
    await setup();
    const payload = JSON.stringify({
      model: "claude-sonnet-4-5",
      tokens: { fresh_input: 1000, cache_read_input: 0, cache_write_input: 0, reasoning: 0, output: 500 },
      latency_ms: 900,
    });
    const res = runCli(["emit", "--ledger", ledgerPath], payload);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("appended 1 receipt(s)");

    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("valid");
    expect(lines[0]!.receipt?.agent).toBe("mr-emit");
    expect(lines[0]!.receipt?.provider).toBe("anthropic");
    // 1000 @ $3/Mtok + 500 @ $15/Mtok
    expect(lines[0]!.receipt?.cost_usd).toBeCloseTo(0.003 + 0.0075, 6);

    const verify = runCli(["verify", "--ledger", ledgerPath]);
    expect(verify.status).toBe(0);
    expect(verify.stdout).toContain("valid: 1");
  });

  it("stamps --agent onto receipts", async () => {
    await setup();
    const res = runCli(["emit", "--ledger", ledgerPath, "--agent", "my-script"], JSON.stringify({ model: "gpt-5" }));
    expect(res.status).toBe(0);
    const lines = await readLedger(ledgerPath);
    expect(lines[0]!.receipt?.agent).toBe("my-script");
  });

  it("accepts a JSONL batch", async () => {
    await setup();
    const stdin = `${JSON.stringify({ model: "gpt-5" })}\n${JSON.stringify({ model: "o3" })}\n`;
    const res = runCli(["emit", "--ledger", ledgerPath], stdin);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("appended 2 receipt(s)");
    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(2);
  });

  it("dry-run prints counts without writing", async () => {
    await setup();
    const res = runCli(["emit", "--ledger", ledgerPath, "--dry-run"], JSON.stringify({ model: "gpt-5" }));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("dry run");
    expect(res.stdout).not.toContain("appended");
  });

  it("exits 1 on empty stdin", async () => {
    await setup();
    const res = runCli(["emit", "--ledger", ledgerPath], "");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("empty_input");
  });

  it("exits 1 on unparseable stdin", async () => {
    await setup();
    const res = runCli(["emit", "--ledger", ledgerPath], "hello world");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no parseable JSON");
  });

  it("reports issues for payloads without a model but still appends the rest", async () => {
    await setup();
    const stdin = `${JSON.stringify({ model: "gpt-5" })}\n${JSON.stringify({ agent: "x" })}\n`;
    const res = runCli(["emit", "--ledger", ledgerPath], stdin);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("missing_model");
    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(1);
  });

  it("parseArgs handles emit/proxy flags", () => {
    const parsed = parseArgs(["emit", "--agent", "hook", "--ledger", "/tmp/x.jsonl"]);
    expect(parsed.command).toBe("emit");
    expect(parsed.emitAgent).toBe("hook");

    const proxy = parseArgs(["proxy", "--port", "9999", "--upstream", "https://api.example.com"]);
    expect(proxy.command).toBe("proxy");
    expect(proxy.proxyPort).toBe(9999);
    expect(proxy.proxyUpstream).toBe("https://api.example.com");

    expect(parseArgs(["proxy", "--port=1234"]).proxyPort).toBe(1234);
    expect(() => parseArgs(["proxy", "--port", "abc"])).toThrow(/integer/);
  });
});

describe("mr proxy (end-to-end)", () => {
  let dir: string;
  let ledgerPath: string;
  let child: ReturnType<typeof spawn> | null = null;

  afterEach(async () => {
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child?.once("exit", resolve));
      child = null;
    }
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("starts, listens, and shuts down on SIGTERM", async () => {
    dir = await mkdtemp(join(tmpdir(), "mr-proxy-cli-"));
    ledgerPath = join(dir, "receipts.jsonl");

    // The proxy will fail to reach its upstream (no network in tests), but
    // it must still start, serve health, and shut down cleanly.
    child = spawn(
      process.execPath,
      [CLI_PATH, "proxy", "--port", "0", "--upstream", "http://127.0.0.1:9", "--ledger", ledgerPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const proc = child;
    const stdout = await new Promise<string>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`proxy did not start (stdout so far: ${out})`)), 10000);
      proc.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes("press Ctrl+C to stop")) {
          clearTimeout(timer);
          resolve(out);
        }
      });
      proc.stderr!.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      proc.on("exit", () => reject(new Error(`proxy exited early: ${out}`)));
    });
    expect(stdout).toContain("listening on http://127.0.0.1:");
    expect(stdout).toContain("forwarding to: http://127.0.0.1:9");

    const exitPromise = new Promise<number | null>((resolve) => child?.on("exit", resolve));
    child.kill("SIGTERM");
    const code = await exitPromise;
    expect(code).toBe(0);
    child = null;
  });
});