import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  instanceUserRoles,
} from "@paperclipai/db";
import { createApp } from "../app.js";
import {
  MAX_RUNTIME_PERF_INTERVAL_MS,
  MIN_RUNTIME_PERF_INTERVAL_MS,
  RUNTIME_PERF_LOCK_CONTENTION_ALLOWLIST,
  RUNTIME_PERF_SCHEMA,
  RUNTIME_PERF_SNAPSHOT_ALLOWLIST,
  RUNTIME_PERF_TABLE_SCAN_ALLOWLIST,
  RuntimePerfTelemetry,
  normalizeApplicationName,
  resolveRuntimePerfIntervalMs,
  runtimePerfActivityMiddleware,
  type RawPgRuntimeRow,
  type RawPgTableStatRow,
  type RuntimePerfTracerLike,
} from "../services/runtime-perf-telemetry.js";
import {
  getPaperclipScriptWorkerPoolStats,
  recordScriptWorkerPoolMiss,
  recordScriptWorkerSpawn,
} from "../services/native-runtime/run-paperclip-script-worker-pool.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
  ended: boolean;
}

function createFakeTracer(): { tracer: RuntimePerfTracerLike; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const tracer: RuntimePerfTracerLike = {
    startSpan(name, options) {
      const record: RecordedSpan = {
        name,
        attributes: { ...(options?.attributes ?? {}) },
        ended: false,
      };
      spans.push(record);
      return {
        setAttribute(key, value) {
          record.attributes[key] = value;
        },
        end() {
          record.ended = true;
        },
      };
    },
  };
  return { tracer, spans };
}

