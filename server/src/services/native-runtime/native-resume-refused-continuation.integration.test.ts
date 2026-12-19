import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, completionContracts, createDb, environmentLeases, environments, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions,
  issues, nativeRunFinalizations, plugins } from "@paperclipai/db";
import type { NativeExecutionInputV1 } from "@paperclipai/paperclip-runner";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { executeEnvironmentTask } from "../environment-task-runtime.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";
import { materializeNativeResumeRefusedContinuation } from "./native-provider-capacity-retry.js";

const provider = vi.hoisted(() => ({ execute: vi.fn(), backend: vi.fn(), transport: vi.fn((_options: Record<string, any>) => ({ transport: {} })) }));
vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>()),
  executeNativeSession: provider.execute, createNativeSessionBackend: provider.backend, createRunnerdCodexTransport: provider.transport,
}));

vi.mock("../../runtime-api.js", async importOriginal => ({ ...(await importOriginal<typeof import("../../runtime-api.js")>()),
  resolveLocalRuntimeApiUrl: () => "http://127.0.0.1:3100" }));

vi.mock("./native-codex-runner.js", async importOriginal => ({ ...(await importOriginal<typeof import("./native-codex-runner.js")>()),
  resolveRemotePaperclipRunnerBinary: async () => process.execPath, resolvePaperclipRunnerBinaryAsync: async () => process.execPath,
  verifiedBundledRemoteRunnerBinary: async () => process.execPath }));
import { createRunnerdBackend, executePaperclipNativeSession } from "./native-session-executor.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { prepareNativeHeartbeatRun } from "./prepare-native-run.js";
import { heartbeatService } from "../heartbeat.js";
import { accountingForScheduledRetry } from "../execution-recovery-attempt.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../execution-recovery-resolution.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { taskInterruptionPresentation } from "../task-interruption-presentation.js";
import { NATIVE_RESUME_REFUSED_CONTINUATION_CODE, NATIVE_RESUME_REFUSED_CONTINUATION_DELAY_MS, nativeResumeRefusedHint,
  nativeResumeRefusedMessage, type NativeResumeRefusalReason as Reason } from "./native-resume-refused-continuation.js";

