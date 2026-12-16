import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { heartbeatService } from "../heartbeat.js";
import { prepareAndSelectHeartbeatRuntime, type HeartbeatRuntimeSelectionInput } from "./runtime-selection.js";
import { dispatchWithAdmissionTiming } from "./runtime-execution.js";
import {
  drainRunPreparationPhases,
  measureRunPhase,
  withRunExecutionTiming,
} from "../execution-preparation-timing.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";

const instructionPrepareHook = vi.hoisted(() => ({
  current: null as null | ((
    actualPrepare: (input: unknown) => Promise<Record<string, unknown>>,
    input: unknown,
    attachReservation: (release: () => Promise<void>) => void,
  ) => Promise<Record<string, unknown>>),
}));

vi.mock("./instruction-working-copy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./instruction-working-copy.js")>();
  return {
    ...actual,
    createHeartbeatInstructionWorkingCopy: (
      ...args: Parameters<typeof actual.createHeartbeatInstructionWorkingCopy>
    ) => {
      const created = actual.createHeartbeatInstructionWorkingCopy(...args);
      if (!instructionPrepareHook.current) return created;
      let syntheticReservation: { release: () => Promise<void> } | null = null;
      const hook = instructionPrepareHook.current;
      return {
        ...created,
        get instructionCopy() {
          return created.instructionCopy;
        },
        get nativeInstructionReservation() {
          return created.nativeInstructionReservation ?? (syntheticReservation as typeof created.nativeInstructionReservation);
        },
        prepare: (input: Parameters<typeof created.prepare>[0]) =>
          hook(
            (nextInput) => created.prepare(nextInput as Parameters<typeof created.prepare>[0]),
            input,
            (release) => {
              syntheticReservation = { release };
            },
          ),
      };
    },
  };
});

