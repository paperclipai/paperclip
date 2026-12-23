import {
  PerformanceObserver,
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
  type IntervalHistogram,
} from "node:perf_hooks";
import type { RequestHandler } from "express";
import {
  databaseStatementCount,
  dedicatedDbConnectionStats,
  type Db,
  type DedicatedDbConnectionStats,
} from "@paperclipai/db";
import { readBuildCommit } from "../build-commit.js";
import { getStartupTracer } from "../instrumentation.js";
import { logger } from "../middleware/logger.js";
import { getPaperclipScriptWorkerPoolStats } from "./native-runtime/run-paperclip-script-worker-pool.js";
import {
  formatTableLabel,
  normalizeApplicationName,
  normalizeContentions,
  queryPgRuntimeCatalog,
  queryPgUserTableStats,
  roundMetric,
  toNonNegNumber,
  type RawPgRuntimeRow,
  type RawPgTableStatRow,
  type RuntimePerfContention,
  type RuntimePerfContentionKind,
} from "./runtime-perf-pg-queries.js";
import { activeServerMetrics, readLinuxMainThreadCpuMs } from "./server-metrics.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

export {
  normalizeApplicationName,
  type RawPgRuntimeRow,
  type RawPgTableStatRow,
  type RuntimePerfContention,
  type RuntimePerfContentionKind,
};

export const RUNTIME_PERF_SCHEMA = "paperclip.runtime-perf.v1";
export const RUNTIME_PERF_INTERVAL_ENV = "PAPERCLIP_RUNTIME_PERF_INTERVAL_MS";
export const DEFAULT_RUNTIME_PERF_INTERVAL_MS = 30_000;
export const MIN_RUNTIME_PERF_INTERVAL_MS = 5_000;
export const MAX_RUNTIME_PERF_INTERVAL_MS = 3_600_000;
export const DEFAULT_RUNTIME_PERF_IDLE_WINDOW_MS = 60_000;
export const DEFAULT_RUNTIME_PERF_CACHE_TTL_MS = 5_000;
const EVENT_LOOP_DELAY_RESOLUTION_MS = 20;
const MAX_TOP_TABLES_JSON = 15;
const MAX_TOP_TABLES_OTEL = 10;
const OTEL_TABLE_SEQ_TUP_READ_THRESHOLD = 1_000;
const OTEL_TABLE_IDX_TUP_FETCH_THRESHOLD = 5_000;
const OTEL_TABLE_DEAD_TUP_THRESHOLD = 10_000;

export const RUNTIME_PERF_SNAPSHOT_ALLOWLIST = [
  "perf.node.event_loop_delay_p99_ms",
  "perf.node.event_loop_utilization",
  "perf.node.process_cpu",
  "perf.node.main_thread_cpu",
  "perf.node.rss_bytes",
  "perf.node.heap_used_bytes",
  "perf.node.gc_pause_ms",
  "perf.node.gc_pause_pct",
  "perf.node.gc_count",
  "perf.node.script_spawns_per_sec",
  "perf.node.script_pool_hits",
  "perf.node.script_pool_misses",
  "perf.node.script_pool_idle",
  "perf.db.statements_per_sec",
  "perf.pg.xact_per_sec",
  "perf.pg.tup_returned_per_sec",
  "perf.pg.tup_fetched_per_sec",
  "perf.pg.cache_hit_ratio",
  "perf.pg.active_connections",
  "perf.pg.idle_connections",
  "perf.pg.idle_in_tx_count",
  "perf.pg.idle_in_tx_max_sec",
  "perf.pg.lock_waiters_count",
  "perf.pg.lock_wait_max_sec",
  "perf.pg.autovacuum_active_count",
  "perf.pg.autovacuum_max_sec",
  "perf.pg.dedicated_in_use",
  "perf.pg.dedicated_waiting",
  "perf.pg.dedicated_limit",
] as const;

export const RUNTIME_PERF_TABLE_SCAN_ALLOWLIST = [
  "perf.pg.table",
  "perf.pg.seq_scans",
  "perf.pg.seq_tup_read",
  "perf.pg.seq_tup_read_per_sec",
  "perf.pg.idx_scans",
  "perf.pg.idx_tup_fetch",
  "perf.pg.rows_per_idx_scan",
  "perf.pg.n_tup_ins",
  "perf.pg.n_tup_upd",
  "perf.pg.n_tup_del",
  "perf.pg.n_dead_tup",
] as const;

