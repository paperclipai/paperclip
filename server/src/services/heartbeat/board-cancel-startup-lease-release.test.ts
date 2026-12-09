import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companies,
  environmentLeases,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { environmentService } from "../environments.js";
import { getConversationOwnershipBlocker } from "../conversation-continuation.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { createHeartbeatRecovery, type HeartbeatRecoveryDependencies } from "./recovery.js";
import { callbacks, runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";
import { heartbeatService } from "../heartbeat.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../local-service-supervisor.js")>()),
  terminateLocalService: vi.fn(async () => undefined),
}));

describe.skipIf(!runControlPostgresSupport.supported)(
  "board cancel during run startup releases environment leases (issue #24194)",
  () => {
    let db!: Db;
    setupRunControlDatabase("board-cancel-startup-lease-release", (ready) => {
      db = ready;
    });

    async function createChatStartupRun(overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
      const [company] = await db
        .insert(companies)
        .values({ name: "Startup cancel co", issuePrefix: "SC" })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({ companyId: company.id, name: "Chat agent", adapterType: "claude_local" })
        .returning();
      const [issue] = await db
        .insert(issues)
        .values({
          companyId: company.id,
          title: "Agent chat",
          status: "in_progress",
          assigneeAgentId: agent.id,
        })
        .returning();
      const env = await environmentService(db).ensureLocalEnvironment();
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: agent.id,
          issueId: issue.id,
          status: "running",
          runtimeMode: "legacy",
          executionStage: "preparing",
          startedAt: new Date(),
          processPid: null,
          processGroupId: null,
          controllerBootId: legacyControllerBootId,
          contextSnapshot: { issueId: issue.id },
          runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
          ...overrides,
        })
        .returning();
      const lease = await environmentService(db).acquireLease({
        companyId: company.id,
        environmentId: env.id,
        issueId: issue.id,
        heartbeatRunId: run.id,
        leasePolicy: "ephemeral",
        provider: "local",
        metadata: { agentId: agent.id, driver: "local" },
      });
      return { company, agent, issue, env, run, lease };
    }

    it("releases the active local environment lease and clears execution_owner_active on board cancel during startup", async () => {
      const { company, issue, run, lease } = await createChatStartupRun();
      const deps = callbacks(db);
      deps.envOrchestrator = environmentRunOrchestrator(db);

      const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(
        run.id,
        "Cancelled by a board operator",
        { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator-1" } },
      );

      expect(cancelled).toMatchObject({
        id: run.id,
        status: "cancelled",
        errorCode: "cancelled",
        processPid: null,
      });

      const [persistedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, lease.id));
      expect(persistedLease?.releasedAt).not.toBeNull();
      expect(persistedLease?.status).not.toBe("active");

      const blocker = await getConversationOwnershipBlocker(db, company.id, issue.id);
      expect(blocker).toBeNull();
    });

    it("does not release the environment lease from cancelRun while a live local executor owns cleanup", async () => {
      const { run, lease } = await createChatStartupRun();
      const deps = callbacks(db);
      deps.envOrchestrator = environmentRunOrchestrator(db);
      deps.activeRunExecutions.add(run.id);

      const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(
        run.id,
        "Cancelled by a board operator",
        { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator-1" } },
      );

      expect(cancelled?.status).toBe("cancelled");
      const [persistedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, lease.id));
      expect(persistedLease?.status).toBe("active");
      expect(persistedLease?.releasedAt).toBeNull();
    });

    it("does not release the environment lease from cancelRun when owned by a foreign controller boot even after lease expiry", async () => {
      const { run, lease } = await createChatStartupRun({
        controllerBootId: randomUUID(),
        controllerLeaseExpiresAt: new Date(Date.now() - 60_000),
      });
      const deps = callbacks(db);
      deps.envOrchestrator = environmentRunOrchestrator(db);

      const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(
        run.id,
        "Cancelled by a board operator",
        { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator-1" } },
      );

      expect(cancelled?.status).toBe("cancelled");
      const [persistedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, lease.id));
      expect(persistedLease?.status).toBe("active");
      expect(persistedLease?.releasedAt).toBeNull();
    });

    it("does not release the environment lease from cancelRun when a persisted OS process PID is still recorded", async () => {
      const { run, lease } = await createChatStartupRun({
        processPid: 999999,
      });
      const deps = callbacks(db);
      deps.envOrchestrator = environmentRunOrchestrator(db);

      const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(
        run.id,
        "Cancelled by a board operator",
        { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator-1" } },
      );

      expect(cancelled?.status).toBe("cancelled");
      const [persistedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, lease.id));
      expect(persistedLease?.status).toBe("active");
      expect(persistedLease?.releasedAt).toBeNull();
    });

    it("schedules a deferred re-check when sweepOrphanedActiveLeases skips a terminal run lease still in localRuns, then settles once idle", async () => {
      const { company, issue, run, lease } = await createChatStartupRun({
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled by a board operator",
        finishedAt: new Date(),
      });

      const activeRunExecutions = new Set<string>([run.id]);
      const baseDeps = callbacks(db);
      const recovery = createHeartbeatRecovery(db, {
        ...baseDeps,
        activeRunExecutions,
        activeRunExecutionPromises: new Set(),
        environmentRuntime: {} as HeartbeatRecoveryDependencies["environmentRuntime"],
        releaseEnvironmentLeasesForRun: vi.fn(async () => undefined),
        releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
        scheduleBoundedRetryForRun: vi.fn(async () => null),
        scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn(async () => null),
        enqueueProcessLossRetry: vi.fn(async () => null),
        classifyAndPersistRunLiveness: vi.fn(async () => null),
        releaseRuntimeServicesForRun: vi.fn(async () => undefined),
        cancelRunInternal: vi.fn(async () => null),
        resolveSchedulingSuppression: vi.fn(async () => ({ suppressed: false })),
      } as unknown as HeartbeatRecoveryDependencies);

      const deferredDeadlines: number[] = [];
      const firstSweep = await recovery.sweepOrphanedActiveLeases({
        backoffMs: 0,
        companyId: company.id,
        onDeferredDeadline: (at) => deferredDeadlines.push(at),
      });
      expect(firstSweep.recovered).toBe(0);
      expect(deferredDeadlines.length).toBeGreaterThan(0);

      // Once the local executor exits, the sweep settles the orphaned active lease
      // and pending_cleanup sweep releases it so execution_owner_active clears.
      activeRunExecutions.delete(run.id);
      const heartbeat = heartbeatService(db);
      const secondSweep = await heartbeat.sweepOrphanedActiveLeases({
        backoffMs: 0,
        companyId: company.id,
      });
      expect(secondSweep.recovered).toBe(1);
      await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });

      const [persistedLease] = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.id, lease.id));
      expect(persistedLease?.status).toBe("expired");
      expect(persistedLease?.releasedAt).not.toBeNull();

      const blocker = await getConversationOwnershipBlocker(db, company.id, issue.id);
      expect(blocker).toBeNull();
    });
  },
);
