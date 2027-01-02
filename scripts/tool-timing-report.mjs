#!/usr/bin/env node
// Print native tool execution timing per operation for one company, from
// GET /api/companies/:companyId/telemetry/tool-timings.
//   node scripts/tool-timing-report.mjs --company <id> [--api http://localhost:3100] [--since-hours 24] [--json]
// Token: PAPERCLIP_API_KEY, else the CLI credential saved for the API base
// (PAPERCLIP_AUTH_STORE, else $PAPERCLIP_HOME/auth.json, else ~/.paperclip/auth.json).
// The server owns the aggregation; this script only fetches and formats it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function parseArgs(argv) {
  const options = { sinceHours: 24, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === "--company") options.companyId = value();
    else if (arg === "--api") options.api = value();
    else if (arg === "--since-hours") options.sinceHours = Number(value());
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isFinite(options.sinceHours) || options.sinceHours <= 0) {
    throw new Error("--since-hours must be a number greater than 0");
  }
  return options;
}

export function resolveAuthStorePath(env = process.env) {
  // Same precedence as the CLI (cli/src/client/board-auth.ts and shared home-paths).
  if (env.PAPERCLIP_AUTH_STORE?.trim()) return path.resolve(env.PAPERCLIP_AUTH_STORE.trim());
  const home = env.PAPERCLIP_HOME?.trim();
  const homeDir = home ? path.resolve(home.replace(/^~(?=$|[\\/])/, os.homedir())) : path.join(os.homedir(), ".paperclip");
  return path.join(homeDir, "auth.json");
}

const normalizeApiBase = (value) => value.trim().replace(/\/+$/, "");

export function loadToken(apiBase, env = process.env, authPath = resolveAuthStorePath(env)) {
  if (env.PAPERCLIP_API_KEY) return env.PAPERCLIP_API_KEY;
  try {
    const credentials = Object.values(JSON.parse(fs.readFileSync(authPath, "utf8")).credentials ?? {})
      .filter((entry) => typeof entry?.token === "string" && typeof entry.apiBase === "string");
    // The CLI keys credentials by exact API base; an origin match is only a fallback.
    const exact = credentials.find((entry) => normalizeApiBase(entry.apiBase) === normalizeApiBase(apiBase));
    if (exact) return exact.token;
    const origin = new URL(apiBase).origin;
    const sameOrigin = credentials.filter((entry) => new URL(entry.apiBase).origin === origin);
    return sameOrigin.length === 1 ? sameOrigin[0].token : null;
  } catch {
    return null;
  }
}

const COLUMNS = [
  ["operation", "Operation"], ["calls", "Calls"], ["failed", "Failed"], ["errorRate", "Err%"],
  ["p50Ms", "p50 ms"], ["p95Ms", "p95 ms"], ["avgMs", "avg ms"], ["minMs", "min ms"], ["maxMs", "max ms"], ["totalMs", "total ms"],
];

export function formatReport(report) {
  const cell = (row, key) => key === "errorRate" ? (row.errorRate * 100).toFixed(1) : String(row[key]);
  const rows = report.operations.map((row) => COLUMNS.map(([key]) => cell(row, key)));
  const header = COLUMNS.map(([, label]) => label);
  const widths = header.map((label, column) => Math.max(label.length, ...rows.map((row) => row[column].length)));
  const line = (cells) => cells.map((value, column) => column === 0 ? value.padEnd(widths[column]) : value.padStart(widths[column])).join("  ");
  return [
    `Tool timings for company ${report.companyId}, last ${report.sinceHours}h (since ${report.since})`,
    `${report.totals.calls} calls, ${report.totals.failed} failed, ${report.totals.totalMs} ms total`,
    "",
    line(header),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...rows.map(line),
  ].join("\n");
}

export async function fetchReport(options, fetchImpl = fetch, env = process.env) {
  const base = normalizeApiBase(options.api ?? env.PAPERCLIP_API_URL ?? "http://localhost:3100");
  const token = loadToken(base, env);
  const url = `${base}/api/companies/${encodeURIComponent(options.companyId)}/telemetry/tool-timings?sinceHours=${options.sinceHours}`;
  const response = await fetchImpl(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${(await response.text()).slice(0, 500)}`);
  return response.json();
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.companyId) {
    console.log("Usage: node scripts/tool-timing-report.mjs --company <id> [--api <url>] [--since-hours 24] [--json]");
    process.exit(options.help ? 0 : 1);
  }
  const report = await fetchReport(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
