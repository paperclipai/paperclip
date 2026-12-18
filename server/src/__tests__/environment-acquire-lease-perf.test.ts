import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  plugins,
  projects,
} from "@paperclipai/db";
import type { Environment } from "@paperclipai/shared";
import * as executionTimingModule from "../services/execution-preparation-timing.js";
import * as environmentConfigModule from "../services/environment-config.js";
const { createRunPreparationTiming, withRunExecutionTiming } = executionTimingModule;
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import * as exportStateModule from "../services/native-runtime/native-workspace-finalization-state.js";
import * as shutdownStateModule from "../services/legacy-shutdown-workspace-settlement.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ENVIRONMENT_RUNTIME_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("environment-runtime acquireRunLease overlap and sub-spans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      db = createDb(externalDatabaseUrl);
      return;
    }
    database = await startEmbeddedPostgresTestDatabase("paperclip-env-acquire-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedPluginSandboxFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Acquire Perf Co",
      issuePrefix: `AP${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Acquire Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Acquire Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Acquire WS",
      status: "active",
      providerType: "local_fs",
      createdAt: now,
      updatedAt: now,
    });
    const providerKey = `fake-acquire-perf-${pluginId.slice(0, 8)}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: `acme.acquire-perf-${pluginId.slice(0, 8)}`,
      packageName: "@acme/acquire-perf-sandbox",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: `acme.acquire-perf-${pluginId.slice(0, 8)}`,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Acquire Perf Sandbox",
        description: "Test sandbox provider",
        author: "Paperclip",
        categories: ["connector"],
        capabilities: [],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: providerKey,
            kind: "sandbox_provider",
            displayName: "Fake Acquire Perf",
            supportsReusableLeases: true,
            configSchema: {
              type: "object",
              properties: {
                image: { type: "string" },
                reuseLease: { type: "boolean" },
              },
            },
          },
        ],
      },
      status: "ready",
      installedAt: now,
      updatedAt: now,
    });
    const config = {
      provider: providerKey,
      image: "fake:test",
      reuseLease: true,
    };
    await db.insert(environments).values({
      id: environmentId,
      name: `Acquire Perf Sandbox ${environmentId.slice(0, 8)}`,
      driver: "sandbox",
      status: "active",
      config,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, status: "running" },
      { id: run2Id, companyId, agentId, status: "running" },
    ]);

    const environment = (await environmentService(db).getById(environmentId)) as Environment;
    return {
      companyId,
      agentId,
      executionWorkspaceId,
      pluginId,
      environment,
      run1Id,
      run2Id,
    };
  }

  it(
    "emits granular environment.acquire.{config,create_rpc,resume_rpc,db_record} sub-spans and overlaps candidate protection checks on reused sandbox acquire",
    async () => {
      const f = await seedPluginSandboxFixture();
      let createdProviderLeaseId = "";
      const call = vi.fn(async (_pluginId: string, method: string) => {
        if (method === "environmentAcquireLease") {
          createdProviderLeaseId = `sandbox-perf-${randomUUID().slice(0, 8)}`;
          return {
            providerLeaseId: createdProviderLeaseId,
            metadata: { remoteCwd: "/workspace" },
          };
        }
        if (method === "environmentResumeLease") {
          return {
            providerLeaseId: createdProviderLeaseId,
            metadata: { remoteCwd: "/workspace" },
          };
        }
        if (method === "environmentStopLease" || method === "environmentReleaseLease") {
          return { providerLeaseId: createdProviderLeaseId, state: "stopped" };
        }
        throw new Error(`Unexpected method: ${method}`);
      });
      const workerManager = {
        isRunning: () => true,
        call,
        getWorker: () => ({
          supportedMethods: [
            "environmentResumeLease",
            "environmentReleaseLease",
            "environmentStopLease",
            "environmentDestroyLease",
          ],
        }),
      } as unknown as PluginWorkerManager;

      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
      const baseInput = {
        companyId: f.companyId,
        environment: f.environment,
        issueId: null,
        agentId: f.agentId,
        adapterType: "paperclip_runner",
        persistedExecutionWorkspace: {
          id: f.executionWorkspaceId,
          mode: "shared_workspace" as const,
        },
      };

      const observedPhases: string[] = [];
      const realMeasureRunPhase = executionTimingModule.measureRunPhase;
      const measureSpy = vi
        .spyOn(executionTimingModule, "measureRunPhase")
        .mockImplementation((phase, work, counts) => {
          observedPhases.push(phase);
          return realMeasureRunPhase(phase, work, counts);
        });

      try {
        // 1. Fresh acquire emits config -> create_rpc -> db_record (no resume_rpc).
        const timeRun1 = createRunPreparationTiming(f.run1Id);
        const { result: fresh, queries: freshQueries } = await captureClientQueries(db, () =>
          withRunExecutionTiming(f.run1Id, () =>
            timeRun1("workspace_environment_acquire", () =>
              runtime.acquireRunLease({ ...baseInput, heartbeatRunId: f.run1Id }),
            ),
          ),
        );
        const freshPhases = observedPhases.splice(0, observedPhases.length);
        expect(fresh.lease.providerLeaseId).toBe(createdProviderLeaseId);
        expect(freshPhases).toContain("environment.acquire.config");
        expect(freshPhases).toContain("environment.acquire.create_rpc");
        expect(freshPhases).toContain("environment.acquire.db_record");
        expect(freshPhases).not.toContain("environment.acquire.resume_rpc");

        // Release with stop_and_retain so run 2 resumes the exact reusable sandbox.
        await runtime.releaseRunLeases(f.run1Id, "released", undefined, "stop_and_retain");
        observedPhases.length = 0;

        // 2. Reused acquire overlaps exportPending + shutdownProtected checks via a barrier
        //    and emits config -> resume_rpc -> db_record (no create_rpc).
        let exportEntered = false;
        let shutdownEntered = false;
        let releaseChecks!: () => void;
        const bothEntered = new Promise<void>((resolve) => {
          releaseChecks = resolve;
        });
        const exportSpy = vi
          .spyOn(exportStateModule, "nativeWorkspaceExportPendingForResource")
          .mockImplementation(async () => {
            exportEntered = true;
            if (exportEntered && shutdownEntered) releaseChecks();
            await bothEntered;
            return false;
          });
        const shutdownSpy = vi
          .spyOn(shutdownStateModule, "legacyShutdownWorkspaceResourceProtected")
          .mockImplementation(async () => {
            shutdownEntered = true;
            if (exportEntered && shutdownEntered) releaseChecks();
            await bothEntered;
            return false;
          });

        try {
          const timeRun2 = createRunPreparationTiming(f.run2Id);
          const { result: reused, queries: reusedQueries } = await captureClientQueries(db, () =>
            withRunExecutionTiming(f.run2Id, () =>
              timeRun2("workspace_environment_acquire", () =>
                runtime.acquireRunLease({ ...baseInput, heartbeatRunId: f.run2Id }),
              ),
            ),
          );
          const reusedPhases = observedPhases.splice(0, observedPhases.length);
          expect(exportEntered).toBe(true);
          expect(shutdownEntered).toBe(true);
          expect(reused.lease.providerLeaseId).toBe(createdProviderLeaseId);
          expect(reused.lease.heartbeatRunId).toBe(f.run2Id);
          expect(reused.lease.metadata?.sandboxLeaseAcquisition).toEqual({ outcome: "resumed" });
          expect(reusedPhases).toContain("environment.acquire.config");
          expect(reusedPhases).toContain("environment.acquire.resume_rpc");
          expect(reusedPhases).toContain("environment.acquire.db_record");
          expect(reusedPhases).not.toContain("environment.acquire.create_rpc");
          expect(freshQueries.length).toBeGreaterThan(0);
          expect(reusedQueries.length).toBeGreaterThan(0);
        } finally {
          exportSpy.mockRestore();
          shutdownSpy.mockRestore();
        }
      } finally {
        measureSpy.mockRestore();
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it(
    "excludes protected candidate leases from reuse when exportPending is true while checking in parallel",
    async () => {
      const f = await seedPluginSandboxFixture();
      let acquireCount = 0;
      const call = vi.fn(async (_pluginId: string, method: string) => {
        if (method === "environmentAcquireLease") {
          acquireCount += 1;
          return {
            providerLeaseId: `sandbox-protected-${acquireCount}-${randomUUID().slice(0, 6)}`,
            metadata: { remoteCwd: "/workspace" },
          };
        }
        if (method === "environmentStopLease" || method === "environmentReleaseLease") {
          return { providerLeaseId: "stopped", state: "stopped" };
        }
        throw new Error(`Unexpected method: ${method}`);
      });
      const workerManager = {
        isRunning: () => true,
        call,
        getWorker: () => ({
          supportedMethods: [
            "environmentResumeLease",
            "environmentReleaseLease",
            "environmentStopLease",
            "environmentDestroyLease",
          ],
        }),
      } as unknown as PluginWorkerManager;

      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
      const baseInput = {
        companyId: f.companyId,
        environment: f.environment,
        issueId: null,
        agentId: f.agentId,
        adapterType: "paperclip_runner",
        persistedExecutionWorkspace: {
          id: f.executionWorkspaceId,
          mode: "shared_workspace" as const,
        },
      };

      const first = await runtime.acquireRunLease({ ...baseInput, heartbeatRunId: f.run1Id });
      await runtime.releaseRunLeases(f.run1Id, "released", undefined, "stop_and_retain");

      const exportSpy = vi
        .spyOn(exportStateModule, "nativeWorkspaceExportPendingForResource")
        .mockResolvedValue(true);
      const shutdownSpy = vi
        .spyOn(shutdownStateModule, "legacyShutdownWorkspaceResourceProtected")
        .mockResolvedValue(false);

      try {
        const second = await runtime.acquireRunLease({ ...baseInput, heartbeatRunId: f.run2Id });
        expect(second.lease.providerLeaseId).not.toBe(first.lease.providerLeaseId);
        expect(call).not.toHaveBeenCalledWith(f.pluginId, "environmentResumeLease", expect.anything(), expect.anything());
        expect(acquireCount).toBe(2);
      } finally {
        exportSpy.mockRestore();
        shutdownSpy.mockRestore();
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it(
    "marks environment.acquire.config as failed when runtime config resolution rejects",
    async () => {
      const f = await seedPluginSandboxFixture();
      const workerManager = {
        isRunning: () => true,
        call: vi.fn(),
        getWorker: () => ({ supportedMethods: [] }),
      } as unknown as PluginWorkerManager;

      const phaseOutcomes: Array<{ phase: string; outcome: "ok" | "failed" }> = [];
      const realMeasureRunPhase = executionTimingModule.measureRunPhase;
      const measureSpy = vi
        .spyOn(executionTimingModule, "measureRunPhase")
        .mockImplementation(async (phase, work, counts) => {
          try {
            const value = await realMeasureRunPhase(phase, work, counts);
            phaseOutcomes.push({ phase, outcome: "ok" });
            return value;
          } catch (error) {
            phaseOutcomes.push({ phase, outcome: "failed" });
            throw error;
          }
        });

      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
      const configSpy = vi
        .spyOn(environmentConfigModule, "resolveEnvironmentDriverConfigForRuntime")
        .mockRejectedValueOnce(new Error("simulated config resolution failure"));

      try {
        await expect(
          runtime.acquireRunLease({
            companyId: f.companyId,
            environment: f.environment,
            issueId: null,
            agentId: f.agentId,
            heartbeatRunId: f.run1Id,
            adapterType: "paperclip_runner",
            persistedExecutionWorkspace: {
              id: f.executionWorkspaceId,
              mode: "shared_workspace" as const,
            },
          }),
        ).rejects.toThrow("simulated config resolution failure");

        expect(phaseOutcomes).toContainEqual({
          phase: "environment.acquire.config",
          outcome: "failed",
        });
      } finally {
        configSpy.mockRestore();
        measureSpy.mockRestore();
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );
});
