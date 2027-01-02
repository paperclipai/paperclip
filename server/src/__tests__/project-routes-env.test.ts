import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();

const mockProjectService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  createWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
  updateWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
  remove: vi.fn(),
  assertDeletionAllowed: vi.fn(),
  reopenAfterDeletionDrain: vi.fn(),
  resolveByReference: vi.fn(),
}));
const mockSecretService = vi.hoisted(() => ({
  normalizeEnvBindingsForPersistence: vi.fn(),
}));
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));
const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockHeartbeatService = vi.hoisted(() => ({
  cancelRun: vi.fn(),
  waitForRunExecutionDrain: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockProtectedKeyHolders = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));
const mockToolAccessService = vi.hoisted(() => ({
  listProjectRepositories: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: mockGetTelemetryClient,
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  environmentService: () => mockEnvironmentService,
  heartbeatService: () => mockHeartbeatService,
  logActivity: mockLogActivity,
  projectService: () => mockProjectService,
  secretService: () => mockSecretService,
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/workspace-runtime.js", () => ({
  startRuntimeServicesForWorkspaceControl: vi.fn(),
  stopRuntimeServicesForExecutionWorkspace: vi.fn(),
  stopRuntimeServicesForProjectWorkspace: vi.fn(),
}));

vi.mock("../services/tool-access.js", () => ({
  toolAccessService: () => mockToolAccessService,
}));

function registerModuleMocks() {
  vi.doMock("../services/workspace-source-lock.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../services/workspace-source-lock.js")>();
    return {
      ...actual,
      withIndependentWorkspaceSourceLocks: ((db, input, action) => Object.hasOwn(db, "$client")
        ? actual.withIndependentWorkspaceSourceLocks(db, input, action)
        : db.transaction(action)) as typeof actual.withIndependentWorkspaceSourceLocks,
    };
  });
  vi.doMock("../services/protected-environment-keys.js", async () => ({
    ...await vi.importActual<typeof import("../services/protected-environment-keys.js")>("../services/protected-environment-keys.js"),
    listProtectedEnvironmentKeyHolders: mockProtectedKeyHolders,
  }));
  vi.doMock("../services/activity-log.js", async () => ({
    ...await vi.importActual<typeof import("../services/activity-log.js")>("../services/activity-log.js"),
    persistActivity: async (db: unknown, input: unknown) => { await mockLogActivity(db, input); return { activity: { id: "activity" }, publication: null }; },
    publishActivity: vi.fn(),
  }));
  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    environmentService: () => mockEnvironmentService,
    heartbeatService: () => mockHeartbeatService,
    logActivity: mockLogActivity,
    projectService: () => mockProjectService,
    secretService: () => mockSecretService,
    workspaceOperationService: () => mockWorkspaceOperationService,
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));

  vi.doMock("../services/workspace-runtime.js", () => ({
    startRuntimeServicesForWorkspaceControl: vi.fn(),
    stopRuntimeServicesForExecutionWorkspace: vi.fn(),
    stopRuntimeServicesForProjectWorkspace: vi.fn(),
  }));

  vi.doMock("../services/tool-access.js", () => ({
    toolAccessService: () => mockToolAccessService,
  }));
}

