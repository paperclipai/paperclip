#!/usr/bin/env node
// Runs the calling package's tsc, honoring the repository's low-memory mode.
//
// TypeScript 7 is a native binary, so Node heap flags do not limit it. Each
// checker keeps its own copy of the types, which makes the checker count the
// most useful control a package has over its peak memory.
// scripts/typecheck-low-memory.mjs sets PAPERCLIP_TYPECHECK_LOW_MEMORY=1 so the
// largest programs check on a single thread.
//
// A build that only needs JavaScript sets PAPERCLIP_TSC_EMIT_ONLY=1. That build
// skips type checks and declarations, which use most of the memory of an emit.
// The Docker image uses this mode.
//
// Usage: node ../scripts/run-tsc.mjs [--max-rss-bytes <n>] [tsc arguments]

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOW_MEMORY_VARIABLE = "PAPERCLIP_TYPECHECK_LOW_MEMORY";
export const EMIT_ONLY_VARIABLE = "PAPERCLIP_TSC_EMIT_ONLY";
export const MAX_RSS_VARIABLE = "PAPERCLIP_TSC_MAX_RSS_BYTES";
export const WATCHDOG_TOKEN_VARIABLE = "PAPERCLIP_TSC_WATCHDOG_TOKEN";
export const DEFAULT_MAX_RSS_BYTES = 4 * 1024 ** 3;

const TRIPPED_SLOT = 0;
const PEAK_KB_SLOT = 1;
const FAILED_SLOT = 2;

export function lowMemoryTscArgs(env = process.env) {
  return env[LOW_MEMORY_VARIABLE] === "1" ? ["--singleThreaded"] : [];
}

export function emitOnlyTscArgs(env = process.env) {
  return env[EMIT_ONLY_VARIABLE] === "1"
    ? ["--noCheck", "--declaration", "false", "--declarationMap", "false"]
    : [];
}

export function tscBudgetBytesForCheckers(checkers) {
  const count = Math.max(1, Math.floor(Number(checkers) || 1));
  return Math.round((2.5 * 1024 ** 3 + 1.75 * 1024 ** 3 * count) * 1.2);
}

export function parseMaxRssFlag(args) {
  const tscArgs = [];
  let bytes;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--max-rss-bytes") {
      bytes = Number(args[++i]);
    } else if (arg.startsWith("--max-rss-bytes=")) {
      bytes = Number(arg.slice("--max-rss-bytes=".length));
    } else {
      tscArgs.push(arg);
    }
  }
  return { tscArgs, bytes };
}

export function isValidMaxRssBytes(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0;
}

export function resolveMaxRssBytes(env = process.env, flagBytes) {
  const raw = env[MAX_RSS_VARIABLE];
  if (raw !== undefined && raw !== "" && isValidMaxRssBytes(raw)) return Number(raw);
  if (isValidMaxRssBytes(flagBytes)) return flagBytes;
  return DEFAULT_MAX_RSS_BYTES;
}

const WATCHDOG_SOURCE = `
"use strict";
const { readdirSync, readFileSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const { parentPid, capBytes, pollMs, token, shared } = workerData;
const view = new Int32Array(shared);
const capKb = Math.ceil(capBytes / 1024);
let peakKb = 0;
try {

function directChildren() {
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    Atomics.store(view, ${FAILED_SLOT}, 1);
    return null;
  }
  const children = [];
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let status;
    try {
      status = readFileSync("/proc/" + entry + "/status", "utf8");
    } catch {
      continue;
    }
    const ppid = status.match(/^PPid:\\s+(\\d+)/m);
    if (!ppid || Number(ppid[1]) !== parentPid) continue;
    const rss = status.match(/^VmRSS:\\s+(\\d+)/m);
    children.push({ pid: Number(entry), rssKb: rss ? Number(rss[1]) : 0 });
  }
  return children;
}

function isCompiler(child) {
  let environ;
  try {
    environ = readFileSync("/proc/" + child.pid + "/environ").toString("utf8");
  } catch {
    return null;
  }
  return environ.split("\\u0000").includes("${WATCHDOG_TOKEN_VARIABLE}=" + token);
}

function compilerChildren(children) {
  const matched = children.filter((child) => isCompiler(child));
  if (matched.length > 0) return matched;
  return children.length === 1 && isCompiler(children[0]) === null ? children : [];
}

function poll() {
  const children = directChildren();
  if (children === null) return;
  const mine = compilerChildren(children);
  const rssKb = mine.reduce((sum, child) => sum + child.rssKb, 0);
  if (rssKb > peakKb) peakKb = rssKb;
  if (rssKb > capKb && mine.length > 0) {
    Atomics.store(view, ${PEAK_KB_SLOT}, peakKb);
    Atomics.store(view, ${TRIPPED_SLOT}, 1);
    for (const child of mine) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {}
    }
    return;
  }
  setTimeout(poll, pollMs);
}

poll();
} catch (error) {
  Atomics.store(view, ${FAILED_SLOT}, 1);
}
`;

