import { randomUUID } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  companies,
  companyMemberships,
  createDb,
  goals,
  pluginManagedResources,
  plugins,
  projectGoals,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";
import { projectService } from "../services/projects.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("projectService.getById hydration concurrency cap", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const projectId = "22222222-2222-4222-8222-222222222222";

  it("caps concurrent DB queries inside projectService.getById hydration to <= 2 without timers", async () => {
    const goalsDeferred = deferred<unknown[]>();
    const workspacesDeferred = deferred<unknown[]>();
    const providersDeferred = deferred<unknown[]>();
    const managedDeferred = deferred<unknown[]>();

    let inFlight = 0;
    let maxInFlight = 0;
    const startedTables: string[] = [];

    const track = <T,>(table: string, promise: Promise<T>): Promise<T> => {
      startedTables.push(table);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return promise.finally(() => {
        inFlight -= 1;
      });
    };

    const projectRow = {
      id: projectId,
      companyId,
      goalId: null,
      name: "Growth Engine",
      description: null,
      visibility: "open",
      ownerTeamId: null,
      privacyOwnerUserId: null,
      personalOwnerUserId: null,
      status: "in_progress",
      leadAgentId: null,
      legacyEnvironmentId: null,
      decisionOwnerUserId: null,
      targetDate: null,
      color: null,
      icon: null,
      env: null,
      gitAuthorizationGrantId: null,
      gitAuthorizedByUserId: null,
      pauseReason: null,
      pausedAt: null,
      executionWorkspacePolicy: null,
      archivedAt: null,
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    };

    const fakeDb = {
      select: () => {
        let tableName = "unknown";
        const builder: Record<string, unknown> = {};
        builder.from = (table: unknown) => {
          if (table === projects) tableName = "projects";
          else if (table === projectGoals) tableName = "project_goals";
          else if (table === projectWorkspaces) tableName = "project_workspaces";
          else if (table === plugins) tableName = "plugins";
          else if (table === pluginManagedResources) tableName = "plugin_managed_resources";
          return builder;
        };
        builder.innerJoin = () => builder;
        builder.leftJoin = () => builder;
        builder.orderBy = () => builder;
        builder.where = () => builder;
        builder.limit = () => builder;
        builder.then = (
          onFulfilled: (rows: unknown[]) => unknown,
          onRejected?: (err: unknown) => unknown,
        ) => {
          if (tableName === "projects") {
            return track("projects", Promise.resolve([projectRow])).then(onFulfilled, onRejected);
          }
          if (tableName === "project_goals") {
            return track("project_goals", goalsDeferred.promise).then(onFulfilled, onRejected);
          }
          if (tableName === "project_workspaces") {
            return track("project_workspaces", workspacesDeferred.promise).then(onFulfilled, onRejected);
          }
          if (tableName === "plugins") {
            return track("plugins", providersDeferred.promise).then(onFulfilled, onRejected);
          }
          if (tableName === "plugin_managed_resources") {
            return track("plugin_managed_resources", managedDeferred.promise).then(onFulfilled, onRejected);
          }
          return Promise.resolve([]).then(onFulfilled, onRejected);
        };
        return builder;
      },
    } as unknown as Db;

    const svc = projectService(fakeDb);
    const pending = svc.getById(projectId);

    // Wait for the first hydration wave (goals + workspaces) to start.
    await vi.waitFor(() => {
      expect(startedTables).toEqual(["projects", "project_goals", "project_workspaces"]);
    });
    expect(maxInFlight).toBe(2);

    // Finishing goals admits providers, keeping concurrency at 2.
    goalsDeferred.resolve([]);
    await vi.waitFor(() => {
      expect(startedTables).toEqual(["projects", "project_goals", "project_workspaces", "plugins"]);
    });
    expect(maxInFlight).toBe(2);

    // Finishing workspaces admits managed resources, keeping concurrency at 2.
    workspacesDeferred.resolve([]);
    await vi.waitFor(() => {
      expect(startedTables).toEqual([
        "projects",
        "project_goals",
        "project_workspaces",
        "plugins",
        "plugin_managed_resources",
      ]);
    });
    expect(maxInFlight).toBe(2);

    providersDeferred.resolve([]);
    managedDeferred.resolve([]);

    const project = await pending;
    expect(project?.id).toBe(projectId);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)(
  "GET /api/projects/:id database-metered performance and OTel spans",
  () => {
    let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let seedDb: ReturnType<typeof createDb>;
    let companyId: string;
    let otherCompanyId: string;
    let openProjectId: string;
    let privateProjectId: string;
    let otherCompanyProjectId: string;
    const userId = "user-project-detail-perf";

    let exporter: InMemorySpanExporter;
    let provider: TracerProvider;
    let manager: AsyncLocalStorageContextManager;

    beforeAll(async () => {
      temp = await startEmbeddedPostgresTestDatabase("paperclip-project-detail-perf-");
      seedDb = createDb(temp.connectionString);

      const [company] = await seedDb
        .insert(companies)
        .values({ name: "Detail Perf Co", issuePrefix: "DPC" })
        .returning();
      companyId = company!.id;

      const [otherCompany] = await seedDb
        .insert(companies)
        .values({ name: "Other Detail Co", issuePrefix: "ODC" })
        .returning();
      otherCompanyId = otherCompany!.id;

      await seedDb.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        membershipRole: "operator",
        status: "active",
      });

      const [goal] = await seedDb
        .insert(goals)
        .values({
          companyId,
          title: "Ship faster project loads",
          level: "company",
          status: "active",
        })
        .returning();

      const [openProject] = await seedDb
        .insert(projects)
        .values({
          companyId,
          name: "Growth Engine",
          description: "Core growth project",
          status: "in_progress",
          visibility: "open",
        })
        .returning();
      openProjectId = openProject!.id;

      await seedDb.insert(projectGoals).values({
        companyId,
        projectId: openProjectId,
        goalId: goal!.id,
      });

      const [workspace] = await seedDb
        .insert(projectWorkspaces)
        .values({
          companyId,
          projectId: openProjectId,
          name: "Primary Repo",
          sourceType: "git_repo",
          repoUrl: "https://github.com/example/growth-engine.git",
          repoRef: "main",
          defaultRef: "main",
          isPrimary: true,
        })
        .returning();

      await seedDb.insert(workspaceRuntimeServices).values({
        id: randomUUID(),
        companyId,
        projectId: openProjectId,
        projectWorkspaceId: workspace!.id,
        scopeType: "project_workspace",
        scopeId: workspace!.id,
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        reuseKey: `web:${workspace!.id}`,
        command: "pnpm dev",
        port: 3100,
        provider: "local_process",
        healthStatus: "healthy",
      });

      const [privateProject] = await seedDb
        .insert(projects)
        .values({
          companyId,
          name: "Secret Roadmap",
          status: "in_progress",
          visibility: "private",
          privacyOwnerUserId: "another-owner",
        })
        .returning();
      privateProjectId = privateProject!.id;

      const [otherProject] = await seedDb
        .insert(projects)
        .values({
          companyId: otherCompanyId,
          name: "Foreign Project",
          status: "in_progress",
          visibility: "open",
        })
        .returning();
      otherCompanyProjectId = otherProject!.id;
    }, 120_000);

    afterAll(async () => {
      await seedDb?.$client?.end?.({ timeout: 5 });
      await temp?.cleanup();
    });

    beforeEach(() => {
      exporter = new InMemorySpanExporter();
      provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      });
      manager = new AsyncLocalStorageContextManager().enable();
      expect(context.setGlobalContextManager(manager)).toBe(true);
      expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      trace.disable();
      context.disable();
      manager.disable();
      await provider.shutdown();
    });

    function createMeteredApp() {
      const meteredDb = createDb(temp.connectionString);
      const meter = meterDatabaseStatements(meteredDb, temp.connectionString);
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId,
          source: "session",
          isInstanceAdmin: false,
          companyIds: [companyId],
          memberships: [{ companyId, membershipRole: "operator", status: "active" }],
        };
        next();
      });
      app.use("/api", projectRoutes(meteredDb));
      app.use(errorHandler);
      return {
        app,
        meter,
        cleanup: async () => {
          meter.uninstall();
          await meteredDb.$client.end({ timeout: 5 });
        },
      };
    }

    it("meters slug GET /api/projects/:slug with workspaces + runtime services, queries projects once, and emits Server-Timing + OTel spans", async () => {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
      const { app, meter, cleanup } = createMeteredApp();
      try {
        // Warm connection/auth caches if any? No, test cold metered request directly.
        const before = meter.read();
        meter.startLog();
        const res = await request(app)
          .get(`/api/projects/growth-engine?companyId=${companyId}`)
          .expect(200);
        const statements = meter.stopLog();
        const after = meter.read();

        const statementCount = after.statements - before.statements;
        const waitCount = after.waits - before.waits;

        expect(res.body.id).toBe(openProjectId);
        expect(res.body.urlKey).toBe("growth-engine");
        expect(res.body.goals).toHaveLength(1);
        expect(res.body.workspaces).toHaveLength(1);
        expect(res.body.workspaces[0].runtimeServices).toHaveLength(1);
        expect(res.body.workspaces[0].runtimeServices[0].serviceName).toBe("web");

        // Confirm the extra runtime-service query executed and projects was only queried once
        // for the row lookup (never re-queried by id in GET /projects/:id).
        const projectSelects = statements.filter((s) =>
          /\bfrom\s+"projects"(?:\s|$)/i.test(s.sql) && !/\bproject_access_members\b/i.test(s.sql),
        );
        const runtimeServiceSelects = statements.filter((s) =>
          /\bfrom\s+"workspace_runtime_services"(?:\s|$)/i.test(s.sql),
        );
        expect(runtimeServiceSelects.length).toBe(1);
        // Slug lookup queries projects once in listUrlKeyCandidates; authorization may read
        // projects visibility once, but getById must not issue an extra full-row lookup.
        expect(projectSelects.filter((s) => /\bwhere\s+"projects"\."id"\s*=\s*\$1\b/i.test(s.sql) && /"execution_workspace_policy"/i.test(s.sql))).toHaveLength(0);
        expect(statementCount).toBeLessThanOrEqual(10);
        expect(waitCount).toBeLessThanOrEqual(7);

        const serverTiming = res.headers["server-timing"];
        expect(serverTiming).toBeDefined();
        expect(serverTiming).toContain("paperclip_project;dur=");
        expect(serverTiming).toContain("project_resolve;dur=");
        expect(serverTiming).toContain("project_access;dur=");
        expect(serverTiming).toContain("project_hydrate;dur=");
        expect(serverTiming).not.toContain("goals");
        expect(serverTiming).not.toContain("workspaces");
        expect(serverTiming).not.toContain("providers");
        expect(serverTiming).not.toContain("managed");

        const spans = exporter.getFinishedSpans();
        const byName = new Map(spans.map((span) => [span.name, span]));
        expect(byName.has("project.read.resolve")).toBe(true);
        expect(byName.has("project.read.access")).toBe(true);
        expect(byName.has("project.read.hydrate")).toBe(true);
        expect(byName.has("project.read.goals")).toBe(true);
        expect(byName.has("project.read.workspaces")).toBe(true);
        expect(byName.has("project.read.providers")).toBe(true);
        expect(byName.has("project.read.managed")).toBe(true);
        expect(byName.has("project.read.trust")).toBe(false);

        const hydrateSpan = byName.get("project.read.hydrate")!;
        expect(byName.get("project.read.goals")!.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
        expect(byName.get("project.read.workspaces")!.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
        expect(byName.get("project.read.providers")!.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
        expect(byName.get("project.read.managed")!.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
      } finally {
        await cleanup();
      }
    });

    it("meters UUID GET /api/projects/:uuid with workspaces + runtime services and overlaps access with hydration", async () => {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
      const { app, meter, cleanup } = createMeteredApp();
      try {
        const before = meter.read();
        meter.startLog();
        const res = await request(app)
          .get(`/api/projects/${openProjectId}`)
          .expect(200);
        const statements = meter.stopLog();
        const after = meter.read();

        const statementCount = after.statements - before.statements;
        const waitCount = after.waits - before.waits;

        expect(res.body.id).toBe(openProjectId);
        expect(res.body.workspaces).toHaveLength(1);
        expect(res.body.workspaces[0].runtimeServices).toHaveLength(1);
        expect(statements.some((s) => /\bfrom\s+"workspace_runtime_services"(?:\s|$)/i.test(s.sql))).toBe(true);
        expect(statementCount).toBeLessThanOrEqual(10);
        expect(waitCount).toBeLessThanOrEqual(6);

        const serverTiming = res.headers["server-timing"];
        expect(serverTiming).toContain("paperclip_project;dur=");
        expect(serverTiming).toContain("project_resolve;dur=");
        expect(serverTiming).toContain("project_access;dur=");
        expect(serverTiming).toContain("project_hydrate;dur=");
      } finally {
        await cleanup();
      }
    });

    it("skips hydration statements on cross-company UUID GET /api/projects/:uuid (1 statement, 1 wait)", async () => {
      const { app, meter, cleanup } = createMeteredApp();
      try {
        const before = meter.read();
        meter.startLog();
        const res = await request(app)
          .get(`/api/projects/${otherCompanyProjectId}`)
          .expect(404);
        const statements = meter.stopLog();
        const after = meter.read();

        expect(res.body).toEqual({ error: "Project not found" });
        expect(after.statements - before.statements).toBe(1);
        expect(after.waits - before.waits).toBe(1);
        expect(statements).toHaveLength(1);
        expect(statements[0]!.sql).toMatch(/\bfrom\s+"projects"(?:\s|$)/i);
      } finally {
        await cleanup();
      }
    });

    it("returns 404 for an unauthorized private project by UUID and by slug without leaking existence", async () => {
      const { app, cleanup } = createMeteredApp();
      try {
        const uuidRes = await request(app)
          .get(`/api/projects/${privateProjectId}`)
          .expect(404);
        expect(uuidRes.body).toEqual({ error: "Project not found" });

        const slugRes = await request(app)
          .get(`/api/projects/secret-roadmap?companyId=${companyId}`)
          .expect(404);
        expect(slugRes.body).toEqual({ error: "Project not found" });
      } finally {
        await cleanup();
      }
    });

    it("avoids full project hydration queries on Project Detail sub-routes (/context, /workspaces, /external-object-summary, /access-members, /chat-tasks, /chat-timeline) and uses 1 statement on cross-company 404", async () => {
      const { app, meter, cleanup } = createMeteredApp();
      try {
        for (const subPath of [
          `/api/projects/${otherCompanyProjectId}/context`,
          `/api/projects/${otherCompanyProjectId}/workspaces`,
          `/api/projects/${otherCompanyProjectId}/external-object-summary`,
          `/api/projects/${otherCompanyProjectId}/access-members`,
          `/api/projects/${otherCompanyProjectId}/chat-tasks`,
          `/api/projects/${otherCompanyProjectId}/chat-timeline`,
        ]) {
          const before404 = meter.read();
          meter.startLog();
          const res404 = await request(app).get(subPath).expect(404);
          const log404 = meter.stopLog();
          const after404 = meter.read();
          expect(res404.body).toEqual({ error: "Project not found" });
          expect(after404.statements - before404.statements).toBe(1);
          expect(after404.waits - before404.waits).toBe(1);
          expect(log404).toHaveLength(1);
          expect(log404[0]!.sql).toMatch(/\bfrom\s+"projects"(?:\s|$)/i);
        }

        for (const deniedPath of [
          `/api/projects/${privateProjectId}/context`,
          `/api/projects/secret-roadmap/context?companyId=${companyId}`,
          `/api/projects/${privateProjectId}/workspaces`,
          `/api/projects/${privateProjectId}/external-object-summary`,
        ]) {
          const deniedRes = await request(app).get(deniedPath).expect(404);
          expect(deniedRes.body).toEqual({ error: "Project not found" });
        }

        for (const [subPath, checkBody] of [
          [`/api/projects/${openProjectId}/context`, (body: unknown) => expect(body).toEqual([])],
          [`/api/projects/growth-engine/context?companyId=${companyId}`, (body: unknown) => expect(body).toEqual([])],
          [`/api/projects/${openProjectId}/external-object-summary`, (body: unknown) => expect(body).toBeTruthy()],
          [`/api/projects/${openProjectId}/access-members`, (body: unknown) => expect(Array.isArray(body)).toBe(true)],
          [`/api/projects/${openProjectId}/workspaces`, (body: unknown) => expect(Array.isArray(body) && body.length === 1).toBe(true)],
        ] as const) {
          meter.startLog();
          const okRes = await request(app).get(subPath).expect(200);
          const okStatements = meter.stopLog();
          checkBody(okRes.body);
          expect(okStatements.some((s) => /\bfrom\s+"project_goals"(?:\s|$)/i.test(s.sql))).toBe(false);
          expect(okStatements.some((s) => /\bfrom\s+"plugin_managed_resources"(?:\s|$)/i.test(s.sql))).toBe(false);
          expect(okStatements.some((s) => /\bfrom\s+"cost_events"(?:\s|$)/i.test(s.sql))).toBe(false);
          if (!subPath.endsWith("/workspaces")) {
            expect(okStatements.some((s) => /\bfrom\s+"workspace_runtime_services"(?:\s|$)/i.test(s.sql))).toBe(false);
          }
        }
      } finally {
        await cleanup();
      }
    });
  },
);
