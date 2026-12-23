import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  plugins,
} from "@paperclipai/db";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

databaseSuite("plugin task owner resumed reset fast path", () => {
  let db: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("plugin-task-owner-speed");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  it("skips duplicate status and complete RPCs on describe after stop -> status -> complete on a reused lease", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const previousRunId = randomUUID();
    const runId = randomUUID();
    const previousLeaseId = randomUUID();
    const leaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Plugin Task Reset Speed",
      issuePrefix: `P${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Fixture",
      adapterType: "paperclip_runner",
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: pluginId,
      packageName: "fixture-resumed-reset",
      version: "1",
      status: "ready",
      manifestJson: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
      } as never,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Fixture ${environmentId}`,
      driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} },
    });
    await db.insert(heartbeatRuns).values([
      { id: previousRunId, companyId, agentId, invocationSource: "manual", status: "succeeded" },
      { id: runId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    await db.insert(environmentLeases).values([
      {
        id: previousLeaseId,
        companyId,
        environmentId,
        heartbeatRunId: previousRunId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "reused-task-1",
        status: "retained",
        leasePolicy: "reuse_by_environment",
        metadata: {
          driver: "plugin",
          pluginId,
          pluginKey: pluginId,
          driverKey: "tasks",
          runnerTaskLease: true,
        },
      },
      {
        id: leaseId,
        companyId,
        environmentId,
        heartbeatRunId: runId,
        provider: "plugin:fixture:tasks",
        providerLeaseId: "reused-task-1",
        status: "active",
        leasePolicy: "reuse_by_environment",
        metadata: {
          driver: "plugin",
          pluginId,
          pluginKey: pluginId,
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskReused: true,
          runnerTaskPreviousLeaseId: previousLeaseId,
        },
      },
    ]);

    const calls: string[] = [];
    const workers = {
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any, _timeout?: number, _sink?: unknown, settled?: () => void) => {
        calls.push(method === "environmentTask" ? `${params.operation.kind}:${params.taskId}` : method);
        try {
          if (method === "environmentAcquireLease") {
            return { providerLeaseId: "replacement-task-2" };
          }
          if (params.operation.kind === "status") {
            return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true, sessionStateAvailable: false };
          }
          if (params.operation.kind === "describe") {
            return {
              kind: "description",
              taskId: params.taskId,
              runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
              executionContextVersion: 1,
            };
          }
          return { kind: "accepted", taskId: params.taskId };
        } finally {
          settled?.();
        }
      },
    } as unknown as PluginWorkerManager;

    const context = new NativeExecutionContext({ binding: { companyId, agentId, runId } } as never, 5_000);
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    try {
      await runtime.task({ companyId, leaseId, operation: { kind: "stop" }, executionContext: context });
      const stopped = await runtime.task({ companyId, leaseId, operation: { kind: "status" }, executionContext: context });
      expect(stopped).toMatchObject({ kind: "status", executionStopped: true });
      await runtime.task({ companyId, leaseId, operation: { kind: "complete" }, executionContext: context });

      const [afterComplete] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(afterComplete.metadata?.runnerTaskCompletedTaskId).toBe("reused-task-1");

      const described = await runtime.task({ companyId, leaseId, operation: { kind: "describe" }, executionContext: context });
      expect(described).toMatchObject({ kind: "description", taskId: "replacement-task-2" });

      expect(calls).toEqual([
        "stop:reused-task-1",
        "status:reused-task-1",
        "complete:reused-task-1",
        "environmentAcquireLease",
        "describe:replacement-task-2",
      ]);

      const [replacedLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(replacedLease.providerLeaseId).toBe("replacement-task-2");
      expect(replacedLease.metadata?.runnerTaskReused).toBe(false);
      expect(replacedLease.metadata?.runnerTaskCompletedTaskId).toBeUndefined();

      const [prevLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, previousLeaseId));
      expect(prevLease.metadata?.runnerTaskExecutionStopped).toBe(true);
      expect(prevLease.metadata?.runnerTaskSessionRetained).toBe(false);
    } finally {
      context.finish();
    }
  });
});
