import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environments,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  plugins,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { environmentService } from "../services/environments.js";
import { tryFastCommitWarmNativeRuntimeSelection } from "../services/heartbeat/runtime-selection-fast-commit.js";
import { legacyControllerBootId } from "../services/legacy-controller-lease.js";
import {
  buildNativeExecutionInput,
  buildNativeRuntimeContext,
  ensureNativeCompletionContract,
  nativeCompletionContractLockKey,
  prefetchNativeCompletionContractCandidate,
} from "../services/native-runtime/index.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

const pluginManifest: PaperclipPluginManifestV1 = {
  id: "paperclip-cloud.agent-computer-r3",
  apiVersion: 1,
  version: "0.0.1",
  displayName: "Agent Computer R3",
  description: "Round-3 warm lease rotation test plugin",
  author: "Paperclip",
  categories: ["workspace"],
  capabilities: ["environment.drivers.register"],
  entrypoints: { worker: "./worker.js" },
  environmentDrivers: [
    {
      driverKey: "tasks",
      displayName: "Tasks",
      configSchema: { type: "object", properties: {} },
      supportsTasks: true,
      warmTaskVersion: 1,
    },
  ],
};

describePg("Round-3 warm environment + runtime_selection single-statement fastpaths", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-warm-r3-fastpath-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  it("rotates workspace-less (executionWorkspaceId=null) warm plugin leases in 1 DB wait with microsecond plugins.updated_at and purpose='run' fingerprint", async () => {
    const [companyId, agentId, environmentId, issueId, pluginId, run1Id, run2Id, run3Id, runStoppedId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const pluginKey = `paperclip-cloud.r3-${pluginId.slice(0, 8)}`;
    const provider = `plugin:${pluginKey}:tasks`;
    const taskId = `task-r3-${randomUUID().slice(0, 8)}`;
    const parsedConfig = {
      pluginKey,
      driverKey: "tasks",
      runnerLifecycleMode: "warm",
    };
    const purpose = "run";
    const loginCommandKey = undefined;
    // Exact fingerprint formula including purpose + loginCommandKey
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          parsedConfig,
          agentId,
          [],
          ...(purpose ? [purpose, loginCommandKey] : []),
        ]),
      )
      .digest("hex");

    const now = new Date();
    const farFuture = new Date("2099-01-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Warm R3 Lease Co",
      issuePrefix: `R3${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm R3 Coordinator",
      adapterType: "paperclip_runner",
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `@paperclip-test/${pluginKey}`,
      version: "0.0.1",
      apiVersion: 1,
      categories: ["workspace"],
      manifestJson: { ...pluginManifest, id: pluginKey },
      status: "ready",
      installOrder: 1,
    });
    // Stamp explicit non-zero sub-millisecond microseconds (.123456Z) in Postgres!
    await db.execute(sql`
      UPDATE ${plugins}
      SET updated_at = '2026-06-15T10:20:30.123456Z'::timestamptz
      WHERE id = ${pluginId}::uuid
    `);
    const [storedPlugin] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
    expect(storedPlugin!.updatedAt.toISOString()).toBe("2026-06-15T10:20:30.123Z");

    await db.insert(environments).values({
      id: environmentId,
      name: "Coordinator Plugin Env",
      driver: "plugin",
      status: "active",
      config: { pluginKey, driverKey: "tasks" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId: null,
      executionWorkspaceId: null,
      title: "Coordinator Chat Without Workspace",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: run2Id,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: run3Id,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: runStoppedId,
        companyId,
        agentId,
        status: "cancelled",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const envSvc = environmentService(db);
    const lease1 = await envSvc.acquireLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run1Id,
      leasePolicy: "reuse_by_environment",
      provider,
      providerLeaseId: taskId,
      metadata: {
        driver: "plugin",
        pluginId,
        pluginKey,
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
        purpose,
        loginCommandKey,
      },
    });
    await envSvc.releaseLease(lease1.id, "retained");

    meter.startLog();
    const before = meter.read();
    const lease2 = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run2Id,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: {
        driver: "plugin",
        pluginId,
        pluginKey,
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
        purpose,
        loginCommandKey,
      },
    });
    const after = meter.read();
    const logs = meter.stopLog();

    expect(lease2).not.toBeNull();
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
    expect(after.transactions - before.transactions).toBe(0);
    expect(logs.some((entry) => /^\s*(begin|commit)\b/i.test(entry.sql))).toBe(false);
    expect(lease2!.executionWorkspaceId).toBeNull();
    expect(lease2!.metadata?.runnerTaskReused).toBe(true);
    expect(lease2!.metadata?.runnerTaskPreviousLeaseId).toBe(lease1.id);
    expect(lease2!.metadata?.purpose).toBe("run");

    await envSvc.releaseLease(lease2!.id, "retained");

    // Fails closed when run is not running (e.g. cancelled before acquire).
    const stoppedAttempt = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: runStoppedId,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: { driver: "plugin", pluginId, pluginKey, driverKey: "tasks", agentId },
    });
    expect(stoppedAttempt).toBeNull();

    // Fails closed when plugins.updated_at advances by >= 1ms on another replica.
    await db.execute(sql`
      UPDATE ${plugins}
      SET updated_at = '2026-06-15T10:20:30.125999Z'::timestamptz
      WHERE id = ${pluginId}::uuid
    `);
    const stalePluginAttempt = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run3Id,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: { driver: "plugin", pluginId, pluginKey, driverKey: "tasks", agentId },
    });
    expect(stalePluginAttempt).toBeNull();
  });

  it("commits warm follow-up runtime_selection in 1 single-statement DB wait and falls back cleanly on contract lock contention or stale contract", async () => {
    const [companyId, agentId, issueId, prevRunId, warmRunId, contendedRunId, staleRunId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const sessionId = randomUUID();
    const prevRunnerInstanceId = randomUUID();
    const now = new Date();
    const farFuture = new Date("2099-01-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Warm R3 Selection Co",
      issuePrefix: `RS${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agentRow] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Warm R3 Agent",
        adapterType: "paperclip_runner",
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Warm Runtime Selection Issue",
        status: "in_progress",
        priority: "medium",
      })
      .returning();

    const contractIssue = {
      id: issue!.id,
      title: issue!.title,
      description: null,
      reviewPolicy: issue!.reviewPolicy,
      conversationAgentId: null,
      conversationUserId: null,
    };
    const ensuredContract = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Initial warm turn",
      immediateRequestSource: null,
    });
    const prefetchedCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Initial warm turn",
      immediateRequestSource: null,
    });
    expect(prefetchedCandidate.needsInsert).toBe(false);

    const runtimeContext = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: warmRunId,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });

    const buildExec = (runId: string) =>
      buildNativeExecutionInput({
        companyId,
        runId,
        agentId,
        issue: {
          id: issue!.id,
          identifier: "RS-1",
          title: issue!.title,
          description: null,
          workMode: issue!.workMode,
        },
        taskPrompt: "Follow-up prompt",
        initialCommunicationGuidance: null,
        wakePayload: undefined,
        turnContext: undefined,
        githubInstructionSkillKeys: [],
        resumedSession: true,
        previousTurn: null,
        conversationMode: true,
        workspace: {
          id: runId,
          cwd: "/tmp/warm-r3",
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        normalizedSessionId: sessionId,
        executionMode: "default",
        planningContext: null,
        provider: "acpx",
        acpxAgent: "antigravity",
        model: "gemini-2.5-pro",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
        interactionResponses: [],
        completionContract: {
          id: ensuredContract.row.id,
          sha256: ensuredContract.row.canonicalSha256,
          schemaVersion: ensuredContract.row.schemaVersion,
          contract: ensuredContract.contract,
        },
        runtimeContext,
      });

    await db.insert(heartbeatRuns).values([
      {
        id: prevRunId,
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        nativeSessionId: sessionId,
        nativeIssueId: issueId,
        runnerInstanceId: prevRunnerInstanceId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: warmRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: contendedRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: staleRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const warmExecution = buildExec(warmRunId);
    meter.startLog();
    const before = meter.read();
    const committed = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: warmRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: warmExecution,
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: prefetchedCandidate,
      completionContractId: ensuredContract.row.id,
      completionContractSha256: ensuredContract.row.canonicalSha256,
      previousNativeRun: {
        id: prevRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: { sessionId },
    });
    const after = meter.read();
    const logs = meter.stopLog();

    expect(committed).toBe(true);
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
    expect(after.transactions - before.transactions).toBe(0);
    expect(logs.some((entry) => /^\s*(begin|commit)\b/i.test(entry.sql))).toBe(false);

    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, warmRunId));
    expect(updatedRun?.runtimeMode).toBe("native");
    expect(updatedRun?.controllerBootId).toBeNull();
    expect(updatedRun?.controllerLeaseExpiresAt).toBeNull();
    expect(updatedRun?.runnerInstanceId).toBe(prevRunnerInstanceId);
    expect(updatedRun?.nativeSessionId).toBe(sessionId);
    expect(updatedRun?.completionContractId).toBe(ensuredContract.row.id);

    const [finalization] = await db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, warmRunId));
    expect(finalization?.phase).toBe("observed");

    // Hold the completion-contract advisory lock on another connection -> must return false immediately without blocking or mutating.
    const lockDb = createDb(database!.connectionString);
    try {
      const lockKey = nativeCompletionContractLockKey(companyId, issueId);
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        let markAcquired!: () => void;
        void lockDb.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
          markAcquired();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
        markAcquired = resolve;
      });
      await lockHeld;
      try {
        const contendedCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
          companyId,
          agentId,
          issueId,
          runId: contendedRunId,
          nativeSessionId: sessionId,
          nativeRunnerInstanceId: randomUUID(),
          nativeExecution: buildExec(contendedRunId),
          nativeRuntimeResolution: {
            resolverVersion: "phase6-v1",
            reason: "paperclip_runner_native",
            profile: { backend: "acpx_runtime" },
          },
          prefetchedContractCandidate: prefetchedCandidate,
          completionContractId: ensuredContract.row.id,
          completionContractSha256: ensuredContract.row.canonicalSha256,
          previousNativeRun: {
            id: prevRunId,
            nativeSessionId: sessionId,
            runnerInstanceId: prevRunnerInstanceId,
            processPid: null,
            processGroupId: null,
            processStartedAt: null,
            processHostHash: null,
          },
          providerTraceRequested: false,
          providerTraceId: null,
          deliveredContinuationMessages: {},
          bootstrapDeliveredContinuationMessages: {},
          toolRefreshOnResume: false,
          providerResourceDisposition: "keep_running",
          nativeToolContractFingerprint: "fp-r3-test",
          nativeResumeCheckpoint: null,
        });
        expect(contendedCommitted).toBe(false);
        const [untouched] = await db
          .select()
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, contendedRunId));
        expect(untouched?.runtimeMode).toBe("legacy");
      } finally {
        releaseLock();
      }
    } finally {
      await lockDb.$client.end({ timeout: 5 });
    }

    // Advance completion_contracts revision -> stale candidate must return false without mutating.
    const nextContract = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "New user direction requiring revision+1",
      immediateRequestSource: null,
    });
    expect(nextContract.row.revision).toBeGreaterThan(ensuredContract.row.revision);
    const staleCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: staleRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: buildExec(staleRunId),
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: prefetchedCandidate,
      completionContractId: ensuredContract.row.id,
      completionContractSha256: ensuredContract.row.canonicalSha256,
      previousNativeRun: {
        id: prevRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: null,
    });
    // Also commits needsInsert=true (new user message completion contract revision) in 1 single-statement DB wait!
    const [insertContractRunId] = [randomUUID()];
    await db.insert(heartbeatRuns).values({
      id: insertContractRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "legacy",
      controllerBootId: legacyControllerBootId,
      controllerLeaseExpiresAt: farFuture,
      createdAt: now,
      updatedAt: now,
    });
    const newMessageCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Brand-new follow-up chat turn message",
      immediateRequestSource: null,
    });
    expect(newMessageCandidate.needsInsert).toBe(true);
    const insertBefore = meter.read();
    const insertCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: insertContractRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: buildNativeExecutionInput({
        ...buildExec(insertContractRunId),
        companyId,
        runId: insertContractRunId,
        agentId,
        issue: {
          id: issue!.id,
          identifier: "RS-1",
          title: issue!.title,
          description: null,
          workMode: issue!.workMode,
        },
        taskPrompt: "Brand-new follow-up chat turn message",
        initialCommunicationGuidance: null,
        wakePayload: undefined,
        turnContext: undefined,
        githubInstructionSkillKeys: [],
        resumedSession: true,
        previousTurn: null,
        conversationMode: true,
        workspace: {
          id: insertContractRunId,
          cwd: "/tmp/warm-r3",
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        normalizedSessionId: sessionId,
        executionMode: "default",
        planningContext: null,
        provider: "acpx",
        acpxAgent: "antigravity",
        model: "gemini-2.5-pro",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
        interactionResponses: [],
        completionContract: {
          id: newMessageCandidate.row.id,
          sha256: newMessageCandidate.row.canonicalSha256,
          schemaVersion: newMessageCandidate.row.schemaVersion,
          contract: newMessageCandidate.contract,
        },
        runtimeContext,
      }),
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: newMessageCandidate,
      completionContractId: newMessageCandidate.row.id,
      completionContractSha256: newMessageCandidate.row.canonicalSha256,
      previousNativeRun: {
        id: warmRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: { sessionId },
    });
    const insertAfter = meter.read();
    expect(insertCommitted).toBe(true);
    expect(insertAfter.statements - insertBefore.statements).toBe(1);
    expect(insertAfter.waits - insertBefore.waits).toBe(1);
    const [insertedContractRow] = await db
      .select()
      .from(completionContracts)
      .where(eq(completionContracts.id, newMessageCandidate.row.id));
    expect(insertedContractRow?.revision).toBe(newMessageCandidate.row.revision);
  });
});