describe("prepareAndSelectHeartbeatRuntime instruction overlap", () => {
  it("starts selectHeartbeatRuntime concurrently with prepareInstructions on native runs", async () => {
    const order: string[] = [];
    let releaseInstructions!: () => void;
    const instructionsGate = new Promise<void>((resolve) => {
      releaseInstructions = resolve;
    });

    const input = {
      run: { id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), runtimeMode: "legacy", createdAt: new Date() },
      agent: { id: randomUUID(), companyId: randomUUID(), adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } },
      nativeRuntimeResolution: { kind: "native", profile: { backend: "codex_app_server" } },
      task: {
        issueRef: null,
        issueContext: null,
        context: {},
        executionContinuation: null,
        safeWakeComments: [],
        safeWakeCommentContext: null,
        paperclipWakePayload: null,
        acceptedPlanContinuationWake: false,
      },
      session: {
        persistedNativeExecutionInput: null,
        persistedRunnerProfile: {},
        taskResumeSessionId: null,
        isFailedChatRunRetry: false,
      },
      workspace: {
        persistedExecutionWorkspace: null,
        executionWorkspace: { cwd: "/tmp/ws" },
        executionTarget: null,
        activeEnvironmentLease: null,
        isDotRun: false,
        projectRepositoryPaths: [],
      },
      config: {
        runtimeConfig: {},
        runtimeSkillEntries: [],
        runScopedMentionedSkillKeys: [],
        instructionCopy: null,
        agentIdentity: undefined,
        issueAssigneeOverrides: null,
        resolvedConfig: {},
        managedAiRuntime: undefined,
      },
      recovery: {},
      trace: { providerTraceRequested: false, providerTraceCapture: null },
      issuesSvc: { addComment: vi.fn() },
      runtimeEnv: {},
      onAdapterEvent: vi.fn(async () => {}),
      onNativeLifecycleSelected: vi.fn(),
      onProviderResourceDisposition: vi.fn(),
      onNativeOwnershipHeld: vi.fn(),
      stopControllerLease: vi.fn(),
    } as unknown as HeartbeatRuntimeSelectionInput;

    const promise = prepareAndSelectHeartbeatRuntime({} as never, input, {
      measure: async (phase, work) => {
        order.push(`start:${phase}`);
        try {
          return await work();
        } finally {
          order.push(`end:${phase}`);
        }
      },
      prepareInstructions: async () => {
        await instructionsGate;
        return { runtimeConfig: { instructionsFilePath: "/tmp/AGENTS.md" }, instructionCopy: null };
      },
    });

    await vi.waitFor(() => {
      expect(order).toEqual(["start:instructions", "start:runtime_selection", "end:runtime_selection"]);
    });
    releaseInstructions();
    await expect(promise).rejects.toThrow("native_runtime_ineligible: issue is required");
    expect(order).toEqual([
      "start:instructions",
      "start:runtime_selection",
      "end:runtime_selection",
      "end:instructions",
    ]);
  });

  it("keeps instructions serial before runtime_selection on non-native runs", async () => {
    const order: string[] = [];
    const input = {
      run: { id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), runtimeMode: "legacy", createdAt: new Date() },
      agent: { id: randomUUID(), companyId: randomUUID(), adapterType: "process", adapterConfig: {} },
      nativeRuntimeResolution: { kind: "legacy", reason: "adapter_not_native" },
      task: {
        issueRef: null,
        issueContext: null,
        context: {},
        executionContinuation: null,
        safeWakeComments: [],
        safeWakeCommentContext: null,
        paperclipWakePayload: null,
        acceptedPlanContinuationWake: false,
      },
      session: {
        persistedNativeExecutionInput: null,
        persistedRunnerProfile: {},
        taskResumeSessionId: null,
        isFailedChatRunRetry: false,
      },
      workspace: {
        persistedExecutionWorkspace: null,
        executionWorkspace: { cwd: "/tmp/ws" },
        executionTarget: null,
        activeEnvironmentLease: null,
        isDotRun: false,
        projectRepositoryPaths: [],
      },
      config: {
        runtimeConfig: {},
        runtimeSkillEntries: [],
        runScopedMentionedSkillKeys: [],
        instructionCopy: null,
        agentIdentity: undefined,
        issueAssigneeOverrides: null,
        resolvedConfig: {},
        managedAiRuntime: undefined,
      },
      recovery: {},
      trace: { providerTraceRequested: false, providerTraceCapture: null },
      issuesSvc: { addComment: vi.fn() },
      runtimeEnv: {},
      onAdapterEvent: vi.fn(async () => {}),
      onNativeLifecycleSelected: vi.fn(),
      onProviderResourceDisposition: vi.fn(),
      onNativeOwnershipHeld: vi.fn(),
      stopControllerLease: vi.fn(),
    } as unknown as HeartbeatRuntimeSelectionInput;

    const fakeDb = {
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const result = await prepareAndSelectHeartbeatRuntime(fakeDb as never, input, {
      measure: async (phase, work) => {
        order.push(`start:${phase}`);
        const value = await work();
        order.push(`end:${phase}`);
        return value;
      },
      prepareInstructions: async () => ({ runtimeConfig: {}, instructionCopy: null }),
    });

    expect(result.selected).toBe(true);
    expect(order).toEqual([
      "start:instructions",
      "end:instructions",
      "start:runtime_selection",
      "end:runtime_selection",
    ]);
  });
});

