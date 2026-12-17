#!/usr/bin/env node
// Print native tool execution timing per operation for one company.
//
// API mode (default): GET /api/companies/:companyId/telemetry/tool-timings.
//   node scripts/tool-timing-report.mjs --company <id> [--api http://localhost:3100] [--since-hours 24]
//   Token: PAPERCLIP_API_KEY, else the CLI credential for the API origin
//   (PAPERCLIP_AUTH_STORE, else $PAPERCLIP_HOME/auth.json, else ~/.paperclip/auth.json).
// Database mode: --database or DATABASE_URL without --api; runs the same aggregation
//   as server/src/services/tool-timing-report.ts directly against heartbeat_run_events.
// --json prints the raw report instead of a table.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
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
    else if (arg === "--database") options.databaseUrl = value();
    else if (arg === "--since-hours") options.sinceHours = Number(value());
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isFinite(options.sinceHours) || options.sinceHours <= 0 || options.sinceHours > 336) {
    throw new Error("--since-hours must be greater than 0 and at most 336");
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

export function loadToken(apiBase, env = process.env, authPath = resolveAuthStorePath(env)) {
  if (env.PAPERCLIP_API_KEY) return env.PAPERCLIP_API_KEY;
  try {
    const origin = new URL(apiBase).origin;
    const credentials = Object.values(JSON.parse(fs.readFileSync(authPath, "utf8")).credentials ?? {});
    return credentials.find((entry) => entry?.token && entry.apiBase && new URL(entry.apiBase).origin === origin)?.token ?? null;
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

async function fromApi(options) {
  const base = (options.api ?? "http://localhost:3100").replace(/\/$/, "");
  const token = loadToken(base);
  const url = `${base}/api/companies/${encodeURIComponent(options.companyId)}/telemetry/tool-timings?sinceHours=${options.sinceHours}`;
  const response = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${(await response.text()).slice(0, 500)}`);
  return response.json();
}

async function fromDatabase(options) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const postgres = createRequire(path.join(root, "packages/db/package.json"))("postgres");
  const sql = postgres(options.databaseUrl, { max: 1 });
  const now = new Date();
  const since = new Date(now.getTime() - options.sinceHours * 3_600_000);
  try {
    const rows = await sql`
      with spans as (
        select coalesce(payload->>'operation', 'other') as operation, payload->>'outcome' as outcome,
               (payload->>'durationMs')::double precision as duration
        from heartbeat_run_events
        where company_id = ${options.companyId} and created_at >= ${since.toISOString()}::timestamptz
          and event_type = 'run.performance.span' and payload->>'span' = 'tool.execute'
          and jsonb_typeof(payload->'durationMs') = 'number'
      )
      select operation, count(*)::int as calls, count(*) filter (where outcome = 'failed')::int as failed,
             percentile_cont(0.5) within group (order by duration) as p50,
             percentile_cont(0.95) within group (order by duration) as p95,
             avg(duration) as avg, min(duration) as min, max(duration) as max, sum(duration) as total
      from spans group by operation order by total desc, operation asc limit 200`;
    const round = (value) => Math.round(Number(value ?? 0) * 10) / 10;
    const operations = rows.map((row) => ({
      operation: row.operation, calls: row.calls, failed: row.failed,
      errorRate: row.calls > 0 ? Math.round((row.failed / row.calls) * 10_000) / 10_000 : 0,
      p50Ms: round(row.p50), p95Ms: round(row.p95), avgMs: round(row.avg), minMs: round(row.min), maxMs: round(row.max), totalMs: round(row.total),
    }));
    return {
      companyId: options.companyId, sinceHours: options.sinceHours, since: since.toISOString(), generatedAt: now.toISOString(),
      totals: operations.reduce((sum, row) => ({ calls: sum.calls + row.calls, failed: sum.failed + row.failed,
        totalMs: round(sum.totalMs + row.totalMs) }), { calls: 0, failed: 0, totalMs: 0 }),
      operations,
    };
  } finally {
    await sql.end();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.companyId) {
    console.log("Usage: node scripts/tool-timing-report.mjs --company <id> [--api <url> | --database <url>] [--since-hours 24] [--json]");
    process.exit(options.help ? 0 : 1);
  }
  if (!options.api && !options.databaseUrl && process.env.DATABASE_URL) options.databaseUrl = process.env.DATABASE_URL;
  const report = options.databaseUrl && !options.api ? await fromDatabase(options) : await fromApi(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
