import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  agents,
  authUsers,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { closeIdleWarmNativeSessionsForRestart } from "../services/native-runtime/native-session-executor.js";
import { nativeRestartFixture, waitForCondition } from "./helpers/native-restart-fixture.js";
import { getRecoveryPostgresSupport } from "./helpers/recovery-postgres-fixture.js";

const preparationGate = vi.hoisted(() => ({
  onRealizeForRun: undefined as
    | ((input: { runId: string; leaseId: string; signal?: AbortSignal }) => Promise<void>)
    | undefined,
  failInstructionCleanup: false,
  instructionCleanupFailures: 0,
}));

vi.mock("../services/agent-instruction-working-copies.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-instruction-working-copies.js")>();
  return {
    ...actual,
    agentInstructionWorkingCopyService: (...args: Parameters<typeof actual.agentInstructionWorkingCopyService>) => {
      const inner = actual.agentInstructionWorkingCopyService(...args);
      return {
        ...inner,
        reportUnavailable: async (...callArgs: Parameters<typeof inner.reportUnavailable>) => {
          if (preparationGate.failInstructionCleanup) {
            preparationGate.instructionCleanupFailures += 1;
            throw new Error("Simulated instruction reportUnavailable failure during teardown");
          }
          return inner.reportUnavailable(...callArgs);
        },
        release: async (...callArgs: Parameters<typeof inner.release>) => {
          if (preparationGate.failInstructionCleanup) {
            preparationGate.instructionCleanupFailures += 1;
            throw new Error("Simulated instruction release failure during teardown");
          }
          return inner.release(...callArgs);
        },
      };
    },
  };
});

vi.mock("../services/environment-run-orchestrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/environment-run-orchestrator.js")>();
  return {
    ...actual,
    environmentRunOrchestrator: (...args: Parameters<typeof actual.environmentRunOrchestrator>) => {
      const inner = actual.environmentRunOrchestrator(...args);
      return {
        ...inner,
        realizeForRun: async (input: Parameters<typeof inner.realizeForRun>[0]) => {
          if (preparationGate.onRealizeForRun) {
            await preparationGate.onRealizeForRun({
              runId: input.heartbeatRunId,
              leaseId: input.lease.id,
              signal: input.signal,
            });
          }
          return inner.realizeForRun(input);
        },
      };
    },
  };
});

const support = await getRecoveryPostgresSupport({});

function nativeBackend(opened: string[]): NonNullable<HeartbeatServiceOptions["nativeSessionBackendFactory"]> {
  const capabilities = {
    resume: true,
    typedEvents: true,
    steering: false,
    interruption: true,
    structuredResult: true,
  };
  return (execution) => ({
    descriptor: async () => ({
      kind: "mock",
      name: "preparation-stop-test",
      version: "1",
      capabilities,
      runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" },
    }),
    openSession: async () => {
      opened.push(execution.binding.runId);
      throw new Error("A run stopped during workspace preparation must never open a provider session");
    },
    recoverSession: async () => {
      opened.push(execution.binding.runId);
      throw new Error("A run stopped during workspace preparation must never recover a provider session");
    },
  });
}

