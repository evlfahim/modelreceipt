import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli/mr.js";
import { readLedger } from "../src/core/ledger.js";

const CLI_PATH = fileURLToPath(new URL("../dist/src/cli/mr.js", import.meta.url));

function runCli(args: string[], cwd?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    cwd,
    timeout: 20000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("mr run argument parsing", () => {
  it("captures the command after --", () => {
    const parsed = parseArgs(["run", "--", "echo", "hello", "world"]);
    expect(parsed.command).toBe("run");
    expect(parsed.runCommand).toBe("echo hello world");
  });

  it("tolerates a missing -- separator", () => {
    const parsed = parseArgs(["run", "npm", "test"]);
    expect(parsed.runCommand).toBe("npm test");
  });

  it("parses --tests and --model", () => {
    const parsed = parseArgs(["run", "--tests", "npm test", "--model", "gpt-5", "--", "agent", "go"]);
    expect(parsed.runTests).toBe("npm test");
    expect(parsed.runModel).toBe("gpt-5");
    expect(parsed.runCommand).toBe("agent go");
  });

  it("supports --tests= and --model= forms", () => {
    const parsed = parseArgs(["run", "--tests=npm test", "--model=gpt-5", "--", "true"]);
    expect(parsed.runTests).toBe("npm test");
    expect(parsed.runModel).toBe("gpt-5");
  });
});

describe("mr run (end-to-end)", () => {
  let dir: string;
  let ledgerPath: string;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  async function setup(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "mr-run-test-"));
    ledgerPath = join(dir, "receipts.jsonl");
    return dir;
  }

  it("runs a command, appends a valid outcome receipt, and exits 0", async () => {
    const cwd = await setup();
    const res = runCli(["run", "--ledger", ledgerPath, "--", "node -e \"process.exit(0)\""], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("mr run:");
    expect(res.stdout).toContain("status:  success");
    expect(res.stdout).toContain("appended to");

    const lines = await readLedger(ledgerPath);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("valid");
    const receipt = lines[0]!.receipt!;
    expect(receipt.agent).toBe("mr-run");
    expect(receipt.outcome.status).toBe("success");
    expect(receipt.outcome.exit_code).toBe(0);
    expect(receipt.outcome.wall_time_ms).toBeGreaterThanOrEqual(0);
    expect(receipt.outcome.tests).toBeNull();
    // Outside a git repo: git fields are null, not errors.
    expect(receipt.git_sha).toBeNull();
    expect(receipt.outcome.git_diff).toBeNull();

    const verify = runCli(["verify", "--ledger", ledgerPath]);
    expect(verify.status).toBe(0);
    expect(verify.stdout).toContain("valid: 1");
  });

  it("propagates a failing command's exit code but still records the receipt", async () => {
    const cwd = await setup();
    const res = runCli(["run", "--ledger", ledgerPath, "--", "node -e \"process.exit(3)\""], cwd);
    expect(res.status).toBe(3);
    expect(res.stdout).toContain("status:  failure");

    const lines = await readLedger(ledgerPath);
    expect(lines[0]!.receipt?.outcome.status).toBe("failure");
    expect(lines[0]!.receipt?.outcome.exit_code).toBe(3);
  });

  it("runs --tests and records parsed test counts", async () => {
    const cwd = await setup();
    // A test script that prints a vitest-style summary and exits 0.
    const { writeFileSync } = await import("node:fs");
    const scriptPath = join(cwd, "fake-tests.mjs");
    writeFileSync(scriptPath, "console.log('Tests  2 passed | 1 failed (3)');\n");
    const res = runCli(
      ["run", "--ledger", ledgerPath, "--tests", `node ${scriptPath}`, "--", "true"],
      cwd,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("tests:   2 passed, 1 failed of 3");

    const lines = await readLedger(ledgerPath);
    const outcome = lines[0]!.receipt!.outcome;
    expect(outcome.tests).not.toBeNull();
    expect(outcome.tests!.passed).toBe(2);
    expect(outcome.tests!.failed).toBe(1);
    expect(outcome.tests!.total).toBe(3);
    expect(outcome.tests!.command).toBe(`node ${scriptPath}`);
  });

  it("captures git diff before/after inside a repo", async () => {
    const cwd = await setup();
    // Init a repo with one commit, then have the wrapped command add a change.
    const git = (args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "test"]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(cwd, "a.txt"), "one\n");
    git(["add", "a.txt"]);
    git(["commit", "-qm", "init"]);

    const res = runCli(
      ["run", "--ledger", ledgerPath, "--", "node -e \"require('fs').appendFileSync('a.txt','two\\nthree\\n')\""],
      cwd,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/before: not captured|before: 0 file/);
    expect(res.stdout).toMatch(/after: 1 file\(s\), \+2\/-0/);

    const lines = await readLedger(ledgerPath);
    const receipt = lines[0]!.receipt!;
    expect(receipt.git_sha).toMatch(/^[0-9a-f]{7,40}$/);
    expect(receipt.outcome.git_diff).toEqual({ files: 1, insertions: 2, deletions: 0 });
  });

  it("errors when no command is given", async () => {
    const cwd = await setup();
    const res = runCli(["run", "--ledger", ledgerPath], cwd);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("missing command");
  });
});