const DISABLED_WATCHDOG = {
  stop() {},
  failed: () => false,
  tripped: () => false,
  peakBytes: () => 0,
};

function startMemoryWatchdog({ capBytes, token }) {
  if (process.platform !== "linux") return DISABLED_WATCHDOG;
  const shared = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  let worker;
  try {
    worker = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      workerData: { parentPid: process.pid, capBytes, pollMs: 250, token, shared },
    });
  } catch (error) {
    process.stderr.write(`run-tsc: memory cap not enforced (watchdog failed to start: ${error.message})\n`);
    return DISABLED_WATCHDOG;
  }
  worker.on("error", (error) => {
    process.stderr.write(`run-tsc: memory cap not enforced (watchdog stopped: ${error.message})\n`);
  });
  return {
    stop() {
      void worker.terminate();
    },
    failed: () => Atomics.load(new Int32Array(shared), FAILED_SLOT) === 1,
    tripped: () => Atomics.load(new Int32Array(shared), TRIPPED_SLOT) === 1,
    peakBytes: () => Atomics.load(new Int32Array(shared), PEAK_KB_SLOT) * 1024,
  };
}

function reportMemoryCapKill({ capBytes, peakBytes, cwd, args }) {
  const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  process.stderr.write(
    `run-tsc: tsc memory cap exceeded: killed with SIGKILL after ${gib(peakBytes)} observed RSS (cap ${gib(capBytes)}; ` +
      `tsc ${args.join(" ")}; cwd ${cwd}).\n` +
      `Split the program (node scripts/typecheck-low-memory.mjs, or fewer --checkers), or set ` +
      `${MAX_RSS_VARIABLE} higher only if this program legitimately needs more memory.\n`,
  );
}

export function runTsc(args, { cwd = process.cwd(), env = process.env, maxRssBytes } = {}) {
  const { tscArgs, bytes } = parseMaxRssFlag(args);
  const tsc = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
  const capBytes = resolveMaxRssBytes(env, bytes ?? maxRssBytes);
  const token = randomUUID();
  const childEnv = { ...env, [WATCHDOG_TOKEN_VARIABLE]: token };
  const watchdog = startMemoryWatchdog({ capBytes, token });
  const result = spawnSync(process.execPath, [tsc, ...tscArgs, ...lowMemoryTscArgs(env), ...emitOnlyTscArgs(env)], {
    cwd,
    env: childEnv,
    stdio: "inherit",
  });
  watchdog.stop();
  if (watchdog.failed()) {
    process.stderr.write("run-tsc: memory cap not enforced (watchdog stopped unexpectedly)\n");
  }
  if (watchdog.tripped()) {
    reportMemoryCapKill({ capBytes, peakBytes: watchdog.peakBytes(), cwd, args });
    return { status: 1, signal: "SIGKILL" };
  }
  if (result.error) throw result.error;
  return { status: result.status ?? 1, signal: result.signal };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runTsc(process.argv.slice(2)).status;
}
