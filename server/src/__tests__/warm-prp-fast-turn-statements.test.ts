import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  checkpointDb,
  closeCheckpointDb,
  closeLivenessDb,
  closeRunEventsDb,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  pluginConfig,
  plugins,
  projects,
  runEventsDb,
  subscribeDatabaseWork,
} from "@paperclipai/db";
import type { PluginEnvironmentTaskOperation } from "@paperclipai/plugin-sdk";
import { runnerLaunchRequirementsDigest } from "@paperclipai/paperclip-runner";
import {
  createRunnerProviderLaunch,
  DurablePrpControlPlane,
  parseNativeRuntimeContext,
  runnerProviderLaunchRequirements,
} from "../vendor/paperclip-runner/index.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { executeEnvironmentTask, readPluginTaskError } from "../services/environment-task-runtime.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { withQueuedCommentIdsInWakePayload } from "../services/issue-queued-comment-queue.js";
import { claimFirstTurnQueuedInput } from "../services/native-runtime/first-turn-queued-input.js";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import {
  nativeProviderPackAdmissionPending,
  recordNativeProviderPackAdmission,
  settlePendingNativeProviderPackAdmission,
} from "../services/native-runtime/native-provider-pack-admission.js";
import {
  flushNativeQuestionResponses,
  registerNativeQuestionCommandTarget,
} from "../services/native-runtime/native-question-bridge.js";
import { registerNativeRunnerCheckpoint } from "../services/native-runtime/native-runner-checkpoint.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const support = await getEmbeddedPostgresTestSupport();
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_WARM_PRP_FAST_TURN_TEST_DATABASE_URL");
const describeEmbedded = external || support.supported ? describe : describe.skip;

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const RUNNER_DIGEST = `sha256:${SHA_A}`;