export const RUNTIME_PERF_LOCK_CONTENTION_ALLOWLIST = [
  "perf.pg.contention_kind",
  "perf.pg.application_name",
  "perf.pg.wait_event",
  "perf.pg.table",
  "perf.pg.wait_sec",
  "perf.pg.waiter_count",
] as const;

const SNAPSHOT_ALLOWLIST_SET = new Set<string>(RUNTIME_PERF_SNAPSHOT_ALLOWLIST);
const TABLE_SCAN_ALLOWLIST_SET = new Set<string>(RUNTIME_PERF_TABLE_SCAN_ALLOWLIST);
const LOCK_CONTENTION_ALLOWLIST_SET = new Set<string>(RUNTIME_PERF_LOCK_CONTENTION_ALLOWLIST);

const PROBE_PATHS = new Set([
  "/liveness",
  "/ready",
  "/health",
  "/instance/task-drain",
  "/instance/task-drain/status",
  "/api/liveness",
  "/api/ready",
  "/api/health",
  "/api/instance/task-drain",
  "/api/instance/task-drain/status",
]);

export interface RuntimePerfTableScanMetrics {
  table: string;
  seqScans: number;
  seqTupRead: number;
  seqTupReadPerSec: number;
  idxScans: number;
  idxTupFetch: number;
  rowsPerIdxScan: number;
  nTupIns: number;
  nTupUpd: number;
  nTupDel: number;
  nDeadTup: number;
}

export interface RuntimePerfNodeMetrics {
  eventLoopDelayP99Ms: number;
  eventLoopUtilization: number;
  processCpu: number;
  mainThreadCpu: number | null;
  rssBytes: number;
  heapUsedBytes: number;
  gcPauseMs: number;
  gcPausePct: number;
  gcCount: number;
  scriptSpawnsPerSec: number;
  scriptPoolHits: number;
  scriptPoolMisses: number;
  scriptPoolIdle: number;
  dbStatementsPerSec: number;
}

export interface RuntimePerfPostgresMetrics {
  xactPerSec: number;
  tupReturnedPerSec: number;
  tupFetchedPerSec: number;
  cacheHitRatio: number;
  activeConnections: number;
  idleConnections: number;
  idleInTxCount: number;
  idleInTxMaxSec: number;
  lockWaitersCount: number;
  lockWaitMaxSec: number;
  autovacuumActiveCount: number;
  autovacuumMaxSec: number;
  dedicatedInUse: number;
  dedicatedWaiting: number;
  dedicatedLimit: number;
}

export interface RuntimePerfDiagnosticsSnapshot {
  schema: typeof RUNTIME_PERF_SCHEMA;
  sampledAt: string;
  buildRevision: string | null;
  windowMs: number;
  node: RuntimePerfNodeMetrics;
  postgres: RuntimePerfPostgresMetrics;
  topTables: RuntimePerfTableScanMetrics[];
  contentions: RuntimePerfContention[];
}

export interface RuntimePerfTracerLike {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> },
  ): {
    setAttribute(key: string, value: unknown): void;
    end(endTime?: unknown): void;
  };
}

export interface RuntimePerfProbes {
  now: () => number;
  wallNow: () => number;
  eventLoopUtilization: (current?: EventLoopUtilization, previous?: EventLoopUtilization) => EventLoopUtilization;
  processCpuMicros: () => number;
  mainThreadCpuMs: () => number | null;
  memoryUsage: () => { rss: number; heapUsed: number };
  statementCount: () => number;
  scriptPoolStats: () => {
    idleCount: number;
    spawns: number;
    poolHits: number;
    poolMisses: number;
  };
  dedicatedConnections: () => DedicatedDbConnectionStats | null;
  isIdleTaskDrainActive: () => boolean;
  trackIdleWork: <T>(work: () => Promise<T>) => Promise<T>;
  getOtlpEndpoint: () => string | undefined;
  getTracer: () => RuntimePerfTracerLike;
  queryPgRuntime: () => Promise<RawPgRuntimeRow | null>;
  queryPgTableStats: () => Promise<RawPgTableStatRow[]>;
}

export interface RuntimePerfTelemetryOptions {
  intervalMs?: number;
  idleWindowMs?: number;
  cacheTtlMs?: number;
  buildRevision?: string | null;
  monitorEventLoop?: boolean;
  observeGc?: boolean;
  startInterval?: boolean;
  probes?: Partial<RuntimePerfProbes>;
}

interface NodeBaseline {
  at: number;
  elu: EventLoopUtilization;
  processCpuMicros: number;
  mainThreadCpuMs: number | null;
  statements: number;
  gcPauseMs: number;
  gcCount: number;
  scriptSpawns: number;
  scriptPoolHits: number;
  scriptPoolMisses: number;
}

