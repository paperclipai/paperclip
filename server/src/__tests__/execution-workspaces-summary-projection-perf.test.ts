import { randomUUID } from "node:crypto";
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
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("execution-workspaces project tab summary projection & Server-Timing", () => {
  let db: Db;
  let cleanup: () => Promise<void>;
  let companyId: string;
  let projectId: string;
  let primaryProjectWorkspaceId: string;
  let runtimeConfiguredWorkspaceId: string;
  let inheritedSharedWorkspaceId: string;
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

    const heavyBlob = "x".repeat(24_000);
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
          configFingerprint: heavyBlob,
          gitCacheRestoration: { log: heavyBlob },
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
          configFingerprint: heavyBlob,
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
          configFingerprint: heavyBlob,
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
        name: `isolated-${i}`,
        status: "active",
        cwd: `/tmp/isolated-${i}`,
        baseRef: "main",
        branchName: `feat/task-${i}`,
        metadata: {
          configFingerprint: heavyBlob,
          gitCacheRestoration: { snapshot: heavyBlob },
        },
      });
    }

    await db.insert(executionWorkspaces).values(bulkRows);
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

  it("projects narrow summary fields + effective runtime services without detoasting full metadata blobs, excludes archived rows when requested, and emits Server-Timing sub-phases", async () => {
    const app = createApp();
    const fullRes = await request(app).get(
      `/api/companies/${companyId}/execution-workspaces?projectId=${projectId}`,
    );
    expect(fullRes.status).toBe(200);
    const fullBytes = Buffer.byteLength(fullRes.text, "utf8");

    const captured = await captureClientQueries(db, () =>
      request(app).get(
        `/api/companies/${companyId}/execution-workspaces?projectId=${projectId}&summary=true&excludeArchived=true&includeRuntimeServices=true`,
      ),
    );
    const summaryRes = captured.result;
    expect(summaryRes.status).toBe(200);
    const summaryBytes = Buffer.byteLength(summaryRes.text, "utf8");

    // Summary payload must exclude 24KB+ metadata blobs (>20x smaller than full list payload).
    expect(summaryBytes).toBeLessThan(fullBytes / 20);
    expect(summaryRes.body.some((row: { id: string }) => row.id === archivedWorkspaceId)).toBe(false);
    expect(summaryRes.body).toHaveLength(122);

    const configured = summaryRes.body.find((row: { id: string }) => row.id === runtimeConfiguredWorkspaceId);
    expect(configured).toMatchObject({
      id: runtimeConfiguredWorkspaceId,
      baseRef: "origin/main",
      branchName: null,
      hasRuntimeConfig: true,
    });
    expect(configured.metadata).toBeUndefined();
    expect(configured.updatedAt).toBeTruthy();
    expect(configured.runtimeServices).toHaveLength(1);
    expect(configured.runtimeServices[0]).toMatchObject({
      serviceName: "preview",
      status: "running",
      url: "http://localhost:4173",
    });

    const inherited = summaryRes.body.find((row: { id: string }) => row.id === inheritedSharedWorkspaceId);
    expect(inherited).toMatchObject({
      id: inheritedSharedWorkspaceId,
      hasRuntimeConfig: false,
    });
    expect(inherited.runtimeServices).toHaveLength(1);
    expect(inherited.runtimeServices[0]).toMatchObject({
      serviceName: "web",
      status: "running",
      url: "http://localhost:3100",
    });

    // Runtime-service SQL query must bind a compact UUID array (not 122 positional parameters).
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
