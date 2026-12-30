import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pluginManagedResources,
  plugins,
  projectGoals,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";
import { projectService } from "../services/projects.js";

const mockAccess = vi.hoisted(() => ({
  decide: vi.fn(),
  decideReads: vi.fn(),
  getMembership: vi.fn(),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    accessService: () => mockAccess,
    logActivity: vi.fn(),
    workspaceOperationService: () => ({}),
  };
});

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "99999999-9999-4999-8999-999999999999";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

function makeProjectRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PROJECT_ID,
    companyId: COMPANY_ID,
    goalId: null,
    name: "Growth Engine",
    description: "Core growth project",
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
    ...overrides,
  };
}

function createTableMeteredDb(options: {
  projectRows?: Array<ReturnType<typeof makeProjectRow>>;
  delayMs?: number;
} = {}) {
  const projectRows = options.projectRows ?? [makeProjectRow()];
  const queryTables: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const db = {
    select: vi.fn(() => {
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
        queryTables.push(tableName);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const result = tableName === "projects" ? projectRows : [];
        const p = options.delayMs
          ? new Promise<unknown[]>((resolve) => setTimeout(() => resolve(result), options.delayMs))
          : Promise.resolve(result);
        return p
          .finally(() => {
            inFlight -= 1;
          })
          .then(onFulfilled, onRejected);
      };
      return builder;
    }),
  } as unknown as Db;

  return {
    db,
    queryTables,
    getMaxInFlight: () => maxInFlight,
  };
}

function createApp(db: Db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, membershipRole: "operator", status: "active" }],
    };
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("GET /api/projects/:id performance, concurrency cap, and OTel spans", () => {
  let exporter: InMemorySpanExporter;
  let provider: TracerProvider;
  let manager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    vi.clearAllMocks();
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

  it("queries projects table only once for slug GET /api/projects/:slug and emits compact Server-Timing + folded OTel spans", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const { db, queryTables } = createTableMeteredDb();
    mockAccess.decideReads.mockResolvedValue([{ allowed: true }]);

    const app = createApp(db);
    const res = await request(app).get(`/api/projects/growth-engine?companyId=${COMPANY_ID}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(PROJECT_ID);
    expect(res.body.urlKey).toBe("growth-engine");

    // Slug lookup must reuse the resolved project row instead of re-querying `projects` by id.
    expect(queryTables.filter((t) => t === "projects")).toHaveLength(1);
    expect(mockAccess.decideReads).toHaveBeenCalledTimes(1);
    expect(mockAccess.decide).not.toHaveBeenCalled();

    const serverTiming = res.headers["server-timing"];
    expect(serverTiming).toBeDefined();
    expect(serverTiming).toContain("paperclip_project;dur=");
    expect(serverTiming).toContain("project_resolve;dur=");
    expect(serverTiming).toContain("project_access;dur=");
    expect(serverTiming).toContain("project_hydrate;dur=");
    // Hydration subphases stay folded in OTel and out of Server-Timing so the header stays compact.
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
  });

  it("caps concurrent DB queries inside projectService.getById hydration to <= 2", async () => {
    const { db, queryTables, getMaxInFlight } = createTableMeteredDb({ delayMs: 10 });
    const svc = projectService(db);

    const project = await svc.getById(PROJECT_ID);

    expect(project?.id).toBe(PROJECT_ID);
    expect(queryTables).toContain("projects");
    expect(queryTables).toContain("project_goals");
    expect(queryTables).toContain("project_workspaces");
    expect(queryTables).toContain("plugins");
    expect(queryTables).toContain("plugin_managed_resources");
    expect(getMaxInFlight()).toBeLessThanOrEqual(2);
  });

  it("skips hydration queries on UUID GET /api/projects/:id when the project belongs to another company", async () => {
    const { db, queryTables } = createTableMeteredDb({
      projectRows: [makeProjectRow({ companyId: OTHER_COMPANY_ID })],
    });
    const app = createApp(db);

    const res = await request(app).get(`/api/projects/${PROJECT_ID}`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Project not found" });
    expect(queryTables).toEqual(["projects"]);
    expect(mockAccess.decide).not.toHaveBeenCalled();
  });

  it("overlaps access check with hydration on UUID GET /api/projects/:id and returns 404 when denied", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const { db, queryTables } = createTableMeteredDb();
    mockAccess.decide.mockResolvedValue({ allowed: false, reason: "deny_project_private" });

    const app = createApp(db);
    const res = await request(app).get(`/api/projects/${PROJECT_ID}`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Project not found" });
    expect(queryTables.filter((t) => t === "projects")).toHaveLength(1);
    expect(mockAccess.decide).toHaveBeenCalledTimes(1);
  });
});
