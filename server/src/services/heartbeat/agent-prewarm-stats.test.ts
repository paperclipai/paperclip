import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb, environmentLeases, environments, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { agentRoutes } from "../../routes/agents.js";
import * as environmentsModule from "../environments.js";
import { environmentRuntimeService } from "../environment-runtime.js";
import * as pluginRegistryModule from "../plugin-registry.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { resolveRunnerEnvironmentForRun } from "../runner-environment-lifecycle.js";
import {
  PrewarmStandbyLeaseRegistry,
  defaultPrewarmStandbyLeaseRegistry,
} from "../native-runtime/prewarm-standby-lease-registry.js";
import { prewarmPluginEnvironment } from "./agent-prewarm-environment.js";
import { AgentPrewarmCoordinator } from "./agent-prewarm.js";

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

describe("AgentPrewarmCoordinator mode upgrades and standby TTL alignment", () => {
  it("upgrades memory_only to full even while a project-restarted memory_only run is in flight, and honors standby TTL > 150s", async () => {
    const previousTtl = process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS;
    try {
      process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS = "240000";
      let nowMs = 1_000_000;
      const events: Array<{ mode: string; projectId: string | null }> = [];
      let releaseSecond!: () => void;
      let runIndex = 0;

      const standbyRegistry = new PrewarmStandbyLeaseRegistry({ now: () => nowMs });
      const coordinator = new AgentPrewarmCoordinator({
        now: () => nowMs,
        standbyLeaseRegistry: standbyRegistry,
        runner: async (input) => {
          runIndex += 1;
          events.push({ mode: input.mode ?? "full", projectId: input.projectId });
          if (runIndex === 2) {
            await new Promise<void>((resolve) => {
              releaseSecond = resolve;
            });
          }
        },
      });

      const first = coordinator.request({
        companyId: "co-1",
        userId: "user-1",
        agentId: "agent-1",
        source: "composer",
        mode: "memory_only",
        projectId: "proj-1",
      });
      expect(first.status).toBe("started");
      await Promise.resolve();
      await Promise.resolve();

      const projectRestart = coordinator.request({
        companyId: "co-1",
        userId: "user-1",
        agentId: "agent-1",
        source: "composer",
        mode: "memory_only",
        projectId: "proj-2",
      });
      expect(projectRestart.status).toBe("started");

      const inFlightUpgrade = coordinator.request({
        companyId: "co-1",
        userId: "user-1",
        agentId: "agent-1",
        source: "composer",
        mode: "full",
        projectId: "proj-2",
      });
      expect(inFlightUpgrade.status).toBe("started");
      expect(inFlightUpgrade.reason).toBe("restarting_after_cancel");
      releaseSecond();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(events).toEqual([
        { mode: "memory_only", projectId: "proj-1" },
        { mode: "memory_only", projectId: "proj-2" },
        { mode: "full", projectId: "proj-2" },
      ]);

      const downgrade = coordinator.request({
        companyId: "co-1",
        userId: "user-1",
        agentId: "agent-1",
        source: "composer",
        mode: "memory_only",
        projectId: "proj-2",
      });
      expect(downgrade.status).toBe("debounced");

      standbyRegistry.register({
        key: {
          companyId: "co-1",
          agentId: "agent-1",
          environmentId: "env-1",
          pluginId: "plugin-1",
          driverKey: "unikraft-tasks",
          configDigest: "sha256:test",
          lifecycleMode: "warm",
          workerProcessToken: null,
        },
        userId: "user-1",
        standbyRunId: "run-long-ttl",
        source: "composer",
        providerLease: { providerLeaseId: "lease-long-ttl" },
        ttlMs: 240_000,
        onRelease: () => undefined,
      });

      nowMs += 200_000;
      coordinator.request({
        companyId: "co-1",
        userId: "user-1",
        agentId: "agent-2",
        source: "composer",
        mode: "memory_only",
      });
      expect(standbyRegistry.size).toBe(1);

      await coordinator.shutdown();
    } finally {
      if (previousTtl === undefined) delete process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS;
      else process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS = previousTtl;
    }
  });
});

