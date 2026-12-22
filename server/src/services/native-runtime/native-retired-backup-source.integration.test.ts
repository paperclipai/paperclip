import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, environmentLeases, environments, executionWorkspaces, heartbeatRunEvents, heartbeatRuns, issues, plugins, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { environmentRuntimeService } from "../environment-runtime.js";
import { environmentService } from "../environments.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { prepareSupersededWarmSandboxStop, settleStopOnlyCleanup } from "../sandbox-stop-and-retain.js";
import { stopWarmSandboxesPastWindow, warmSandboxWindowMetadata } from "../warm-sandbox-expiry.js";
import { LEGACY_WORKSPACE_RECOVERY_KEY } from "../workspace-restore-recovery-state.js";
import { nativeHarnessBackupManifestSha256, retiredSourceAuthorizesNativeBackupRestore } from "./native-retired-backup-source.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

const MINUTE = 60_000;

suite("retiredSourceAuthorizesNativeBackupRestore (embedded postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  let environmentId = "";
  let issueId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-retired-backup-source-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    environmentId = randomUUID();
    issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "RBS",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Daytona Warm",
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona", image: "ubuntu:24.04", reuseLease: true },
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Warm backup restore" });
  }, 30_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function insertRun(status: string, normalizedSessionId: string) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id,
      companyId,
      agentId,
      issueId,
      invocationSource: "automation",
      status,
      nativeSessionId: normalizedSessionId,
      nextEventSeq: 1,
    });
    return id;
  }

  async function seedWarmRetainedLease(options: {
    releasedAgoMs?: number;
    runStatus?: string;
    extraMetadata?: Record<string, unknown>;
  } = {}) {
    const now = Date.now();
    const releasedAgoMs = options.releasedAgoMs ?? 8 * MINUTE;
    const normalizedSessionId = randomUUID();
    const sourceRunId = await insertRun(options.runStatus ?? "succeeded", normalizedSessionId);
    const currentRunId = await insertRun("queued", normalizedSessionId);
    const leaseId = randomUUID();
    const sourceProviderLeaseId = `sandbox://daytona/${leaseId}`;
    const targetProviderLeaseId = `sandbox://daytona/target-${randomUUID()}`;
    const runnerInstanceId = `runner-${randomUUID()}`;
    const completedAt = new Date(now - 3 * MINUTE).toISOString();
    const manifestBytes = JSON.stringify({
      schema: "paperclip.native-harness-backup.v1",
      sourceProviderLeaseId,
      runnerInstanceId,
      normalizedSessionId,
      completedAt,
    });
    const manifestSha256 = nativeHarnessBackupManifestSha256(manifestBytes);
    const sessionScopeSha256 = createHash("sha256").update(normalizedSessionId).digest("hex");
    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId,
      issueId,
      heartbeatRunId: sourceRunId,
      status: "retained",
      cleanupStatus: "success",
      leasePolicy: "reuse_by_environment",
      provider: "daytona",
      providerLeaseId: sourceProviderLeaseId,
      acquiredAt: new Date(now - releasedAgoMs - MINUTE),
      lastUsedAt: new Date(now - releasedAgoMs),
      metadata: {
        provider: "daytona",
        pluginId: "daytona-plugin",
        sandboxProviderPlugin: true,
        reuseLease: true,
        reusableSandboxLease: { version: 1, agentId, environmentId, provider: "daytona" },
        nativeHarnessBackup: {
          schema: "paperclip.native-harness-backup-stamp.v2",
          normalizedSessionId,
          runnerInstanceId,
          sessionScopeSha256,
          sourceProviderLeaseId,
          authorizedProviderLeaseId: sourceProviderLeaseId,
          manifestSha256,
          completedAt,
        },
        ...warmSandboxWindowMetadata(5 * MINUTE),
        ...options.extraMetadata,
      },
    });
    return {
      leaseId,
      sourceRunId,
      currentRunId,
      normalizedSessionId,
      sourceProviderLeaseId,
      targetProviderLeaseId,
      runnerInstanceId,
      manifestSha256,
      completedAt,
    };
  }

  async function authorize(seeded: Awaited<ReturnType<typeof seedWarmRetainedLease>>, targetDb: Db = db) {
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, seeded.currentRunId));
    return retiredSourceAuthorizesNativeBackupRestore(targetDb, {
      companyId,
      currentRunId: seeded.currentRunId,
      normalizedSessionId: seeded.normalizedSessionId,
      manifest: {
        sourceProviderLeaseId: seeded.sourceProviderLeaseId,
        runnerInstanceId: seeded.runnerInstanceId,
        normalizedSessionId: seeded.normalizedSessionId,
      },
      manifestSha256: seeded.manifestSha256,
      targetProviderLeaseId: seeded.targetProviderLeaseId,
    });
  }

  it("authorizes restoring a backup from a warm-window-expired lease in pending_cleanup (idle retry backoff)", async () => {
    const seeded = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });

    // Simulate a failed first stop attempt sitting in retry backoff (`pendingCleanupInFlight: false`).
    const [pending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    expect(pending?.status).toBe("pending_cleanup");
    expect(pending?.metadata?.sandboxStopAndRetain).toMatchObject({ warmWindowExpired: true });

    await expect(authorize(seeded)).resolves.toBe(true);

    const [superseded] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    expect(superseded?.metadata?.reusableSandboxLease).toBeUndefined();
    expect(superseded?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
      reason: "harness_backup_restored_elsewhere",
      supersededByRunId: seeded.currentRunId,
      supersededByProviderLeaseId: seeded.targetProviderLeaseId,
    });
  });

  it("authorizes a warm-window-expired lease while stop-only cleanup is in flight and preserves superseded state after stop settles", async () => {
    const seeded = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });
    const [pending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    const attemptId = pending!.metadata!.pendingCleanupAttemptId as string;

    await db.update(environmentLeases).set({
      metadata: {
        ...pending!.metadata,
        pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    }).where(eq(environmentLeases.id, seeded.leaseId));

    await expect(authorize(seeded)).resolves.toBe(true);

    const [claimed] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    const settled = await settleStopOnlyCleanup(db, claimed!, {
      attemptId,
      receipt: { providerLeaseId: seeded.sourceProviderLeaseId, state: "stopped", confirmedAt: new Date().toISOString() },
    });
    expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
    expect(settled?.metadata?.reusableSandboxLease).toBeUndefined();
    expect(settled?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
      reason: "harness_backup_restored_elsewhere",
    });
  });

  it("retries once and succeeds when stop-only cleanup settles pending_cleanup -> released between the source read and supersede CAS", async () => {
    const seeded = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });
    const [pending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    const attemptId = pending!.metadata!.pendingCleanupAttemptId as string;

    let injectedSettlement = false;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update") return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          const builder = target.update(table as Parameters<typeof db.update>[0]);
          if (table !== environmentLeases || injectedSettlement) return builder;
          return {
            set: (values: Parameters<typeof builder.set>[0]) => {
              const setBuilder = builder.set(values);
              return {
                where: (condition: Parameters<typeof setBuilder.where>[0]) => {
                  const whereBuilder = setBuilder.where(condition);
                  return {
                    returning: async (...args: Parameters<typeof whereBuilder.returning>) => {
                      if (!injectedSettlement) {
                        injectedSettlement = true;
                        await settleStopOnlyCleanup(db, pending!, {
                          attemptId,
                          receipt: {
                            providerLeaseId: seeded.sourceProviderLeaseId,
                            state: "stopped",
                            confirmedAt: new Date().toISOString(),
                          },
                        });
                      }
                      return whereBuilder.returning(...args);
                    },
                  };
                },
              };
            },
          };
        };
      },
    });

    await expect(authorize(seeded, racingDb)).resolves.toBe(true);
    expect(injectedSettlement).toBe(true);

    const [superseded] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    expect(superseded?.status).toBe("released");
    expect(superseded?.metadata?.reusableSandboxLease).toBeUndefined();
    expect(superseded?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
      reason: "harness_backup_restored_elsewhere",
      supersededByRunId: seeded.currentRunId,
      supersededByProviderLeaseId: seeded.targetProviderLeaseId,
    });
  });

  it("authorizes a pending_cleanup lease waiting for retained-orphan destruction (workspaceRecoveryCleanup)", async () => {
    const seeded = await seedWarmRetainedLease();
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "retained_orphan_sandbox_released",
      metadata: {
        ...(await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId)))[0]!.metadata,
        workspaceRecoveryCleanup: {
          runId: seeded.sourceRunId,
          stopReceipt: { state: "stopped", providerLeaseId: seeded.sourceProviderLeaseId },
        },
        pendingCleanupInFlight: false,
      },
    }).where(eq(environmentLeases.id, seeded.leaseId));

    await expect(authorize(seeded)).resolves.toBe(true);
  });

  it("refuses a pending_cleanup lease when a workspace export resume is pending or provider work happened later", async () => {
    const exportPending = await seedWarmRetainedLease();
    const [row] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, exportPending.leaseId));
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      metadata: {
        ...row!.metadata,
        nativeWorkspaceExportResume: {
          schema: "paperclip.native-workspace-export-resume.v1",
          companyId,
          runId: exportPending.sourceRunId,
          leaseId: exportPending.leaseId,
          provider: "daytona",
          providerLeaseId: exportPending.sourceProviderLeaseId,
          pluginId: "daytona-plugin",
          requestId: randomUUID(),
        },
      },
    }).where(eq(environmentLeases.id, exportPending.leaseId));
    await expect(authorize(exportPending)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, exportPending.currentRunId));

    const withLaterWork = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });
    await db.insert(heartbeatRunEvents).values({
      companyId,
      agentId,
      runId: withLaterWork.sourceRunId,
      seq: 1,
      eventType: "turn.started",
      stream: "system",
      createdAt: new Date(Date.parse(withLaterWork.completedAt) + 5_000),
    });
    await expect(authorize(withLaterWork)).resolves.toBe(false);

    const activeRun = await seedWarmRetainedLease({ runStatus: "running" });
    const [activeLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, activeRun.leaseId));
    expect(await prepareSupersededWarmSandboxStop(db, activeLease!, { warmWindowExpired: true })).not.toBeNull();
    await expect(authorize(activeRun)).resolves.toBe(false);
  });

  it("rejects a second concurrent backup restore when a competitor commits between read and supersede CAS", async () => {
    const seeded = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });
    const competitorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: competitorRunId,
      companyId,
      agentId,
      issueId,
      invocationSource: "automation",
      status: "running",
      nextEventSeq: 1,
    });

    let competitorRan = false;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update") return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          const builder = target.update(table as Parameters<typeof db.update>[0]);
          if (table !== environmentLeases || competitorRan) return builder;
          return {
            set: (values: Parameters<typeof builder.set>[0]) => {
              const setBuilder = builder.set(values);
              return {
                where: (condition: Parameters<typeof setBuilder.where>[0]) => {
                  const whereBuilder = setBuilder.where(condition);
                  return {
                    returning: async (...args: Parameters<typeof whereBuilder.returning>) => {
                      if (!competitorRan) {
                        competitorRan = true;
                        await expect(authorize({
                          ...seeded,
                          currentRunId: competitorRunId,
                          targetProviderLeaseId: `sandbox-competitor-${randomUUID()}`,
                        })).resolves.toBe(true);
                      }
                      return whereBuilder.returning(...args);
                    },
                  };
                },
              };
            },
          };
        };
      },
    });

    await expect(authorize(seeded, racingDb)).resolves.toBe(false);
    expect(competitorRan).toBe(true);

    const [superseded] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    expect(superseded?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
      reason: "harness_backup_restored_elsewhere",
      supersededByRunId: competitorRunId,
    });
  });

  it("allows a later run to retry backup restore if the claiming run failed before stamping its target lease, and blocks retry once stamped", async () => {
    const seeded = await seedWarmRetainedLease();
    expect(await stopWarmSandboxesPastWindow(db)).toEqual({ stopping: 1 });

    // Run 1 authorizes restore (claiming source lease) then fails before stamping its target lease.
    await expect(authorize(seeded)).resolves.toBe(true);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, seeded.currentRunId));

    // A later run must be able to re-authorize from the intact source backup.
    const retryRunId = randomUUID();
    const retryTargetProviderLeaseId = `sandbox-retry-${randomUUID()}`;
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId,
      agentId,
      issueId,
      invocationSource: "automation",
      status: "running",
      nextEventSeq: 1,
    });
    await expect(authorize({
      ...seeded,
      currentRunId: retryRunId,
      targetProviderLeaseId: retryTargetProviderLeaseId,
    })).resolves.toBe(true);

    // Once the target lease has stamped nativeHarnessBackup, the source backup is retired for any further run.
    await db.insert(environmentLeases).values({
      id: randomUUID(),
      companyId,
      environmentId,
      issueId,
      heartbeatRunId: retryRunId,
      status: "active",
      leasePolicy: "reuse_by_environment",
      provider: "daytona",
      providerLeaseId: retryTargetProviderLeaseId,
      metadata: {
        nativeHarnessBackup: {
          schema: "paperclip.native-harness-backup-stamp.v2",
          normalizedSessionId: seeded.normalizedSessionId,
          runnerInstanceId: seeded.runnerInstanceId,
          sessionScopeSha256: "a".repeat(64),
          sourceProviderLeaseId: seeded.sourceProviderLeaseId,
          authorizedProviderLeaseId: retryTargetProviderLeaseId,
          manifestSha256: seeded.manifestSha256,
          completedAt: seeded.completedAt,
        },
      },
    });
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, retryRunId));

    const thirdRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: thirdRunId,
      companyId,
      agentId,
      issueId,
      invocationSource: "automation",
      status: "running",
      nextEventSeq: 1,
    });
    await expect(authorize({
      ...seeded,
      currentRunId: thirdRunId,
      targetProviderLeaseId: `sandbox-third-${randomUUID()}`,
    })).resolves.toBe(false);
  });

  it("authorizes backup restore when obsolete-lease cleanup fails environmentDestroyLease and leaves pending_cleanup", async () => {
    const pluginId = randomUUID();
    const envId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    const run1Id = await insertRun("running", normalizedSessionId);
    const run2Id = await insertRun("running", normalizedSessionId);
    const runnerInstanceId = `runner-${randomUUID()}`;
    const sourceProviderLeaseId = `sandbox://daytona/obsolete-${randomUUID()}`;
    const targetProviderLeaseId = `sandbox://daytona/fresh-${randomUUID()}`;

    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: `acme.obsolete-lease-test-${pluginId.slice(0, 8)}`,
      packageName: `@acme/obsolete-lease-test-${pluginId.slice(0, 8)}`,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: `acme.obsolete-lease-test-${pluginId.slice(0, 8)}`,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Test Sandbox Provider",
        description: "Test reusable sandbox provider",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [{
          driverKey: "daytona",
          kind: "sandbox_provider",
          displayName: "Daytona",
          supportsReusableLeases: true,
          configSchema: {
            type: "object",
            properties: {
              image: { type: "string" },
              reuseLease: { type: "boolean" },
            },
          },
        }],
      },
      status: "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as never);
    await db.insert(environments).values({
      id: envId,
      name: "Daytona Drift",
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona", image: "ubuntu:24.04", reuseLease: true },
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Obsolete lease test project",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Obsolete lease workspace",
      status: "active",
      providerType: "local_fs",
    });

    try {
      let acquireCount = 0;
      const workerManager = {
        isRunning: vi.fn((id: string) => id === pluginId),
        getWorker: vi.fn(() => ({
          supportedMethods: ["environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentDestroyLease"],
        })),
        call: vi.fn(async (_id: string, method: string) => {
          if (method === "environmentAcquireLease") {
            acquireCount += 1;
            return {
              providerLeaseId: acquireCount === 1 ? sourceProviderLeaseId : targetProviderLeaseId,
              metadata: { provider: "daytona", image: acquireCount === 1 ? "ubuntu:24.04" : "ubuntu:24.04-v2", reuseLease: true, remoteCwd: "/workspace" },
            };
          }
          if (method === "environmentDestroyLease") {
            throw new Error("provider destroy rpc failed");
          }
          throw new Error(`Unexpected plugin method: ${method}`);
        }),
      } as unknown as PluginWorkerManager;

      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
      const envSvc = environmentService(db);
      const initialEnv = (await envSvc.getById(envId))!;

      // Run 1 acquires a warm reusable lease, finishes cleanly, and stamps nativeHarnessBackup.
      const first = await runtime.acquireRunLease({
        companyId,
        environment: initialEnv,
        issueId,
        agentId,
        adapterType: "paperclip_runner",
        heartbeatRunId: run1Id,
        persistedExecutionWorkspace: { id: executionWorkspaceId, mode: "shared_workspace" },
      });
      expect(first.lease.providerLeaseId).toBe(sourceProviderLeaseId);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run1Id));
      await runtime.releaseRunLeases(run1Id, "released", undefined, "keep_running");

      const completedAt = new Date(Date.now() - MINUTE).toISOString();
      const manifestSha256 = nativeHarnessBackupManifestSha256(JSON.stringify({
        schema: "paperclip.native-harness-backup.v1",
        sourceProviderLeaseId,
        runnerInstanceId,
        normalizedSessionId,
        completedAt,
      }));
      const [retained] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, first.lease.id));
      await envSvc.updateLeaseMetadata(first.lease.id, {
        ...(retained!.metadata ?? {}),
        nativeHarnessBackup: {
          schema: "paperclip.native-harness-backup-stamp.v2",
          normalizedSessionId,
          runnerInstanceId,
          sessionScopeSha256: createHash("sha256").update(normalizedSessionId).digest("hex"),
          sourceProviderLeaseId,
          authorizedProviderLeaseId: sourceProviderLeaseId,
          manifestSha256,
          completedAt,
        },
      });

      // Environment image drifts so Run 2 treats Run 1's lease as obsolete, fails environmentDestroyLease,
      // leaves Run 1's lease in pending_cleanup (`lease_fingerprint_mismatch`), and creates a fresh sandbox.
      const updatedEnv = (await envSvc.update(envId, {
        config: { provider: "daytona", image: "ubuntu:24.04-v2", reuseLease: true },
      }))!;
      const second = await runtime.acquireRunLease({
        companyId,
        environment: updatedEnv,
        issueId,
        agentId,
        adapterType: "paperclip_runner",
        heartbeatRunId: run2Id,
        persistedExecutionWorkspace: { id: executionWorkspaceId, mode: "shared_workspace" },
      });
      expect(second.lease.providerLeaseId).toBe(targetProviderLeaseId);
      expect(second.lease.metadata?.sandboxLeaseAcquisition).toEqual({ outcome: "created" });

      const obsolete = await envSvc.getLeaseById(first.lease.id);
      expect(obsolete).toMatchObject({
        status: "pending_cleanup",
        cleanupStatus: "failed",
        failureReason: "lease_fingerprint_mismatch",
        leasePolicy: "reuse_by_environment",
      });
      expect(obsolete?.metadata?.sandboxStopAndRetain).toBeUndefined();
      expect(obsolete?.metadata?.workspaceRecoveryCleanup).toBeUndefined();

      await expect(retiredSourceAuthorizesNativeBackupRestore(db, {
        companyId,
        currentRunId: run2Id,
        normalizedSessionId,
        manifest: { sourceProviderLeaseId, runnerInstanceId, normalizedSessionId },
        manifestSha256,
        targetProviderLeaseId,
      })).resolves.toBe(true);

      const superseded = await envSvc.getLeaseById(first.lease.id);
      expect(superseded?.metadata?.reusableSandboxLease).toBeUndefined();
      expect(superseded?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
        reason: "harness_backup_restored_elsewhere",
        supersededByRunId: run2Id,
        supersededByProviderLeaseId: targetProviderLeaseId,
      });
    } finally {
      await db.delete(environmentLeases);
      await db.delete(executionWorkspaces).where(eq(executionWorkspaces.id, executionWorkspaceId));
      await db.delete(projects).where(eq(projects.id, projectId));
      await db.delete(environments).where(eq(environments.id, envId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("authorizes an obsolete pending_cleanup lease while sweep destroy is in flight and preserves superseded state after destroy settles", async () => {
    const seeded = await seedWarmRetainedLease();
    const attemptId = randomUUID();
    const [base] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
      releasedAt: new Date(),
      metadata: {
        ...base!.metadata,
        pendingCleanupAttemptId: attemptId,
        pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    }).where(eq(environmentLeases.id, seeded.leaseId));

    await expect(authorize(seeded)).resolves.toBe(true);

    const settled = await environmentService(db).releaseLease(seeded.leaseId, "expired", {
      expectedPendingCleanupAttemptId: attemptId,
      cleanupStatus: "success",
      failureReason: "pending_cleanup_retry",
      remoteExecutionTermination: {
        schema: "paperclip.remote-termination.v1",
        companyId,
        runId: seeded.sourceRunId,
        leaseId: seeded.leaseId,
        provider: "daytona",
        providerLeaseId: seeded.sourceProviderLeaseId,
        state: "destroyed",
        confirmedAt: new Date().toISOString(),
      },
    });
    expect(settled).toMatchObject({ status: "expired", cleanupStatus: "success" });
    expect(settled?.metadata?.reusableSandboxLease).toBeUndefined();
    expect(settled?.metadata?.reusableSandboxLeaseSuperseded).toMatchObject({
      reason: "harness_backup_restored_elsewhere",
      supersededByRunId: seeded.currentRunId,
      supersededByProviderLeaseId: seeded.targetProviderLeaseId,
    });
  });

  it("retries once and succeeds when background destroy settles pending_cleanup -> expired between the source read and supersede CAS", async () => {
    const seeded = await seedWarmRetainedLease();
    const attemptId = randomUUID();
    const [base] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, seeded.leaseId));
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
      releasedAt: new Date(),
      metadata: {
        ...base!.metadata,
        pendingCleanupAttemptId: attemptId,
        pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    }).where(eq(environmentLeases.id, seeded.leaseId));

    let injectedSettlement = false;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update") return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          const builder = target.update(table as Parameters<typeof db.update>[0]);
          if (table !== environmentLeases || injectedSettlement) return builder;
          return {
            set: (values: Parameters<typeof builder.set>[0]) => {
              const setBuilder = builder.set(values);
              return {
                where: (condition: Parameters<typeof setBuilder.where>[0]) => {
                  const whereBuilder = setBuilder.where(condition);
                  return {
                    returning: async (...args: Parameters<typeof whereBuilder.returning>) => {
                      if (!injectedSettlement) {
                        injectedSettlement = true;
                        await environmentService(db).releaseLease(seeded.leaseId, "expired", {
                          expectedPendingCleanupAttemptId: attemptId,
                          cleanupStatus: "success",
                          failureReason: "pending_cleanup_retry",
                          remoteExecutionTermination: {
                            schema: "paperclip.remote-termination.v1",
                            companyId,
                            runId: seeded.sourceRunId,
                            leaseId: seeded.leaseId,
                            provider: "daytona",
                            providerLeaseId: seeded.sourceProviderLeaseId,
                            state: "destroyed",
                            confirmedAt: new Date().toISOString(),
                          },
                        });
                      }
                      return whereBuilder.returning(...args);
                    },
                  };
                },
              };
            },
          };
        };
      },
    });

    await expect(authorize(seeded, racingDb)).resolves.toBe(true);
    expect(injectedSettlement).toBe(true);
  });

  it("refuses pending_cleanup backup restore when safety guards fail (non-reusable policy, active source run, pending export, restore hold, shutdown fence, malformed stop intent)", async () => {
    const nonReusable = await seedWarmRetainedLease();
    await db.update(environmentLeases).set({
      leasePolicy: "retain_on_failure",
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
    }).where(eq(environmentLeases.id, nonReusable.leaseId));
    await expect(authorize(nonReusable)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, nonReusable.currentRunId));

    const activeSource = await seedWarmRetainedLease({ runStatus: "running" });
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
    }).where(eq(environmentLeases.id, activeSource.leaseId));
    await expect(authorize(activeSource)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, activeSource.currentRunId));

    const legacyHold = await seedWarmRetainedLease({
      extraMetadata: { [LEGACY_WORKSPACE_RECOVERY_KEY]: { schema: "paperclip.workspace-restore-recovery.v1" } },
    });
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
    }).where(eq(environmentLeases.id, legacyHold.leaseId));
    await expect(authorize(legacyHold)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, legacyHold.currentRunId));

    const shutdownPending = await seedWarmRetainedLease({
      extraMetadata: { legacyShutdownWorkspaceSettlement: { state: "pending" } },
    });
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
    }).where(eq(environmentLeases.id, shutdownPending.leaseId));
    await expect(authorize(shutdownPending)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, shutdownPending.currentRunId));

    const malformedStopIntent = await seedWarmRetainedLease({
      extraMetadata: { sandboxStopAndRetain: { schema: "invalid" } },
    });
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "sandbox_stop_pending",
    }).where(eq(environmentLeases.id, malformedStopIntent.leaseId));
    await expect(authorize(malformedStopIntent)).resolves.toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, malformedStopIntent.currentRunId));

    const resourceExportPending = await seedWarmRetainedLease();
    await db.update(environmentLeases).set({
      status: "pending_cleanup",
      cleanupStatus: "failed",
      failureReason: "lease_fingerprint_mismatch",
    }).where(eq(environmentLeases.id, resourceExportPending.leaseId));
    await db.update(heartbeatRuns).set({
      runtimeMode: "native",
      nativeIssueId: issueId,
      runnerProfileJson: {
        nativeWorkspaceSync: {
          schema: "paperclip.native-workspace-sync/v3",
          state: "prepared",
          leaseId: resourceExportPending.leaseId,
          providerLeaseId: resourceExportPending.sourceProviderLeaseId,
          descriptorSha256: "a".repeat(64),
          baselineSha256: "b".repeat(64),
          workspaceId: randomUUID(),
          remoteCwd: "/workspace",
          resourceDisposition: "keep_running",
        },
      },
    }).where(eq(heartbeatRuns.id, resourceExportPending.sourceRunId));
    await expect(authorize(resourceExportPending)).resolves.toBe(false);
  });
});