async function createApp(
  database: Record<string, any> = {
    transaction: async (effect: (tx: unknown) => unknown) => effect({}),
  },
  actorOverride?: Record<string, unknown>,
) {
  const [{ projectRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/projects.js")>("../routes/projects.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actorOverride ?? {
      type: "board",
      userId: "board-user",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", projectRoutes(database as any));
  app.use(errorHandler);
  return app;
}

function buildProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "project-1",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Project",
    description: null,
    status: "backlog",
    leadAgentId: null,
    targetDate: null,
    color: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/project",
      effectiveLocalFolder: "/tmp/project",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("project env routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../routes/projects.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.doUnmock("../services/environments.js");
    vi.doUnmock("../services/secrets.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockProjectService.assertDeletionAllowed.mockReset();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "project:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockProjectService.resolveByReference.mockResolvedValue({ ambiguous: false, project: null });
    mockProjectService.createWorkspace.mockResolvedValue(null);
    mockProjectService.listWorkspaces.mockResolvedValue([]);
    mockEnvironmentService.getById.mockReset();
    mockSecretService.normalizeEnvBindingsForPersistence.mockImplementation(async (_companyId, env) => env);
    mockProtectedKeyHolders.mockResolvedValue([]);
  });

  it("saves a protected env key and returns a notice that names the environment", async () => {
    const env = { DESKTOP_SESSION: { type: "plain", value: "mine" }, OTHER: { type: "plain", value: "ok" } };
    mockProtectedKeyHolders.mockResolvedValue([{ environmentId: "computer", environmentName: "Team Computer", keys: new Set(["DESKTOP_SESSION"]) }]);
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockProjectService.update.mockResolvedValue(buildProject({ env }));
    const app = await createApp();
    const res = await request(app).patch("/api/projects/project-1").send({ env });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockProjectService.update).toHaveBeenCalledWith("project-1", expect.objectContaining({ env }));
    expect(res.body.configurationWarnings).toEqual([{ code: "protected_environment_variable", field: "env.DESKTOP_SESSION",
      message: "DESKTOP_SESSION is set by Team Computer on its tasks. Agents running there may see the platform's value instead of this one." }]);
  });

  it("returns no notice when the update does not change env", async () => {
    mockProtectedKeyHolders.mockResolvedValue([{ environmentId: "computer", environmentName: "Team Computer", keys: new Set(["DESKTOP_SESSION"]) }]);
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockProjectService.update.mockResolvedValue(buildProject({ name: "Renamed" }));
    const app = await createApp();
    const res = await request(app).patch("/api/projects/project-1").send({ name: "Renamed" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).not.toHaveProperty("configurationWarnings");
    expect(mockProtectedKeyHolders).not.toHaveBeenCalled();
  });

  it('requires workspace-write authority to attach a repository despite project read access', async () => {
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockAccessService.decide.mockImplementation(async (input) => ({ allowed: input.action !== 'project:write_workspace',
      action: input.action, reason: 'deny_no_grant', explanation: 'Workspace write permission required.' }));
    const app = await createApp();
    await request(app).post('/api/projects/project-1/workspaces').send({ name: 'Repository', repoUrl: 'https://github.com/acme/skills' }).expect(403);
    await request(app).put('/api/projects/project-1/repositories').send({ repositoryIds: ['42'] }).expect(403);
    expect(mockProjectService.createWorkspace).not.toHaveBeenCalled();
  });

  it("denies managed-file deletion without workspace-write authority", async () => {
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockAccessService.decide.mockImplementation(async (input) => ({
      allowed: input.action !== "project:write_workspace",
      action: input.action, reason: "deny_no_grant", explanation: "Workspace write permission required.",
    }));
    const app = await createApp();
    await request(app).delete("/api/projects/project-1?deleteFiles=true").expect(403);
    expect(mockProjectService.assertDeletionAllowed).not.toHaveBeenCalled();
    expect(mockProjectService.remove).not.toHaveBeenCalled();
  });

  it("rejects a default repository that is not in the selected repositories", async () => {
    mockProjectService.getById.mockResolvedValue(buildProject());
    const app = await createApp();
    const res = await request(app).put("/api/projects/project-1/repositories").send({ repositoryIds: ["42"], defaultRepositoryId: "43" });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
  });

  it("normalizes env bindings on create and logs only env keys", async () => {
    const normalizedEnv = {
      API_KEY: {
        type: "secret_ref",
        secretId: "11111111-1111-4111-8111-111111111111",
        version: "latest",
      },
    };
    mockSecretService.normalizeEnvBindingsForPersistence.mockResolvedValue(normalizedEnv);
    mockProjectService.create.mockResolvedValue(buildProject({ env: normalizedEnv }));

    const app = await createApp();
    const res = await request(app)
      .post("/api/companies/company-1/projects")
      .send({
        name: "Project",
        env: normalizedEnv,
      });

    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
    expect(mockSecretService.normalizeEnvBindingsForPersistence).toHaveBeenCalledWith(
      "company-1",
      normalizedEnv,
      expect.objectContaining({ fieldPath: "env" }),
    );
    expect(mockProjectService.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ env: normalizedEnv }),
      expect.objectContaining({ userId: "board-user" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({
          envKeys: ["API_KEY"],
        }),
      }),
    );
  });

  it("normalizes env bindings on update and avoids logging raw values", async () => {
    const normalizedEnv = {
      PLAIN_KEY: { type: "plain", value: "top-secret" },
    };
    mockSecretService.normalizeEnvBindingsForPersistence.mockResolvedValue(normalizedEnv);
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockProjectService.update.mockResolvedValue(buildProject({ env: normalizedEnv }));

    const app = await createApp();
    const res = await request(app)
      .patch("/api/projects/project-1")
      .send({
        env: normalizedEnv,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: {
          changedKeys: ["env"],
          envKeys: ["PLAIN_KEY"],
        },
      }),
    );
  });

  it.each([false, true].flatMap(deleteFiles => ["retained task workspaces", "linked tasks"].map(dependency => ({ deleteFiles, dependency }))))("rejects $dependency before claiming deletion or stopping activity (cleanup: $deleteFiles)", async ({ deleteFiles, dependency }) => {
    const { conflict } = await import("../errors.js");
    const project = buildProject({ status: deleteFiles ? "backlog" : "deleting" });
    mockProjectService.getById.mockResolvedValue(project);
    mockProjectService.assertDeletionAllowed.mockRejectedValue(conflict(`This project has ${dependency}.`));
    const update = vi.fn();
    const transaction = vi.fn();
    const select = vi.fn();
    const app = await createApp({ update, transaction, select });

    const result = await request(app).delete(`/api/projects/project-1?deleteFiles=${deleteFiles}`);

    expect(result.status).toBe(409);
    expect(result.body.error).toContain(dependency);
    expect(mockProjectService.assertDeletionAllowed).toHaveBeenCalledWith(project);
    expect(update).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    expect(mockHeartbeatService.waitForRunExecutionDrain).not.toHaveBeenCalled();
    expect(mockProjectService.remove).not.toHaveBeenCalled();
  });

  it.each([false, true])("allows only one concurrent project deletion claim and keeps the project fenced after stop failure (cleanup: %s)", async (deleteFiles) => {
    let status = deleteFiles ? "backlog" : "deleting";
    let claimHeld = false;
    let releaseStop!: () => void;
    let stopStarted!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stopStartedGate = new Promise<void>((resolve) => { stopStarted = resolve; });
    mockProjectService.getById.mockImplementation(async () => buildProject({ status }));
    mockHeartbeatService.cancelRun.mockReset();
    mockHeartbeatService.waitForRunExecutionDrain.mockImplementation(async () => {
      stopStarted();
      await stopGate;
      throw new Error("Timed out waiting for heartbeat run run-1");
    });

    let selectCount = 0;
    const query = () => {
      const rows = selectCount++ === 1 ? [{ id: "run-1" }] : [];
      return { from: () => ({ where: async () => rows }) };
    };
    const update = () => {
      let nextStatus: string | undefined;
      return {
        set: (value: { status: string }) => {
          nextStatus = value.status;
          return {
            where: () => {
              if (nextStatus !== "deleting" && status === "deleting") status = nextStatus ?? status;
              return Object.assign(Promise.resolve([]), {
                returning: async () => {
                  if (nextStatus === "deleting") {
                    if (claimHeld) return [];
                    claimHeld = true;
                    status = "deleting";
                    return [{ id: "project-1" }];
                  }
                  return [];
                },
              });
            },
          };
        },
      };
    };
    const database = {
      select: () => query(),
      update,
      transaction: async (effect: (tx: unknown) => unknown) => effect({ execute: vi.fn(), update, select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) }),
    };
    const app = await createApp(database);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const firstDelete = request(baseUrl)
        .delete(`/api/projects/project-1?deleteFiles=${deleteFiles}`)
        .then((response) => response);
      await stopStartedGate;

      const competingDelete = await request(baseUrl).delete("/api/projects/project-1");
      expect(competingDelete.status).toBe(409);
      expect(competingDelete.body.error).toContain("already in progress");
      expect(mockProjectService.remove).not.toHaveBeenCalled();

      releaseStop();
      const firstResult = await firstDelete;
      expect(firstResult.status).toBe(409);
      expect(status).toBe("deleting");
      expect(mockProjectService.remove).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it.skipIf(!embeddedPostgresSupport.supported).each([false, true])(
    "waits for startup with a one-connection main pool (existing claim: %s)",
    async (hasClaim) => {
      const database = await startEmbeddedPostgresTestDatabase("paperclip-deletion-claim-");
      try {
        // Load the database factory and lock helper from the same module graph
        // as the route so they share its dedicated connection registry.
        const [{ createDb }, { withWorkspaceSourceLocks }] = await Promise.all([
          import("@paperclipai/db"),
          vi.importActual<typeof import("../services/workspace-source-lock.js")>("../services/workspace-source-lock.js"),
        ]);
        const db = createDb(database.connectionString, { maxConnections: 1 });
        const observer = createDb(database.connectionString);
        const companyId = randomUUID();
        await db.insert(companies).values({ id: companyId, name: "Deletion claim", issuePrefix: `C${companyId.slice(0, 6)}` });
        const [project] = await db.insert(projects).values({
          companyId, name: "Claimed project", status: "in_progress",
          deletionClaimToken: hasClaim ? randomUUID() : null,
          deletionClaimExpiresAt: hasClaim ? new Date(Date.now() + 60_000) : null,
        }).returning();
        mockProjectService.getById.mockImplementation(async () => {
          const [fresh] = await db.select().from(projects).where(eq(projects.id, project.id));
          return buildProject(fresh);
        });
        mockProjectService.remove.mockResolvedValue(buildProject(project));
        const app = await createApp(db as unknown as Record<string, any>);
        const locked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const startup = withWorkspaceSourceLocks(db, { companyId, projectIds: [project.id] }, async () => {
          locked.resolve();
          await release.promise;
        });
        let responseWhileLocked: request.Response | undefined;
        await Promise.race([locked.promise, startup]);
        const pendingDelete = request(app).delete(`/api/projects/${project.id}?deleteFiles=true`).then((result) => {
          responseWhileLocked = result;
          return result;
        });
        try {
          await expect.poll(async () => {
            if (responseWhileLocked) {
              throw new Error(`Deletion completed early: ${responseWhileLocked.status} ${JSON.stringify(responseWhileLocked.body)}`);
            }
            const [row] = await observer.execute(sql`select exists (
              select from pg_locks where locktype = 'advisory' and not granted
                and database = (select oid from pg_database where datname = current_database())
            ) as waiting`);
            return row?.waiting;
          }).toBe(true);
          // Model the startup write that must finish before it can release its lock.
          let persisted = false;
          const persist = db.update(projects).set({ updatedAt: new Date() })
            .where(eq(projects.id, project.id)).then(() => { persisted = true; });
          void persist.catch(() => undefined);
          await expect.poll(() => persisted).toBe(true);
          expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
          expect(mockProjectService.remove).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          await Promise.all([startup, pendingDelete]);
        }
        const response = await pendingDelete;
        expect(response.status, JSON.stringify(response.body)).toBe(hasClaim ? 409 : 200);
        if (hasClaim) {
          expect(response.body.error).toContain("already in progress");
          expect(mockProjectService.remove).not.toHaveBeenCalled();
        } else {
          expect(mockProjectService.remove).toHaveBeenCalledWith(project.id, {
            deleteFiles: true, deletionClaimToken: expect.any(String),
          });
        }
        expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
        expect(await db.select().from(projects).where(eq(projects.id, project.id))).toMatchObject([{
          status: hasClaim ? "in_progress" : "deleting",
          deletionClaimToken: hasClaim ? project.deletionClaimToken : expect.any(String),
        }]);
      } finally {
        await database.cleanup();
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it.skipIf(!embeddedPostgresSupport.supported)(
    "reopens an interrupted deletion only after its claim expires and execution drains",
    async () => {
      const database = await startEmbeddedPostgresTestDatabase("paperclip-project-recovery-");
      try {
        const [{ createDb }, { projectService }] = await Promise.all([
          import("@paperclipai/db"),
          vi.importActual<typeof import("../services/projects.js")>("../services/projects.js"),
        ]);
        const db = createDb(database.connectionString);
        const service = projectService(db);
        const companyId = randomUUID();
        await db.insert(companies).values({ id: companyId, name: "Recovery", issuePrefix: "REC" });
        const [project] = await db.insert(projects).values({
          companyId, name: "Interrupted project", status: "deleting",
          deletionClaimToken: randomUUID(),
          deletionClaimExpiresAt: new Date(Date.now() + 60_000),
        }).returning();
        const [agent] = await db.insert(agents).values({ companyId, name: "Worker" }).returning();
        const [run] = await db.insert(heartbeatRuns).values({
          companyId, agentId: agent.id, status: "cancelled", contextSnapshot: { projectId: project.id },
        }).returning();
        const [retry] = await db.insert(heartbeatRuns).values({
          companyId, agentId: agent.id, status: "scheduled_retry", contextSnapshot: { projectId: project.id },
        }).returning();
        mockHeartbeatService.cancelRun.mockResolvedValue(undefined);
        mockProjectService.getById.mockImplementation(service.getById);
        mockProjectService.update.mockImplementation(service.update);
        mockProjectService.reopenAfterDeletionDrain.mockImplementation(service.reopenAfterDeletionDrain);
        const app = await createApp(db as unknown as Record<string, any>);
        const endpoint = `/api/projects/${project.id}`;
        const readProject = async () => (await db.select().from(projects).where(eq(projects.id, project.id)))[0];

        await db.update(projects).set({ deletionClaimExpiresAt: new Date(0) }).where(eq(projects.id, project.id));
        const invalidStatus = await request(app).patch(endpoint).send({ status: "deleting" });
        expect(invalidStatus.status).toBe(400);
        expect(await readProject()).toMatchObject({
          status: "deleting", deletionClaimToken: project.deletionClaimToken, deletionClaimExpiresAt: new Date(0),
        });
        expect(mockHeartbeatService.waitForRunExecutionDrain).not.toHaveBeenCalled();
        await db.update(projects).set({ deletionClaimExpiresAt: new Date(Date.now() + 60_000) }).where(eq(projects.id, project.id));

        mockAccessService.decide.mockResolvedValueOnce({ allowed: true })
          .mockResolvedValueOnce({ allowed: false, explanation: "Workspace write permission required" });
        const forbidden = await request(app).patch(endpoint).send({ status: "in_progress" });
        expect(forbidden.status).toBe(403);

        const compound = await request(app).patch(endpoint).send({ status: "in_progress", name: "New name" });
        expect(compound.status).toBe(409);
        expect(compound.body.error).toContain("separately");

        const activeClaim = await request(app).patch(endpoint).send({ status: "in_progress" });
        expect(activeClaim.status).toBe(409);
        expect(activeClaim.body.error).toContain("already in progress");
        expect(mockHeartbeatService.waitForRunExecutionDrain).not.toHaveBeenCalled();
        expect((await readProject()).deletionClaimToken).toBe(project.deletionClaimToken);

        await db.update(projects).set({ deletionClaimExpiresAt: new Date(0) }).where(eq(projects.id, project.id));
        mockHeartbeatService.waitForRunExecutionDrain.mockResolvedValue(undefined).mockRejectedValueOnce(
          new Error(`Timed out waiting for heartbeat run ${run.id} execution to drain`),
        );
        const timeout = await request(app).patch(endpoint).send({ status: "in_progress" });
        expect(timeout.status).toBe(409);
        expect(timeout.body.error).toContain("activity is still stopping");
        expect(await readProject()).toMatchObject({
          status: "deleting", deletionClaimToken: null, deletionClaimExpiresAt: null,
        });

        const drainStarted = Promise.withResolvers<void>();
        const releaseDrain = Promise.withResolvers<void>();
        mockHeartbeatService.waitForRunExecutionDrain.mockImplementationOnce(async () => {
          drainStarted.resolve();
          await releaseDrain.promise;
        });
        const pendingRecovery = request(app).patch(endpoint).send({ status: "in_progress" }).then((response) => response);
        try {
          await Promise.race([drainStarted.promise, pendingRecovery]);
          expect(await readProject()).toMatchObject({ status: "deleting", deletionClaimToken: expect.any(String) });
          const deletion = await request(app).delete(endpoint + "?deleteFiles=true");
          expect(deletion.status).toBe(409);
          expect(mockProjectService.remove).not.toHaveBeenCalled();
        } finally {
          releaseDrain.resolve();
          await pendingRecovery;
        }

        const recovery = await pendingRecovery;
        expect(recovery.status, JSON.stringify(recovery.body)).toBe(200);
        expect(recovery.body).toMatchObject({ id: project.id, status: "in_progress" });
        expect(recovery.body).not.toHaveProperty("deletionClaimToken");
        expect(await readProject()).toMatchObject({
          status: "in_progress", deletionClaimToken: null, deletionClaimExpiresAt: null,
        });
        expect(mockHeartbeatService.waitForRunExecutionDrain).toHaveBeenCalledWith(run.id, { timeoutMs: 30_000 });
        expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(retry.id, expect.stringContaining("recovering"));
        expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalledWith(run.id, expect.any(String));
        expect(mockProjectService.remove).not.toHaveBeenCalled();
        expect(mockLogActivity).toHaveBeenCalledWith(db, expect.objectContaining({
          action: "project.updated", entityId: project.id, details: { changedKeys: ["status"] },
        }));
      } finally {
        mockProjectService.update.mockReset();
        mockProjectService.reopenAfterDeletionDrain.mockReset();
        mockHeartbeatService.waitForRunExecutionDrain.mockReset();
        await database.cleanup();
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it.each(["cancelled", "running"])("recovers a fenced project with database-only deletion after draining a %s run", async (runStatus) => {
    const expiredClaimToken = "expired-claim";
    mockProjectService.getById.mockResolvedValue(buildProject({
      status: "deleting",
      deletionClaimToken: expiredClaimToken,
      deletionClaimExpiresAt: new Date(Date.now() - 1_000),
    }));
    mockProjectService.remove.mockResolvedValue(buildProject({ fileCleanup: "not_requested" }));
    mockHeartbeatService.cancelRun.mockResolvedValue(undefined);
    let releaseDrain!: () => void;
    let drainStarted!: () => void;
    const drainGate = new Promise<void>((resolve) => { releaseDrain = resolve; });
    const drainStartedGate = new Promise<void>((resolve) => { drainStarted = resolve; });
    mockHeartbeatService.waitForRunExecutionDrain.mockImplementation(async () => {
      drainStarted();
      await drainGate;
    });

    let claimToken: string | null = null;
    let selectCount = 0;
    const update = vi.fn(() => ({
      set: (value: { deletionClaimToken: string }) => {
        claimToken = value.deletionClaimToken;
        return { where: () => ({ returning: async () => [{ id: "project-1" }] }) };
      },
    }));
    const database = {
      update,
      transaction: async (effect: (tx: unknown) => unknown) => effect({ execute: vi.fn(), update, select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) }),
      select: () => ({
        from: () => ({
          where: () => {
            const rows = selectCount++ === 1 ? [{ id: "run-1", status: runStatus }] : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async () => [{ id: "project-1", expiresAt: new Date(Date.now() + 60_000) }],
            });
          },
        }),
      }),
    };
    const app = await createApp(database);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const pendingDelete = request(`http://127.0.0.1:${address.port}`)
      .delete("/api/projects/project-1").then((response) => response);
    try {
      await drainStartedGate;
      expect(claimToken).toEqual(expect.any(String));
      expect(claimToken).not.toBe(expiredClaimToken);
      expect(mockProjectService.remove).not.toHaveBeenCalled();
    } finally {
      releaseDrain();
      await pendingDelete;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    const result = await pendingDelete;
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.fileCleanup).toBe("not_requested");
    expect(mockProjectService.remove).toHaveBeenCalledWith("project-1", {
      deleteFiles: false,
      deletionClaimToken: claimToken,
    });
    expect(mockHeartbeatService.waitForRunExecutionDrain).toHaveBeenCalledWith("run-1", { timeoutMs: 30_000 });
    if (runStatus === "running") {
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("run-1", expect.any(String));
    } else {
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    }
  });

  it("forwards refresh=true on GET /companies/:companyId/project-repositories to listProjectRepositories", async () => {
    mockToolAccessService.listProjectRepositories.mockResolvedValue({
      repositories: [{ id: "1", fullName: "cryppadotta/paperclip-ceo", url: "https://github.com/cryppadotta/paperclip-ceo", connections: ["GitHub"] }],
      connections: [{ id: "conn-1", name: "GitHub" }],
      connectionCount: 1,
      failedConnectionCount: 0,
    });

    const app = await createApp();

    const normalRes = await request(app).get("/api/companies/company-1/project-repositories");
    expect(normalRes.status, JSON.stringify(normalRes.body)).toBe(200);
    expect(mockToolAccessService.listProjectRepositories).toHaveBeenLastCalledWith("company-1", "board-user", true);

    const refreshRes = await request(app).get("/api/companies/company-1/project-repositories?refresh=true");
    expect(refreshRes.status, JSON.stringify(refreshRes.body)).toBe(200);
    expect(mockToolAccessService.listProjectRepositories).toHaveBeenLastCalledWith("company-1", "board-user", true, { refresh: true });

    const agentApp = await createApp(undefined, {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });
    const agentRefreshRes = await request(agentApp).get("/api/companies/company-1/project-repositories?refresh=true");
    expect(agentRefreshRes.status, JSON.stringify(agentRefreshRes.body)).toBe(403);
  });
});