describePg("GET /api/companies/:companyId/prewarm-stats auth and tenant isolation", () => {
  it("enforces auth, company access, and hides processActiveStandbyCount from non-instance-admin board users", async () => {
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-stats-");
    try {
      const db = createDb(database.connectionString);
      const companyId = randomUUID();
      const otherCompanyId = randomUUID();
      const agentId = randomUUID();
      const userId = randomUUID();
      await db.insert(companies).values([
        { id: companyId, name: "Stats Co", issuePrefix: "STC" },
        { id: otherCompanyId, name: "Other Co", issuePrefix: "OTC" },
      ]);
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "owner",
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Prewarm Mode Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: { command: "echo hi" },
      });

      const standbyRegistry = new PrewarmStandbyLeaseRegistry();
      standbyRegistry.register({
        key: {
          companyId: otherCompanyId,
          agentId: randomUUID(),
          environmentId: randomUUID(),
          pluginId: "plugin-1",
          driverKey: "unikraft-tasks",
          configDigest: "sha256:other",
          lifecycleMode: "warm",
          workerProcessToken: null,
        },
        userId: randomUUID(),
        standbyRunId: "other-run",
        source: "composer",
        providerLease: { providerLeaseId: "other-lease" },
        ttlMs: 90_000,
        onRelease: () => undefined,
      });

      const coordinator = new AgentPrewarmCoordinator({
        standbyLeaseRegistry: standbyRegistry,
        runner: async () => undefined,
      });

      const buildApp = (actor: Record<string, unknown>) => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          (req as unknown as { actor: Record<string, unknown> }).actor = actor;
          next();
        });
        app.use("/api", agentRoutes(db, { agentPrewarmCoordinator: coordinator }));
        app.use(errorHandler);
        return app;
      };

      const unauthRes = await request(buildApp({ type: "none" })).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(unauthRes.status).toBe(401);

      const agentRes = await request(buildApp({ type: "agent", agentId, companyId })).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(agentRes.status).toBe(403);

      const wrongCoRes = await request(
        buildApp({
          type: "board",
          userId,
          source: "session",
          isInstanceAdmin: false,
          companyIds: [otherCompanyId],
        }),
      ).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(wrongCoRes.status).toBe(403);

      const boardApp = buildApp({
        type: "board",
        userId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });
      const okRes = await request(boardApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(okRes.status).toBe(200);
      expect(okRes.body).toMatchObject({
        companyId,
        activeStandbyCount: 0,
        standbyAcquired: 0,
        standbyClaimed: 0,
        hitRate: 0,
        config: {
          standbyEnabled: false,
          standbyTtlMs: 90_000,
          maxPerUser: 2,
        },
      });
      expect(okRes.body.processActiveStandbyCount).toBeUndefined();

      const adminApp = buildApp({
        type: "board",
        userId,
        source: "session",
        isInstanceAdmin: true,
        companyIds: [companyId],
      });
      const adminRes = await request(adminApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.processActiveStandbyCount).toBe(1);

      const prewarmModeRes = await request(boardApp)
        .post(`/api/agents/${agentId}/prewarm`)
        .send({ source: "composer", mode: "memory_only" });
      expect(prewarmModeRes.status).toBe(202);

      const unknownIssueRes = await request(boardApp)
        .post(`/api/agents/${agentId}/prewarm`)
        .send({ source: "composer", issueId: randomUUID() });
      expect(unknownIssueRes.status).toBe(404);

      await coordinator.shutdown();
    } finally {
      await database.cleanup();
    }
  }, 45_000);
});

