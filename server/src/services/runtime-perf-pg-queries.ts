import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_CONTENTIONS = 10;

export type RuntimePerfContentionKind = "idle_in_transaction" | "lock_wait";

export interface RuntimePerfContention {
  kind: RuntimePerfContentionKind;
  applicationName: string;
  waitEvent: string;
  table: string;
  waitSec: number;
  waiterCount: number;
}

export interface RawPgRuntimeRow {
  xact_total: string | number;
  tup_returned: string | number;
  tup_fetched: string | number;
  blks_hit: string | number;
  blks_read: string | number;
  active_connections: number;
  idle_connections: number;
  idle_in_tx_count: number;
  idle_in_tx_max_sec: number;
  lock_waiters_count: number;
  lock_wait_max_sec: number;
  autovacuum_active_count: number;
  autovacuum_max_sec: number;
  contentions: Array<{
    kind?: string;
    application_name?: string;
    wait_event?: string;
    table_name?: string;
    wait_sec?: number;
    waiter_count?: number;
  }> | null;
}

export interface RawPgTableStatRow {
  schema_name?: string;
  table_name: string;
  seq_scan: string | number;
  seq_tup_read: string | number;
  idx_scan: string | number;
  idx_tup_fetch: string | number;
  n_tup_ins: string | number;
  n_tup_upd: string | number;
  n_tup_del: string | number;
  n_dead_tup: string | number;
}

export const roundMetric = (value: number, digits: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(digits));
};

export const toNonNegNumber = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/** Normalize PostgreSQL application_name by scrubbing UUIDs so OTel cardinality stays bounded. */
export function normalizeApplicationName(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "unknown";
  return trimmed.replace(UUID_RE, "<uuid>").slice(0, 128);
}

export function formatTableLabel(schemaName: string | undefined, tableName: string): string {
  const normalizedSchema = (schemaName ?? "public").trim();
  if (!normalizedSchema || normalizedSchema === "public") return tableName;
  return `${normalizeApplicationName(normalizedSchema)}.${tableName}`;
}

export async function queryPgRuntimeCatalog(db: Db): Promise<RawPgRuntimeRow | null> {
  const rows = asRows<RawPgRuntimeRow>(
    await db.execute(sql`
      WITH db_stats AS (
        SELECT
          COALESCE(xact_commit, 0)::bigint + COALESCE(xact_rollback, 0)::bigint AS xact_total,
          COALESCE(tup_returned, 0)::bigint AS tup_returned,
          COALESCE(tup_fetched, 0)::bigint AS tup_fetched,
          COALESCE(blks_hit, 0)::bigint AS blks_hit,
          COALESCE(blks_read, 0)::bigint AS blks_read
        FROM pg_stat_database
        WHERE datname = current_database()
      ),
      activity AS (
        SELECT
          a.pid,
          a.state,
          a.backend_type,
          a.wait_event_type,
          a.wait_event,
          regexp_replace(
            COALESCE(a.application_name, ''),
            '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
            '<uuid>',
            'gi'
          ) AS application_name,
          GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(a.state_change, a.xact_start, a.query_start, now()))))::double precision AS state_age_sec,
          GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(a.query_start, a.xact_start, a.backend_start, now()))))::double precision AS query_age_sec
        FROM pg_stat_activity a
        WHERE a.datname = current_database()
          AND a.pid <> pg_backend_pid()
      ),
      activity_summary AS (
        SELECT
          COUNT(*) FILTER (WHERE backend_type = 'client backend' AND state = 'active')::int AS active_connections,
          COUNT(*) FILTER (WHERE backend_type = 'client backend' AND state = 'idle')::int AS idle_connections,
          COUNT(*) FILTER (WHERE state IN ('idle in transaction', 'idle in transaction (aborted)'))::int AS idle_in_tx_count,
          COALESCE(MAX(state_age_sec) FILTER (WHERE state IN ('idle in transaction', 'idle in transaction (aborted)')), 0)::double precision AS idle_in_tx_max_sec,
          COUNT(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_waiters_count,
          COALESCE(MAX(state_age_sec) FILTER (WHERE wait_event_type = 'Lock'), 0)::double precision AS lock_wait_max_sec,
          COUNT(*) FILTER (WHERE backend_type = 'autovacuum worker')::int AS autovacuum_active_count,
          COALESCE(MAX(query_age_sec) FILTER (WHERE backend_type = 'autovacuum worker'), 0)::double precision AS autovacuum_max_sec
        FROM activity
      ),
      lock_targets AS (
        SELECT DISTINCT ON (l.pid)
          l.pid,
          COALESCE(c.relname, '') AS relname
        FROM pg_locks l
        LEFT JOIN pg_class c ON c.oid = l.relation
        WHERE NOT l.granted
        ORDER BY l.pid, c.relname NULLS LAST
      ),
      raw_contentions AS (
        SELECT
          CASE
            WHEN a.wait_event_type = 'Lock' AND a.state_age_sec >= 0.5 THEN 'lock_wait'
            WHEN a.state IN ('idle in transaction', 'idle in transaction (aborted)') AND a.state_age_sec >= 2 THEN 'idle_in_transaction'
            ELSE NULL
          END AS kind,
          a.application_name,
          COALESCE(a.wait_event, '') AS wait_event,
          COALESCE(lt.relname, '') AS table_name,
          a.state_age_sec AS wait_sec
        FROM activity a
        LEFT JOIN lock_targets lt ON lt.pid = a.pid
        WHERE (a.wait_event_type = 'Lock' AND a.state_age_sec >= 0.5)
           OR (a.state IN ('idle in transaction', 'idle in transaction (aborted)') AND a.state_age_sec >= 2)
      ),
      grouped_contentions AS (
        SELECT
          kind,
          application_name,
          wait_event,
          table_name,
          MAX(wait_sec)::double precision AS wait_sec,
          COUNT(*)::int AS waiter_count
        FROM raw_contentions
        WHERE kind IS NOT NULL
        GROUP BY kind, application_name, wait_event, table_name
        ORDER BY wait_sec DESC, waiter_count DESC
        LIMIT 10
      )
      SELECT
        d.xact_total::text AS xact_total,
        d.tup_returned::text AS tup_returned,
        d.tup_fetched::text AS tup_fetched,
        d.blks_hit::text AS blks_hit,
        d.blks_read::text AS blks_read,
        s.active_connections,
        s.idle_connections,
        s.idle_in_tx_count,
        s.idle_in_tx_max_sec,
        s.lock_waiters_count,
        s.lock_wait_max_sec,
        s.autovacuum_active_count,
        s.autovacuum_max_sec,
        COALESCE(
          (SELECT json_agg(gc ORDER BY gc.wait_sec DESC, gc.waiter_count DESC) FROM grouped_contentions gc),
          '[]'::json
        ) AS contentions
      FROM db_stats d
      CROSS JOIN activity_summary s
    `),
  );
  return rows[0] ?? null;
}