interface PgDbCounters {
  xactTotal: number;
  tupReturned: number;
  tupFetched: number;
  blksHit: number;
  blksRead: number;
}

interface PgTableCounters {
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  idxTupFetch: number;
  nTupIns: number;
  nTupUpd: number;
  nTupDel: number;
}

interface SampleCursor {
  node: NodeBaseline;
  pgDb: PgDbCounters | null;
  pgTables: Map<string, PgTableCounters> | null;
}

export function resolveRuntimePerfIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RUNTIME_PERF_INTERVAL_ENV]?.trim();
  if (!raw) return DEFAULT_RUNTIME_PERF_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RUNTIME_PERF_INTERVAL_MS;
  return Math.min(MAX_RUNTIME_PERF_INTERVAL_MS, Math.max(MIN_RUNTIME_PERF_INTERVAL_MS, Math.trunc(parsed)));
}

function emitAllowlistedSpan(
  tracer: RuntimePerfTracerLike,
  spanName: string,
  allowlist: ReadonlySet<string>,
  attributes: Record<string, string | number | boolean | null | undefined>,
): void {
  const filtered: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!allowlist.has(key) || value === null || value === undefined) continue;
    filtered[key] = value;
  }
  const span = tracer.startSpan(spanName, { attributes: filtered });
  for (const [key, value] of Object.entries(filtered)) {
    span.setAttribute(key, value);
  }
  span.end();
}

export class RuntimePerfTelemetry {
  readonly buildRevision: string | null;
  private readonly probes: RuntimePerfProbes;
  private readonly intervalMs: number;
  private readonly idleWindowMs: number;
  private readonly cacheTtlMs: number;
  private readonly periodicEventLoopDelay: IntervalHistogram | null;
  private readonly diagnosticsEventLoopDelay: IntervalHistogram | null;
  private readonly gcObserver: PerformanceObserver | null;

  private gcTotalPauseMs = 0;
  private gcTotalCount = 0;
  private lastActivityAtMs = 0;
  private lastObservedStatementCount: number;
  private excludedStatementDelta = 0;
  private inFlightExcludedRequests = 0;
  private periodicCursor: SampleCursor;
  private diagnosticsCursor: SampleCursor;

  private cachedDiagnostics: { value: RuntimePerfDiagnosticsSnapshot; expiresAtMs: number } | null = null;
  private inFlightDiagnostics: Promise<RuntimePerfDiagnosticsSnapshot> | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private stopped = false;