describePg("prewarmPluginEnvironment standby selection vs explicit issueId resume", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("acquires a claimable standby lease on brand-new prewarm even when unrelated retained leases exist, lets Turn 1 claim it, and resumes only on exact issueId", async () => {
    const previousStandbyEnabled = process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
    await defaultPrewarmStandbyLeaseRegistry.shutdown();
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-standby-sel-");
    try {
      delete process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
      const db = createDb(database.connectionString);
      const companyId = randomUUID();
      const userId = randomUUID();
      const agentId = randomUUID();
      const envId = randomUUID();
      const oldIssueId = randomUUID();
      const newIssueId = randomUUID();

      await db.insert(companies).values({ id: companyId, name: "Standby Sel Co", issuePrefix: "SSC" });
      await db.insert(environments).values({
        id: envId,
        name: "Unikraft Computer",
        driver: "plugin",
        status: "active",
        config: {
          pluginKey: "paperclip-cloud.plugin-agent-computer",
          driverKey: "unikraft-tasks",
          driverConfig: { region: "us" },
        },
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Unikraft Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        runtimeConfig: { aiConnection: { connectionId: randomUUID() } },
        defaultEnvironmentId: envId,
      });
      await db.insert(issues).values([
        { id: oldIssueId, companyId, title: "Old Issue", status: "done" },
        { id: newIssueId, companyId, title: "Brand New Issue", status: "todo" },
      ]);
      await db.insert(environmentLeases).values({
        companyId,
        environmentId: envId,
        issueId: oldIssueId,
        leasePolicy: "reuse_by_environment",
        status: "retained",
        providerLeaseId: "uk-old-retained-1",
        metadata: { agentId, region: "us" },
        lastUsedAt: new Date(),
      });

      const workerToken = Symbol("worker-standby-sel");
      const longExpiry = new Date(Date.now() + 60 * 60_000).toISOString();
      const acquireCalls: unknown[] = [];
      const plugin = {
        id: "plugin-unikraft",
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        status: "ready",
        manifestJson: {
          capabilities: ["environment.drivers.register"],
          environmentDrivers: [
            { driverKey: "unikraft-tasks", supportsTasks: true, warmTaskVersion: 1 },
          ],
        },
      };
      vi.spyOn(pluginRegistryModule, "pluginRegistryService").mockReturnValue({
        getByKey: async () => plugin,
        getById: async () => plugin,
      } as never);

      const workerManager = {
        isRunning: () => true,
        getWorker: () => ({
          processToken: workerToken,
          supportedMethods: [
            "environmentAcquireLease",
            "environmentReleaseLease",
            "environmentResumeLease",
            "environmentTask",
          ],
        }),
        call: vi.fn(async (_pluginId: string, method: string) => {
          if (method === "environmentAcquireLease") {
            acquireCalls.push(method);
            return {
              providerLeaseId: `uk-standby-${acquireCalls.length}`,
              expiresAt: longExpiry,
              metadata: { region: "us" },
            };
          }
          return undefined;
        }),
      } as unknown as PluginWorkerManager;

      const resumeMock = vi.fn(async () => ({
        providerLeaseId: "uk-old-retained-1",
        metadata: { agentId, region: "us" },
      }) as never);
      const describeMock = vi.fn(async () => ({ kind: "describe" }) as never);
      const probeMock = vi.fn(async () => ({}) as never);

      const savedEnv = {
        id: envId,
        name: "Unikraft Computer",
        driver: "plugin" as const,
        status: "active" as const,
        config: {
          pluginKey: "paperclip-cloud.plugin-agent-computer",
          driverKey: "unikraft-tasks",
          driverConfig: { region: "us" },
        },
      };

      const realEnvironmentsSvc = environmentsModule.environmentService(db);

      await prewarmPluginEnvironment({
        db,
        workerManager,
        environmentsSvc: realEnvironmentsSvc,
        selectedEnvironmentForConfig: savedEnv,
        agent: {
          id: agentId,
          companyId,
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: { aiConnection: { connectionId: "conn-1" } },
        },
        userId,
        source: "composer",
        projectId: null,
        issueId: null,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        standbyLeaseRegistry: defaultPrewarmStandbyLeaseRegistry,
        resumePluginEnvironmentLease: resumeMock,
        describePluginEnvironmentTaskForPrewarm: describeMock,
        probePluginEnvironmentDriver: probeMock,
      });

      expect(resumeMock).not.toHaveBeenCalled();
      expect(acquireCalls).toHaveLength(0);
      expect(probeMock).toHaveBeenCalledTimes(1);
      probeMock.mockClear();

      process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = "true";

      await prewarmPluginEnvironment({
        db,
        workerManager,
        environmentsSvc: realEnvironmentsSvc,
        selectedEnvironmentForConfig: savedEnv,
        agent: {
          id: agentId,
          companyId,
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: { aiConnection: { connectionId: "conn-1" } },
        },
        userId,
        source: "composer",
        projectId: null,
        issueId: null,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        standbyLeaseRegistry: defaultPrewarmStandbyLeaseRegistry,
        resumePluginEnvironmentLease: resumeMock,
        describePluginEnvironmentTaskForPrewarm: describeMock,
        probePluginEnvironmentDriver: probeMock,
      });

      expect(resumeMock).not.toHaveBeenCalled();
      expect(probeMock).not.toHaveBeenCalled();
      expect(acquireCalls).toHaveLength(1);
      expect(defaultPrewarmStandbyLeaseRegistry.getStatsForCompany(companyId)).toMatchObject({
        activeStandbyCount: 1,
        standbyAcquired: 1,
        standbyClaimed: 0,
      });

      const turn1RunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: turn1RunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
      });
      const resolvedForRun = resolveRunnerEnvironmentForRun(
        savedEnv,
        "paperclip_runner",
        { provider: "codex" },
        undefined,
        "managed-cred-rev-1",
        { reusableLeaseSupported: true },
      );
      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
      const claimed = await runtime.acquireRunLease({
        companyId,
        environment: resolvedForRun as never,
        issueId: newIssueId,
        agentId,
        actingUserId: userId,
        heartbeatRunId: turn1RunId,
        persistedExecutionWorkspace: null,
        adapterType: "paperclip_runner",
      });

      expect(acquireCalls).toHaveLength(1);
      expect(claimed.lease.providerLeaseId).toBe("uk-standby-1");
      expect(claimed.lease.metadata?.prewarmStandbyClaimed).toBe(true);
      expect(defaultPrewarmStandbyLeaseRegistry.getStatsForCompany(companyId)).toMatchObject({
        activeStandbyCount: 0,
        standbyAcquired: 1,
        standbyClaimed: 1,
        hitRate: 1,
      });

      await prewarmPluginEnvironment({
        db,
        workerManager,
        environmentsSvc: realEnvironmentsSvc,
        selectedEnvironmentForConfig: savedEnv,
        agent: {
          id: agentId,
          companyId,
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: { aiConnection: { connectionId: "conn-1" } },
        },
        userId,
        source: "composer",
        projectId: null,
        issueId: oldIssueId.toUpperCase(),
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        standbyLeaseRegistry: defaultPrewarmStandbyLeaseRegistry,
        resumePluginEnvironmentLease: resumeMock,
        describePluginEnvironmentTaskForPrewarm: describeMock,
        probePluginEnvironmentDriver: probeMock,
      });

      expect(resumeMock).toHaveBeenCalledTimes(1);
      expect(resumeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId,
          environmentId: envId,
          providerLeaseId: "uk-old-retained-1",
        }),
      );
      expect(acquireCalls).toHaveLength(1);
    } finally {
      if (previousStandbyEnabled === undefined) delete process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
      else process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = previousStandbyEnabled;
      await defaultPrewarmStandbyLeaseRegistry.shutdown();
      await database.cleanup();
    }
  }, 45_000);
});
