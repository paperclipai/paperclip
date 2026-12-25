import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, environmentLeases, environments, heartbeatRuns, issues, plugins } from "@paperclipai/db";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, type RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { assertAttachedPortableTask, syncAttachedPluginTaskLeaseIdentity } from "../services/plugin-task-ownership.js";
import { environmentService } from "../services/environments.js";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

databaseSuite("reusable lease resume authority", () => {
  let db: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("environment-task-reusable-resume");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });
  afterAll(async () => {
    await stopDb?.();
  });

  async function seedSuite(suffix: string, runStatuses: Array<"succeeded" | "failed" | "running">) {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID(), issueId = randomUUID();
    const sessionId = randomUUID();
    const pluginKey = `fixture-${suffix}-${pluginId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: `Reusable ${suffix}`, issuePrefix: `R${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(plugins).values({
      id: pluginId, pluginKey, packageName: `fixture-${suffix}`, version: "1", status: "ready",
      manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }] } as never,
    });
    await db.insert(environments).values({
      id: environmentId, name: `Fixture ${suffix}`, driver: "plugin",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} },
    });
    await db.insert(issues).values({ id: issueId, companyId, title: `Issue ${suffix}`, status: "in_progress", assigneeAgentId: agentId });
    const runIds = runStatuses.map(() => randomUUID());
    await db.insert(heartbeatRuns).values(runStatuses.map((status, index) => ({
      id: runIds[index]!, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId,
      scopeKind: "issue" as const, invocationSource: "manual" as const, status,
    })));
    const pin = { driver: "plugin", pluginId, pluginKey, driverKey: "tasks", runnerTaskLease: true };
    return { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider: "plugin:fixture:tasks", envSvc: environmentService(db) };
  }

  function makeTaskWorkers(options?: { allowDescribeReplaceTo?: string }) {
    const call = vi.fn(async (_id: string, method: string, params: any) => {
      if (method === "environmentAcquireLease" && options?.allowDescribeReplaceTo) {
        return { providerLeaseId: options.allowDescribeReplaceTo, metadata: { creationOperationId: params.creationOperationId } };
      }
      if (method !== "environmentTask") return undefined;
      switch (params.operation.kind) {
        case "status":
          return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true, sessionStateAvailable: true };
        case "describe":
          return {
            kind: "description", taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1,
          };
        case "read_state":
          return { kind: "state", taskId: params.taskId, state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...params.operation.identity } };
        case "check_project_auth":
          return { kind: "project_auth", taskId: params.taskId, configurationId: params.operation.configurationId, provider: params.operation.provider, allowed: true };
        case "prepare":
          return {
            kind: "prepared", taskId: params.taskId,
            launch: {
              configurationId: `launch-${params.operation.requirements.identity.runId}`,
              requirementsDigest: runnerLaunchRequirementsDigest(params.operation.requirements as RunnerProviderLaunchRequirements),
              provider: createRunnerProviderLaunch(params.operation.requirements as RunnerProviderLaunchRequirements, {
                options: {}, root: "/runner", cwd: "/workspace", codexHome: "/account",
                codexCommand: "/bin/codex", providerNodeCommand: "/bin/node", opencodeProxyPath: "", acpxSidecarPath: "/bin/acpx-sidecar",
              }),
            },
          };
        default:
          return { kind: "accepted", taskId: params.taskId };
      }
    });
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call,
    } as unknown as PluginWorkerManager;
    return environmentRuntimeService(db, { pluginWorkerManager: workers });
  }

  function makeLaunchArgs(originLeaseId: string, runId: string, sessionId: string) {
    const runner = {
      runnerId: "runner-1", leaseId: originLeaseId, sessionId, runId,
      turnId: `turn-${runId}`, itemId: `item-${runId}`, harness: "codex", protocolMin: 1, protocolMax: 3,
    };
    const requirements = {
      schema: "paperclip.runner.launch-requirements.v1",
      identity: { runnerInstanceId: "runner-1", environmentLeaseId: originLeaseId, runId, normalizedSessionId: sessionId, turnId: runner.turnId, itemId: runner.itemId },
      provider: "codex", model: "fixture", instructions: "Core policy", runtimeContext: null, settings: {},
      approvalPolicy: "never", readOnly: false, preparedConversation: false, includeCollaborationModeInstructions: false,
    } as const satisfies RunnerProviderLaunchRequirements;
    return { runner, requirements, configurationId: `launch-${runId}` };
  }

  function attachedIdentity(runner: ReturnType<typeof makeLaunchArgs>["runner"]) {
    return {
      runnerInstanceId: runner.runnerId, environmentLeaseId: runner.leaseId, runId: runner.runId,
      normalizedSessionId: runner.sessionId, turnId: runner.turnId, itemId: runner.itemId,
    };
  }

  it("resumes across a reusable lease replacement whose successor failed before prepare", async () => {
    const { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider, envSvc } = await seedSuite("failed-successor", ["succeeded", "failed", "running"]);
    const [run1Id, run2Id, run3Id] = runIds as [string, string, string];
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-1", metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: run1Identity,
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: "task-1" }, { providerLeaseId: "task-1", state: "stopped" }),
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    await db.update(environmentLeases).set({
      status: "released", releasedAt: new Date(), cleanupStatus: "success",
      metadata: {
        ...lease2.metadata, runnerTaskIdentity: run1Identity, runnerTaskDispatched: true, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease2.id, companyId, heartbeatRunId: run2Id, provider, providerLeaseId: "task-1" }, { providerLeaseId: "task-1", state: "destroyed" }),
      },
    }).where(eq(environmentLeases.id, lease2.id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-2", metadata: { ...pin, agentId },
    });
    const runtime = makeTaskWorkers();
    const { runner, requirements, configurationId } = makeLaunchArgs(lease1.id, run3Id, sessionId);

    await expect(runtime.task({
      companyId, leaseId: lease3.id,
      operation: { kind: "read_state", identity: { runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run1Id, normalizedSessionId: sessionId, turnId: "turn-1", itemId: "item-1" }, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "state" });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "prepared", taskId: "task-2", launch: { configurationId } });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "check_project_auth", configurationId, provider: "openai", projectIds: [] },
    })).resolves.toMatchObject({ kind: "project_auth", allowed: true });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "submit", preparedLaunchId: configurationId, projectIds: [], bootstrapTicket: "ticket-3", runner, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "accepted", taskId: "task-2" });
  });

  it("resumes the latest retained run across a chained reusable lease replacement and rejects unlinked duplicates", async () => {
    const { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider, envSvc } = await seedSuite("chain-and-ambiguous", ["succeeded", "failed", "succeeded", "running", "succeeded"]);
    const [run1Id, run2Id, run3Id, run4Id, rogueRunId] = runIds as [string, string, string, string, string];
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-1", metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true, runnerTaskIdentity: run1Identity,
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: "task-1" }, { providerLeaseId: "task-1", state: "stopped" }),
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: { ...lease2.metadata, runnerTaskIdentity: run1Identity, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true },
    }).where(eq(environmentLeases.id, lease2.id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id },
    });
    await db.update(environmentLeases).set({
      status: "released", releasedAt: new Date(), cleanupStatus: "success",
      metadata: {
        ...lease3.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run3Id, sessionId, turnId: "turn-3", itemId: "item-3" },
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease3.id, companyId, heartbeatRunId: run3Id, provider, providerLeaseId: "task-1" }, { providerLeaseId: "task-1", state: "destroyed" }),
      },
    }).where(eq(environmentLeases.id, lease3.id));

    const lease4 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run4Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-2", metadata: { ...pin, agentId },
    });
    const runtime = makeTaskWorkers();
    const { runner, requirements, configurationId } = makeLaunchArgs(lease1.id, run4Id, sessionId);

    await expect(runtime.task({
      companyId, leaseId: lease4.id, operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "prepared", taskId: "task-2", launch: { configurationId } });
    await expect(runtime.task({
      companyId, leaseId: lease4.id, operation: { kind: "check_project_auth", configurationId, provider: "openai", projectIds: [] },
    })).resolves.toMatchObject({ kind: "project_auth", allowed: true });
    await expect(runtime.task({
      companyId, leaseId: lease4.id, operation: { kind: "submit", preparedLaunchId: configurationId, projectIds: [], bootstrapTicket: "ticket-4", runner, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "accepted", taskId: "task-2" });
    const attachLease4 = () => assertAttachedPortableTask(db, {
      companyId, leaseId: lease4.id, taskId: "task-2", runId: run4Id, identity: attachedIdentity(runner),
    });
    await expect(attachLease4()).resolves.toBeUndefined();

    const rogueLeaseId = randomUUID();
    await db.insert(environmentLeases).values({
      id: rogueLeaseId, companyId, environmentId, heartbeatRunId: rogueRunId, provider, providerLeaseId: "task-1",
      status: "retained", leasePolicy: "reuse_by_environment",
      metadata: {
        ...pin, agentId, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: rogueRunId, sessionId, turnId: "turn-x", itemId: "item-x" },
        remoteExecutionTermination: remoteTerminationReceipt({ id: rogueLeaseId, companyId, heartbeatRunId: rogueRunId, provider, providerLeaseId: "task-1" }, { providerLeaseId: "task-1", state: "stopped" }),
      },
    });
    await expect(runtime.task({
      companyId, leaseId: lease4.id, operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).rejects.toThrow("Plugin Runner resume identity mismatch");
    await expect(attachLease4()).rejects.toThrow("native_portable_task_ownership_unverified (reason: resumed_lineage_unverified)");
  });

  it("resumes chained reusable owners after describe replaces the newest lease task in place", async () => {
    const { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider, envSvc } = await seedSuite("chain-describe-replace", ["succeeded", "succeeded", "running"]);
    const [run1Id, run2Id, run3Id] = runIds as [string, string, string];
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-a", metadata: { ...pin, agentId },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: "task-a" }, { providerLeaseId: "task-a", state: "stopped" }),
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease2.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run2Id, sessionId, turnId: "turn-2", itemId: "item-2" },
        remoteExecutionTermination: remoteTerminationReceipt({ id: lease2.id, companyId, heartbeatRunId: run2Id, provider, providerLeaseId: "task-a" }, { providerLeaseId: "task-a", state: "stopped" }),
      },
    }).where(eq(environmentLeases.id, lease2.id));

    // lease3 reuses lease2 on task-a, then describe replaces lease3 in place to task-b,
    // leaving both lease1 and lease2 on task-a with reusableLeaseSuccessor links.
    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-a",
      metadata: {
        ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run2Id, sessionId, turnId: "turn-2", itemId: "item-2" },
      },
    });
    const runtime = makeTaskWorkers({ allowDescribeReplaceTo: "task-b" });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "describe" },
    })).resolves.toMatchObject({ kind: "description", taskId: "task-b" });

    const { runner, requirements, configurationId } = makeLaunchArgs(lease1.id, run3Id, sessionId);
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-a" },
    })).resolves.toMatchObject({ kind: "prepared", taskId: "task-b", launch: { configurationId } });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "check_project_auth", configurationId, provider: "openai", projectIds: [] },
    })).resolves.toMatchObject({ kind: "project_auth", allowed: true });
    await expect(runtime.task({
      companyId, leaseId: lease3.id, operation: { kind: "submit", preparedLaunchId: configurationId, projectIds: [], bootstrapTicket: "ticket-3", runner, resumeFrom: "task-a" },
    })).resolves.toMatchObject({ kind: "accepted", taskId: "task-b" });
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease3.id, taskId: "task-b", runId: run3Id, identity: attachedIdentity(runner),
    })).resolves.toBeUndefined();
  });

  it("propagates in-place describe stop proof to the original checkpoint owner when an intermediate reusable lease failed before prepare", async () => {
    const { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider, envSvc } = await seedSuite("describe-stop-proof", ["succeeded", "failed", "running"]);
    const [run1Id, run2Id, run3Id] = runIds as [string, string, string];
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-a", metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: { ...lease1.metadata, runnerTaskDispatched: true, runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false, runnerTaskIdentity: run1Identity },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id, runnerTaskIdentity: run1Identity },
    });
    await db.update(environmentLeases).set({ status: "retained" }).where(eq(environmentLeases.id, lease2.id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id, runnerTaskIdentity: run1Identity },
    });
    await expect(makeTaskWorkers({ allowDescribeReplaceTo: "task-b" }).task({
      companyId, leaseId: lease3.id, operation: { kind: "describe" },
    })).resolves.toMatchObject({ kind: "description", taskId: "task-b" });

    const [lease1After] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease1.id));
    expect(lease1After?.metadata).toMatchObject({ runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true });
  });

  it("syncs reusable lease runnerTaskIdentity on warm attach so assertAttachedPortableTask accepts the follow-up turn", async () => {
    const { companyId, agentId, environmentId, issueId, sessionId, runIds, pin, provider, envSvc } = await seedSuite("sync-attached-ownership", ["succeeded", "running"]);
    const [run1Id, run2Id] = runIds as [string, string];
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-a", metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata,
        runnerTaskDispatched: false,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
        runnerTaskIdentity: run1Identity,
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-a",
      metadata: {
        ...pin, agentId,
        runnerTaskReused: true,
        runnerTaskDispatched: false,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
        runnerTaskPreviousLeaseId: lease1.id,
        runnerTaskIdentity: run1Identity,
      },
    });

    const turn2Identity = {
      runnerInstanceId: "runner-1",
      environmentLeaseId: lease1.id,
      runId: run2Id,
      normalizedSessionId: sessionId,
      turnId: "turn-2",
      itemId: "item-2",
    };

    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId: "task-a", runId: run2Id, identity: turn2Identity,
    })).rejects.toThrow("native_portable_task_ownership_unverified");

    const runtime = makeTaskWorkers();
    const prepared = await runtime.task({
      companyId,
      leaseId: lease2.id,
      operation: {
        kind: "prepare",
        projectIds: [],
        priorIdentity: {
          runnerInstanceId: "runner-1",
          environmentLeaseId: lease1.id,
          runId: run1Id,
          normalizedSessionId: sessionId,
          turnId: "turn-1",
          itemId: "item-1",
        },
        requirements: {
          schema: "paperclip.runner.launch-requirements.v1",
          identity: turn2Identity,
          provider: "codex",
          model: "gpt-5.4",
          instructions: "Core policy",
          runtimeContext: null,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: false,
          includeCollaborationModeInstructions: false,
        },
      },
    });
    expect(prepared.kind).toBe("prepared");

    await syncAttachedPluginTaskLeaseIdentity(
      db,
      { companyId, leaseId: lease2.id, runId: run2Id, taskId: "task-a" },
      turn2Identity,
    );

    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId: "task-a", runId: run2Id, identity: turn2Identity,
    })).resolves.toBeUndefined();

    const [lease2After] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease2.id));
    expect(lease2After?.metadata).toMatchObject({
      runnerTaskDispatched: true,
      runnerTaskExecutionStopped: false,
      runnerTaskSessionRetained: false,
      runnerTaskPriorIdentity: run1Identity,
      runnerTaskIdentity: {
        runnerId: "runner-1",
        leaseId: lease1.id,
        runId: run2Id,
        sessionId,
        turnId: "turn-2",
        itemId: "item-2",
      },
    });

    await db.update(environmentLeases).set({
      metadata: { ...(lease2After?.metadata ?? {}), runnerTaskRetiring: true },
    }).where(eq(environmentLeases.id, lease2.id));

    await expect(syncAttachedPluginTaskLeaseIdentity(
      db,
      { companyId, leaseId: lease2.id, runId: run2Id, taskId: "task-a" },
      turn2Identity,
    )).rejects.toThrow("native_portable_task_ownership_unverified");
  });
});
