#!/usr/bin/env node
/**
 * Cursor hook script for ModelReceipt.
 *
 * Wire this into Cursor's hooks config (Settings → Features → Hooks, or
 * `.cursor/hooks.json`) so that every completed chat completion is piped
 * into `mr emit`:
 *
 *   {
 *     "version": 1,
 *     "hooks": {
 *       "afterChatCompletion": [
 *         { "command": "node /path/to/modelreceipt/scripts/cursor-hook.mjs" }
 *       ]
 *     }
 *   }
 *
 * The hook receives the chat-completion event on stdin (Cursor's shape:
 * { chatStatus, cursorVersion, model, tokens|usage, ... }). This script
 * normalises it into an `mr emit` payload — stamping agent="cursor",
 * mapping Cursor's token fields onto the receipt token split, hashing the
 * prompt (never storing it) — and pipes it into `mr emit`.
 *
 * It can also be used standalone:
 *   cat cursor-event.json | node scripts/cursor-hook.mjs [--mr <path>] [--ledger <path>]
 *
 * Zero runtime dependencies: it shells out to the built `mr` CLI (or the
 * `mr` on PATH) and never touches the network itself.
 */

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/** Locates the built mr CLI: --mr path, repo build, or PATH. */
function findMrCli(explicit) {
  if (explicit !== undefined) return explicit;
  const candidates = [
    // Built CLI next to this script (scripts/ -> dist/src/cli/mr.js).
    resolve(SCRIPT_DIR, "..", "dist", "src", "cli", "mr.js"),
    // Installed package bin.
    resolve(SCRIPT_DIR, "..", "node_modules", ".bin", "mr"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "mr"; // fall back to PATH
}

/** sha256 hex of a string. */
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Maps a Cursor hook event into an `mr emit` payload.
 * Exported for tests.
 */
export function cursorEventToEmitPayload(event) {
  if (!isPlainObject(event)) return null;

  const model = typeof event.model === "string" && event.model.trim() !== "" ? event.model : null;
  if (model === null) return null;

  const payload = {
    agent: "cursor",
    model,
    actual_model:
      typeof event.actual_model === "string" && event.actual_model.trim() !== ""
        ? event.actual_model
        : model,
    latency_ms:
      typeof event.latency_ms === "number" && event.latency_ms >= 0 ? event.latency_ms : undefined,
    ttft_ms:
      typeof event.ttft_ms === "number" && event.ttft_ms >= 0 ? event.ttft_ms : undefined,
    retries: typeof event.retries === "number" && event.retries >= 0 ? event.retries : 0,
  };

  // Tokens: accept the receipt split, OpenAI usage, or Cursor's own fields.
  // Cursor reports cached_tokens as a flat field; OpenAI nests it under
  // prompt_tokens_details.cached_tokens.
  const tokens = isPlainObject(event.tokens) ? event.tokens : isPlainObject(event.usage) ? event.usage : null;
  if (tokens !== null) {
    const details = isPlainObject(tokens.prompt_tokens_details) ? tokens.prompt_tokens_details : null;
    const cached =
      tokens.cache_read_input ??
      tokens.cached_tokens ??
      (details !== null ? details.cached_tokens : undefined) ??
      0;
    const fresh = tokens.fresh_input ?? tokens.prompt_tokens ?? tokens.input_tokens ?? 0;
    const output = tokens.output ?? tokens.completion_tokens ?? tokens.output_tokens ?? 0;
    const reasoning = tokens.reasoning ?? tokens.reasoning_tokens ?? 0;
    payload.tokens = {
      fresh_input: fresh,
      cache_read_input: cached,
      cache_write_input: tokens.cache_write_input ?? 0,
      reasoning,
      output,
    };
  }

  // Prompt: hash it, never store the text (privacy by default).
  const prompt = typeof event.prompt === "string" ? event.prompt : null;
  if (prompt !== null && prompt !== "") {
    payload.prompt_hash = sha256Hex(prompt);
  }

  if (typeof event.git_sha === "string" && /^[0-9a-f]{7,40}$/.test(event.git_sha)) {
    payload.git_sha = event.git_sha;
  }
  if (typeof event.run_id === "string" && event.run_id !== "") {
    payload.run_id = event.run_id;
  }

  // Drop undefined keys so JSON stays clean.
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) delete payload[key];
  }
  return payload;
}

function readStdin() {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

async function main() {
  const args = process.argv.slice(2);
  let mrCli;
  let ledgerPath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mr" && args[i + 1] !== undefined) {
      mrCli = args[i + 1];
      i += 1;
    } else if (args[i].startsWith("--mr=")) {
      mrCli = args[i].slice("--mr=".length);
    } else if (args[i] === "--ledger" && args[i + 1] !== undefined) {
      ledgerPath = args[i + 1];
      i += 1;
    } else if (args[i].startsWith("--ledger=")) {
      ledgerPath = args[i].slice("--ledger=".length);
    }
  }

  const cli = findMrCli(mrCli);
  const raw = await readStdin();

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    process.stderr.write("cursor-hook: stdin is not valid JSON; nothing to record\n");
    process.exitCode = 1;
    return;
  }

  const payload = cursorEventToEmitPayload(event);
  if (payload === null) {
    process.stderr.write("cursor-hook: event has no usable model field; nothing to record\n");
    process.exitCode = 1;
    return;
  }

  const emitArgs = ["emit", "--agent", "cursor"];
  if (ledgerPath !== undefined) emitArgs.push("--ledger", ledgerPath);

  const child = spawn(process.execPath, [cli, ...emitArgs], { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  child.on("exit", (code) => {
    process.exitCode = code ?? 0;
  });
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`cursor-hook: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}