describe("native run whose environment refuses to resume its saved session", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-resume-refused-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Resume refused", issuePrefix: "NRR" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codex agent", status: "active", adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "test-model" } });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "member" });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function refuseAdmission(input: { reason: Reason; resumedFrom: string | null; scheduledRetryReason?: string;
    scheduledRetryAttempt?: number; resultJson?: Record<string, unknown>; contextSnapshot?: Record<string, unknown>;
    attachFailure?: Record<string, unknown>; priorTurn?: boolean;
    interruptedStart?: { reusableLeaseConfigured: boolean }; sandboxRunner?: "absent" | "started" }) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Write the brief", status: "in_progress", workMode: "standard",
      assigneeAgentId: agentId, createdByUserId: "board-user", responsibleUserId: "board-user" });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const runId = randomUUID();
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native",
      nativeIssueId: issueId, responsibleUserId: "board-user", invocationSource: "automation", triggerDetail: "system",
      contextSnapshot: { ...input.contextSnapshot, issueId, wakeCommentId: "original-message" }, resultJson: input.resultJson ?? null,
      scheduledRetryReason: input.scheduledRetryReason ?? null, scheduledRetryAttempt: input.scheduledRetryAttempt ?? 0 }).returning();
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const native = await prepareNativeHeartbeatRun({ db, run, issue, environmentLeaseId: randomUUID() });
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
    const controller = await currentNativeControllerIdentity();
    const claim = { leaseOwner: "recovered-controller", controllerGeneration: 2 };
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed", ...(input.interruptedStart ? {
      ...claim, attempt: 1, controllerBootId: controller.bootId, controllerPid: controller.pid, leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
    } : {}) });
    if (!input.interruptedStart) await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId, providerLeaseId: "attempt-task",
      metadata: { driver: "plugin", runnerTaskResumeFrom: input.resumedFrom, runnerTaskDispatched: false, runnerTaskExecutionStopped: true,
        runnerTaskAdmissionRejection: { taskId: "attempt-task", reason: input.reason } } });
    const execution: NativeExecutionInputV1 = {
      schema: "paperclip.native-execution-input.v1",
      binding: { companyId, runId, issueId, agentId, executionWorkspaceId: runId },
      provider: { kind: "codex", model: "test-model" },
      task: { identifier: issueId, title: issue.title, description: null, prompt: "Write the brief.", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: native.normalizedSessionId, driverKind: "codex_app_server", protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      completionContract: { id: contract.id, sha256: contract.canonicalSha256, schemaVersion: "paperclip.completion-contract.v1",
        contract: buildNativeCompletionContract(issue, { revision: contract.revision }) },
      interactionResponses: [], credentialBindings: [],
    };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution,
      ...(input.interruptedStart ? { sessionCheckpoint: { providerSessionId: "saved-session" } } : {}) } }).where(eq(heartbeatRuns.id, runId));
    if (input.priorTurn) await db.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: 1, eventType: "turn.started", stream: "system", level: "info",
    });
    const message = input.interruptedStart
      ? "runner_ingress_unavailable: runnerd process failed: runner_harness_state_mismatch: resumed_unavailable"
      : input.attachFailure
      ? `PRP command run.attach failed: ${JSON.stringify({ commandType: "run.attach", status: "failed",
          result: { code: "command_execution_failed", ...input.attachFailure } })}`
      : `runner_task_admission_rejected: ${input.reason}`;
    const checked: string[] = [];
    const remote = input.interruptedStart ? { leaseOwner: claim.leaseOwner, restartRecovery: { ...claim, kind: "bootstrap_incomplete" as const, runId,
        providerAttempt: 1, restartKind: "hard" as const, recoveryRequestId: null },
        runnerExecutionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", effectiveCapabilities: { runnerWebSocketIngress: true }, providerKey: "daytona",
          ...input.interruptedStart, sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "sandbox-own" },
          runner: { execute: async (command: { args?: string[] }) => {
            if (command.args?.[0] === "--build-metadata") return { exitCode: 0, timedOut: false, stderr: "", stdout: JSON.stringify({
              schema: "paperclip-runner/runnerd-build-metadata/v1", binaryName: "paperclip-runnerd", packageName: "@paperclipai/paperclip-runner",
              binaryContractVersion: 2, durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"], prpTransportModes: ["listen_ws"] }) };
            if (command.args?.[0] === "--version") return { exitCode: 0, timedOut: false, stdout: "codex-cli 0.177.4", stderr: "" };
            if (input.sandboxRunner === "started" && command.args?.[1]?.includes("base64 <")) return { exitCode: 0, timedOut: false, stderr: "",
              stdout: Buffer.from(JSON.stringify({ runId, runnerInstanceId: native.runnerInstanceId, normalizedSessionId: native.normalizedSessionId,
                lifecycle: "ready" })).toString("base64") };
            const inspects = command.args?.some(argument => argument.startsWith("paperclip-runner-") || argument.includes("base64 <"));
            return { exitCode: inspects ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
          } } } as never } : {};
    provider.execute.mockReset().mockRejectedValue(new Error(message));
    if (input.sandboxRunner) provider.execute.mockImplementation(async () => {
      await createRunnerdBackend({ db, execution, runnerInstanceId: native.runnerInstanceId, runnerIngressAuthorized: true, ...remote } as never);
      provider.backend.mock.calls.at(-1)![1].codexTransportFactory();
      await provider.transport.mock.calls.at(-1)![0].prepareExternalRunnerState().catch((error: Error) => {
        checked.push(error.message);
        throw error;
      });
    });
    await executePaperclipNativeSession({ db, execution, runnerInstanceId: native.runnerInstanceId, ...remote, backend: {
      descriptor: async () => { throw new Error("Unexpected provider call"); },
      openSession: async () => { throw new Error("Unexpected provider call"); },
    } }).catch(() => undefined);
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    const retries = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)));
    const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { issueId, runId, normalizedSessionId: native.normalizedSessionId, coordinator, retries, holds, checked, issue: updatedIssue! };
  }

  function expectPermanentRefusal(refused: Awaited<ReturnType<typeof refuseAdmission>>) {
    expect(refused.coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "runner_task_admission_rejected", nextAttemptAt: null,
      failureDetail: expect.objectContaining({ nextAction: expect.stringContaining("Automatic retries are stopped") }) });
    expect(refused.coordinator.failureDetail).not.toHaveProperty("successorRunId");
    expect(refused.retries).toHaveLength(0);
    expect(refused.issue).toMatchObject({ status: "blocked" });
    expect(refused.holds).toEqual([expect.objectContaining({ cause: "runner_task_admission_rejected", ownerType: "board" })]);
  }

  const reasons: Reason[] = ["account_binding_mismatch", "session_state_unavailable"];

  it.each(reasons)("continues a resumed session refused with %s once in a fresh session", async reason => {
    const refused = await refuseAdmission({ reason, resumedFrom: "prior-task" });
    const [retry] = refused.retries;
    expect(refused.retries).toHaveLength(1);
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE,
      scheduledRetryAttempt: 1, errorCode: NATIVE_RESUME_REFUSED_CONTINUATION_CODE, error: nativeResumeRefusedMessage(reason),
      contextSnapshot: { issueId: refused.issueId, forceFreshSession: true, retryOfRunId: refused.runId,
        livenessContinuationSourceRunId: refused.runId, livenessContinuationReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE,
        livenessContinuationInstruction: nativeResumeRefusedHint(reason) } });
    expect(retry!.contextSnapshot).not.toHaveProperty("wakeCommentId");
    expect(retry!.scheduledRetryAt!.getTime() - Date.now()).toBeLessThanOrEqual(NATIVE_RESUME_REFUSED_CONTINUATION_DELAY_MS);
    expect(refused.coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "runner_task_admission_rejected",
      failureDetail: expect.objectContaining({ successorRunId: retry!.id, nextAction: nativeResumeRefusedMessage(reason) }) });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, refused.runId));
    expect(run).toMatchObject({ status: "failed", errorCode: "runner_task_admission_rejected" });
    expect(refused.holds).toHaveLength(0);
    expect(refused.issue).toMatchObject({ status: "in_progress", assigneeAgentId: agentId, executionRunId: null });
    await expect(taskInterruptionPresentation(db, refused.issue)).resolves.toMatchObject({ state: "retry_scheduled", canRetry: false });
    const scheduler = heartbeatService(db, { runtimeEnv: {} });
    expect(await scheduler.promoteDueScheduledRetries(retry!.scheduledRetryAt!)).toMatchObject({ promoted: 1, runIds: [retry!.id] });
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, retry!.id));
  }, 120_000);

  const savedIdentityRefusal = { sidecarRejection: { command: "session.open", code: "ACPX_ADMISSION_IDENTITY",
    message: "ACPX recovery identity does not match the persisted runtime record" } };

  it.each([savedIdentityRefusal, { classification: "provider_state_incompatible" }])(
    "continues an incompatible provider attachment once without a plugin admission rejection", async attachFailure => {
      const refused = await refuseAdmission({ reason: "session_state_incompatible", resumedFrom: null, attachFailure });
      expect(refused.retries).toHaveLength(1);
      const [retry] = refused.retries;
      expect(retry).toMatchObject({ retryOfRunId: refused.runId, scheduledRetryAttempt: 1,
        status: "scheduled_retry", contextSnapshot: { forceFreshSession: true, issueId: refused.issueId } });
      expect(refused.coordinator.failureDetail).toMatchObject({ successorRunId: retry!.id,
        nextAction: nativeResumeRefusedMessage("session_state_incompatible") });
      expect(refused.issue.status).toBe("in_progress");
      expect(refused.holds).toHaveLength(0);
      expect(await heartbeatService(db, { runtimeEnv: {} }).promoteDueScheduledRetries(retry!.scheduledRetryAt!))
        .toMatchObject({ promoted: 1, runIds: [retry!.id] });
      const prepared = await prepareNativeHeartbeatRun({ db, run: retry!, issue: refused.issue, environmentLeaseId: randomUUID() });
      expect(prepared.normalizedSessionId).not.toBe(refused.normalizedSessionId);
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, retry!.id));
    }, 120_000);

  it.each([
    { attachFailure: savedIdentityRefusal, priorTurn: true },
    { attachFailure: { ...savedIdentityRefusal, classification: "provider_side_effect_pending" } },
    { attachFailure: { classification: "provider_attach_refused" } },
    { attachFailure: savedIdentityRefusal, scheduledRetryReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE, scheduledRetryAttempt: 1 },
  ])("keeps a provider refusal terminal when work, settlement or the retry budget prohibits continuation", async options => {
    const refused = await refuseAdmission({ reason: "session_state_incompatible", resumedFrom: null, ...options });
    expect(refused.retries).toHaveLength(0);
    expect(refused.coordinator.failureDetail).not.toHaveProperty("successorRunId");
  }, 120_000);

  it("ends a refused interrupted start at once and continues in exactly one new run", async () => {
    const refused = await refuseAdmission({ reason: "session_state_unavailable", resumedFrom: null,
      interruptedStart: { reusableLeaseConfigured: false } });
    expect(refused.coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "runner_harness_state_mismatch",
      leaseOwner: null, nextAttemptAt: null });
    expect(await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(eq(heartbeatRuns.id, refused.runId)))
      .toEqual([{ status: "failed", errorCode: "runner_harness_state_mismatch" }]);
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    for (let pass = 0; pass < 3; pass += 1) {
      await settleUnrecoverableExecutions(db);
      await deliverReconciledExecutions(db, heartbeat.wakeup);
    }
    await heartbeat.drainActiveRunExecutions();
    const successors = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, refused.runId)));
    expect(successors).toEqual([{ context: expect.objectContaining({ issueId: refused.issueId, previousRunId: refused.runId,
      forceFreshSession: true }) }]);
  }, 120_000);

  it.each([["absent", "unavailable"], ["started", "not_suspended"]] as const)(
    "continues in a new run when the sandbox check itself refuses the interrupted start (Runner: %s)", async (sandboxRunner, reason) => {
      const refused = await refuseAdmission({ reason: "session_state_unavailable", resumedFrom: null,
        interruptedStart: { reusableLeaseConfigured: false }, sandboxRunner });
      expect(refused.checked).toEqual([`runner_harness_state_mismatch: resumed_${reason}`]);
      expect(refused.coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "runner_harness_state_mismatch", nextAttemptAt: null });
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      await settleUnrecoverableExecutions(db);
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      await heartbeat.drainActiveRunExecutions();
      expect(await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, refused.runId)))
        .toEqual([{ context: expect.objectContaining({ issueId: refused.issueId, forceFreshSession: true }) }]);
    }, 120_000);

  it("keeps the same-run retry when the environment reuses its sandbox", async () => {
    const refused = await refuseAdmission({ reason: "session_state_unavailable", resumedFrom: null,
      interruptedStart: { reusableLeaseConfigured: true } });
    expect(refused.coordinator).toMatchObject({ phase: "retryable_failure", nextAttemptAt: expect.any(Date) });
  }, 120_000);

  it("names why the saved session could not be resumed", () => {
    expect(nativeResumeRefusedHint("account_binding_mismatch")).toContain("account binding changed");
    expect(nativeResumeRefusedHint("session_state_unavailable")).toContain("could not find the saved session state");
  });

  it.each(reasons)("stops when a fresh session is refused with %s", async reason => {
    expectPermanentRefusal(await refuseAdmission({ reason, resumedFrom: null }));
  }, 120_000);

  it.each(reasons)("stops when the fresh continuation itself is refused with %s", async reason => {
    expectPermanentRefusal(await refuseAdmission({ reason, resumedFrom: "prior-task",
      scheduledRetryReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE, scheduledRetryAttempt: 1 }));
  }, 120_000);

  it.each(reasons)("does not reopen the spent fresh-session allowance after a workspace wait (%s)", async reason => {
    const spent = { scheduledRetryReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE, scheduledRetryAttempt: 1 };
    const ledger = accountingForScheduledRetry(spent, "workspace_busy", 1);
    expectPermanentRefusal(await refuseAdmission({ reason, resumedFrom: "prior-task",
      scheduledRetryReason: "workspace_busy", scheduledRetryAttempt: 1,
      contextSnapshot: { executionRetryAccounting: ledger } }));
  }, 120_000);

  it("does not continue a run a person stopped", async () => {
    const refused = await refuseAdmission({ reason: "account_binding_mismatch", resumedFrom: "prior-task",
      resultJson: { cancelledByActorType: "user" } });
    expect(refused.retries).toHaveLength(0);
    expect(refused.coordinator.failureDetail).not.toHaveProperty("successorRunId");
  }, 120_000);

  it("continues a resumed session refused through executeEnvironmentTask even after runnerTaskResumeFrom is cleared", async () => {
    const issueId = randomUUID(), runId = randomUUID(), priorRunId = randomUUID();
    const environmentId = randomUUID(), pluginId = randomUUID(), priorLeaseId = randomUUID(), leaseId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Resume via executeEnvironmentTask", status: "in_progress",
      workMode: "standard", assigneeAgentId: agentId, createdByUserId: "board-user", responsibleUserId: "board-user" });
    await db.insert(environments).values({ id: environmentId, name: `Env ${environmentId}`, driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: `fixture-${pluginId}`, version: "1.0.0",
      status: "ready", manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }] } as never });
    await db.insert(heartbeatRuns).values([
      { id: priorRunId, companyId, agentId, status: "succeeded", runtimeMode: "native", nativeIssueId: issueId,
        responsibleUserId: "board-user", invocationSource: "automation", triggerDetail: "system" },
      { id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId,
        responsibleUserId: "board-user", invocationSource: "automation", triggerDetail: "system",
        contextSnapshot: { issueId, wakeCommentId: "original-message" } },
    ]);
    const pin = { driver: "plugin", pluginId, driverKey: "tasks", environmentId, runnerTaskLease: true,
      runnerTaskProjectAuthValidation: { configurationId: "fixture", provider: "openai", projectIds: [] } };
    const priorRunner = { runnerId: "runner", leaseId: priorLeaseId, runId: priorRunId, sessionId: "session", turnId: "turn-1", itemId: "item-1", harness: "codex" as const, protocolMin: 1, protocolMax: 1 };
    const priorLease = { id: priorLeaseId, companyId, issueId, environmentId, heartbeatRunId: priorRunId, provider: "plugin:fixture:tasks", providerLeaseId: "prior-task" };
    await db.insert(environmentLeases).values([
      { ...priorLease, status: "released", cleanupStatus: "success", releasedAt: new Date(), metadata: {
        ...pin, runnerTaskDispatched: true, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: priorRunner,
        remoteExecutionTermination: remoteTerminationReceipt(priorLease, { providerLeaseId: "prior-task", state: "stopped" }),
      } },
      { id: leaseId, companyId, issueId, environmentId, heartbeatRunId: runId, provider: priorLease.provider,
        providerLeaseId: "attempt-task", status: "active", metadata: pin },
    ]);
    const workers = {
      getWorker: () => ({ supportedMethods: ["environmentTask"] }),
      call: vi.fn(async () => ({ kind: "admission_rejected", taskId: "attempt-task", reason: "session_state_unavailable" })),
    } as unknown as PluginWorkerManager;

    const result = await executeEnvironmentTask(db, workers, {
      companyId,
      leaseId,
      operation: {
        kind: "submit",
        preparedLaunchId: "fixture",
        projectIds: [],
        bootstrapTicket: "fixture",
        runner: { ...priorRunner, runId },
        resumeFrom: "prior-task",
      },
    });
    expect(result).toMatchObject({ kind: "admission_rejected", reason: "session_state_unavailable" });

    const [leaseAfter] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    expect(leaseAfter?.metadata?.runnerTaskResumeFrom).toBeUndefined();
    expect(leaseAfter?.metadata?.runnerTaskAdmissionRejection).toEqual({
      taskId: "attempt-task",
      reason: "session_state_unavailable",
      resumeFrom: "prior-task",
    });

    const continuation = await db.transaction(tx =>
      materializeNativeResumeRefusedContinuation({ tx: tx as unknown as typeof db, companyId, issueId, runId, agentId }),
    );
    expect(continuation).toMatchObject({ reason: "session_state_unavailable" });
    expect(continuation?.retryId).toBeTruthy();
  }, 120_000);
});
