import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

export const TOOL_TIMING_DEFAULT_SINCE_HOURS = 24;
export const TOOL_TIMING_MAX_SINCE_HOURS = 24 * 14;
const TOOL_TIMING_MAX_OPERATIONS = 200;

export interface ToolTimingRow {
  operation: string;
  calls: number;
  failed: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
}

export interface ToolTimingReport {
  companyId: string;
  sinceHours: number;
  since: string;
  generatedAt: string;
  totals: { calls: number; failed: number; totalMs: number };
  operations: ToolTimingRow[];
}

const round = (value: unknown) => Math.round(Number(value ?? 0) * 10) / 10;

/**
 * The report query. Its span predicates are literals, never parameters, so the
 * planner can match the partial `heartbeat_run_events_tool_execute_span_idx`;
 * keep them textually equal to that index in packages/db.
 */
export function toolTimingQuery(companyId: string, since: Date) {
  return sql`
    with spans as (
      select coalesce(payload->>'operation', 'other') as operation,
             payload->>'outcome' as outcome,
             (payload->>'durationMs')::double precision as duration
      from heartbeat_run_events
      where company_id = ${companyId}
        and created_at >= ${since.toISOString()}::timestamptz
        and event_type = 'run.performance.span' and (payload ->> 'span') = 'tool.execute'
        and jsonb_typeof(payload->'durationMs') = 'number'
    )
    select operation,
           count(*)::int as calls,
           count(*) filter (where outcome = 'failed')::int as failed,
           percentile_cont(0.5) within group (order by duration) as p50,
           percentile_cont(0.95) within group (order by duration) as p95,
           avg(duration) as avg, min(duration) as min, max(duration) as max, sum(duration) as total
    from spans
    group by operation
    order by total desc, operation asc
    limit ${TOOL_TIMING_MAX_OPERATIONS}
  `;
}

/**
 * Per-operation timing of native `tool.execute` spans from the run log.
 * Reads only the company's `run.performance.span` rows in the window; the
 * span payload already carries a closed `operation` vocabulary and no tool
 * arguments or results.
 */
export function toolTimingReportService(db: Db) {
  return {
    async report(companyId: string, options: { sinceHours?: number; now?: Date } = {}): Promise<ToolTimingReport> {
      const sinceHours = options.sinceHours ?? TOOL_TIMING_DEFAULT_SINCE_HOURS;
      const now = options.now ?? new Date();
      const since = new Date(now.getTime() - sinceHours * 3_600_000);
      const result = await db.execute<{
        operation: string; calls: number; failed: number; p50: number; p95: number;
        avg: number; min: number; max: number; total: number;
      }>(toolTimingQuery(companyId, since));
      const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>;
      const operations = rows.map((row): ToolTimingRow => {
        const calls = Number(row.calls ?? 0), failed = Number(row.failed ?? 0);
        return {
          operation: String(row.operation), calls, failed,
          errorRate: calls > 0 ? Math.round((failed / calls) * 10_000) / 10_000 : 0,
          p50Ms: round(row.p50), p95Ms: round(row.p95), avgMs: round(row.avg),
          minMs: round(row.min), maxMs: round(row.max), totalMs: round(row.total),
        };
      });
      return {
        companyId, sinceHours, since: since.toISOString(), generatedAt: now.toISOString(),
        totals: operations.reduce((sum, row) => ({
          calls: sum.calls + row.calls, failed: sum.failed + row.failed, totalMs: round(sum.totalMs + row.totalMs),
        }), { calls: 0, failed: 0, totalMs: 0 }),
        operations,
      };
    },
  };
}