  constructor(db: Db | null, options: RuntimePerfTelemetryOptions = {}) {
    const defaultProbes: RuntimePerfProbes = {
      now: () => performance.now(),
      wallNow: () => Date.now(),
      eventLoopUtilization: (current, previous) => performance.eventLoopUtilization(current, previous),
      processCpuMicros: () => {
        const usage = process.cpuUsage();
        return usage.user + usage.system;
      },
      mainThreadCpuMs: readLinuxMainThreadCpuMs,
      memoryUsage: () => {
        const mem = process.memoryUsage();
        return { rss: mem.rss, heapUsed: mem.heapUsed };
      },
      statementCount: databaseStatementCount,
      scriptPoolStats: () => {
        const stats = getPaperclipScriptWorkerPoolStats();
        return {
          idleCount: stats.idleCount,
          spawns: stats.spawns,
          poolHits: stats.poolHits,
          poolMisses: stats.poolMisses,
        };
      },
      dedicatedConnections: () => (db ? dedicatedDbConnectionStats(db) : null),
      isIdleTaskDrainActive,
      trackIdleWork: (work) => trackIdleWork(work()),
      getOtlpEndpoint: () => process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || undefined,
      getTracer: () => getStartupTracer("paperclip.runtime_perf"),
      queryPgRuntime: async () => {
        if (!db) return null;
        try {
          return await queryPgRuntimeCatalog(db);
        } finally {
          this.recordExcludedStatements(1);
        }
      },
      queryPgTableStats: async () => {
        if (!db) return [];
        try {
          return await queryPgUserTableStats(db);
        } finally {
          this.recordExcludedStatements(1);
        }
      },
    };

    this.probes = { ...defaultProbes, ...options.probes };
    this.buildRevision = options.buildRevision === undefined ? readBuildCommit() : options.buildRevision;
    this.intervalMs = options.intervalMs ?? resolveRuntimePerfIntervalMs();
    this.idleWindowMs = options.idleWindowMs ?? DEFAULT_RUNTIME_PERF_IDLE_WINDOW_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_RUNTIME_PERF_CACHE_TTL_MS;
    this.lastObservedStatementCount = this.probes.statementCount();

    if (options.monitorEventLoop !== false) {
      this.periodicEventLoopDelay = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
      this.periodicEventLoopDelay.enable();
      this.diagnosticsEventLoopDelay = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
      this.diagnosticsEventLoopDelay.enable();
    } else {
      this.periodicEventLoopDelay = null;
      this.diagnosticsEventLoopDelay = null;
    }

    if (options.observeGc !== false) {
      let observer: PerformanceObserver | null = null;
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            this.gcTotalPauseMs += entry.duration;
            this.gcTotalCount += 1;
          }
        });
        observer.observe({ entryTypes: ["gc"] });
      } catch {
        observer?.disconnect();
        observer = null;
      }
      this.gcObserver = observer;
    } else {
      this.gcObserver = null;
    }

    const initialNode = this.captureNodeBaseline();
    this.periodicCursor = { node: initialNode, pgDb: null, pgTables: null };
    this.diagnosticsCursor = { node: { ...initialNode }, pgDb: null, pgTables: null };

    if (options.startInterval !== false && this.isOtlpEndpointConfigured()) {
      this.intervalTimer = setInterval(() => {
        void this.runPeriodicTick();
      }, this.intervalMs);
      this.intervalTimer.unref();
    }
  }

  private captureNodeBaseline(): NodeBaseline {
    const scriptPool = this.probes.scriptPoolStats();
    return {
      at: this.probes.now(),
      elu: this.probes.eventLoopUtilization(),
      processCpuMicros: this.probes.processCpuMicros(),
      mainThreadCpuMs: this.probes.mainThreadCpuMs(),
      statements: this.probes.statementCount(),
      gcPauseMs: this.gcTotalPauseMs,
      gcCount: this.gcTotalCount,
      scriptSpawns: scriptPool.spawns,
      scriptPoolHits: scriptPool.poolHits,
      scriptPoolMisses: scriptPool.poolMisses,
    };
  }

  isOtlpEndpointConfigured(): boolean {
    return Boolean(this.probes.getOtlpEndpoint()?.trim());
  }

  isPeriodicEmitterActive(): boolean {
    return this.intervalTimer !== null && !this.stopped;
  }

  recordActivity(): void {
    this.lastActivityAtMs = this.probes.wallNow();
  }

  /**
   * Exclude DB statements executed by probes (e.g. `/api/health`) or rejected/unauthenticated
   * requests so they do not keep the sleep-aware telemetry gate open.
   */
  recordExcludedStatements(count: number): void {
    if (count > 0 && Number.isFinite(count)) {
      this.excludedStatementDelta += Math.trunc(count);
    }
  }

  beginExcludedRequest(): void {
    this.inFlightExcludedRequests += 1;
  }

  endExcludedRequest(excludedStatements: number): void {
    this.inFlightExcludedRequests = Math.max(0, this.inFlightExcludedRequests - 1);
    this.recordExcludedStatements(excludedStatements);
  }

  private sampleEventLoopDelayP99Ms(histogram: IntervalHistogram | null): number {
    if (histogram) {
      const p99Ns = histogram.percentile(99);
      histogram.reset();
      if (p99Ns > 0) return roundMetric(p99Ns / 1e6, 3);
    }
    const serverMetrics = activeServerMetrics();
    if (serverMetrics) {
      return serverMetrics.snapshot().eventLoopDelayP99Ms;
    }
    return 0;
  }

  private resetIdlePeriodicBaseline(): void {
    this.periodicCursor.node = this.captureNodeBaseline();
    this.periodicCursor.pgDb = null;
    this.periodicCursor.pgTables = null;
    this.periodicEventLoopDelay?.reset();
  }

  private async collectSnapshotForCursor(
    cursor: SampleCursor,
    histogram: IntervalHistogram | null,
  ): Promise<RuntimePerfDiagnosticsSnapshot> {
    const [pgRuntimeRow, pgTableRows] = await Promise.all([
      this.probes.queryPgRuntime(),
      this.probes.queryPgTableStats(),
    ]);

    const nowNode = this.captureNodeBaseline();
    const prevNode = cursor.node;
    const windowMs = Math.max(1, nowNode.at - prevNode.at);
    const windowSec = windowMs / 1000;

    const mem = this.probes.memoryUsage();
    const scriptPool = this.probes.scriptPoolStats();
    const dedicated = this.probes.dedicatedConnections();

    const deltaGcPauseMs = Math.max(0, nowNode.gcPauseMs - prevNode.gcPauseMs);
    const deltaGcCount = Math.max(0, nowNode.gcCount - prevNode.gcCount);
    const deltaScriptSpawns = Math.max(0, nowNode.scriptSpawns - prevNode.scriptSpawns);
    const deltaScriptHits = Math.max(0, nowNode.scriptPoolHits - prevNode.scriptPoolHits);
    const deltaScriptMisses = Math.max(0, nowNode.scriptPoolMisses - prevNode.scriptPoolMisses);
    const deltaStatements = Math.max(0, nowNode.statements - prevNode.statements);

    const node: RuntimePerfNodeMetrics = {
      eventLoopDelayP99Ms: this.sampleEventLoopDelayP99Ms(histogram),
      eventLoopUtilization: roundMetric(this.probes.eventLoopUtilization(nowNode.elu, prevNode.elu).utilization, 4),
      processCpu: roundMetric(Math.max(0, nowNode.processCpuMicros - prevNode.processCpuMicros) / 1000 / windowMs, 4),
      mainThreadCpu:
        nowNode.mainThreadCpuMs !== null && prevNode.mainThreadCpuMs !== null
          ? roundMetric(Math.max(0, nowNode.mainThreadCpuMs - prevNode.mainThreadCpuMs) / windowMs, 4)
          : null,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      gcPauseMs: roundMetric(deltaGcPauseMs, 3),
      gcPausePct: roundMetric((deltaGcPauseMs / windowMs) * 100, 3),
      gcCount: deltaGcCount,
      scriptSpawnsPerSec: roundMetric(deltaScriptSpawns / windowSec, 3),
      scriptPoolHits: deltaScriptHits,
      scriptPoolMisses: deltaScriptMisses,
      scriptPoolIdle: scriptPool.idleCount,
      dbStatementsPerSec: roundMetric(deltaStatements / windowSec, 2),
    };

    let xactPerSec = 0;
    let tupReturnedPerSec = 0;
    let tupFetchedPerSec = 0;
    let cacheHitRatio = 1;
    let contentions: RuntimePerfContention[] = [];

    if (pgRuntimeRow) {
      const currentPgDb: PgDbCounters = {
        xactTotal: toNonNegNumber(pgRuntimeRow.xact_total),
        tupReturned: toNonNegNumber(pgRuntimeRow.tup_returned),
        tupFetched: toNonNegNumber(pgRuntimeRow.tup_fetched),
        blksHit: toNonNegNumber(pgRuntimeRow.blks_hit),
        blksRead: toNonNegNumber(pgRuntimeRow.blks_read),
      };
      if (cursor.pgDb) {
        const deltaXact = Math.max(0, currentPgDb.xactTotal - cursor.pgDb.xactTotal);
        const deltaTupReturned = Math.max(0, currentPgDb.tupReturned - cursor.pgDb.tupReturned);
        const deltaTupFetched = Math.max(0, currentPgDb.tupFetched - cursor.pgDb.tupFetched);
        const deltaBlksHit = Math.max(0, currentPgDb.blksHit - cursor.pgDb.blksHit);
        const deltaBlksRead = Math.max(0, currentPgDb.blksRead - cursor.pgDb.blksRead);
        xactPerSec = roundMetric(deltaXact / windowSec, 2);
        tupReturnedPerSec = roundMetric(deltaTupReturned / windowSec, 2);
        tupFetchedPerSec = roundMetric(deltaTupFetched / windowSec, 2);
        const deltaBlksTotal = deltaBlksHit + deltaBlksRead;
        if (deltaBlksTotal > 0) {
          cacheHitRatio = roundMetric(deltaBlksHit / deltaBlksTotal, 4);
        } else {
          const totalBlks = currentPgDb.blksHit + currentPgDb.blksRead;
          cacheHitRatio = totalBlks > 0 ? roundMetric(currentPgDb.blksHit / totalBlks, 4) : 1;
        }
      } else {
        const totalBlks = currentPgDb.blksHit + currentPgDb.blksRead;
        cacheHitRatio = totalBlks > 0 ? roundMetric(currentPgDb.blksHit / totalBlks, 4) : 1;
      }
      cursor.pgDb = currentPgDb;
      contentions = normalizeContentions(pgRuntimeRow.contentions);
    }

    const postgres: RuntimePerfPostgresMetrics = {
      xactPerSec,
      tupReturnedPerSec,
      tupFetchedPerSec,
      cacheHitRatio,
      activeConnections: toNonNegNumber(pgRuntimeRow?.active_connections),
      idleConnections: toNonNegNumber(pgRuntimeRow?.idle_connections),
      idleInTxCount: toNonNegNumber(pgRuntimeRow?.idle_in_tx_count),
      idleInTxMaxSec: roundMetric(toNonNegNumber(pgRuntimeRow?.idle_in_tx_max_sec), 3),
      lockWaitersCount: toNonNegNumber(pgRuntimeRow?.lock_waiters_count),
      lockWaitMaxSec: roundMetric(toNonNegNumber(pgRuntimeRow?.lock_wait_max_sec), 3),
      autovacuumActiveCount: toNonNegNumber(pgRuntimeRow?.autovacuum_active_count),
      autovacuumMaxSec: roundMetric(toNonNegNumber(pgRuntimeRow?.autovacuum_max_sec), 3),
      dedicatedInUse: dedicated?.inUse ?? 0,
      dedicatedWaiting: dedicated?.waiting ?? 0,
      dedicatedLimit: dedicated?.limit ?? 0,
    };

    const nextPgTables = new Map<string, PgTableCounters>();
    const tableDeltas: RuntimePerfTableScanMetrics[] = [];
    for (const row of pgTableRows) {
      const schemaName = (row.schema_name ?? "public").trim() || "public";
      const tableKey = `${schemaName}\0${row.table_name}`;
      const tableLabel = formatTableLabel(schemaName, row.table_name);
      const current: PgTableCounters = {
        seqScan: toNonNegNumber(row.seq_scan),
        seqTupRead: toNonNegNumber(row.seq_tup_read),
        idxScan: toNonNegNumber(row.idx_scan),
        idxTupFetch: toNonNegNumber(row.idx_tup_fetch),
        nTupIns: toNonNegNumber(row.n_tup_ins),
        nTupUpd: toNonNegNumber(row.n_tup_upd),
        nTupDel: toNonNegNumber(row.n_tup_del),
      };
      nextPgTables.set(tableKey, current);
      const prev = cursor.pgTables?.get(tableKey);
      const seqScans = prev ? Math.max(0, current.seqScan - prev.seqScan) : 0;
      const seqTupRead = prev ? Math.max(0, current.seqTupRead - prev.seqTupRead) : 0;
      const idxScans = prev ? Math.max(0, current.idxScan - prev.idxScan) : 0;
      const idxTupFetch = prev ? Math.max(0, current.idxTupFetch - prev.idxTupFetch) : 0;
      tableDeltas.push({
        table: tableLabel,
        seqScans,
        seqTupRead,
        seqTupReadPerSec: roundMetric(seqTupRead / windowSec, 2),
        idxScans,
        idxTupFetch,
        rowsPerIdxScan: idxScans > 0 ? roundMetric(idxTupFetch / idxScans, 2) : 0,
        nTupIns: prev ? Math.max(0, current.nTupIns - prev.nTupIns) : 0,
        nTupUpd: prev ? Math.max(0, current.nTupUpd - prev.nTupUpd) : 0,
        nTupDel: prev ? Math.max(0, current.nTupDel - prev.nTupDel) : 0,
        nDeadTup: toNonNegNumber(row.n_dead_tup),
      });
    }
    cursor.pgTables = nextPgTables;
    cursor.node = nowNode;

    const topTables = tableDeltas
      .sort((a, b) =>
        (b.seqTupRead + b.idxTupFetch) - (a.seqTupRead + a.idxTupFetch) ||
        b.nDeadTup - a.nDeadTup ||
        a.table.localeCompare(b.table),
      )
      .slice(0, MAX_TOP_TABLES_JSON);

    return {
      schema: RUNTIME_PERF_SCHEMA,
      sampledAt: new Date(this.probes.wallNow()).toISOString(),
      buildRevision: this.buildRevision,
      windowMs: Math.round(windowMs),
      node,
      postgres,
      topTables,
      contentions,
    };
  }

  /**
   * Collect a diagnostics snapshot for `GET /api/diagnostics/perf/runtime` with
   * a 5-second in-memory cache and single-flight coalescing.
   */
  async collectDiagnosticsSnapshot(): Promise<RuntimePerfDiagnosticsSnapshot> {
    const nowWallMs = this.probes.wallNow();
    if (this.cachedDiagnostics && nowWallMs < this.cachedDiagnostics.expiresAtMs) {
      return this.cachedDiagnostics.value;
    }
    if (this.inFlightDiagnostics) {
      return this.inFlightDiagnostics;
    }

    const promise = (async () => {
      try {
        const snapshot = await this.collectSnapshotForCursor(
          this.diagnosticsCursor,
          this.diagnosticsEventLoopDelay,
        );
        this.cachedDiagnostics = {
          value: snapshot,
          expiresAtMs: this.probes.wallNow() + this.cacheTtlMs,
        };
        return snapshot;
      } finally {
        this.inFlightDiagnostics = null;
      }
    })();

    this.inFlightDiagnostics = promise;
    return promise;
  }

  /**
   * Run one sleep-aware periodic OTel telemetry tick.
   * Returns `true` if a snapshot was collected and emitted, `false` if skipped.
   */
  async runPeriodicTick(): Promise<boolean> {
    if (this.stopped || this.tickInFlight) return false;
    if (!this.isOtlpEndpointConfigured()) return false;

    const nowWallMs = this.probes.wallNow();
    if (this.inFlightExcludedRequests === 0) {
      const currentStatements = this.probes.statementCount();
      const rawStatementDelta = Math.max(0, currentStatements - this.lastObservedStatementCount);
      const netExternalStatements = Math.max(0, rawStatementDelta - this.excludedStatementDelta);
      this.excludedStatementDelta = 0;
      this.lastObservedStatementCount = currentStatements;
      if (netExternalStatements > 0) {
        this.lastActivityAtMs = nowWallMs;
      }
    }

    if (
      this.probes.isIdleTaskDrainActive() ||
      this.lastActivityAtMs === 0 ||
      nowWallMs - this.lastActivityAtMs > this.idleWindowMs
    ) {
      this.resetIdlePeriodicBaseline();
      return false;
    }

    this.tickInFlight = true;
    try {
      return await this.probes.trackIdleWork(async () => {
        if (this.stopped || this.probes.isIdleTaskDrainActive()) return false;
        const snapshot = await this.collectSnapshotForCursor(
          this.periodicCursor,
          this.periodicEventLoopDelay,
        );
        if (this.stopped || this.probes.isIdleTaskDrainActive()) return false;
        this.emitSpans(snapshot);
        return true;
      });
    } catch (err) {
      logger.warn({ err }, "runtime perf telemetry periodic tick failed");
      return false;
    } finally {
      this.tickInFlight = false;
    }
  }

  private emitSpans(snapshot: RuntimePerfDiagnosticsSnapshot): void {
    const tracer = this.probes.getTracer();
    emitAllowlistedSpan(tracer, "perf.runtime.snapshot", SNAPSHOT_ALLOWLIST_SET, {
      "perf.node.event_loop_delay_p99_ms": snapshot.node.eventLoopDelayP99Ms,
      "perf.node.event_loop_utilization": snapshot.node.eventLoopUtilization,
      "perf.node.process_cpu": snapshot.node.processCpu,
      "perf.node.main_thread_cpu": snapshot.node.mainThreadCpu,
      "perf.node.rss_bytes": snapshot.node.rssBytes,
      "perf.node.heap_used_bytes": snapshot.node.heapUsedBytes,
      "perf.node.gc_pause_ms": snapshot.node.gcPauseMs,
      "perf.node.gc_pause_pct": snapshot.node.gcPausePct,
      "perf.node.gc_count": snapshot.node.gcCount,
      "perf.node.script_spawns_per_sec": snapshot.node.scriptSpawnsPerSec,
      "perf.node.script_pool_hits": snapshot.node.scriptPoolHits,
      "perf.node.script_pool_misses": snapshot.node.scriptPoolMisses,
      "perf.node.script_pool_idle": snapshot.node.scriptPoolIdle,
      "perf.db.statements_per_sec": snapshot.node.dbStatementsPerSec,
      "perf.pg.xact_per_sec": snapshot.postgres.xactPerSec,
      "perf.pg.tup_returned_per_sec": snapshot.postgres.tupReturnedPerSec,
      "perf.pg.tup_fetched_per_sec": snapshot.postgres.tupFetchedPerSec,
      "perf.pg.cache_hit_ratio": snapshot.postgres.cacheHitRatio,
      "perf.pg.active_connections": snapshot.postgres.activeConnections,
      "perf.pg.idle_connections": snapshot.postgres.idleConnections,
      "perf.pg.idle_in_tx_count": snapshot.postgres.idleInTxCount,
      "perf.pg.idle_in_tx_max_sec": snapshot.postgres.idleInTxMaxSec,
      "perf.pg.lock_waiters_count": snapshot.postgres.lockWaitersCount,
      "perf.pg.lock_wait_max_sec": snapshot.postgres.lockWaitMaxSec,
      "perf.pg.autovacuum_active_count": snapshot.postgres.autovacuumActiveCount,
      "perf.pg.autovacuum_max_sec": snapshot.postgres.autovacuumMaxSec,
      "perf.pg.dedicated_in_use": snapshot.postgres.dedicatedInUse,
      "perf.pg.dedicated_waiting": snapshot.postgres.dedicatedWaiting,
      "perf.pg.dedicated_limit": snapshot.postgres.dedicatedLimit,
    });

    const hotTables = snapshot.topTables
      .filter(
        (table) =>
          table.seqTupRead >= OTEL_TABLE_SEQ_TUP_READ_THRESHOLD ||
          table.idxTupFetch >= OTEL_TABLE_IDX_TUP_FETCH_THRESHOLD ||
          table.nDeadTup >= OTEL_TABLE_DEAD_TUP_THRESHOLD,
      )
      .slice(0, MAX_TOP_TABLES_OTEL);

    for (const table of hotTables) {
      emitAllowlistedSpan(tracer, "perf.pg.table_scan", TABLE_SCAN_ALLOWLIST_SET, {
        "perf.pg.table": table.table,
        "perf.pg.seq_scans": table.seqScans,
        "perf.pg.seq_tup_read": table.seqTupRead,
        "perf.pg.seq_tup_read_per_sec": table.seqTupReadPerSec,
        "perf.pg.idx_scans": table.idxScans,
        "perf.pg.idx_tup_fetch": table.idxTupFetch,
        "perf.pg.rows_per_idx_scan": table.rowsPerIdxScan,
        "perf.pg.n_tup_ins": table.nTupIns,
        "perf.pg.n_tup_upd": table.nTupUpd,
        "perf.pg.n_tup_del": table.nTupDel,
        "perf.pg.n_dead_tup": table.nDeadTup,
      });
    }

    for (const contention of snapshot.contentions) {
      emitAllowlistedSpan(tracer, "perf.pg.lock_contention", LOCK_CONTENTION_ALLOWLIST_SET, {
        "perf.pg.contention_kind": contention.kind,
        "perf.pg.application_name": contention.applicationName,
        "perf.pg.wait_event": contention.waitEvent,
        "perf.pg.table": contention.table,
        "perf.pg.wait_sec": contention.waitSec,
        "perf.pg.waiter_count": contention.waiterCount,
      });
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.gcObserver?.disconnect();
    this.periodicEventLoopDelay?.disable();
    this.diagnosticsEventLoopDelay?.disable();
    this.cachedDiagnostics = null;
  }
}