describe("runtime-perf-telemetry unit", () => {
  it("normalizes UUIDs in PostgreSQL application_name to <uuid>", () => {
    expect(normalizeApplicationName("paperclip:550e8400-e29b-41d4-a716-446655440000")).toBe(
      "paperclip:<uuid>",
    );
    expect(
      normalizeApplicationName(
        "worker:11111111-2222-3333-4444-555555555555/run:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      ),
    ).toBe("worker:<uuid>/run:<uuid>");
    expect(normalizeApplicationName("   ")).toBe("unknown");
    expect(normalizeApplicationName(null)).toBe("unknown");
  });

  it("exposes spawns, poolHits, and poolMisses alongside existing script pool stats", () => {
    const before = getPaperclipScriptWorkerPoolStats();
    expect(typeof before.idleCount).toBe("number");
    expect(typeof before.totalSpawns).toBe("number");
    expect(typeof before.totalReuses).toBe("number");
    expect(typeof before.spawns).toBe("number");
    expect(typeof before.poolHits).toBe("number");
    expect(typeof before.poolMisses).toBe("number");

    recordScriptWorkerSpawn();
    recordScriptWorkerPoolMiss();
    const after = getPaperclipScriptWorkerPoolStats();
    expect(after.spawns).toBe(before.spawns + 1);
    expect(after.totalSpawns).toBe(before.totalSpawns + 1);
    expect(after.poolMisses).toBe(before.poolMisses + 1);
    expect(after.poolHits).toBe(before.poolHits);
  });

  it("skips DB queries and OTel emission when idle or when OTLP endpoint is unset", async () => {
    let monoMs = 1_000;
    let wallMs = 1_700_000_000_000;
    let pgRuntimeCalls = 0;
    let pgTableCalls = 0;
    let endpoint: string | undefined = "http://127.0.0.1:4318";
    let drainActive = false;
    const { tracer, spans } = createFakeTracer();

    const telemetry = new RuntimePerfTelemetry(null, {
      startInterval: false,
      monitorEventLoop: false,
      observeGc: false,
      idleWindowMs: 60_000,
      probes: {
        now: () => monoMs,
        wallNow: () => wallMs,
        statementCount: () => 10,
        isIdleTaskDrainActive: () => drainActive,
        getOtlpEndpoint: () => endpoint,
        getTracer: () => tracer,
        queryPgRuntime: async () => {
          pgRuntimeCalls += 1;
          return null;
        },
        queryPgTableStats: async () => {
          pgTableCalls += 1;
          return [];
        },
      },
    });

    try {
      // Idle from startup: 0 DB queries, 0 spans.
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(pgRuntimeCalls).toBe(0);
      expect(pgTableCalls).toBe(0);
      expect(spans).toHaveLength(0);

      // Active, but OTLP endpoint is unset: 0 DB queries, 0 spans.
      telemetry.recordActivity();
      endpoint = undefined;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(pgRuntimeCalls).toBe(0);
      expect(pgTableCalls).toBe(0);
      expect(spans).toHaveLength(0);

      // Active and endpoint set, but idle task drain is active: 0 DB queries, 0 spans.
      endpoint = "http://127.0.0.1:4318";
      drainActive = true;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(pgRuntimeCalls).toBe(0);
      expect(pgTableCalls).toBe(0);
      expect(spans).toHaveLength(0);

      // Past idle window (61s since last activity): 0 DB queries, 0 spans.
      drainActive = false;
      monoMs += 61_000;
      wallMs += 61_000;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(pgRuntimeCalls).toBe(0);
      expect(pgTableCalls).toBe(0);
      expect(spans).toHaveLength(0);
    } finally {
      telemetry.stop();
    }
  });

  it("emits exact closed-allowlist OTel spans when active with OTLP endpoint configured", async () => {
    let monoMs = 10_000;
    let wallMs = 1_700_000_000_000;
    let cpuMicros = 100_000;
    let mainThreadMs = 50;
    let statements = 100;
    let scriptStats = { idleCount: 2, spawns: 4, poolHits: 10, poolMisses: 4 };
    let pgRuntimeRow: RawPgRuntimeRow = {
      xact_total: "1000",
      tup_returned: "50000",
      tup_fetched: "25000",
      blks_hit: "9900",
      blks_read: "100",
      active_connections: 3,
      idle_connections: 7,
      idle_in_tx_count: 1,
      idle_in_tx_max_sec: 4.2,
      lock_waiters_count: 2,
      lock_wait_max_sec: 1.75,
      autovacuum_active_count: 1,
      autovacuum_max_sec: 12.5,
      contentions: [
        {
          kind: "lock_wait",
          application_name: "paperclip:550e8400-e29b-41d4-a716-446655440000",
          wait_event: "transactionid",
          table_name: "issues",
          wait_sec: 1.75,
          waiter_count: 1,
        },
        {
          kind: "lock_wait",
          application_name: "paperclip:11111111-2222-3333-4444-555555555555",
          wait_event: "transactionid",
          table_name: "issues",
          wait_sec: 0.9,
          waiter_count: 1,
        },
      ],
    };
    let pgTableRows: RawPgTableStatRow[] = [
      {
        table_name: "issues",
        seq_scan: "10",
        seq_tup_read: "1000",
        idx_scan: "500",
        idx_tup_fetch: "10000",
        n_tup_ins: "20",
        n_tup_upd: "30",
        n_tup_del: "2",
        n_dead_tup: "500",
      },
      {
        table_name: "quiet_table",
        seq_scan: "1",
        seq_tup_read: "50",
        idx_scan: "10",
        idx_tup_fetch: "100",
        n_tup_ins: "1",
        n_tup_upd: "1",
        n_tup_del: "0",
        n_dead_tup: "10",
      },
    ];

    const { tracer, spans } = createFakeTracer();
    const telemetry = new RuntimePerfTelemetry(null, {
      startInterval: false,
      monitorEventLoop: false,
      observeGc: false,
      buildRevision: "a".repeat(40),
      probes: {
        now: () => monoMs,
        wallNow: () => wallMs,
        eventLoopUtilization: () => ({ idle: 100, active: 25, utilization: 0.2 }),
        processCpuMicros: () => cpuMicros,
        mainThreadCpuMs: () => mainThreadMs,
        memoryUsage: () => ({ rss: 200_000_000, heapUsed: 90_000_000 }),
        statementCount: () => statements,
        scriptPoolStats: () => scriptStats,
        dedicatedConnections: () => ({
          limit: 8,
          inUse: 2,
          peakInUse: 3,
          waiting: 1,
          queued: 0,
          waitCount: 0,
          waitMs: 0,
          maxWaitMs: 0,
          reused: 0,
          opened: 2,
          closed: 0,
          overLimit: 0,
          nestedOverLimit: 0,
        }),
        isIdleTaskDrainActive: () => false,
        getOtlpEndpoint: () => "http://127.0.0.1:4318",
        getTracer: () => tracer,
        queryPgRuntime: async () => {
          // Simulate our own telemetry SQL query incrementing statement count and excluding itself.
          statements += 1;
          telemetry.recordExcludedStatements(1);
          return pgRuntimeRow;
        },
        queryPgTableStats: async () => {
          statements += 1;
          telemetry.recordExcludedStatements(1);
          return pgTableRows;
        },
      },
    });

    try {
      // First active tick establishes PG baselines.
      telemetry.recordActivity();
      monoMs += 30_000;
      wallMs += 30_000;
      expect(await telemetry.runPeriodicTick()).toBe(true);
      spans.length = 0;

      // Second tick with real deltas (triggered by external statementCount advance).
      monoMs += 30_000;
      wallMs += 30_000;
      cpuMicros += 6_000_000;
      mainThreadMs += 3_000;
      statements += 300;
      scriptStats = { idleCount: 3, spawns: 7, poolHits: 16, poolMisses: 7 };
      pgRuntimeRow = {
        ...pgRuntimeRow,
        xact_total: "1600",
        tup_returned: "80000",
        tup_fetched: "40000",
        blks_hit: "10850",
        blks_read: "150",
      };
      pgTableRows = [
        {
          table_name: "issues",
          seq_scan: "25",
          seq_tup_read: "4000",
          idx_scan: "600",
          idx_tup_fetch: "16000",
          n_tup_ins: "50",
          n_tup_upd: "80",
          n_tup_del: "5",
          n_dead_tup: "1200",
        },
        {
          table_name: "quiet_table",
          seq_scan: "2",
          seq_tup_read: "100",
          idx_scan: "15",
          idx_tup_fetch: "200",
          n_tup_ins: "2",
          n_tup_upd: "2",
          n_tup_del: "0",
          n_dead_tup: "15",
        },
      ];

      expect(await telemetry.runPeriodicTick()).toBe(true);

      const snapshotSpans = spans.filter((s) => s.name === "perf.runtime.snapshot");
      const tableSpans = spans.filter((s) => s.name === "perf.pg.table_scan");
      const contentionSpans = spans.filter((s) => s.name === "perf.pg.lock_contention");

      expect(snapshotSpans).toHaveLength(1);
      expect(snapshotSpans[0]!.ended).toBe(true);
      expect(Object.keys(snapshotSpans[0]!.attributes).sort()).toEqual(
        [...RUNTIME_PERF_SNAPSHOT_ALLOWLIST].sort(),
      );
      expect(snapshotSpans[0]!.attributes).toMatchObject({
        "perf.node.event_loop_utilization": 0.2,
        "perf.node.process_cpu": 0.2,
        "perf.node.main_thread_cpu": 0.1,
        "perf.node.rss_bytes": 200_000_000,
        "perf.node.heap_used_bytes": 90_000_000,
        "perf.node.script_spawns_per_sec": 0.1,
        "perf.node.script_pool_hits": 6,
        "perf.node.script_pool_misses": 3,
        "perf.node.script_pool_idle": 3,
        "perf.pg.xact_per_sec": 20,
        "perf.pg.tup_returned_per_sec": 1000,
        "perf.pg.tup_fetched_per_sec": 500,
        "perf.pg.cache_hit_ratio": 0.95,
        "perf.pg.active_connections": 3,
        "perf.pg.idle_connections": 7,
        "perf.pg.idle_in_tx_count": 1,
        "perf.pg.idle_in_tx_max_sec": 4.2,
        "perf.pg.lock_waiters_count": 2,
        "perf.pg.lock_wait_max_sec": 1.75,
        "perf.pg.autovacuum_active_count": 1,
        "perf.pg.autovacuum_max_sec": 12.5,
        "perf.pg.dedicated_in_use": 2,
        "perf.pg.dedicated_waiting": 1,
        "perf.pg.dedicated_limit": 8,
      });

      // Only "issues" crossed the table scan threshold; "quiet_table" was filtered out.
      expect(tableSpans).toHaveLength(1);
      expect(tableSpans[0]!.ended).toBe(true);
      expect(Object.keys(tableSpans[0]!.attributes).sort()).toEqual(
        [...RUNTIME_PERF_TABLE_SCAN_ALLOWLIST].sort(),
      );
      expect(tableSpans[0]!.attributes).toMatchObject({
        "perf.pg.table": "issues",
        "perf.pg.seq_scans": 15,
        "perf.pg.seq_tup_read": 3000,
        "perf.pg.seq_tup_read_per_sec": 100,
        "perf.pg.idx_scans": 100,
        "perf.pg.idx_tup_fetch": 6000,
        "perf.pg.rows_per_idx_scan": 60,
        "perf.pg.n_tup_ins": 30,
        "perf.pg.n_tup_upd": 50,
        "perf.pg.n_tup_del": 3,
        "perf.pg.n_dead_tup": 1200,
      });

      // The two UUID-distinct lock_wait contentions merged into one normalized <uuid> group.
      expect(contentionSpans).toHaveLength(1);
      expect(contentionSpans[0]!.ended).toBe(true);
      expect(Object.keys(contentionSpans[0]!.attributes).sort()).toEqual(
        [...RUNTIME_PERF_LOCK_CONTENTION_ALLOWLIST].sort(),
      );
      expect(contentionSpans[0]!.attributes).toEqual({
        "perf.pg.contention_kind": "lock_wait",
        "perf.pg.application_name": "paperclip:<uuid>",
        "perf.pg.wait_event": "transactionid",
        "perf.pg.table": "issues",
        "perf.pg.wait_sec": 1.75,
        "perf.pg.waiter_count": 2,
      });

      // Own telemetry SQL statements did NOT keep the activity gate open past idleWindowMs.
      monoMs += 65_000;
      wallMs += 65_000;
      spans.length = 0;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(spans).toHaveLength(0);
    } finally {
      telemetry.stop();
    }
  });

  it("does not start the periodic interval when OTLP endpoint is unset", () => {
    const telemetry = new RuntimePerfTelemetry(null, {
      monitorEventLoop: false,
      observeGc: false,
      probes: {
        getOtlpEndpoint: () => undefined,
      },
    });
    try {
      expect(telemetry.isPeriodicEmitterActive()).toBe(false);
    } finally {
      telemetry.stop();
    }
  });

  it("clamps PAPERCLIP_RUNTIME_PERF_INTERVAL_MS between min and max to prevent setInterval overflow", () => {
    expect(resolveRuntimePerfIntervalMs({})).toBe(30_000);
    expect(resolveRuntimePerfIntervalMs({ PAPERCLIP_RUNTIME_PERF_INTERVAL_MS: "100" })).toBe(
      MIN_RUNTIME_PERF_INTERVAL_MS,
    );
    expect(resolveRuntimePerfIntervalMs({ PAPERCLIP_RUNTIME_PERF_INTERVAL_MS: "3000000000" })).toBe(
      MAX_RUNTIME_PERF_INTERVAL_MS,
    );
    expect(resolveRuntimePerfIntervalMs({ PAPERCLIP_RUNTIME_PERF_INTERVAL_MS: "45000" })).toBe(45_000);
  });

  it("excludes probe SQL from activity accounting, tracks idle work, and skips export if drain starts mid-query", async () => {
    let monoMs = 1_000;
    let wallMs = 1_700_000_000_000;
    let statements = 100;
    let drainActive = false;
    let trackedCalls = 0;
    let queryCalls = 0;
    const { tracer, spans } = createFakeTracer();

    const telemetry = new RuntimePerfTelemetry(null, {
      startInterval: false,
      monitorEventLoop: false,
      observeGc: false,
      idleWindowMs: 60_000,
      probes: {
        now: () => monoMs,
        wallNow: () => wallMs,
        statementCount: () => statements,
        isIdleTaskDrainActive: () => drainActive,
        trackIdleWork: async (work) => {
          trackedCalls += 1;
          return work();
        },
        getOtlpEndpoint: () => "http://127.0.0.1:4318",
        getTracer: () => tracer,
        queryPgRuntime: async () => {
          queryCalls += 1;
          // Simulate idle drain starting while the DB query is in flight.
          drainActive = true;
          return null;
        },
        queryPgTableStats: async () => [],
      },
    });

    try {
      // Health probe in flight running SELECT 1: tick stays idle even before probe finishes.
      telemetry.beginExcludedRequest();
      statements += 1;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(queryCalls).toBe(0);
      expect(spans).toHaveLength(0);
      telemetry.endExcludedRequest(1);
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(queryCalls).toBe(0);
      expect(spans).toHaveLength(0);

      // Authenticated activity triggers tick, wrapped in trackIdleWork; drain starts mid-query -> 0 spans exported.
      telemetry.recordActivity();
      monoMs += 30_000;
      wallMs += 30_000;
      expect(await telemetry.runPeriodicTick()).toBe(false);
      expect(trackedCalls).toBe(1);
      expect(queryCalls).toBe(1);
      expect(spans).toHaveLength(0);
    } finally {
      telemetry.stop();
    }
  });

  it("resets periodic baseline across idle gaps and keys table deltas by schema + table name", async () => {
    let monoMs = 10_000;
    let wallMs = 1_700_000_000_000;
    let tableRows: RawPgTableStatRow[] = [
      {
        schema_name: "public",
        table_name: "issues",
        seq_scan: "10",
        seq_tup_read: "100",
        idx_scan: "10",
        idx_tup_fetch: "100",
        n_tup_ins: "0",
        n_tup_upd: "0",
        n_tup_del: "0",
        n_dead_tup: "0",
      },
      {
        schema_name: "plugin_550e8400-e29b-41d4-a716-446655440000",
        table_name: "issues",
        seq_scan: "2",
        seq_tup_read: "50",
        idx_scan: "5",
        idx_tup_fetch: "50",
        n_tup_ins: "0",
        n_tup_upd: "0",
        n_tup_del: "0",
        n_dead_tup: "0",
      },
    ];
    const { tracer, spans } = createFakeTracer();
    const telemetry = new RuntimePerfTelemetry(null, {
      startInterval: false,
      monitorEventLoop: false,
      observeGc: false,
      idleWindowMs: 60_000,
      probes: {
        now: () => monoMs,
        wallNow: () => wallMs,
        statementCount: () => 0,
        isIdleTaskDrainActive: () => false,
        trackIdleWork: (work) => work(),
        getOtlpEndpoint: () => "http://127.0.0.1:4318",
        getTracer: () => tracer,
        queryPgRuntime: async () => null,
        queryPgTableStats: async () => tableRows,
      },
    });

    try {
      // Idle for 10 minutes: idle tick resets baseline.
      monoMs += 600_000;
      wallMs += 600_000;
      expect(await telemetry.runPeriodicTick()).toBe(false);

      // Resume activity for 30s -> first active tick establishes baseline with ~30s window.
      telemetry.recordActivity();
      monoMs += 30_000;
      wallMs += 30_000;
      expect(await telemetry.runPeriodicTick()).toBe(true);
      spans.length = 0;

      // Second active tick with distinct deltas across public.issues and plugin_<uuid>.issues.
      telemetry.recordActivity();
      monoMs += 30_000;
      wallMs += 30_000;
      tableRows = [
        {
          schema_name: "public",
          table_name: "issues",
          seq_scan: "15",
          seq_tup_read: "2100",
          idx_scan: "20",
          idx_tup_fetch: "200",
          n_tup_ins: "1",
          n_tup_upd: "2",
          n_tup_del: "0",
          n_dead_tup: "10",
        },
        {
          schema_name: "plugin_550e8400-e29b-41d4-a716-446655440000",
          table_name: "issues",
          seq_scan: "12",
          seq_tup_read: "1550",
          idx_scan: "10",
          idx_tup_fetch: "150",
          n_tup_ins: "3",
          n_tup_upd: "4",
          n_tup_del: "1",
          n_dead_tup: "20",
        },
      ];
      expect(await telemetry.runPeriodicTick()).toBe(true);

      const tableSpans = spans.filter((s) => s.name === "perf.pg.table_scan");
      expect(tableSpans).toHaveLength(2);
      expect(tableSpans.map((s) => s.attributes["perf.pg.table"])).toEqual([
        "issues",
        "plugin_<uuid>.issues",
      ]);
      expect(tableSpans[0]!.attributes["perf.pg.seq_tup_read"]).toBe(2000);
      expect(tableSpans[1]!.attributes["perf.pg.seq_tup_read"]).toBe(1500);
    } finally {
      telemetry.stop();
    }
  });

  it("caches diagnostics snapshots for 5s and coalesces concurrent single-flight calls", async () => {
    let wallMs = 1_700_000_000_000;
    let runtimeCalls = 0;
    let tableCalls = 0;
    let releaseQuery!: () => void;
    const queryGate = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const telemetry = new RuntimePerfTelemetry(null, {
      startInterval: false,
      monitorEventLoop: false,
      observeGc: false,
      cacheTtlMs: 5_000,
      probes: {
        wallNow: () => wallMs,
        queryPgRuntime: async () => {
          runtimeCalls += 1;
          await queryGate;
          return null;
        },
        queryPgTableStats: async () => {
          tableCalls += 1;
          return [];
        },
      },
    });
    try {
      const p1 = telemetry.collectDiagnosticsSnapshot();
      const p2 = telemetry.collectDiagnosticsSnapshot();
      releaseQuery();
      const [s1, s2] = await Promise.all([p1, p2]);
      expect(s1).toBe(s2);
      expect(runtimeCalls).toBe(1);
      expect(tableCalls).toBe(1);

      // Within 5s TTL: served from cache with 0 DB queries.
      wallMs += 4_000;
      const s3 = await telemetry.collectDiagnosticsSnapshot();
      expect(s3).toBe(s1);
      expect(runtimeCalls).toBe(1);
      expect(tableCalls).toBe(1);

      // After 5s TTL: refreshes with 1 new pair of DB queries.
      wallMs += 2_000;
      const s4 = await telemetry.collectDiagnosticsSnapshot();
      expect(s4).not.toBe(s1);
      expect(runtimeCalls).toBe(2);
      expect(tableCalls).toBe(2);
    } finally {
      telemetry.stop();
    }
  });

  it("runtimePerfActivityMiddleware only records authenticated non-probe non-rejected requests", () => {
    let activityCalls = 0;
    let excludedTotal = 0;
    const fakeTelemetry = {
      recordActivity: () => {
        activityCalls += 1;
      },
      recordExcludedStatements: (n: number) => {
        excludedTotal += n;
      },
      beginExcludedRequest: () => {},
      endExcludedRequest: (n: number) => {
        excludedTotal += n;
      },
    } as unknown as RuntimePerfTelemetry;
    const middleware = runtimePerfActivityMiddleware(fakeTelemetry);

    const invoke = (path: string, actorType: string | undefined, statusCode: number) => {
      const listeners = new Map<string, () => void>();
      const req = { path, actor: actorType ? { type: actorType } : undefined } as any;
      const res = {
        statusCode,
        once(event: string, cb: () => void) {
          listeners.set(event, cb);
        },
      } as any;
      middleware(req, res, () => {
        listeners.get("finish")?.();
      });
    };

    invoke("/health", "board", 200);
    invoke("/issues", "none", 401);
    invoke("/issues", undefined, 401);
    invoke("/issues", "board", 403);
    invoke("/unknown", "board", 404);
    expect(activityCalls).toBe(0);
    expect(excludedTotal).toBeGreaterThanOrEqual(0);

    invoke("/issues", "board", 200);
    expect(activityCalls).toBe(1);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
const ROUTE_PATH = "/api/diagnostics/perf/runtime";

type Db = ReturnType<typeof createDb>;
type App = Awaited<ReturnType<typeof createApp>>;

describePostgres("GET /api/diagnostics/perf/runtime route", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let directory: string;
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const ids = {
    companyId: randomUUID(),
    agentId: randomUUID(),
    adminId: randomUUID(),
    memberId: randomUUID(),
  };
  const keys = {
    admin: `pcp_board_${randomUUID()}`,
    member: `pcp_board_${randomUUID()}`,
    agent: `pcp_agent_${randomUUID()}`,
  };

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runtime-perf-diag-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "runtime-perf-diag-storage-"));
    await db.insert(companies).values({ id: ids.companyId, name: "Diag company", issuePrefix: "DIG" });
    await db.insert(authUsers).values(
      [ids.adminId, ids.memberId].map((id) => ({
        id,
        name: "Person",
        email: `${id}@example.com`,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    );
    await db.insert(instanceUserRoles).values({ userId: ids.adminId, role: "instance_admin" });
    await db.insert(agents).values({
      id: ids.agentId,
      companyId: ids.companyId,
      name: "Diag agent",
      adapterType: "process",
      status: "idle",
      permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false, intervalSec: 0 } },
    });
    await db.insert(companyMemberships).values([
      {
        companyId: ids.companyId,
        principalType: "user",
        principalId: ids.memberId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId: ids.companyId,
        principalType: "agent",
        principalId: ids.agentId,
        membershipRole: "member",
        status: "active",
      },
    ]);
    await db.insert(boardApiKeys).values([
      { userId: ids.adminId, name: "Admin", keyHash: hash(keys.admin) },
      { userId: ids.memberId, name: "Member", keyHash: hash(keys.member) },
    ]);
    await db.insert(agentApiKeys).values({
      companyId: ids.companyId,
      agentId: ids.agentId,
      name: "Agent",
      keyHash: hash(keys.agent),
      responsibleUserId: ids.memberId,
    });
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("enforces instance_admin auth, returns Node + Postgres + topTables metrics, and caches for 5s", async () => {
    const app: App = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      bindHost: "127.0.0.1",
      allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: false,
      managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(directory)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No HTTP test address");
      const call = async (path: string, token?: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        });
        const text = await response.text();
        let parsed: any = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        return { status: response.status, body: parsed, text };
      };

      // Auth gates: unauthenticated -> 401/403, company member -> 403, agent -> 403.
      expect([401, 403]).toContain((await call(ROUTE_PATH)).status);
      expect((await call(ROUTE_PATH, keys.member)).status).toBe(403);
      expect((await call(ROUTE_PATH, keys.agent)).status).toBe(403);

      // Instance admin -> 200 with full runtime diagnostics payload.
      const first = await call(ROUTE_PATH, keys.admin);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        schema: RUNTIME_PERF_SCHEMA,
        sampledAt: expect.any(String),
        windowMs: expect.any(Number),
        node: {
          eventLoopDelayP99Ms: expect.any(Number),
          eventLoopUtilization: expect.any(Number),
          processCpu: expect.any(Number),
          rssBytes: expect.any(Number),
          heapUsedBytes: expect.any(Number),
          gcPauseMs: expect.any(Number),
          gcPausePct: expect.any(Number),
          gcCount: expect.any(Number),
          scriptSpawnsPerSec: expect.any(Number),
          scriptPoolHits: expect.any(Number),
          scriptPoolMisses: expect.any(Number),
          scriptPoolIdle: expect.any(Number),
          dbStatementsPerSec: expect.any(Number),
        },
        postgres: {
          xactPerSec: expect.any(Number),
          tupReturnedPerSec: expect.any(Number),
          tupFetchedPerSec: expect.any(Number),
          cacheHitRatio: expect.any(Number),
          activeConnections: expect.any(Number),
          idleConnections: expect.any(Number),
          idleInTxCount: expect.any(Number),
          idleInTxMaxSec: expect.any(Number),
          lockWaitersCount: expect.any(Number),
          lockWaitMaxSec: expect.any(Number),
          autovacuumActiveCount: expect.any(Number),
          autovacuumMaxSec: expect.any(Number),
          dedicatedInUse: expect.any(Number),
          dedicatedWaiting: expect.any(Number),
          dedicatedLimit: expect.any(Number),
        },
      });
      expect(Array.isArray(first.body.topTables)).toBe(true);
      expect(first.body.topTables.length).toBeGreaterThan(0);
      expect(first.body.topTables.length).toBeLessThanOrEqual(15);
      expect(first.body.topTables[0]).toMatchObject({
        table: expect.any(String),
        seqScans: expect.any(Number),
        seqTupRead: expect.any(Number),
        seqTupReadPerSec: expect.any(Number),
        idxScans: expect.any(Number),
        idxTupFetch: expect.any(Number),
        rowsPerIdxScan: expect.any(Number),
        nTupIns: expect.any(Number),
        nTupUpd: expect.any(Number),
        nTupDel: expect.any(Number),
        nDeadTup: expect.any(Number),
      });
      expect(Array.isArray(first.body.contentions)).toBe(true);

      // No secrets, IDs, or query literals in payload.
      for (const secret of [...Object.values(ids), ...Object.values(keys)]) {
        expect(first.text).not.toContain(secret);
      }

      // 5s response cache: immediate repeat returns exact cached snapshot (identical sampledAt).
      const second = await call(ROUTE_PATH, keys.admin);
      expect(second.status).toBe(200);
      expect(second.body.sampledAt).toBe(first.body.sampledAt);
      expect(second.body).toEqual(first.body);
    } finally {
      await app.locals.paperclipShutdown?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 240_000);
});
