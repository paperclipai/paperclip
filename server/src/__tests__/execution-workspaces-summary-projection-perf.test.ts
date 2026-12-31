import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  executionWorkspaces,
  projectWorkspaces,
  projects,
  workspaceRuntimeServices,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { apiServerTiming } from "../middleware/api-server-timing.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  type CapturedQuery,
  captureClientQueries,
  explainGenericPlan,
  flattenPlan,
} from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

async function explainWithBuffersAndToast(planDb: Db, captured: CapturedQuery, mode: "auto" | "force_generic_plan") {
  const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const conn = await planDb.$client.reserve();
  const readToastTotal = async () => {
    await conn`select pg_stat_force_next_flush()`;
    const [row] = await conn`
      select coalesce(toast_blks_hit, 0)::bigint + coalesce(toast_blks_read, 0)::bigint as total
      from pg_statio_user_tables
      where relname = 'execution_workspaces'
    `;
    return Number(row?.total ?? 0);
  };
  try {
    await conn.unsafe(`SET plan_cache_mode = ${mode}`);
    await conn.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
    const [meta] = await conn`
      select parameter_types::text[] as parameter_types
      from pg_prepared_statements
      where name = ${stmtName}
    `;
    const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
    const argsSql = captured.params
      .map((val, idx) => {
        const typ = paramTypes[idx] ?? "text";
        if (val === null || val === undefined) return `NULL::${typ}`;
        if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
        if (Array.isArray(val)) {
          return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
        }
        return `'${String(val).replace(/'/g, "''")}'::${typ}`;
      })
      .join(", ");
    const execSql = captured.params.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
    const [explained] = await conn.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
    // Execute the prepared statement directly (without EXPLAIN discarding projected rows)
    // so PostgreSQL materializes and serializes every projected JSONB column from TOAST.
    const toastBefore = await readToastTotal();
    await conn.unsafe(execSql);
    const toastAfter = await readToastTotal();
    const plan = (explained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
    return {
      plan,
      nodes: flattenPlan(plan),
      sharedBuffers:
        Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0),
      toastBlocks: toastAfter - toastBefore,
    };
  } finally {
    await conn.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
    await conn.unsafe("RESET plan_cache_mode").catch(() => {});
    conn.release();
  }
}