export async function queryPgUserTableStats(db: Db): Promise<RawPgTableStatRow[]> {
  return asRows<RawPgTableStatRow>(
    await db.execute(sql`
      SELECT
        schemaname::text AS schema_name,
        relname::text AS table_name,
        COALESCE(seq_scan, 0)::text AS seq_scan,
        COALESCE(seq_tup_read, 0)::text AS seq_tup_read,
        COALESCE(idx_scan, 0)::text AS idx_scan,
        COALESCE(idx_tup_fetch, 0)::text AS idx_tup_fetch,
        COALESCE(n_tup_ins, 0)::text AS n_tup_ins,
        COALESCE(n_tup_upd, 0)::text AS n_tup_upd,
        COALESCE(n_tup_del, 0)::text AS n_tup_del,
        COALESCE(n_dead_tup, 0)::text AS n_dead_tup
      FROM pg_stat_user_tables
      ORDER BY schemaname ASC, relname ASC
    `),
  );
}

export function normalizeContentions(rawList: RawPgRuntimeRow["contentions"]): RuntimePerfContention[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const merged = new Map<string, RuntimePerfContention>();
  for (const item of rawList) {
    if (!item) continue;
    const kind: RuntimePerfContentionKind | null =
      item.kind === "lock_wait"
        ? "lock_wait"
        : item.kind === "idle_in_transaction"
          ? "idle_in_transaction"
          : null;
    if (!kind) continue;
    const applicationName = normalizeApplicationName(item.application_name);
    const waitEvent = (item.wait_event ?? "").trim().slice(0, 128);
    const table = (item.table_name ?? "").trim().slice(0, 128);
    const waitSec = roundMetric(toNonNegNumber(item.wait_sec), 3);
    const waiterCount = Math.max(1, Math.trunc(toNonNegNumber(item.waiter_count)));
    const key = `${kind}\0${applicationName}\0${waitEvent}\0${table}`;
    const existing = merged.get(key);
    if (existing) {
      existing.waitSec = Math.max(existing.waitSec, waitSec);
      existing.waiterCount += waiterCount;
    } else {
      merged.set(key, { kind, applicationName, waitEvent, table, waitSec, waiterCount });
    }
  }
  return [...merged.values()]
    .sort((a, b) =>
      b.waitSec - a.waitSec ||
      b.waiterCount - a.waiterCount ||
      a.kind.localeCompare(b.kind) ||
      a.applicationName.localeCompare(b.applicationName) ||
      a.table.localeCompare(b.table),
    )
    .slice(0, MAX_CONTENTIONS);
}