describe("execution preparation phase attribution", () => {
  it("records execution.secret_store, execution.budget_reservation, execution.dispatch_gate, and execution.dispatch_admission via dispatchWithAdmissionTiming before draining", async () => {
    vi.useFakeTimers();
    try {
      const runId = randomUUID();
      const sleep60 = () => new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      const pending = withRunExecutionTiming(runId, async () => {
        await Promise.all([
          measureRunPhase("execution.mcp_handoff", sleep60),
          measureRunPhase("execution.secret_store", sleep60),
        ]);
        let drainedInCallback: ReturnType<typeof drainRunPreparationPhases> = [];
        const guarded = await dispatchWithAdmissionTiming(
          runId,
          async (providerDispatch) => {
            await measureRunPhase("execution.budget_reservation", sleep60);
            await measureRunPhase("execution.dispatch_gate", sleep60);
            const resultPromise = providerDispatch(() => {});
            return { dispatched: true as const, resultPromise };
          },
          async () => {
            drainedInCallback = drainRunPreparationPhases(runId);
            return "dispatched";
          },
        );
        expect(guarded.dispatched).toBe(true);
        if (guarded.dispatched) await guarded.resultPromise;
        return { drainedInCallback, leftoverAfterReturn: drainRunPreparationPhases(runId) };
      });
      await vi.advanceTimersByTimeAsync(250);
      const { drainedInCallback, leftoverAfterReturn } = await pending;

      expect(drainedInCallback.map((phase) => phase.name)).toEqual(
        expect.arrayContaining([
          "execution.mcp_handoff",
          "execution.secret_store",
          "execution.budget_reservation",
          "execution.dispatch_gate",
          "execution.dispatch_admission",
        ]),
      );
      expect(leftoverAfterReturn).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("public heartbeat overlapped instruction preparation cleanup", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-prepare-after-overlap-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    instructionPrepareHook.current = null;
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
      await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (createdUserIds.length > 0 && db) {
      await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
    }
    if (cleanupDb) await cleanupDb();
  });

  async function seedNativeFixture() {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Overlap Journey User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Overlap Journey Co",
      issuePrefix: `OJC${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Overlap Native Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", lifecycleMode: "warm" },
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Overlap journey issue",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `OJC-${companyId.slice(0, 4).toUpperCase()}-1`,
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      body: "Verify overlap cleanup",
    });
    return { companyId, agentId, issueId, commentId };
  }

  it("releases warm reservation, drains preparation phases, and starts no provider work when instruction preparation fails", async () => {
    const fixture = await seedNativeFixture();
    const nativeBackendFactory = vi.fn();
    let prepareEntered!: () => void;
    const prepareEnteredPromise = new Promise<void>((resolve) => {
      prepareEntered = resolve;
    });
    let failPrepare!: (err: Error) => void;
    const prepareGate = new Promise<void>((_resolve, reject) => {
      failPrepare = reject;
    });
    let activeReservations = 0;
    let releasedCount = 0;
    const releaseReservation = vi.fn(async () => {
      activeReservations -= 1;
      releasedCount += 1;
    });

    instructionPrepareHook.current = async (_actualPrepare, _input, attachReservation) => {
      activeReservations += 1;
      attachReservation(releaseReservation);
      prepareEntered();
      await prepareGate;
      return {};
    };

    try {
      const heartbeat = heartbeatService(db, {
        nativeSessionBackendFactory: nativeBackendFactory as never,
      });
      const run = await heartbeat.wakeup(fixture.agentId, {
        source: "on_demand",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId: fixture.issueId, commentId: fixture.commentId },
        contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
      });
      expect(run).toBeTruthy();

      await prepareEnteredPromise;
      failPrepare(new Error("simulated-instruction-preparation-failure"));
      await heartbeat.drainActiveRunExecutions();

      expect(nativeBackendFactory).not.toHaveBeenCalled();
      expect(releasedCount).toBeGreaterThanOrEqual(1);
      expect(activeReservations).toBe(0);
      expect(drainRunPreparationPhases(run!.id)).toEqual([]);

      const contracts = await db
        .select({ id: completionContracts.id })
        .from(completionContracts)
        .where(eq(completionContracts.issueId, fixture.issueId));
      expect(contracts).toHaveLength(0);

      const [updatedRun] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run!.id));
      expect(updatedRun?.status).toBe("failed");
    } finally {
      instructionPrepareHook.current = null;
    }
  });

  it("releases warm reservation, drains preparation phases, and starts no provider work when cancelled while instruction preparation is open", async () => {
    const fixture = await seedNativeFixture();
    const nativeBackendFactory = vi.fn();
    let prepareEntered!: () => void;
    const prepareEnteredPromise = new Promise<void>((resolve) => {
      prepareEntered = resolve;
    });
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const releaseReservation = vi.fn(async () => {});

    instructionPrepareHook.current = async (actualPrepare, input, attachReservation) => {
      attachReservation(releaseReservation);
      prepareEntered();
      await prepareGate;
      return actualPrepare(input);
    };

    try {
      const heartbeat = heartbeatService(db, {
        nativeSessionBackendFactory: nativeBackendFactory as never,
      });
      const run = await heartbeat.wakeup(fixture.agentId, {
        source: "on_demand",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId: fixture.issueId, commentId: fixture.commentId },
        contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
      });
      expect(run).toBeTruthy();

      await prepareEnteredPromise;
      await heartbeat.cancelRun(run!.id);
      releasePrepare();
      await heartbeat.drainActiveRunExecutions();

      expect(nativeBackendFactory).not.toHaveBeenCalled();
      expect(releaseReservation).toHaveBeenCalledTimes(1);
      expect(drainRunPreparationPhases(run!.id)).toEqual([]);

      const [updatedRun] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run!.id));
      expect(updatedRun?.status).toBe("cancelled");
    } finally {
      instructionPrepareHook.current = null;
    }
  });
});