describeEmbeddedPostgres("execution-workspaces project tab summary projection & Server-Timing", () => {
  let db: Db;
  let cleanup: () => Promise<void>;
  let companyId: string;
  let projectId: string;
  let primaryProjectWorkspaceId: string;
  let runtimeConfiguredWorkspaceId: string;
  let inheritedSharedWorkspaceId: string;
  let emptyRuntimeWithDesiredStateSharedId: string;
  let emptyRuntimeOnlySharedId: string;
  let emptyRuntimeWithDesiredStateIsolatedId: string;
  let unconfiguredIsolatedWithServiceId: string;
  let archivedWorkspaceId: string;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-exec-ws-summary-perf-");
    db = createDb(tempDb.connectionString);
    cleanup = async () => {
      await db.$client.end();
      await tempDb.cleanup();
    };

    companyId = randomUUID();
    projectId = randomUUID();
    primaryProjectWorkspaceId = randomUUID();
    runtimeConfiguredWorkspaceId = randomUUID();
    inheritedSharedWorkspaceId = randomUUID();
    emptyRuntimeWithDesiredStateSharedId = randomUUID();
    emptyRuntimeOnlySharedId = randomUUID();
    emptyRuntimeWithDesiredStateIsolatedId = randomUUID();
    unconfiguredIsolatedWithServiceId = randomUUID();
    archivedWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Exec WS Summary Perf",
      issuePrefix: `EWS${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Core Repo",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: primaryProjectWorkspaceId,
      companyId,
      projectId,
      name: "primary",
      isPrimary: true,
      metadata: {
        runtimeConfig: {
          workspaceRuntime: {
            services: [{ name: "web", command: "pnpm dev", port: 3100 }],
          },
        },
      },
    });

    // Use incompressible random base64 blobs (>24 KiB each) so PostgreSQL stores
    // execution_workspaces.metadata out-of-line in the TOAST relation instead of
    // compressing repeated characters inline.
    const makeIncompressibleBlob = () => randomBytes(18_000).toString("base64");

    const bulkRows: Array<typeof executionWorkspaces.$inferInsert> = [
      {
        id: runtimeConfiguredWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "isolated-with-runtime",
        status: "active",
        cwd: "/tmp/isolated-with-runtime",
        baseRef: "origin/main",
        branchName: null,
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          gitCacheRestoration: { log: makeIncompressibleBlob() },
          config: {
            workspaceRuntime: {
              services: [{ name: "preview", command: "pnpm preview", port: 4173 }],
            },
          },
        },
      },
      {
        id: inheritedSharedWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "shared-inherits-project",
        status: "active",
        cwd: "/tmp/shared",
        baseRef: "main",
        branchName: "main",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
        },
      },
      {
        id: emptyRuntimeWithDesiredStateSharedId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "shared-empty-runtime-desired-state",
        status: "active",
        cwd: "/tmp/shared-empty-desired",
        baseRef: "main",
        branchName: "main",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          config: {
            workspaceRuntime: {},
            desiredState: "running",
          },
        },
      },
      {
        id: emptyRuntimeOnlySharedId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "shared-empty-runtime-only",
        status: "active",
        cwd: "/tmp/shared-empty-only",
        baseRef: "main",
        branchName: "main",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          config: {
            workspaceRuntime: {},
          },
        },
      },
      {
        id: emptyRuntimeWithDesiredStateIsolatedId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "isolated-empty-runtime-desired-state",
        status: "active",
        cwd: "/tmp/isolated-empty-desired",
        baseRef: "main",
        branchName: "feat/empty-desired",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          config: {
            workspaceRuntime: {},
            desiredState: "stopped",
          },
        },
      },
      {
        id: unconfiguredIsolatedWithServiceId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "isolated-unconfigured-with-service",
        status: "active",
        cwd: "/tmp/isolated-unconfigured",
        baseRef: "main",
        branchName: "feat/unconfigured-service",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
        },
      },
      {
        id: archivedWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "archived-worktree",
        status: "archived",
        cwd: "/tmp/archived",
        branchName: "feat/archived",
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
        },
      },
    ];

    for (let i = 0; i < 120; i += 1) {
      bulkRows.push({
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: `archived-bulk-${i}`,
        status: "archived",
        cwd: `/tmp/archived-${i}`,
        baseRef: "main",
        branchName: `feat/archived-${i}`,
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          gitCacheRestoration: { snapshot: makeIncompressibleBlob() },
        },
      });
    }

    for (let i = 0; i < 20; i += 1) {
      bulkRows.push({
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: `isolated-${i}`,
        status: "active",
        cwd: `/tmp/isolated-${i}`,
        baseRef: "main",
        branchName: `feat/task-${i}`,
        metadata: {
          configFingerprint: makeIncompressibleBlob(),
          gitCacheRestoration: { snapshot: makeIncompressibleBlob() },
        },
      });
    }

    // Seed 24 sibling projects (60 rows each) so n_distinct(project_id) = 25 (~4% generic
    // selectivity) and execution_workspaces_company_project_status_idx wins naturally
    // under both plan_cache_mode = auto and plan_cache_mode = force_generic_plan.
    const siblingProjectRows: Array<typeof projects.$inferInsert> = [];
    const siblingRows: Array<typeof executionWorkspaces.$inferInsert> = [];
    for (let p = 0; p < 24; p += 1) {
      const siblingProjectId = randomUUID();
      siblingProjectRows.push({
        id: siblingProjectId,
        companyId,
        name: `Sibling Repo ${p}`,
        status: "in_progress",
      });
      for (let i = 0; i < 60; i += 1) {
        siblingRows.push({
          id: randomUUID(),
          companyId,
          projectId: siblingProjectId,
          projectWorkspaceId: null,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: `sibling-${p}-${i}`,
          status: "archived",
          cwd: `/tmp/sibling-${p}-${i}`,
          branchName: `feat/sibling-${p}-${i}`,
          metadata: null,
        });
      }
    }
    await db.insert(projects).values(siblingProjectRows);

    await db.insert(executionWorkspaces).values(bulkRows);
    await db.insert(executionWorkspaces).values(siblingRows);

    await db.insert(workspaceRuntimeServices).values([
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        executionWorkspaceId: runtimeConfiguredWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: runtimeConfiguredWorkspaceId,
        serviceName: "preview",
        status: "running",
        lifecycle: "ephemeral",
        port: 4173,
        url: "http://localhost:4173",
        provider: "local_process",
        healthStatus: "healthy",
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        executionWorkspaceId: emptyRuntimeWithDesiredStateIsolatedId,
        scopeType: "execution_workspace",
        scopeId: emptyRuntimeWithDesiredStateIsolatedId,
        serviceName: "stale-preview",
        status: "running",
        lifecycle: "ephemeral",
        port: 4174,
        url: "http://localhost:4174",
        provider: "local_process",
        healthStatus: "healthy",
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        executionWorkspaceId: unconfiguredIsolatedWithServiceId,
        scopeType: "execution_workspace",
        scopeId: unconfiguredIsolatedWithServiceId,
        serviceName: "ad-hoc-dev",
        status: "running",
        lifecycle: "ephemeral",
        port: 4175,
        url: "http://localhost:4175",
        provider: "local_process",
        healthStatus: "healthy",
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId: primaryProjectWorkspaceId,
        executionWorkspaceId: null,
        scopeType: "project_workspace",
        scopeId: primaryProjectWorkspaceId,
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        port: 3100,
        url: "http://localhost:3100",
        provider: "local_process",
        healthStatus: "healthy",
      },
    ]);

    await db.$client`analyze execution_workspaces`;
    await db.$client`analyze workspace_runtime_services`;
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  function createApp() {
    const app = express();
    app.use(apiServerTiming());
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "user-1",
        companyIds: [companyId],
        source: "session",
        isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api", executionWorkspaceRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("keeps lightweight listSummaries SELECT projection completely zero-TOAST with index-backed plans under auto and force_generic_plan", async () => {
    const [toastMeta] = await db.$client`
      select pg_relation_size(reltoastrelid)::bigint as toast_bytes
      from pg_class
      where relname = 'execution_workspaces'
    `;
    // Confirm the incompressible fixture actually populated out-of-line TOAST storage (>5 MB).
    expect(Number(toastMeta?.toast_bytes ?? 0)).toBeGreaterThan(5_000_000);

    const svc = executionWorkspaceService(db);
    const serviceCaptured = await captureClientQueries(db, () =>
      svc.listSummaries(companyId, { projectId, excludeArchived: true }),
    );
    expect(serviceCaptured.result).toHaveLength(26);
    const serviceQuery = serviceCaptured.queries.find((q) => q.query.includes('"execution_workspaces"'));
    expect(serviceQuery).toBeDefined();
    expect(serviceQuery!.query).not.toContain("metadata");

    const serviceAuto = await explainWithBuffersAndToast(db, serviceQuery!, "auto");
    const serviceGeneric = await explainWithBuffersAndToast(db, serviceQuery!, "force_generic_plan");
    const serviceGenericNodes = await explainGenericPlan(db, serviceQuery!);
    expect(serviceAuto.toastBlocks).toBe(0);
    expect(serviceGeneric.toastBlocks).toBe(0);
    // 26 active rows carry ~1.2 MB of incompressible out-of-line TOAST (>150 8-KiB blocks);
    // zero-TOAST summary reads touch only B-tree index + narrow heap pages (< 40 blocks).
    expect(serviceAuto.sharedBuffers).toBeLessThan(40);
    expect(serviceGeneric.sharedBuffers).toBeLessThan(40);

    const app = createApp();
    const routeCaptured = await captureClientQueries(db, () =>
      request(app).get(
        `/api/companies/${companyId}/execution-workspaces?projectId=${projectId}&summary=true&excludeArchived=true`,
      ),
    );
    expect(routeCaptured.result.status).toBe(200);
    expect(routeCaptured.result.body).toHaveLength(26);

    // Lightweight summary rows omit metadata-derived fields completely.
    for (const row of routeCaptured.result.body) {
      expect(row.metadata).toBeUndefined();
      expect(row.hasRuntimeConfig).toBeUndefined();
      expect(row.runtimeServices).toBeUndefined();
    }

    const routeSummaryQuery = routeCaptured.queries.find((q) => q.query.includes('"execution_workspaces"'));
    expect(routeSummaryQuery).toBeDefined();
    const selectListSql = routeSummaryQuery!.query.split(' from "execution_workspaces"')[0] ?? "";
    expect(selectListSql).not.toContain("metadata");

    const routeAuto = await explainWithBuffersAndToast(db, routeSummaryQuery!, "auto");
    const routeGeneric = await explainWithBuffersAndToast(db, routeSummaryQuery!, "force_generic_plan");

    for (const nodes of [
      serviceAuto.nodes,
      serviceGeneric.nodes,
      serviceGenericNodes,
      routeAuto.nodes,
      routeGeneric.nodes,
    ]) {
      expect(
        nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces"),
      ).toBe(false);
      expect(
        nodes.some(
          (n) =>
            (n.type === "Index Scan" || n.type === "Bitmap Index Scan") &&
            Boolean(n.index?.includes("execution_workspaces")),
        ),
      ).toBe(true);
    }
  });

  it("skips archived TOAST reads, matches full list() empty-workspaceRuntime parity, binds UUID arrays in O(1) params, and emits Server-Timing", async () => {
    const app = createApp();
    const fullCaptured = await captureClientQueries(db, () =>
      request(app).get(`/api/companies/${companyId}/execution-workspaces?projectId=${projectId}`),
    );
    const fullRes = fullCaptured.result;
    expect(fullRes.status).toBe(200);
    const fullBytes = Buffer.byteLength(fullRes.text, "utf8");
    const fullWsQuery = fullCaptured.queries.find((q) => q.query.includes('"execution_workspaces"'));
    expect(fullWsQuery).toBeDefined();
    const fullExplained = await explainWithBuffersAndToast(db, fullWsQuery!, "auto");
    expect(fullExplained.toastBlocks).toBeGreaterThan(400);
    expect(fullExplained.sharedBuffers).toBeGreaterThan(400);

    const captured = await captureClientQueries(db, () =>
      request(app).get(
        `/api/companies/${companyId}/execution-workspaces?projectId=${projectId}&summary=true&excludeArchived=true&includeRuntimeServices=true`,
      ),
    );
    const summaryRes = captured.result;
    expect(summaryRes.status).toBe(200);
    const summaryBytes = Buffer.byteLength(summaryRes.text, "utf8");

    const wsQuery = captured.queries.find((q) => q.query.includes('"execution_workspaces"'));
    expect(wsQuery).toBeDefined();
    const autoExplained = await explainWithBuffersAndToast(db, wsQuery!, "auto");
    const genericExplained = await explainWithBuffersAndToast(db, wsQuery!, "force_generic_plan");

    // Skipping the 121 archived rows avoids detoasting their TOAST chunks (< 1/3 of full TOAST reads
    // and < 40% of total shared buffer hits) while omitting metadata cuts JSON egress by >50x.
    expect(autoExplained.toastBlocks).toBeLessThan(fullExplained.toastBlocks / 3);
    expect(autoExplained.sharedBuffers).toBeLessThan(fullExplained.sharedBuffers * 0.4);
    expect(summaryBytes).toBeLessThan(fullBytes / 50);
    expect(summaryRes.body.some((row: { id: string }) => row.id === archivedWorkspaceId)).toBe(false);
    expect(summaryRes.body).toHaveLength(26);

    for (const nodes of [autoExplained.nodes, genericExplained.nodes]) {
      expect(
        nodes.some((n) => n.type === "Seq Scan" && n.relation === "execution_workspaces"),
      ).toBe(false);
    }

    // Verify exact parity between full list() and summary=true&includeRuntimeServices=true across
    // configured, inherited, unconfigured, and empty-workspaceRuntime edge cases.
    const fullById = new Map<string, any>(fullRes.body.map((row: any) => [row.id, row]));
    const summaryById = new Map<string, any>(summaryRes.body.map((row: any) => [row.id, row]));

    for (const id of [
      runtimeConfiguredWorkspaceId,
      inheritedSharedWorkspaceId,
      emptyRuntimeWithDesiredStateSharedId,
      emptyRuntimeOnlySharedId,
      emptyRuntimeWithDesiredStateIsolatedId,
      unconfiguredIsolatedWithServiceId,
    ]) {
      const fullRow = fullById.get(id);
      const summaryRow = summaryById.get(id);
      expect(fullRow).toBeDefined();
      expect(summaryRow).toBeDefined();
      expect(summaryRow.metadata).toBeUndefined();
      expect(summaryRow.hasRuntimeConfig).toBe(Boolean(fullRow.config?.workspaceRuntime));
      expect(summaryRow.runtimeServices).toEqual(fullRow.runtimeServices);
    }

    // Explicit edge-case checks for empty workspaceRuntime objects:
    // 1) shared_workspace with { workspaceRuntime: {}, desiredState: "running" } preserves {} -> does NOT inherit project services
    expect(summaryById.get(emptyRuntimeWithDesiredStateSharedId)).toMatchObject({
      hasRuntimeConfig: true,
      runtimeServices: [],
    });
    // 2) shared_workspace with { workspaceRuntime: {} } alone collapses to null config -> DOES inherit project "web" service
    expect(summaryById.get(emptyRuntimeOnlySharedId)?.hasRuntimeConfig).toBe(false);
    expect(summaryById.get(emptyRuntimeOnlySharedId)?.runtimeServices).toHaveLength(1);
    expect(summaryById.get(emptyRuntimeOnlySharedId)?.runtimeServices[0]?.serviceName).toBe("web");
    // 3) isolated_workspace with { workspaceRuntime: {}, desiredState: "stopped" } filters out stale service rows
    expect(summaryById.get(emptyRuntimeWithDesiredStateIsolatedId)).toMatchObject({
      hasRuntimeConfig: true,
      runtimeServices: [],
    });
    // 4) isolated_workspace without runtime config returns existing execution_workspace service rows
    expect(summaryById.get(unconfiguredIsolatedWithServiceId)?.hasRuntimeConfig).toBe(false);
    expect(summaryById.get(unconfiguredIsolatedWithServiceId)?.runtimeServices).toHaveLength(1);
    expect(summaryById.get(unconfiguredIsolatedWithServiceId)?.runtimeServices[0]?.serviceName).toBe("ad-hoc-dev");

    // Runtime-service SQL query must bind a compact UUID array (not N positional parameters).
    const runtimeQueries = captured.queries.filter((q) => q.query.includes('"workspace_runtime_services"'));
    expect(runtimeQueries.length).toBeGreaterThan(0);
    for (const rq of runtimeQueries) {
      expect(rq.params.length).toBeLessThanOrEqual(4);
    }

    const serverTiming = String(summaryRes.headers["server-timing"] ?? "");
    expect(serverTiming).toContain("paperclip_exec_workspaces;dur=");
    expect(serverTiming).toContain("ew_auth;dur=");
    expect(serverTiming).toContain("ew_query;dur=");
  });
});
