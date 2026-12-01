import type { Db } from "@paperclipai/db";
import { activityLog, agents, dotRunnerAssignments, externalAgentHolds, heartbeatRuns, museRunnerAssignments } from "@paperclipai/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { fenceEndedDotAssignments, withExternalAdmissionGuard } from "../../external-agents/index.js";
import { persistActivity } from "../../../services/activity-log.js";
import { notifyQueuedRunDispatch } from "../../../services/run-dispatch-notifications.js";
import { captureException } from "../../../sentry.js";
import type { QueuedRunContext, QueuedRunFactsReader, RecoveryActions } from "../application/ports.js";

export const RUN_RECOVERY_ACTOR_ID = "run-recovery";
export const QUEUED_RUN_WAIT_ACTION = "heartbeat.queued_run_wait_diagnosed";
export const QUEUED_RUN_STUCK_ACTION = "heartbeat.queued_run_stuck";

const EXTERNAL_DRIVERS = ["openai_dot_mcp", "grok_bot_mcp", "muse_external"];

/**
 * Raised to Sentry when a queued run has nothing that will wake it. One Sentry
 * issue per blocker kind, however many runs it holds up.
 */
export class StuckQueuedRunError extends Error {
  readonly sentryFingerprint: readonly string[];
  readonly sentryTags: Readonly<Record<string, string>>;
  constructor(readonly blocker: string, message: string) {
    super(`Queued run cannot start: ${message}`);
    this.name = "StuckQueuedRunError";
    this.sentryFingerprint = ["queued-run-stuck", blocker];
    this.sentryTags = { error_code: "queued_run_stuck", blocker_kind: blocker };
  }
}

export function postgresQueuedRunFactsReader(db: Db): QueuedRunFactsReader {
  return {
    async read(companyId, runId): Promise<QueuedRunContext | null> {
      const [run] = await db
        .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status, createdAt: heartbeatRuns.createdAt,
          issueId: heartbeatRuns.issueId, agentStatus: agents.status })
        .from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
      if (!run || run.status !== "queued") return null;
      const agentId = run.agentId;
      const holds = await db
        .select({ id: externalAgentHolds.id, provider: externalAgentHolds.provider, runId: externalAgentHolds.runId,
          workerUnknown: externalAgentHolds.workerUnknown, nativeEffectsUnknown: externalAgentHolds.nativeEffectsUnknown,
          createdAt: externalAgentHolds.createdAt })
        .from(externalAgentHolds)
        .where(and(eq(externalAgentHolds.companyId, companyId), eq(externalAgentHolds.agentId, agentId), isNull(externalAgentHolds.releasedAt)));
      const dot = await db
        .select({ id: dotRunnerAssignments.id, status: dotRunnerAssignments.status, runId: dotRunnerAssignments.runId,
          expiresAt: dotRunnerAssignments.expiresAt, runStatus: heartbeatRuns.status })
        .from(dotRunnerAssignments)
        .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId), eq(heartbeatRuns.companyId, dotRunnerAssignments.companyId)))
        .where(and(eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId),
          inArray(dotRunnerAssignments.status, ["offered", "accepted"])));
      const muse = await db
        .select({ id: museRunnerAssignments.id, status: museRunnerAssignments.status, runId: museRunnerAssignments.runId,
          expiresAt: museRunnerAssignments.expiresAt, runStatus: heartbeatRuns.status })
        .from(museRunnerAssignments)
        .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, museRunnerAssignments.runId), eq(heartbeatRuns.companyId, museRunnerAssignments.companyId)))
        .where(and(eq(museRunnerAssignments.companyId, companyId), eq(museRunnerAssignments.agentId, agentId),
          inArray(museRunnerAssignments.status, ["offered", "claimed", "accepted"])));
      const running = await db
        .select({ id: heartbeatRuns.id, startedAt: heartbeatRuns.startedAt, lastActivityAt: heartbeatRuns.updatedAt })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running"),
          or(inArray(heartbeatRuns.driverKind, EXTERNAL_DRIVERS),
            sql`exists (select 1 from ${agents} where ${agents.id} = ${agentId}::uuid and ${agents.adapterConfig}->>'provider' in ('openai_dot','grok_bot','muse'))`)))
        .limit(3);
      return {
        agentId,
        issueId: run.issueId ?? null,
        facts: {
          runId,
          queuedSince: run.createdAt,
          agentStatus: run.agentStatus,
          holds,
          assignments: [
            ...dot.map((a) => ({ provider: "openai_dot" as const, ...a, runStatus: a.runStatus ?? null })),
            ...muse.map((a) => ({ provider: "muse" as const, ...a, runStatus: a.runStatus ?? null })),
          ],
          runningExternalRuns: running,
        },
      };
    },
  };
}

export function postgresRecoveryActions(db: Db): RecoveryActions {
  return {
    async fenceEndedAssignments(companyId, agentId) {
      // Same lock order as admission, so a concurrent claim sees the fence or waits for it.
      return db.transaction((tx) =>
        withExternalAdmissionGuard(tx, companyId, agentId, () => fenceEndedDotAssignments(tx, companyId, agentId, "run_recovery")));
    },
    async pokeDispatch(companyId) {
      await db.transaction((tx) => notifyQueuedRunDispatch(tx, { companyId }));
    },
    async record({ run, agentId, diagnosis, step, message }) {
      const escalated = step === "escalate";
      await persistActivity(db, {
        companyId: run.companyId,
        actorType: "system",
        actorId: RUN_RECOVERY_ACTOR_ID,
        action: escalated ? QUEUED_RUN_STUCK_ACTION : QUEUED_RUN_WAIT_ACTION,
        entityType: "heartbeat_run",
        entityId: run.runId,
        agentId,
        details: {
          runId: run.runId,
          issueId: run.issueId,
          step,
          blocker: diagnosis.blocker,
          wakeCondition: diagnosis.wakeCondition,
          message,
        },
      });
      if (escalated) {
        captureException(new StuckQueuedRunError(diagnosis.blocker.kind, message), { runId: run.runId, companyId: run.companyId, agentId });
      }
    },
    async wasEscalated(companyId, runId) {
      const [row] = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, QUEUED_RUN_STUCK_ACTION),
          eq(activityLog.entityType, "heartbeat_run"), eq(activityLog.entityId, runId)))
        .limit(1);
      return Boolean(row);
    },
  };
}
