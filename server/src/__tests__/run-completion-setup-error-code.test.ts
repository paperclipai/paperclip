import { randomUUID } from "node:crypto";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentIdentityRedactor } from "../services/agent-identity-redaction.js";
import { agentRunFailureCause } from "../services/agent-task-run-telemetry.js";
import {
  continuesAutomatically,
  continuesAutomaticallySql,
  isRestartClassFailureCode,
  isSetupFailureBeforeProviderWork,
} from "../services/continuation-cause.js";
import {
  createHeartbeatRunCompletion,
  type HeartbeatRunCompletionDependencies,
} from "../services/heartbeat/run-completion.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "../services/heartbeat/run-lifecycle.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/run-failure-report.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/run-failure-report.js")>();
  return { ...actual, reportRunFailure: vi.fn(actual.reportRunFailure) };
});

function buildDeps(db: Db): HeartbeatRunCompletionDependencies {
  const state = createHeartbeatRunState(db);
  const lifecycleDeps = {
    ...state,
    ...createHeartbeatRunPreparation(db),
    issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
    recovery: { escalateStrandedAssignedIssue: vi.fn() },
    companySkills: { completeTestRunForIssue: vi.fn() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn(),
    getCurrentUserRedactionOptions: vi.fn<HeartbeatLifecycleDependencies["getCurrentUserRedactionOptions"]>(
      async () => ({ enabled: false }),
    ),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(
      async () => ({ invokable: true }),
    ),
    emitTerminalAgentTaskRun: vi.fn(),
    budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
  const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
  return {
    ...state,
    ...lifecycle,
    setRunStatusIfRunning: vi.fn(lifecycle.setRunStatusIfRunning),
    setWakeupStatus: vi.fn(lifecycle.setWakeupStatus),
    upsertTaskSession: vi.fn(state.upsertTaskSession),
    clearTaskSessions: vi.fn(state.clearTaskSessions),
    classifyAndPersistRunLiveness: vi.fn<HeartbeatRunCompletionDependencies["classifyAndPersistRunLiveness"]>(
      async (run) => run,
    ),
    completeSkillTestRunForHeartbeatOutcome: vi.fn<
      HeartbeatRunCompletionDependencies["completeSkillTestRunForHeartbeatOutcome"]
    >(async () => null),
    refreshContinuationSummaryForRun: vi.fn<
      HeartbeatRunCompletionDependencies["refreshContinuationSummaryForRun"]
    >(async () => null),
    findRunIssueComment: vi.fn<HeartbeatRunCompletionDependencies["findRunIssueComment"]>(async () => null),
    findLatestCompletedFinalAgentMessage: vi.fn<
      HeartbeatRunCompletionDependencies["findLatestCompletedFinalAgentMessage"]
    >(async () => null),
    finalizeIssueCommentPolicy: vi.fn<HeartbeatRunCompletionDependencies["finalizeIssueCommentPolicy"]>(
      async () => ({ outcome: "not_applicable", queuedRun: null }),
    ),
    handleIssueReviewPathDisposition: vi.fn<
      HeartbeatRunCompletionDependencies["handleIssueReviewPathDisposition"]
    >(async () => undefined),
    handleRunLivenessContinuation: vi.fn<HeartbeatRunCompletionDependencies["handleRunLivenessContinuation"]>(),
    handleSuccessfulRunHandoff: vi.fn<HeartbeatRunCompletionDependencies["handleSuccessfulRunHandoff"]>(),
    updateRuntimeState: vi.fn<HeartbeatRunCompletionDependencies["updateRuntimeState"]>(),
    scheduleBoundedRetryForRun: vi.fn<HeartbeatRunCompletionDependencies["scheduleBoundedRetryForRun"]>(
      async () => ({ outcome: "not_scheduled", reason: "test" }) as never,
    ),
    scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn<
      HeartbeatRunCompletionDependencies["scheduleInteractionContinuationInfrastructureRetryIfEligible"]
    >(async () => null),
    scheduleTransientSpawnLikeFailureRetryIfEligible: vi.fn<
      HeartbeatRunCompletionDependencies["scheduleTransientSpawnLikeFailureRetryIfEligible"]
    >(async () => null),
    timerClaimWasFirstHeartbeat: vi.fn<HeartbeatRunCompletionDependencies["timerClaimWasFirstHeartbeat"]>(
      () => undefined,
    ),
    releaseIssueExecutionAndPromote: vi.fn<
      HeartbeatRunCompletionDependencies["releaseIssueExecutionAndPromote"]
    >(async () => undefined),
    finalizeAgentStatus: vi.fn<HeartbeatRunCompletionDependencies["finalizeAgentStatus"]>(async () => undefined),
    enqueueWakeup: vi.fn<HeartbeatRunCompletionDependencies["enqueueWakeup"]>(),
    issuesSvc: { addComment: vi.fn<HeartbeatRunCompletionDependencies["issuesSvc"]["addComment"]>() },
    recovery: {
      reconcileLegacyContinuation: vi.fn<
        HeartbeatRunCompletionDependencies["recovery"]["reconcileLegacyContinuation"]
      >(),
      reconcileResolvedDependencyWakeBackstop: vi.fn<
        HeartbeatRunCompletionDependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]
      >(),
    },
    getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
    budgetHooks: {},
    runLogStore: {
      finalize: vi.fn<HeartbeatRunCompletionDependencies["runLogStore"]["finalize"]>(async () => ({
        bytes: 0,
        sha256: "empty",
        compressed: false,
      })),
    },
    traceStore: { finalize: vi.fn<HeartbeatRunCompletionDependencies["traceStore"]["finalize"]>() },
    processRunCancellationSettlements: new Map(),
    failedProcessRunCancellations: new Map(),
  };
}

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)(
  "failRunSetup plugin recovery error codes",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let db: Db;

    beforeAll(async () => {
      const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
      if (external) {
        db = createDb(external);
      } else {
        database = await startEmbeddedPostgresTestDatabase("paperclip-setup-recovery-codes");
        db = createDb(database.connectionString);
      }
      await db.execute(sql`set client_min_messages = warning`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    afterAll(async () => {
      try {
        await db?.$client.end({ timeout: 1 });
      } finally {
        vi.restoreAllMocks();
        await database?.cleanup();
      }
    }, 2 * EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    beforeEach(async () => {
      await db.execute(sql`truncate table companies restart identity cascade`);
    });

    async function seedRun(runtimeMode: "native" | "legacy") {
      const [company] = await db
        .insert(companies)
        .values({ name: "Setup Recovery", issuePrefix: `SR${randomUUID().slice(0, 5).toUpperCase()}` })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({ companyId: company.id, name: "Runner Agent", adapterType: "paperclip_runner" })
        .returning();
      const [wake] = await db
        .insert(agentWakeupRequests)
        .values({ companyId: company.id, agentId: agent.id, source: "on_demand", status: "claimed" })
        .returning();
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: agent.id,
          wakeupRequestId: wake.id,
          status: "running",
          runtimeMode,
          contextSnapshot: { wakeReason: "issue_assigned" },
        })
        .returning();
      const deps = buildDeps(db);
      return { run, deps, completion: createHeartbeatRunCompletion(db, deps) };
    }

    it.each([
      {
        label: "coded native_plugin_recovery_termination_unconfirmed with uncoded cause",
        runtimeMode: "native" as const,
        expectedCode: "native_plugin_recovery_termination_unconfirmed",
        isRestartClass: false,
        buildErr: () =>
          Object.assign(
            new Error("native_plugin_recovery_termination_unconfirmed", {
              cause: new Error("Pending cleanup teardown did not return a bound termination receipt."),
            }),
            { code: "native_plugin_recovery_termination_unconfirmed", groupsUncodedCause: true },
          ),
      },
      {
        label: "coded native_plugin_recovery_termination_unconfirmed with plugin task cause",
        runtimeMode: "native" as const,
        expectedCode: "native_plugin_recovery_termination_unconfirmed",
        isRestartClass: false,
        buildErr: () =>
          Object.assign(
            new Error("native_plugin_recovery_termination_unconfirmed", {
              cause: Object.assign(
                new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "worker failed" }),
                {
                  pluginTaskError: {
                    cause: "worker_exception",
                    operation: "stop",
                    retryable: true,
                    rpcErrorCode: "worker_error",
                  },
                },
              ),
            }),
            { code: "native_plugin_recovery_termination_unconfirmed", groupsUncodedCause: true },
          ),
      },
      {
        label: "coded native_plugin_recovery_termination_unconfirmed with RPC timeout cause",
        runtimeMode: "native" as const,
        expectedCode: "native_plugin_recovery_termination_unconfirmed",
        isRestartClass: false,
        buildErr: () =>
          Object.assign(
            new Error("native_plugin_recovery_termination_unconfirmed", {
              cause: new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "RPC timed out" }),
            }),
            { code: "native_plugin_recovery_termination_unconfirmed", groupsUncodedCause: true },
          ),
      },
      {
        label: "coded native_plugin_recovery_termination_unconfirmed with HTTP 503 cause",
        runtimeMode: "native" as const,
        expectedCode: "native_plugin_recovery_termination_unconfirmed",
        isRestartClass: false,
        buildErr: () =>
          Object.assign(
            new Error("native_plugin_recovery_termination_unconfirmed", {
              cause: new JsonRpcCallError({
                code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
                message: "Request failed with status code 503",
                data: { httpStatus: 503 },
              }),
            }),
            { code: "native_plugin_recovery_termination_unconfirmed", groupsUncodedCause: true },
          ),
      },
      {
        label: "coded native_plugin_recovery_lease_mismatch",
        runtimeMode: "native" as const,
        expectedCode: "native_plugin_recovery_lease_mismatch",
        isRestartClass: true,
        buildErr: () =>
          Object.assign(new Error("native_plugin_recovery_lease_mismatch"), {
            code: "native_plugin_recovery_lease_mismatch",
          }),
      },
      {
        label: "uncoded native_plugin_recovery_lease_mismatch wrapped in cause",
        runtimeMode: "legacy" as const,
        expectedCode: "native_plugin_recovery_lease_mismatch",
        isRestartClass: true,
        buildErr: () => new Error("setup failed", { cause: new Error("native_plugin_recovery_lease_mismatch") }),
      },
    ])("preserves $label instead of flattening to setup_failed", async ({
      runtimeMode,
      expectedCode,
      isRestartClass,
      buildErr,
    }) => {
      const { run, deps, completion } = await seedRun(runtimeMode);
      const controller = new AbortController();

      await completion.failRunSetup({
        run,
        runId: run.id,
        outerErr: buildErr(),
        signal: controller.signal,
        providerDispatchStarted: false,
        nativeDispatchMayHaveStarted: false,
        identityRedactor: createAgentIdentityRedactor(),
        readFailureReportSecrets: () => [],
      });

      const [failed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: expectedCode,
      });
      expect((failed.resultJson as Record<string, unknown> | null)?.failureCause).toBeUndefined();
      expect((failed.resultJson as Record<string, unknown> | null)?.providerFailure).toBeUndefined();
      expect(deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe(
        "platform_error",
      );
      expect(isRestartClassFailureCode(failed.errorCode)).toBe(isRestartClass);
      expect(isSetupFailureBeforeProviderWork(failed)).toBe(!isRestartClass);
      expect(continuesAutomatically(failed)).toBe(true);

      const matchedSql = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.id} = ${run.id} and ${continuesAutomaticallySql("heartbeat_runs")}`);
      expect(matchedSql).toHaveLength(1);
    });
  },
);
