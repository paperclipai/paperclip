import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  createDb,
  executionWorkspaces,
  executionWorkspaceSnapshots,
  workspaceOperations,
} from "@paperclipai/db";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { workspaceOperationService } from "../services/workspace-operations.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 90_000 });

type TableScanStats = {
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  idxTupFetch: number;
};

describe("workspace_operations, execution_workspaces, and execution_workspace_snapshots scan performance", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let sampleWorkspaceId: string;

  async function readTableStats(relname: string): Promise<TableScanStats> {
    await db.execute(sql`select pg_stat_force_next_flush()`);
    await db.execute(sql`select pg_stat_clear_snapshot()`);
    const rows = await db.execute<{
      seq_scan: string | number;
      seq_tup_read: string | number;
      idx_scan: string | number;
      idx_tup_fetch: string | number;
    }>(sql`
      select seq_scan, seq_tup_read, idx_scan, idx_tup_fetch
      from pg_stat_user_tables
      where relname = ${relname}
    `);
    const row = rows[0];
    return {
      seqScan: Number(row?.seq_scan ?? 0),
      seqTupRead: Number(row?.seq_tup_read ?? 0),
      idxScan: Number(row?.idx_scan ?? 0),
      idxTupFetch: Number(row?.idx_tup_fetch ?? 0),
    };
  }

  async function measureScans<T>(
    relname: string,
    fn: () => Promise<T>,
  ): Promise<{ result: T; delta: TableScanStats }> {
    const before = await readTableStats(relname);
    const result = await fn();
    const after = await readTableStats(relname);
    return {
      result,
      delta: {
        seqScan: after.seqScan - before.seqScan,
        seqTupRead: after.seqTupRead - before.seqTupRead,
        idxScan: after.idxScan - before.idxScan,
        idxTupFetch: after.idxTupFetch - before.idxTupFetch,
      },
    };
  }

  async function explainAnalyze(query: ReturnType<typeof sql>): Promise<string> {
    const rows = await db.execute<{ "QUERY PLAN": string }>(sql`EXPLAIN (ANALYZE, BUFFERS) ${query}`);
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  }

  beforeAll(async () => {
    process.env.DATABASE_POOL_MAX = "1";
    process.env.DATABASE_PREPARED_STATEMENTS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-ops-scan-perf-");
    db = createDb(tempDb.connectionString);

    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Workspace Scan Perf Co",
      issuePrefix: "WSP",
      status: "active",
    });

    // Seed 400 historical execution_workspaces (staging shape: ~363 rows).
    const workspaceIds: string[] = [];
    for (let batch = 0; batch < 2; batch++) {
      const rows = Array.from({ length: 200 }, (_, idx) => {
        const n = batch * 200 + idx;
        const id = randomUUID();
        workspaceIds.push(id);
        return {
          id,
          companyId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: `Workspace ${n}`,
          status: n % 3 === 0 ? "archived" : "active",
          providerType: "cloud_sandbox",
          metadata: {
            remoteWorkspace: {
              schema: "paperclip.remote-workspace.v1",
              dirty: false,
              epoch: 1,
              location: null,
            },
            ...(n % 5 === 0
              ? { gitCacheExpiration: { schema: "paperclip.git-cache-expiration.v1", completed: true } }
              : {}),
          },
        };
      });
      await db.insert(executionWorkspaces).values(rows);
    }
    sampleWorkspaceId = workspaceIds[0]!;

    // Seed 2,000 historical terminal workspace_operations (staging shape: ~1,931 rows).
    const phases = [
      "workspace_finalize",
      "remote_workspace_snapshot",
      "remote_workspace_provision",
      "remote_workspace_migration",
      "worktree_prepare",
    ];
    for (let batch = 0; batch < 5; batch++) {
      const rows = Array.from({ length: 400 }, (_, idx) => {
        const n = batch * 400 + idx;
        return {
          id: randomUUID(),
          companyId,
          executionWorkspaceId: workspaceIds[n % workspaceIds.length]!,
          phase: phases[n % phases.length]!,
          status: n % 10 === 0 ? "failed" : n % 15 === 0 ? "cancelled" : "succeeded",
          metadata: { seq: n, uncertain: false },
          finishedAt: new Date(Date.now() - 60_000 - n * 1000),
        };
      });
      await db.insert(workspaceOperations).values(rows);
    }

    // Seed 1,000 historical execution_workspace_snapshots (staging shape: ~1,020 rows).
    for (let batch = 0; batch < 5; batch++) {
      const rows = Array.from({ length: 200 }, (_, idx) => {
        const n = batch * 200 + idx;
        return {
          id: randomUUID(),
          companyId,
          executionWorkspaceId: workspaceIds[n % workspaceIds.length]!,
          sourceOperationId: randomUUID(),
          generation: n + 1,
          epoch: 1,
          status: (n % 3 === 0 ? "committed" : n % 3 === 1 ? "superseded" : "deleted") as
            | "committed"
            | "superseded"
            | "deleted",
          objectKey: `${companyId}/workspace-snapshots/${workspaceIds[n % workspaceIds.length]}/snap-${n}`,
        };
      });
      await db.insert(executionWorkspaceSnapshots).values(rows);
    }

    await db.execute(sql`ANALYZE workspace_operations`);
    await db.execute(sql`ANALYZE execution_workspaces`);
    await db.execute(sql`ANALYZE execution_workspace_snapshots`);
    await db.execute(sql`SET plan_cache_mode = force_generic_plan`);
  });

  afterAll(async () => {
    await tempDb.cleanup();
  });

  it("reads 0 rows across all 6 workspace_operations ownership kinds under force_generic_plan", async () => {
    const kindIds = [
      "workspace_runtime_control_operation",
      "native_workspace_finalize_attempt",
      "workspace_command_operation",
      "remote_provision_command",
      "remote_snapshot_save",
      "remote_workspace_migration",
    ];
    for (const kindId of kindIds) {
      const kind = OWNABLE_KINDS.find((candidate) => candidate.id === kindId);
      expect(kind?.listInProgress).toBeDefined();
      const { result, delta } = await measureScans("workspace_operations", () =>
        kind!.listInProgress!(db, 200, 0),
      );
      expect(result.records).toEqual([]);
      expect(delta.seqScan, `${kindId} must not seq-scan workspace_operations`).toBe(0);
      expect(delta.seqTupRead, `${kindId} must read 0 seq tuples`).toBe(0);
      expect(delta.idxTupFetch, `${kindId} must fetch 0 heap rows via partial index`).toBe(0);
    }
  });

  it("finds active and uncertain workspace_operations via workspace_operations_active_or_uncertain_id_idx", async () => {
    const activeId = randomUUID();
    const uncertainId = randomUUID();
    await db.insert(workspaceOperations).values([
      {
        id: activeId,
        companyId,
        executionWorkspaceId: sampleWorkspaceId,
        phase: "workspace_finalize",
        status: "running",
      },
      {
        id: uncertainId,
        companyId,
        executionWorkspaceId: sampleWorkspaceId,
        phase: "remote_workspace_provision",
        status: "failed",
        metadata: { uncertain: true },
      },
    ]);

    try {
      const finalizeKind = OWNABLE_KINDS.find((c) => c.id === "native_workspace_finalize_attempt")!;
      const finalizeRes = await measureScans("workspace_operations", () => finalizeKind.listInProgress!(db, 200, 0));
      expect(finalizeRes.result.records.map((r) => r.recordId)).toEqual([activeId]);
      expect(finalizeRes.delta.seqScan).toBe(0);
      expect(finalizeRes.delta.idxTupFetch).toBeLessThanOrEqual(2);

      const provisionKind = OWNABLE_KINDS.find((c) => c.id === "remote_provision_command")!;
      const provisionRes = await measureScans("workspace_operations", () => provisionKind.listInProgress!(db, 200, 0));
      expect(provisionRes.result.records.map((r) => r.recordId)).toEqual([uncertainId]);
      expect(provisionRes.delta.seqScan).toBe(0);
      expect(provisionRes.delta.idxTupFetch).toBeLessThanOrEqual(2);
    } finally {
      await db.execute(sql`delete from workspace_operations where id in (${activeId}::uuid, ${uncertainId}::uuid)`);
    }
  });

  it("uses workspace_operations_active_or_uncertain_id_idx for idle-sleep-safety and sweepRuntimeControlOperations", async () => {
    const idlePlan = await explainAnalyze(
      sql`SELECT 1 FROM workspace_operations WHERE status NOT IN ('succeeded', 'failed', 'cancelled')`,
    );
    expect(idlePlan).toContain("workspace_operations_active_or_uncertain_id_idx");
    expect(idlePlan).not.toContain("Seq Scan");

    const svc = workspaceOperationService(db);
    const unscoped = await measureScans("workspace_operations", () =>
      svc.reconcileStaleRuntimeControlOperations(null),
    );
    expect(unscoped.delta.seqScan).toBe(0);
    expect(unscoped.delta.seqTupRead).toBe(0);
    expect(unscoped.delta.idxTupFetch).toBe(0);

    const scoped = await measureScans("workspace_operations", () =>
      svc.reconcileStaleRuntimeControlOperations(sampleWorkspaceId),
    );
    expect(scoped.delta.seqScan).toBe(0);
    expect(scoped.delta.seqTupRead).toBe(0);
    expect(scoped.delta.idxTupFetch).toBeLessThanOrEqual(5);
  });

  it("uses partial indexes for execution_workspaces ownership kinds and remote lease lookup", async () => {
    for (const kindId of ["remote_workspace_unsaved_files", "git_cache_expiration_intent"]) {
      const kind = OWNABLE_KINDS.find((candidate) => candidate.id === kindId)!;
      const { result, delta } = await measureScans("execution_workspaces", () =>
        kind.listInProgress!(db, 200, 0),
      );
      expect(result.records).toEqual([]);
      expect(delta.seqScan, `${kindId} must not seq-scan execution_workspaces`).toBe(0);
      expect(delta.seqTupRead).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    }

    const leaseId = randomUUID();
    const leasePlan = await explainAnalyze(sql`
      SELECT id FROM execution_workspaces
      WHERE company_id = ${companyId}::uuid
        AND (metadata->'remoteWorkspace'->'location'->>'leaseId') = ${leaseId}
    `);
    expect(leasePlan).toContain("execution_workspaces_company_remote_lease_idx");
    expect(leasePlan).not.toContain("Seq Scan");
  });

  it("uses execution_workspace_snapshots_pending_unpublished_id_idx for remote_snapshot_ledger", async () => {
    const kind = OWNABLE_KINDS.find((candidate) => candidate.id === "remote_snapshot_ledger")!;
    const { result, delta } = await measureScans("execution_workspace_snapshots", () =>
      kind.listInProgress!(db, 200, 0),
    );
    expect(result.records).toEqual([]);
    expect(delta.seqScan).toBe(0);
    expect(delta.seqTupRead).toBe(0);
    expect(delta.idxTupFetch).toBe(0);

    const plan = await explainAnalyze(sql`
      SELECT id FROM execution_workspace_snapshots
      WHERE status = 'pending' AND object_key IS NULL
      ORDER BY id ASC
      LIMIT 201
    `);
    expect(plan).toMatch(/execution_workspace_snapshots_(pending_unpublished_id_idx|cleanup_idx)/);
    expect(plan).not.toContain("Seq Scan");
    expect(plan).not.toContain("execution_workspace_snapshots_pkey");
  });

  it("proves before-vs-after plan improvement when new partial indexes are absent", async () => {
    // Inside a rolled-back transaction, drop the new partial indexes to capture the exact baseline plan.
    let baselineWorkspaceOpsPlan = "";
    let baselineIdleSleepPlan = "";
    let baselineDirtyWorkspacePlan = "";
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`DROP INDEX workspace_operations_active_or_uncertain_id_idx`);
        await tx.execute(sql`DROP INDEX workspace_operations_active_status_id_idx`);
        await tx.execute(sql`DROP INDEX execution_workspaces_remote_dirty_id_idx`);
        const opRows = await tx.execute<{ "QUERY PLAN": string }>(sql`
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT id, company_id, heartbeat_run_id, issue_id, metadata, updated_at
          FROM workspace_operations
          WHERE phase = 'workspace_finalize' AND status IN ('running', 'pending')
          ORDER BY id ASC
          LIMIT 201
        `);
        baselineWorkspaceOpsPlan = opRows.map((r) => r["QUERY PLAN"]).join("\n");

        const idleRows = await tx.execute<{ "QUERY PLAN": string }>(sql`
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT 1 FROM workspace_operations
          WHERE status NOT IN ('succeeded', 'failed', 'cancelled')
        `);
        baselineIdleSleepPlan = idleRows.map((r) => r["QUERY PLAN"]).join("\n");

        const wsRows = await tx.execute<{ "QUERY PLAN": string }>(sql`
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT id, company_id, metadata, updated_at
          FROM execution_workspaces
          WHERE (metadata->'remoteWorkspace'->>'dirty') = 'true'
          ORDER BY id ASC
          LIMIT 201
        `);
        baselineDirtyWorkspacePlan = wsRows.map((r) => r["QUERY PLAN"]).join("\n");

        throw new Error("rollback_baseline_check");
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "rollback_baseline_check") throw error;
    }

    // Baseline without the new partial indexes scans all 2,000 workspace_operations and 400 execution_workspaces.
    expect(baselineWorkspaceOpsPlan).toMatch(/Rows Removed by Filter: 2000/);
    expect(baselineIdleSleepPlan).toContain("Seq Scan");
    expect(baselineIdleSleepPlan).toMatch(/Rows Removed by Filter: 2000/);
    expect(baselineDirtyWorkspacePlan).toMatch(/Rows Removed by Filter: 400/);

    // With the new partial indexes restored, all three plans read 0 rows via the partial indexes.
    const fixedWorkspaceOpsPlan = await explainAnalyze(sql`
      SELECT id, company_id, heartbeat_run_id, issue_id, metadata, updated_at
      FROM workspace_operations
      WHERE phase = 'workspace_finalize' AND status IN ('running', 'pending')
      ORDER BY id ASC
      LIMIT 201
    `);
    expect(fixedWorkspaceOpsPlan).toMatch(/workspace_operations_active_(status|or_uncertain)_id_idx/);
    expect(fixedWorkspaceOpsPlan).not.toContain("Rows Removed by Filter");

    const fixedDirtyWorkspacePlan = await explainAnalyze(sql`
      SELECT id, company_id, metadata, updated_at
      FROM execution_workspaces
      WHERE (metadata->'remoteWorkspace'->>'dirty') = 'true'
      ORDER BY id ASC
      LIMIT 201
    `);
    expect(fixedDirtyWorkspacePlan).toContain("execution_workspaces_remote_dirty_id_idx");
    expect(fixedDirtyWorkspacePlan).not.toContain("Rows Removed by Filter");
  });
});
