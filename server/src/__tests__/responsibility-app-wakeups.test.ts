import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, issues, responsibilities } from "@paperclipai/db";
import { createApp } from "../app.js";
import * as heartbeatModule from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createPluginWorkerManager, type PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("responsibility wakeups through the application", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let directory: string;
  let workerManager: PluginWorkerManager;
  const wakeups: Array<{ agentId: string; source: unknown; workerManager: PluginWorkerManager | undefined }> = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("responsibility-app-wakeups-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "responsibility-app-wakeups-"));
    workerManager = createPluginWorkerManager();
    const createHeartbeat = heartbeatModule.heartbeatService;
    vi.spyOn(heartbeatModule, "heartbeatService").mockImplementation((owner, options) => {
      const heartbeat = createHeartbeat(owner, options);
      vi.spyOn(heartbeat, "wakeup").mockImplementation(async (agentId, input) => {
        wakeups.push({ agentId, source: input?.contextSnapshot?.source, workerManager: options?.pluginWorkerManager });
        return null;
      });
      return heartbeat;
    });
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
      deploymentMode: "local_trusted", deploymentExposure: "private", authReady: true, companyDeletionEnabled: false,
      managedPluginAutoInstall: [], pluginWorkerManager: workerManager, serverMetricsEnabled: false,
      storageService: createStorageService(createLocalDiskStorageProvider(directory)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
  }, 90_000);

  afterAll(async () => {
    await app?.locals.paperclipShutdown?.();
    vi.restoreAllMocks();
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  beforeEach(() => { wakeups.length = 0; });

  async function seed() {
    const [company] = await db.insert(companies).values({
      name: "Responsibility wakeups", issuePrefix: `W${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id, name: "Reporter", role: "ceo", status: "idle", adapterType: "process",
    }).returning();
    const [responsibility] = await db.insert(responsibilities).values({
      companyId: company!.id, ownerUserId: "local-board", title: "Keep updates current", status: "active",
      runByAgentId: agent!.id, standard: "No update waits more than a week.", metricName: "Overdue updates", metricTarget: 0,
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company!.id, title: "Review updates", status: "todo" }).returning();
    return { companyId: company!.id, agentId: agent!.id, responsibilityId: responsibility!.id, issueId: issue!.id };
  }

  type Seed = Awaited<ReturnType<typeof seed>>;
  const cases: Array<{ source: string; path: (seed: Seed) => string; body: (seed: Seed) => object }> = [
    {
      source: "responsibility.delegate",
      path: s => `/api/responsibilities/${s.responsibilityId}/delegate`,
      body: s => ({ title: "Review updates", assigneeAgentId: s.agentId, mode: "handle_and_tell_me" }),
    },
    {
      source: "responsibility.bar_conversation",
      path: s => `/api/responsibilities/${s.responsibilityId}/bar-conversation`,
      body: s => ({ agentId: s.agentId }),
    },
    {
      source: "responsibility.dashboard_conversation",
      path: s => `/api/companies/${s.companyId}/responsibility-dashboard/conversation`,
      body: s => ({ agentId: s.agentId, mode: "edit" }),
    },
    {
      source: "responsibility.automation_conversation",
      path: s => `/api/issues/${s.issueId}/automation-conversation`,
      body: s => ({ agentId: s.agentId }),
    },
    {
      source: "responsibility.status_update",
      path: s => `/api/responsibilities/${s.responsibilityId}/status-report/request`,
      body: () => ({}),
    },
  ];

  it.each(cases)("uses the configured plugin workers for $source", async ({ source, path, body }) => {
    const seeded = await seed();
    const response = await request(app).post(path(seeded)).send(body(seeded));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({ agentId: seeded.agentId, source });
    expect(wakeups[0]!.workerManager).toBe(workerManager);
  });

  it.each(cases)("does not wake $source while Responsibilities is disabled", async ({ path, body }) => {
    const seeded = await seed();
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: false });
    try {
      const response = await request(app).post(path(seeded)).send(body(seeded));
      expect(response.status).toBe(404);
      expect(wakeups).toHaveLength(0);
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    }
  });
});