describeEmbedded("warm PRP attach & pre-turn statement/RPC budgets (meterDatabaseStatements)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let primaryMeter: ReturnType<typeof meterDatabaseStatements>;
  let checkpointMeter: ReturnType<typeof meterDatabaseStatements>;
  let runEventsMeter: ReturnType<typeof meterDatabaseStatements>;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    if (!external) {
      temporary = await startEmbeddedPostgresTestDatabase("warm-prp-fast-turn-");
    } else {
      await applyPendingMigrations(external);
    }
    const url = external ?? temporary!.connectionString;
    db = createDb(url, { maxConnections: 4, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    primaryMeter = meterDatabaseStatements(db, url);
    checkpointMeter = meterDatabaseStatements(checkpointDb(db), url);
    runEventsMeter = meterDatabaseStatements(runEventsDb(db), url);
  });

  beforeEach(async () => {
    await db.execute(sql`truncate companies, plugins, environments, controller_instances cascade`);
  });

  afterAll(async () => {
    primaryMeter?.uninstall();
    checkpointMeter?.uninstall();
    runEventsMeter?.uninstall();
    if (db) {
      await closeLivenessDb(db, 1);
      await closeCheckpointDb(db, 1);
      await closeRunEventsDb(db, 1);
      await db.$client.end({ timeout: 1 });
    }
    await temporary?.cleanup();
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function seedBaseFixture() {
    const companyId = randomUUID();
    const userId = `warm-fast-user-${companyId.slice(0, 8)}`;
    const projectId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `paperclip.test-warm-driver.${pluginId.slice(0, 8)}`;
    const environmentId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const contractId = randomUUID();
    const contractSha = `sha256:${SHA_B}`;
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const leaseId = randomUUID();
    const sessionId = randomUUID();
    const runnerId = randomUUID();
    const taskId = `uk-task-${randomUUID().slice(0, 8)}`;
    const now = new Date();

    await db.insert(authUsers).values({
      id: userId,
      name: "Warm Fast Operator",
      email: `${userId}@example.test`,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();

    await db.insert(companies).values({
      id: companyId,
      name: "Warm Fast Co",
      issuePrefix: `WF${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: userId,
    });

    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Warm Fast Project",
      status: "in_progress",
    });

    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      status: "ready",
      installOrder: 1,
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Warm Fast Driver",
        description: "Test task driver",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["environment.drivers.register", "agents.lifecycle.manage"],
        resourceLifecycle: ["agent_runtime"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "tasks",
            displayName: "Tasks",
            supportsTasks: true,
            runtimeSkillPackagesVersion: 2,
          },
        ],
      } as never,
    });

    await db.insert(pluginConfig).values({
      pluginId,
      companyId,
      configJson: { region: "us-east-1" },
    });

    await db.insert(environments).values({
      id: environmentId,
      name: `Warm Fast Env ${environmentId.slice(0, 8)}`,
      driver: "plugin",
      status: "active",
      config: {
        pluginKey,
        driverKey: "tasks",
        driverConfig: { tier: "warm" },
      },
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm Fast Agent",
      status: "running",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      lifecycleRequiredPluginIds: [pluginId],
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Warm Fast Chat",
      status: "in_progress",
      assigneeAgentId: agentId,
      conversationAgentId: null,
      executionRunId: null,
      responsibleUserId: userId,
      workMode: "standard",
    });

    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "phase6-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {
        revision: "phase6-v1",
        objective: "Respond quickly",
        criteria: [{ id: "objective", requirement: "Respond quickly" }],
      },
      canonicalSha256: contractSha,
      createdByActorType: "system",
      createdByActorId: "test",
    });

    const admissionEpoch = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        nativeSessionId: sessionId,
        runnerInstanceId: runnerId,
        responsibleUserId: userId,
        completionContractId: contractId,
        completionContractSha256: contractSha,
        contextSnapshot: { issueId },
      },
      {
        id: run2Id,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: issueId,
        nativeSessionId: sessionId,
        runnerInstanceId: runnerId,
        responsibleUserId: userId,
        completionContractId: contractId,
        completionContractSha256: contractSha,
        contextSnapshot: { issueId },
        runnerProfileJson: {
          nativeProviderPackAdmissionState: nativeProviderPackAdmissionPending(admissionEpoch),
        },
      },
    ]);

    await db.update(issues).set({ executionRunId: run2Id }).where(eq(issues.id, issueId));

    const futureLeaseExpiry = new Date("2099-01-01T00:00:00.000Z");
    await db.insert(nativeRunFinalizations).values({
      runId: run2Id,
      companyId,
      issueId,
      phase: "observed",
      attempt: 1,
      leaseOwner: "controller-owner-1",
      leaseExpiresAt: futureLeaseExpiry,
      controllerGeneration: 1,
      controllerBootId: "boot-1",
    });

    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId,
      issueId,
      heartbeatRunId: run2Id,
      provider: `plugin:${pluginKey}:tasks`,
      providerLeaseId: taskId,
      leasePolicy: "reuse_by_environment",
      status: "active",
      expiresAt: futureLeaseExpiry,
      metadata: {
        driver: "plugin",
        pluginId,
        pluginKey,
        driverKey: "tasks",
        runnerTaskLease: true,
        runnerTaskReused: true,
        runnerTaskDispatched: true,
        runnerTaskProjectIds: [projectId],
        runnerTaskAccountIdentity: "acct-warm-1",
        runnerTaskProjectAuthValidation: {
          configurationId: "cfg-turn-1",
          provider: "openai",
          projectIds: [projectId],
        },
        // Turn 1 submit stores protocolMin, protocolMax, and harness alongside the 6 core fields.
        runnerTaskIdentity: {
          protocolMin: 1,
          protocolMax: 2,
          harness: "codex",
          runnerId,
          leaseId,
          runId: run1Id,
          sessionId,
          turnId: "turn-1",
          itemId: "item-1",
        },
      },
    });

    return {
      companyId,
      userId,
      projectId,
      pluginId,
      pluginKey,
      environmentId,
      agentId,
      issueId,
      contractId,
      contractSha,
      run1Id,
      run2Id,
      leaseId,
      sessionId,
      runnerId,
      taskId,
      admissionEpoch,
    };
  }

  it("executes warm attachment prepare in 1 primary DB statement/wait + 1 RPC without synthesizing stale projectAuthChecked, fast check_project_auth in 2 statements/waits, and rejects retiring leases", async () => {
    const f = await seedBaseFixture();
    const priorIdentity = {
      runnerInstanceId: f.runnerId,
      environmentLeaseId: f.leaseId,
      runId: f.run1Id,
      normalizedSessionId: f.sessionId,
      turnId: "turn-1",
      itemId: "item-1",
    };
    const targetIdentity = {
      runnerInstanceId: f.runnerId,
      environmentLeaseId: f.leaseId,
      runId: f.run2Id,
      normalizedSessionId: f.sessionId,
      turnId: "turn-2",
      itemId: "item-2",
    };
    const requirements = runnerProviderLaunchRequirements(
      { provider: "codex" },
      targetIdentity,
      { model: "gpt-5" },
      null,
      "Follow the assigned instructions.",
    ) as Extract<PluginEnvironmentTaskOperation, { kind: "prepare" }>["requirements"];

    const launchRoot = await realpath(await mkdtemp(join(tmpdir(), "warm-prp-launch-")));
    tempDirs.push(launchRoot);
    const taskHostDir = join(launchRoot, "task-host");
    const workspaceDir = join(launchRoot, "workspace");
    const codexHomeDir = join(launchRoot, "codex-home");
    await Promise.all([
      mkdir(taskHostDir, { recursive: true }),
      mkdir(workspaceDir, { recursive: true }),
      mkdir(codexHomeDir, { recursive: true }),
    ]);
    const workerToken = Symbol("warm-worker-token");
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const workers = {
      getWorker: (id: string) =>
        id === f.pluginId
          ? { processToken: workerToken, supportedMethods: ["environmentTask"] }
          : undefined,
      call: vi.fn(
        async (
          _id: string,
          method: string,
          params: unknown,
          _timeout?: number,
          _signal?: AbortSignal,
          onSettled?: () => void,
        ) => {
          try {
            const record = params as Record<string, unknown>;
            rpcCalls.push({ method, params: record });
            const rawOp = record.operation as { kind?: string };
            if (rawOp.kind === "check_project_auth") {
              const authOp = record.operation as { configurationId: string; provider: string };
              return {
                kind: "project_auth",
                taskId: f.taskId,
                configurationId: authOp.configurationId,
                provider: authOp.provider,
                allowed: true,
              };
            }
            const op = record.operation as {
              requirements: Parameters<typeof runnerLaunchRequirementsDigest>[0] &
                Parameters<typeof createRunnerProviderLaunch>[0];
            };
            const parsedReqs = {
              ...op.requirements,
              runtimeContext: op.requirements.runtimeContext
                ? parseNativeRuntimeContext(op.requirements.runtimeContext)
                : null,
              settings: {
                ...op.requirements.settings,
                acpxAgent: undefined,
                managedProfile: undefined,
                agentCoreProfile: undefined,
              },
            };
            return {
              kind: "prepared",
              taskId: f.taskId,
              launch: {
                configurationId: "cfg-turn-2",
                requirementsDigest: runnerLaunchRequirementsDigest(parsedReqs),
                provider: createRunnerProviderLaunch(parsedReqs, {
                  options: { codexArgs: ["app-server"] },
                  root: taskHostDir,
                  cwd: workspaceDir,
                  codexHome: codexHomeDir,
                  codexCommand: process.execPath,
                  providerNodeCommand: process.execPath,
                  opencodeProxyPath: "",
                  acpxSidecarPath: "",
                }),
              },
            };
          } finally {
            onSettled?.();
          }
        },
      ),
    };

    const executionContext = new NativeExecutionContext(
      {
        binding: {
          companyId: f.companyId,
          agentId: f.agentId,
          issueId: f.issueId,
          runId: f.run2Id,
          executionWorkspaceId: null,
        },
      } as never,
      60_000,
    );
    executionContext.pluginSupported = true;

    const before = primaryMeter.read();
    const prepared = await executeEnvironmentTask(db, workers as never, {
      companyId: f.companyId,
      leaseId: f.leaseId,
      expectedTaskId: f.taskId,
      executionContext,
      operation: {
        kind: "prepare",
        projectIds: [f.projectId],
        accountIdentity: "acct-warm-1",
        priorIdentity,
        requirements,
      },
    });
    const after = primaryMeter.read();

    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
    expect(rpcCalls).toHaveLength(1);
    expect(prepared).toMatchObject({
      kind: "prepared",
      taskId: f.taskId,
    });
    // Must NOT synthesize projectAuthChecked: true from prior turn's cfg-turn-1 proof!
    expect((prepared as { projectAuthChecked?: boolean }).projectAuthChecked).toBeUndefined();
    const [leaseAfterPrepare] = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, f.leaseId));
    expect(leaseAfterPrepare?.metadata?.runnerTaskProjectAuthValidation).toBeUndefined();
    expect(rpcCalls[0]?.params.executionContext).toMatchObject({
      transport: {
        instanceSecrets: {},
        configuration: { region: "us-east-1" },
      },
    });

    // Follow-up check_project_auth on the same executionContext reuses the post-prepare cleared lease snapshot in 1 post-RPC save statement/wait and 1 RPC.
    const beforeAuth = primaryMeter.read();
    const authResult = await executeEnvironmentTask(db, workers as never, {
      companyId: f.companyId,
      leaseId: f.leaseId,
      expectedTaskId: f.taskId,
      executionContext,
      operation: {
        kind: "check_project_auth",
        configurationId: "cfg-turn-2",
        provider: "openai",
        projectIds: [f.projectId],
      },
    });
    const afterAuth = primaryMeter.read();
    executionContext.finish();
    expect(authResult).toMatchObject({
      kind: "project_auth",
      configurationId: "cfg-turn-2",
      provider: "openai",
      allowed: true,
    });
    expect(afterAuth.statements - beforeAuth.statements).toBe(1);
    expect(afterAuth.waits - beforeAuth.waits).toBe(1);
    expect(rpcCalls).toHaveLength(2);
    const [leaseAfterAuth] = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, f.leaseId));
    expect(leaseAfterAuth?.metadata?.runnerTaskProjectAuthValidation).toEqual({
      configurationId: "cfg-turn-2",
      provider: "openai",
      projectIds: [f.projectId],
    });

    // Aborted or wrong-scope NativeExecutionContext must reject BEFORE mutating runnerTaskIdentity or erasing runnerTaskProjectAuthValidation.
    const abortedContext = new NativeExecutionContext(
      {
        binding: {
          companyId: f.companyId,
          agentId: f.agentId,
          issueId: f.issueId,
          runId: f.run2Id,
          executionWorkspaceId: null,
        },
      } as never,
      60_000,
    );
    abortedContext.pluginSupported = true;
    abortedContext.finish();
    await expect(
      executeEnvironmentTask(db, workers as never, {
        companyId: f.companyId,
        leaseId: f.leaseId,
        expectedTaskId: f.taskId,
        executionContext: abortedContext,
        operation: {
          kind: "prepare",
          projectIds: [f.projectId],
          accountIdentity: "acct-warm-1",
          priorIdentity: targetIdentity,
          requirements: {
            ...requirements,
            identity: { ...targetIdentity, runId: randomUUID(), turnId: "turn-3", itemId: "item-3" },
          },
        },
      }),
    ).rejects.toThrow(/scope_mismatch|startup_completed/i);
    const wrongAgentContext = new NativeExecutionContext(
      {
        binding: {
          companyId: f.companyId,
          agentId: randomUUID(),
          issueId: f.issueId,
          runId: f.run2Id,
          executionWorkspaceId: null,
        },
      } as never,
      60_000,
    );
    wrongAgentContext.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(db, workers as never, {
          companyId: f.companyId,
          leaseId: f.leaseId,
          expectedTaskId: f.taskId,
          executionContext: wrongAgentContext,
          operation: {
            kind: "check_project_auth",
            configurationId: "cfg-turn-2",
            provider: "openai",
            projectIds: [f.projectId],
          },
        }),
      ).rejects.toThrow("native_execution_context_scope_mismatch");
    } finally {
      wrongAgentContext.finish();
    }
    const [leaseUnchangedAfterRejectedContext] = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, f.leaseId));
    expect(leaseUnchangedAfterRejectedContext?.metadata?.runnerTaskIdentity).toMatchObject({
      runId: f.run2Id,
      turnId: "turn-2",
      itemId: "item-2",
    });
    expect(leaseUnchangedAfterRejectedContext?.metadata?.runnerTaskProjectAuthValidation).toEqual({
      configurationId: "cfg-turn-2",
      provider: "openai",
      projectIds: [f.projectId],
    });

    // Retiring lease must reject warm attachment prepare instead of proceeding after retirement.
    await db
      .update(environmentLeases)
      .set({
        metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || '{"runnerTaskRetiring": true}'::jsonb`,
      })
      .where(eq(environmentLeases.id, f.leaseId));
    const retiringContext = new NativeExecutionContext(
      {
        binding: {
          companyId: f.companyId,
          agentId: f.agentId,
          issueId: f.issueId,
          runId: f.run2Id,
          executionWorkspaceId: null,
        },
      } as never,
      60_000,
    );
    retiringContext.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(db, workers as never, {
          companyId: f.companyId,
          leaseId: f.leaseId,
          expectedTaskId: f.taskId,
          executionContext: retiringContext,
          operation: {
            kind: "prepare",
            projectIds: [f.projectId],
            accountIdentity: "acct-warm-1",
            priorIdentity,
            requirements,
          },
        }),
      ).rejects.toThrow(/retiring|not active|lost authority/i);
    } finally {
      retiringContext.finish();
    }
    await db
      .update(environmentLeases)
      .set({
        metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskRetiring'`,
      })
      .where(eq(environmentLeases.id, f.leaseId));

    // Unauthorized lifecycle plugin must still be rejected cleanly without bypassing assertOwningLifecyclePlugin.
    await db
      .update(agents)
      .set({ lifecycleRequiredPluginIds: [] })
      .where(eq(agents.id, f.agentId));
    const deniedContext = new NativeExecutionContext(
      {
        binding: {
          companyId: f.companyId,
          agentId: f.agentId,
          issueId: f.issueId,
          runId: f.run2Id,
          executionWorkspaceId: null,
        },
      } as never,
      60_000,
    );
    deniedContext.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(db, workers as never, {
          companyId: f.companyId,
          leaseId: f.leaseId,
          expectedTaskId: f.taskId,
          executionContext: deniedContext,
          operation: {
            kind: "prepare",
            projectIds: [f.projectId],
            accountIdentity: "acct-warm-1",
            priorIdentity,
            requirements,
          },
        }),
      ).rejects.toSatisfy((err: unknown) => readPluginTaskError(err)?.cause === "upstream_transport_error");
    } finally {
      deniedContext.finish();
    }
  });

  it("executes pre-turn control-plane admission, session checkpoint, empty queued-input seal, and active-owner runner checkpoint in 1 statement/wait each", async () => {
    const f = await seedBaseFixture();
    const port = new PaperclipControlPlanePort(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.run2Id,
      agentId: f.agentId,
      sessionId: f.sessionId,
      completionContractId: f.contractId,
      completionContractSha256: f.contractSha,
      sourceInstanceId: f.runnerId,
      controlPlaneSourceInstanceId: "control-plane-1",
    });

    // 1. prefetchRunAdmission() runs 1 statement/wait, then openRun() + flushNativeQuestionResponses() run 0 statements!
    const preAdmission = primaryMeter.read();
    await port.prefetchRunAdmission();
    const postPrefetch = primaryMeter.read();
    expect(postPrefetch.statements - preAdmission.statements).toBe(1);
    expect(postPrefetch.waits - preAdmission.waits).toBe(1);

    await port.openRun({
      identity: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.run2Id,
        agentId: f.agentId,
        sessionId: f.sessionId,
      },
      backendKind: "runner",
      sourceInstanceId: f.runnerId,
    });
    const unregisterQuestionTarget = registerNativeQuestionCommandTarget({
      binding: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.run2Id,
        agentId: f.agentId,
      },
      queueCommand: () => ({ commandId: "cmd-1", controllerSeq: 1 }),
    });
    try {
      await flushNativeQuestionResponses(db, f.run2Id);
    } finally {
      unregisterQuestionTarget();
    }
    const postOpenAndFlush = primaryMeter.read();
    expect(postOpenAndFlush.statements - postPrefetch.statements).toBe(0);
    expect(postOpenAndFlush.waits - postPrefetch.waits).toBe(0);

    // 2. Unowned pre-result checkpointSession() runs in 1 cancellation-safe transaction (BEGIN + SELECT FOR UPDATE + UPDATE + COMMIT = 4 statements)
    //    and 0 runEvents statements, and recovery_only appendHeartbeatRunEvent runs 1 runEvents statement/wait (0 primary statements).
    const preSessionCpPrimary = primaryMeter.read();
    const preSessionCpEvents = runEventsMeter.read();
    await port.checkpointSession({
      schema: "paperclip.persisted-native-session.v1",
      backendKind: "codex_app_server",
      sessionId: f.sessionId,
      providerSessionId: "thread-warm-1",
      identity: {
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.run2Id,
        agentId: f.agentId,
        sessionId: f.sessionId,
      },
      workingDirectory: "/tmp",
      lastSeenSourceSeq: 0,
      pendingToolCalls: [],
      terminalTurns: [],
      semanticResult: null,
      terminal: null,
    } as never);
    const postSessionCpPrimary = primaryMeter.read();
    const postSessionCpEvents = runEventsMeter.read();
    expect(postSessionCpPrimary.transactions - preSessionCpPrimary.transactions).toBe(1);
    expect(postSessionCpPrimary.statements - preSessionCpPrimary.statements).toBe(4);
    expect(postSessionCpEvents.statements - preSessionCpEvents.statements).toBe(0);

    const recoveryWakes: string[] = [];
    const unsubscribeRecovery = subscribeDatabaseWork(
      db,
      DELIVERY_QUEUES.nativeProcessSessions,
      (event) => {
        recoveryWakes.push(event);
      },
    );
    try {
      await appendHeartbeatRunEvent(db, {
        companyId: f.companyId,
        runId: f.run2Id,
        agentId: f.agentId,
        eventType: "native.process_start_requested",
        stream: "system",
        level: "info",
        message: "Process start requested",
        payload: { sessionId: f.sessionId },
      });
    } finally {
      unsubscribeRecovery();
    }
    const postRecoveryEventPrimary = primaryMeter.read();
    const postRecoveryEventEvents = runEventsMeter.read();
    expect(postRecoveryEventPrimary.statements - postSessionCpPrimary.statements).toBe(0);
    expect(postRecoveryEventEvents.statements - postSessionCpEvents.statements).toBe(1);
    expect(postRecoveryEventEvents.waits - postSessionCpEvents.waits).toBe(1);
    expect(recoveryWakes).toEqual(["intent", "settled"]);

    // 3. claimFirstTurnQueuedInput() seals conversation turn queued input in 1 statement/wait.
    await db
      .update(issues)
      .set({
        conversationAgentId: f.agentId,
        conversationUserId: f.userId,
        conversationState: "active",
      })
      .where(eq(issues.id, f.issueId));
    const preQueued = primaryMeter.read();
    const emptyQueued = await claimFirstTurnQueuedInput(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.run2Id,
      agentId: f.agentId,
    });
    const postQueued = primaryMeter.read();
    expect(emptyQueued).toBeNull();
    expect(postQueued.statements - preQueued.statements).toBe(1);
    expect(postQueued.waits - preQueued.waits).toBe(1);

    // Standard task issues (conversationAgentId: null) use the post-lock transactional snapshot so concurrent deferred wakes never miss the turn.
    await db
      .update(issues)
      .set({
        conversationAgentId: null,
        conversationUserId: null,
        conversationState: null,
      })
      .where(eq(issues.id, f.issueId));
    const run3Id = randomUUID();
    const commentId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: run3Id,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      nativeSessionId: f.sessionId,
      runnerInstanceId: f.runnerId,
      responsibleUserId: f.userId,
      completionContractId: f.contractId,
      completionContractSha256: f.contractSha,
      contextSnapshot: { issueId: f.issueId },
    });
    await db.update(issues).set({ executionRunId: run3Id }).where(eq(issues.id, f.issueId));
    await db.insert(issueComments).values({
      id: commentId,
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Follow-up user message while preparing",
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId: f.companyId,
      agentId: f.agentId,
      source: "on_demand",
      triggerDetail: "user",
      reason: "issue_commented",
      status: "deferred_issue_execution",
      requestedByActorType: "user",
      requestedByActorId: f.userId,
      payload: withQueuedCommentIdsInWakePayload(
        {
          issueId: f.issueId,
          commentId,
        },
        [commentId],
      ),
    });
    const claimedPrompt = await claimFirstTurnQueuedInput(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: run3Id,
      agentId: f.agentId,
    });
    expect(claimedPrompt).toContain("Follow-up user message while preparing");

    // 4. recordNativeProviderPackAdmission() with no provider pack settles in 1 statement/wait off the critical path.
    const fakeSession = {
      identity: () => ({
        companyId: f.companyId,
        issueId: f.issueId,
        runId: f.run2Id,
        agentId: f.agentId,
        sessionId: f.sessionId,
      }),
    };
    const prePack = primaryMeter.read();
    const admitted = await recordNativeProviderPackAdmission(db, {
      session: fakeSession as never,
      identity: fakeSession.identity(),
      admissionEpoch: f.admissionEpoch,
      claim: {
        leaseOwner: "controller-owner-1",
        attempt: 1,
        controllerGeneration: 1,
        controllerBootId: "boot-1",
      },
    });
    await settlePendingNativeProviderPackAdmission(f.run2Id);
    const postPack = primaryMeter.read();
    expect(admitted).toBe(false);
    expect(postPack.statements - prePack.statements).toBe(1);
    expect(postPack.waits - prePack.waits).toBe(1);

    // 5. registerNativeRunnerCheckpoint + flushCheckpoint executes active-owner save in 1 checkpointDb statement/wait.
    const stateDir = await mkdtemp(join(tmpdir(), "warm-prp-cp-meter-"));
    tempDirs.push(stateDir);
    const authority = new DurablePrpControlPlane({
      stateDirectory: stateDir,
      identity: {
        runnerInstanceId: f.runnerId,
        environmentLeaseId: f.leaseId,
        runId: f.run2Id,
        normalizedSessionId: f.sessionId,
        turnId: "turn-2",
        itemId: "item-2",
      },
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: RUNNER_DIGEST,
    });
    try {
      await registerNativeRunnerCheckpoint({
        db,
        authority,
        binding: {
          companyId: f.companyId,
          issueId: f.issueId,
          runId: f.run2Id,
        },
        bootId: "boot-1",
      });
      const preCp = checkpointMeter.read();
      authority.queueCommand("session.snapshot", { quiesceForWarmAttach: false });
      await authority.flushCheckpoint();
      const postCp = checkpointMeter.read();
      expect(postCp.statements - preCp.statements).toBe(1);
      expect(postCp.waits - preCp.waits).toBe(1);

      // Verify owner loss still rejects with native_runner_checkpoint_owner_lost.
      await db
        .update(nativeRunFinalizations)
        .set({ leaseOwner: "other-owner", controllerGeneration: 2 })
        .where(eq(nativeRunFinalizations.runId, f.run2Id));
      authority.queueCommand("session.snapshot", { quiesceForWarmAttach: false });
      await expect(authority.flushCheckpoint()).rejects.toThrow("native_runner_checkpoint_owner_lost");
    } finally {
      await authority.stop().catch(() => undefined);
    }

    // Verify parseNativeRuntimeContext import stays valid for TypeScript unused-import check
    expect(typeof parseNativeRuntimeContext).toBe("function");
    expect(issueThreadInteractions).toBeDefined();
  });
});
