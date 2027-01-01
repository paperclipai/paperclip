import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  plugins,
} from "@paperclipai/db";
import type { Environment } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { environmentRunOrchestrator } from "./environment-run-orchestrator.js";
import { environmentRuntimeService } from "./environment-runtime.js";
import { environmentService } from "./environments.js";
import {
  findPluginWorkerUnavailableError,
  PluginWorkerUnavailableError,
} from "./plugin-worker-unavailable-error.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("plugin environment driver worker-unavailable classification", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("plugin-driver-worker-unavailable-");
      db = createDb(tempDb.connectionString);
    }
  }, 60_000);

  afterEach(async () => {
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(environments);
    await db.delete(plugins);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 }).catch(() => undefined);
    await tempDb?.cleanup();
  });

  async function seedPluginEnvironment(input: {
    pluginStatus?: string;
    declareDriver?: boolean;
  } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `acme.env-${pluginId.slice(0, 8)}`;
    const driverKey = "custom-driver";

    await db.insert(companies).values({
      id: companyId,
      name: "Plugin Driver Test",
      issuePrefix: `PD${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plugin Agent",
      status: "idle",
      adapterType: "process",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: "@acme/plugin-env",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Acme Plugin Env",
        description: "Test plugin environment driver",
        author: "Acme",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers:
          input.declareDriver === false
            ? []
            : [{ driverKey, displayName: "Custom Driver", configSchema: { type: "object" } }],
      },
      status: input.pluginStatus ?? "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as never);

    const environment = await environmentService(db).create(companyId, {
      name: "Plugin Environment",
      driver: "plugin",
      status: "active",
      config: {
        pluginKey,
        driverKey,
        driverConfig: { image: "base" },
      },
      envVars: {},
    });

    return {
      companyId,
      agentId,
      runId,
      pluginId,
      pluginKey,
      driverKey,
      environment: environment as Environment,
    };
  }

  it("throws PluginWorkerUnavailableError when acquiring a plugin driver lease while the worker is not running", async () => {
    const seeded = await seedPluginEnvironment();
    const workerManager = {
      isRunning: vi.fn(() => false),
      getWorker: vi.fn(() => ({ status: "stopped", supportedMethods: [] })),
      call: vi.fn(),
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: runtime });

    const refusal = await orchestrator
      .acquireLease({
        companyId: seeded.companyId,
        environment: seeded.environment,
        issueId: null,
        agentId: seeded.agentId,
        heartbeatRunId: seeded.runId,
        persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null,
        adapterType: "process",
      })
      .catch((err: unknown) => err);

    const workerUnavailable = findPluginWorkerUnavailableError(refusal);
    expect(workerUnavailable).toBeInstanceOf(PluginWorkerUnavailableError);
    expect(workerUnavailable).toMatchObject({
      code: "plugin_worker_unavailable",
      pluginId: seeded.pluginId,
      workerStatus: "stopped",
      message: `Plugin environment driver "${seeded.pluginKey}:${seeded.driverKey}" has no running worker.`,
    });
    expect(workerManager.call).not.toHaveBeenCalled();
  });

  it("throws PluginWorkerUnavailableError from lease lifecycle resolution when a ready plugin worker stops before dispatch", async () => {
    const seeded = await seedPluginEnvironment();
    let running = true;
    const workerManager = {
      isRunning: vi.fn(() => running),
      getWorker: vi.fn(() => (running ? { status: "running", supportedMethods: [] } : null)),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "environmentAcquireLease") {
          return { providerLeaseId: "plugin-lease-1", metadata: { remoteCwd: "/workspace" } };
        }
        throw new Error(`Unexpected RPC ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
    const acquired = await runtime.acquireRunLease({
      companyId: seeded.companyId,
      environment: seeded.environment,
      issueId: null,
      heartbeatRunId: seeded.runId,
      persistedExecutionWorkspace: null,
    });

    running = false;
    const refusal = await runtime
      .execute({
        environment: seeded.environment,
        lease: acquired.lease,
        command: "echo",
        args: ["hi"],
        cwd: "/workspace",
        env: {},
      })
      .catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(PluginWorkerUnavailableError);
    expect(refusal).toMatchObject({
      code: "plugin_worker_unavailable",
      pluginId: seeded.pluginId,
      workerStatus: null,
      message: `Plugin environment driver "${seeded.pluginKey}:${seeded.driverKey}" has no running worker.`,
    });
  });

  it.each([
    {
      label: "plugin status is disabled",
      seed: { pluginStatus: "disabled", declareDriver: true },
      expectedMessage: /is not ready\.$/,
    },
    {
      label: "plugin does not declare the driver key",
      seed: { pluginStatus: "ready", declareDriver: false },
      expectedMessage: /does not declare environment driver/,
    },
  ])("keeps throwing a regular Error rather than PluginWorkerUnavailableError when $label", async ({
    seed,
    expectedMessage,
  }) => {
    const seeded = await seedPluginEnvironment(seed);
    const workerManager = {
      isRunning: vi.fn(() => false),
      getWorker: vi.fn(() => null),
      call: vi.fn(),
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
    const refusal = await runtime
      .acquireRunLease({
        companyId: seeded.companyId,
        environment: seeded.environment,
        issueId: null,
        heartbeatRunId: seeded.runId,
        persistedExecutionWorkspace: null,
      })
      .catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(PluginWorkerUnavailableError);
    expect((refusal as Error).message).toMatch(expectedMessage);
  });
});