describe.skipIf(!support.supported)("heartbeat Stop during active workspace preparation", () => {
  const fixture = nativeRestartFixture({});

  it("aborts in-flight workspace realization immediately, skips worker dispatch, keeps cancellation saved, and releases the acquired lease", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const { companyId, agentId } = fixture.current;
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(opened) });

    let enteredRealize!: (payload: { runId: string; leaseId: string; signal?: AbortSignal }) => void;
    const realizeEntered = new Promise<{ runId: string; leaseId: string; signal?: AbortSignal }>((resolve) => {
      enteredRealize = resolve;
    });
    let abortObserved = false;
    let observedLeaseId: string | null = null;
    let releaseRealizeGate: (() => void) | undefined;

    try {
      const userId = randomUUID();
      await db.insert(authUsers).values({
        id: userId,
        name: "Task owner",
        email: `${userId}@example.invalid`,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        membershipRole: "owner",
      });
      await db
        .update(agents)
        .set({ status: "idle", adapterConfig: { provider: "codex" } })
        .where(eq(agents.id, agentId));
      await instanceSettingsService(db).updateExperimental({
        enableAgentChat: true,
        enableNativeRunner: true,
      });

      const [issue] = await db
        .insert(issues)
        .values({
          companyId,
          title: "Stop during workspace boot",
          status: "in_progress",
          assigneeAgentId: agentId,
          responsibleUserId: userId,
          conversationAgentId: agentId,
          conversationUserId: userId,
          conversationState: "active",
        })
        .returning();
      const [message] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId: issue!.id,
          authorType: "user",
          authorUserId: userId,
          body: "Half-finished message before stop.",
        })
        .returning();

      preparationGate.onRealizeForRun = ({ runId, leaseId, signal }) =>
        new Promise<void>((_resolve, reject) => {
          observedLeaseId = leaseId;
          releaseRealizeGate = () => reject(new Error("Test teardown released realization gate"));
          enteredRealize({ runId, leaseId, signal });
          if (!signal) {
            reject(new Error("Expected AbortSignal during workspace realization"));
            return;
          }
          const onAbort = () => {
            abortObserved = true;
            reject(signal.reason instanceof Error ? signal.reason : new Error("Preparation aborted"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });

      const run = await heartbeat.wakeup(agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        requestedByActorType: "user",
        requestedByActorId: userId,
        manualUserWake: true,
        payload: { issueId: issue!.id, commentId: message!.id },
        contextSnapshot: { issueId: issue!.id, taskKey: issue!.id, wakeCommentId: message!.id },
      });
      expect(run).not.toBeNull();

      const entered = await realizeEntered;
      expect(entered.runId).toBe(run!.id);
      expect(entered.signal).toBeDefined();
      expect(entered.signal?.aborted).toBe(false);

      // Confirm an active environment lease exists in Postgres before Stop.
      const [activeLease] = await db
        .select()
        .from(environmentLeases)
        .where(and(eq(environmentLeases.id, entered.leaseId), eq(environmentLeases.heartbeatRunId, run!.id)));
      expect(activeLease?.status).toBe("active");

      const stopStartedAt = Date.now();
      const cancelled = await heartbeat.cancelRun(run!.id, "Cancelled during workspace boot", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: userId },
      });
      expect(cancelled).toMatchObject({ id: run!.id, status: "cancelled" });

      // Preparation must receive the abort signal immediately without waiting for the 10s lease poll.
      await waitForCondition("preparation signal to abort", () => abortObserved);
      expect(entered.signal?.aborted).toBe(true);
      expect(Date.now() - stopStartedAt).toBeLessThan(5_000);

      await waitForCondition("heartbeat executor to settle", () => heartbeat.getTaskDrainStatus().quiescent);

      // Persisted run stays cancelled (not overwritten by setup failure) and no worker ever started.
      const [finalRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(finalRun).toMatchObject({
        id: run!.id,
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled during workspace boot",
      });
      expect(finalRun?.resultJson ?? {}).not.toHaveProperty("nativePreDispatchFailure");
      expect(finalRun?.resultJson?.startupPreparationSettledAt).toEqual(expect.any(String));
      expect(opened).toEqual([]);

      // Acquired environment lease must be released with cancelled ("expired") status on teardown.
      const [releasedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, observedLeaseId!));
      expect(releasedLease?.status).toBe("expired");
      expect(releasedLease?.releasedAt).not.toBeNull();
    } finally {
      preparationGate.onRealizeForRun = undefined;
      releaseRealizeGate?.();
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
    }
  }, 90_000);

  it("still releases the acquired environment lease in executeRun teardown when instruction cleanup throws", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const { companyId, agentId } = fixture.current;
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(opened) });

    let enteredRealize!: (payload: { runId: string; leaseId: string; signal?: AbortSignal }) => void;
    const realizeEntered = new Promise<{ runId: string; leaseId: string; signal?: AbortSignal }>((resolve) => {
      enteredRealize = resolve;
    });
    let observedLeaseId: string | null = null;
    let releaseRealizeGate: (() => void) | undefined;

    try {
      preparationGate.failInstructionCleanup = true;
      preparationGate.instructionCleanupFailures = 0;
      const userId = randomUUID();
      await db.insert(authUsers).values({
        id: userId,
        name: "Teardown test user",
        email: `${userId}@example.invalid`,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        membershipRole: "owner",
      });
      await db
        .update(agents)
        .set({ status: "idle", adapterConfig: { provider: "codex" } })
        .where(eq(agents.id, agentId));
      await instanceSettingsService(db).updateExperimental({
        enableAgentChat: true,
        enableNativeRunner: true,
      });

      const [issue] = await db
        .insert(issues)
        .values({
          companyId,
          title: "Stop during workspace boot with failing instruction cleanup",
          status: "in_progress",
          assigneeAgentId: agentId,
          responsibleUserId: userId,
          conversationAgentId: agentId,
          conversationUserId: userId,
          conversationState: "active",
        })
        .returning();
      const [message] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId: issue!.id,
          authorType: "user",
          authorUserId: userId,
          body: "Message cancelled while instruction cleanup fails.",
        })
        .returning();

      preparationGate.onRealizeForRun = ({ runId, leaseId, signal }) =>
        new Promise<void>((_resolve, reject) => {
          observedLeaseId = leaseId;
          releaseRealizeGate = () => reject(new Error("Test teardown released realization gate"));
          enteredRealize({ runId, leaseId, signal });
          if (!signal) {
            reject(new Error("Expected AbortSignal during workspace realization"));
            return;
          }
          const onAbort = () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error("Preparation aborted"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });

      const run = await heartbeat.wakeup(agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        requestedByActorType: "user",
        requestedByActorId: userId,
        manualUserWake: true,
        payload: { issueId: issue!.id, commentId: message!.id },
        contextSnapshot: { issueId: issue!.id, taskKey: issue!.id, wakeCommentId: message!.id },
      });
      expect(run).not.toBeNull();

      await realizeEntered;
      await heartbeat.cancelRun(run!.id, "Cancelled during workspace boot", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: userId },
      });
      await waitForCondition("heartbeat executor to settle", () => heartbeat.getTaskDrainStatus().quiescent);

      expect(preparationGate.instructionCleanupFailures).toBeGreaterThan(0);

      const [releasedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, observedLeaseId!));
      expect(releasedLease?.status).toBe("expired");
      expect(releasedLease?.releasedAt).not.toBeNull();
    } finally {
      preparationGate.failInstructionCleanup = false;
      preparationGate.onRealizeForRun = undefined;
      releaseRealizeGate?.();
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
    }
  }, 90_000);
});
