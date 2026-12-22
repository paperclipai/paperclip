import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { agentRoutes } from "../../routes/agents.js";
import { PrewarmStandbyLeaseRegistry } from "../native-runtime/prewarm-standby-lease-registry.js";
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
          standbyEnabled: true,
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

      await coordinator.shutdown();
    } finally {
      await database.cleanup();
    }
  }, 45_000);
});