export function startRuntimePerfTelemetry(
  db: Db,
  options: RuntimePerfTelemetryOptions = {},
): RuntimePerfTelemetry {
  return new RuntimePerfTelemetry(db, options);
}

export function stopRuntimePerfTelemetry(telemetry: RuntimePerfTelemetry): void {
  telemetry.stop();
}

/**
 * Mounted BEFORE `actorMiddleware` to exclude DB statements executed by probes
 * (e.g. `/api/health`) and unauthenticated or rejected requests (including failed
 * bearer-key lookups in `actorMiddleware`) from the sleep-aware statement gate.
 * Never marks the instance active.
 */
export function runtimePerfExcludedStatementMiddleware(telemetry: RuntimePerfTelemetry): RequestHandler {
  return (req, res, next) => {
    const normalizedPath = req.path.replace(/\/$/, "");
    const isProbe = PROBE_PATHS.has(normalizedPath);
    const statementsBefore = databaseStatementCount();
    if (isProbe) telemetry.beginExcludedRequest();
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      const delta = Math.max(0, databaseStatementCount() - statementsBefore);
      if (isProbe) {
        telemetry.endExcludedRequest(delta);
        return;
      }
      const actorAnonymous = req.actor !== undefined && req.actor.type === "none";
      if (res.statusCode >= 400 || actorAnonymous) {
        telemetry.recordExcludedStatements(delta);
      }
    };
    res.once("finish", finalize);
    res.once("close", finalize);
    next();
  };
}

/**
 * Mounted AFTER `actorMiddleware` to record authenticated, non-probe, successful
 * API activity for the sleep-aware telemetry gate.
 */
export function runtimePerfActivityMiddleware(telemetry: RuntimePerfTelemetry): RequestHandler {
  return (req, res, next) => {
    const normalizedPath = req.path.replace(/\/$/, "");
    if (PROBE_PATHS.has(normalizedPath)) {
      next();
      return;
    }
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      const authenticated = Boolean(req.actor && req.actor.type !== "none");
      if (authenticated && res.statusCode < 400) {
        telemetry.recordActivity();
      }
    };
    res.once("finish", finalize);
    res.once("close", finalize);
    next();
  };
}
