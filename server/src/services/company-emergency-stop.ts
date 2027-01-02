import { and, count, desc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  browserUseRuns,
  browserUseSessions,
  companies,
  environmentLeases,
  heartbeatRuns,
  nativeRunFinalizations,
} from "@paperclipai/db";
import type { CompanyStatus, CompanyStopStatus, PauseReason } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { inUuidArray } from "../database-id-filter.js";
import { finishRunTrace } from "../task-run-trace.js";
import { logger } from "../middleware/logger.js";
import { fenceActiveCompanyAgentStopsInTransaction } from "./agent-lifecycle.js";
import { logActivity } from "./activity-log.js";
import type { CompanyActivityActor } from "./companies.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { environmentService } from "./environments.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyGitHubCompanyChange } from "./github-connection-notifications.js";
import { notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";

const TERMINAL_BROWSER_SESSION_STATUSES = ["stopped", "closed", "failed", "cancelled", "expired"] as const;
const TERMINAL_BROWSER_RUN_STATUSES = ["completed", "succeeded", "stopped", "failed", "cancelled"] as const;
const TERMINAL_FINALIZATION_PHASES = ["done", "completed", "failed", "cancelled", "terminal"] as const;
const UNCONFIRMED_LEASES_LIMIT = 25;

export interface EmergencyStopDependencies {
  cancelRun?: (runId: string, reason?: string, options?: { errorCode?: string }) => Promise<unknown>;
  releaseLease?: (
    leaseId: string,
    status: "released" | "pending_cleanup",
    options?: {
      expectedStatuses?: readonly ("active" | "retained")[];
      failureReason?: string;
      cleanupStatus?: "success" | "failed" | "pending" | "not_needed";
    },
  ) => Promise<unknown>;
}

function releasableEmergencyStopLeaseWhere(companyId: string) {
  return and(
    eq(environmentLeases.companyId, companyId),
    or(
      eq(environmentLeases.status, "active"),
      and(
        eq(environmentLeases.status, "retained"),
        or(isNotNull(environmentLeases.providerLeaseId), sql`coalesce(${environmentLeases.cleanupStatus}, '') <> 'success'`),
      ),
    ),
  );
}

export async function getCompanyStopStatus(db: Db, companyId: string): Promise<CompanyStopStatus> {
  const checkedAt = new Date();
  const unconfirmedLeaseWhere = and(
    eq(environmentLeases.companyId, companyId),
    or(
      inArray(environmentLeases.status, ["active", "pending_cleanup"]),
      and(
        eq(environmentLeases.status, "retained"),
        or(isNotNull(environmentLeases.providerLeaseId), sql`coalesce(${environmentLeases.cleanupStatus}, '') <> 'success'`),
      ),
      eq(environmentLeases.cleanupStatus, "failed"),
    ),
  );

  const [company, runCounts, browserSessionRow, controllerLeaseRow, activeLeaseRows, receiptRow] = await Promise.all([
    db
      .select({
        id: companies.id,
        status: companies.status,
        pauseReason: companies.pauseReason,
        stopReason: companies.stopReason,
        stoppedAt: companies.stoppedAt,
      })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1)
      .then((rows) => rows[0]),
    db
      .select({
        queued: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'queued')::int`,
        scheduledRetry: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'scheduled_retry')::int`,
        running: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'running')::int`,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
        ),
      )
      .then((rows) => rows[0] ?? { queued: 0, scheduledRetry: 0, running: 0 }),
    db
      .select({ value: count() })
      .from(browserUseSessions)
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
    db
      .select({ value: count() })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.companyId, companyId),
          isNotNull(nativeRunFinalizations.leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, checkedAt),
          notInArray(nativeRunFinalizations.phase, [...TERMINAL_FINALIZATION_PHASES]),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
    db
      .select({
        id: environmentLeases.id,
        provider: environmentLeases.provider,
        providerLeaseId: environmentLeases.providerLeaseId,
        status: environmentLeases.status,
        cleanupStatus: environmentLeases.cleanupStatus,
        failureReason: environmentLeases.failureReason,
        total: sql<number>`count(*) over ()::int`,
        liveProviderSandboxes: sql<number>`count(*) filter (where ${environmentLeases.status} in ('active', 'pending_cleanup', 'retained') or ${environmentLeases.cleanupStatus} = 'failed') over ()::int`,
      })
      .from(environmentLeases)
      .where(unconfirmedLeaseWhere)
      .orderBy(desc(environmentLeases.updatedAt), desc(environmentLeases.id))
      .limit(UNCONFIRMED_LEASES_LIMIT),
    db
      .select({ value: count() })
      .from(environmentLeases)
      .innerJoin(companies, eq(companies.id, environmentLeases.companyId))
      .where(
        and(
          eq(environmentLeases.companyId, companyId),
          inArray(environmentLeases.status, ["released", "expired", "failed"]),
          or(
            eq(environmentLeases.cleanupStatus, "success"),
            sql`${environmentLeases.metadata}->'remoteExecutionTermination'->>'state' = 'destroyed'`,
            and(isNotNull(companies.stoppedAt), gt(environmentLeases.releasedAt, companies.stoppedAt)),
          ),
        ),
      )
      .then((rows) => rows[0] ?? { value: 0 }),
  ]);

  if (!company) {
    throw notFound("Company not found");
  }

  const queuedRuns = Number(runCounts.queued ?? 0);
  const scheduledRetryRuns = Number(runCounts.scheduledRetry ?? 0);
  const activeRuns = Number(runCounts.running ?? 0);
  const activeBrowserSessions = Number(browserSessionRow.value ?? 0);
  const activeControllerLeases = Number(controllerLeaseRow.value ?? 0);
  const unconfirmedLeaseCount = Number(activeLeaseRows[0]?.total ?? 0);
  const liveProviderSandboxes = Number(activeLeaseRows[0]?.liveProviderSandboxes ?? 0);
  const terminationReceipts = Number(receiptRow.value ?? 0);
  const admissionBlocked = company.status !== "active";
  const emergencyStopped = company.status === "paused" && company.pauseReason === "emergency_stop";
  const verifiedStopped =
    admissionBlocked &&
    queuedRuns === 0 &&
    scheduledRetryRuns === 0 &&
    activeRuns === 0 &&
    activeBrowserSessions === 0 &&
    activeControllerLeases === 0 &&
    liveProviderSandboxes === 0 &&
    unconfirmedLeaseCount === 0;

  return {
    companyId,
    companyStatus: company.status as CompanyStatus,
    emergencyStopped,
    pauseReason: (company.pauseReason as PauseReason | null) ?? null,
    stopReason: company.stopReason ?? null,
    stoppedAt: company.stoppedAt ?? null,
    admissionBlocked,
    queuedRuns,
    scheduledRetryRuns,
    activeRuns,
    activeBrowserSessions,
    activeControllerLeases,
    liveProviderSandboxes,
    terminationReceipts,
    unconfirmedLeaseCount,
    unconfirmedLeases: activeLeaseRows.map((lease) => ({
      leaseId: lease.id,
      provider: lease.provider ?? null,
      providerLeaseId: lease.providerLeaseId ?? null,
      status: lease.status,
      cleanupStatus: lease.cleanupStatus ?? null,
      failureReason: lease.failureReason ?? null,
    })),
    verifiedStopped,
    checkedAt,
  };
}

const cancelledRunFields = {
  id: heartbeatRuns.id,
  status: heartbeatRuns.status,
  createdAt: heartbeatRuns.createdAt,
  finishedAt: heartbeatRuns.finishedAt,
};

export async function emergencyStopCompany(
  db: Db,
  companyId: string,
  input: {
    reason?: string | null;
    actor: CompanyActivityActor;
    /** Set when the caller was not checked for the archive role. Stopping an archived company restores it. */
    refuseIfArchived?: boolean;
  },
  deps: EmergencyStopDependencies = {},
): Promise<CompanyStopStatus> {
  const now = new Date();
  const normalizedReason = input.reason?.trim() || null;
  const stopMessage = normalizedReason
    ? `Cancelled by company Emergency STOP: ${normalizedReason}`
    : "Cancelled by company Emergency STOP";

  const captured = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: companies.id, status: companies.status })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    if (!existing) throw notFound("Company not found");
    if (input.refuseIfArchived && existing.status === "archived") {
      throw conflict("This organization was archived. Reload and try again.", { code: "company_archived" });
    }

    await notifyRunDispatch(tx, { companyId });
    await notifyGitHubCompanyChange(tx, companyId);
    await notifyDeferredExecutionEligibility(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
    await notifyExternalObjectRefresh(tx, companyId);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    await notifyCompanyRetentionWork(tx, companyId);
    await notifyChatInboundWakeNotices(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);

    await tx
      .update(companies)
      .set({
        status: "paused",
        pauseReason: "emergency_stop",
        pausedAt: now,
        stopReason: normalizedReason,
        stoppedAt: now,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));

    await fenceActiveCompanyAgentStopsInTransaction(tx as unknown as Db, companyId, "paused");

    // Cancel pending unstarted wakeup requests so nothing promotes after commit.
    await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        error: stopMessage,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"]),
          isNull(agentWakeupRequests.runId),
        ),
      );

    // Collect runs to cancel via heartbeat control post-commit (and immediately cancel queued/scheduled_retry if no hook).
    const runsToCancel = await tx
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
        ),
      );

    const cancelled = !deps.cancelRun && runsToCancel.length > 0
      ? await tx
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          error: stopMessage,
          errorCode: "company_emergency_stop",
          finishedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.id, runsToCancel.map((row) => row.id)),
            inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
          ),
        )
        .returning(cancelledRunFields)
      : [];

    // Request provider shutdown for active browser_use_sessions via the browser
    // worker (never overwrite provider-backed sessions to terminal without
    // provider confirmation, and never clear leaseToken while a worker owns it).
    const providerBrowserSessions = await tx
      .update(browserUseSessions)
      .set({
        status: "stopping",
        stopRequested: "end",
        error: stopMessage,
        nextPollAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          isNotNull(browserUseSessions.providerSessionId),
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .returning({ id: browserUseSessions.id });

    if (providerBrowserSessions.length > 0) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.browser);
    }

    const localOnlyBrowserSessions = await tx
      .update(browserUseSessions)
      .set({
        status: "closed",
        stopRequested: "end",
        error: stopMessage,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserUseSessions.companyId, companyId),
          isNull(browserUseSessions.providerSessionId),
          notInArray(browserUseSessions.status, [...TERMINAL_BROWSER_SESSION_STATUSES]),
        ),
      )
      .returning({ id: browserUseSessions.id });

    const cancelledBrowserSessions = [...providerBrowserSessions, ...localOnlyBrowserSessions];

    await tx
      .update(browserUseRuns)
      .set({
        status: "cancelled",
      })
      .where(
        and(
          eq(browserUseRuns.companyId, companyId),
          notInArray(browserUseRuns.status, [...TERMINAL_BROWSER_RUN_STATUSES]),
        ),
      );

    // Collect active and retained environment leases (Daytona sandboxes) to terminate post-commit.
    const activeLeases = await tx
      .select({
        id: environmentLeases.id,
        providerLeaseId: environmentLeases.providerLeaseId,
      })
      .from(environmentLeases)
      .where(releasableEmergencyStopLeaseWhere(companyId));

    await logActivity(tx as unknown as Db, {
      companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId ?? null,
      runId: input.actor.runId ?? null,
      action: "company.emergency_stopped",
      entityType: "company",
      entityId: companyId,
      details: {
        stopReason: normalizedReason,
        runsTargeted: runsToCancel.length,
        browserSessionsStopped: cancelledBrowserSessions.length,
        environmentLeasesTargeted: activeLeases.length,
      },
    });

    return { runsToCancel, activeLeases, cancelled };
  });

  // Post-commit external cancellation & lease teardown (never hold DB locks across provider I/O).
  for (const run of captured.cancelled) finishRunTrace(run);
  if (deps.cancelRun) {
    for (const run of captured.runsToCancel) {
      try {
        await deps.cancelRun(run.id, stopMessage, { errorCode: "company_emergency_stop" });
      } catch (error) {
        logger.warn({ err: error, companyId, runId: run.id }, "Emergency STOP run cancellation failed; falling back to direct DB cancellation");
        const [cancelled] = await db
          .update(heartbeatRuns)
          .set({
            status: "cancelled",
            error: stopMessage,
            errorCode: "company_emergency_stop",
            finishedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(heartbeatRuns.id, run.id),
              eq(heartbeatRuns.companyId, companyId),
              inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
            ),
          )
          .returning(cancelledRunFields);
        if (cancelled) finishRunTrace(cancelled);
      }
    }
  }

  const leasesToRelease = deps.cancelRun && captured.runsToCancel.length > 0
    ? captured.activeLeases.length > 0
      ? await db
          .select({
            id: environmentLeases.id,
            providerLeaseId: environmentLeases.providerLeaseId,
          })
          .from(environmentLeases)
          .where(
            and(
              inUuidArray(
                environmentLeases.id,
                captured.activeLeases.map((lease) => lease.id),
              ),
              releasableEmergencyStopLeaseWhere(companyId),
            ),
          )
      : []
    : captured.activeLeases;

  const releaseLease = deps.releaseLease ?? environmentService(db).releaseLease;
  for (const lease of leasesToRelease) {
    try {
      if (lease.providerLeaseId) {
        await releaseLease(lease.id, "pending_cleanup", {
          expectedStatuses: ["active", "retained"],
          failureReason: "company_emergency_stop",
          cleanupStatus: "pending",
        });
      } else {
        await releaseLease(lease.id, "released", {
          expectedStatuses: ["active", "retained"],
          failureReason: "company_emergency_stop",
          cleanupStatus: "success",
        });
      }
    } catch (error) {
      logger.warn({ err: error, companyId, leaseId: lease.id }, "Emergency STOP environment lease release failed");
    }
  }

  return getCompanyStopStatus(db, companyId);
}

export async function emergencyResumeCompany(
  db: Db,
  companyId: string,
  input: { reason?: string | null; actor: CompanyActivityActor },
): Promise<CompanyStopStatus> {
  const now = new Date();
  const normalizedReason = input.reason?.trim() || null;

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: companies.id, status: companies.status, pauseReason: companies.pauseReason })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    if (!existing) throw notFound("Company not found");
    if (existing.status === "archived") {
      throw unprocessable("Archived companies cannot be resumed via Emergency Resume; use the normal company unarchive flow.");
    }
    if (existing.status !== "paused" || existing.pauseReason !== "emergency_stop") {
      throw unprocessable(
        "Company is not paused by Emergency STOP; use the normal status or budget incident resolution flow instead.",
      );
    }

    await notifyMuseContactVerification(tx, { companyId });
    await notifyRunDispatch(tx, { companyId, everyTask: true });
    await notifyGitHubCompanyChange(tx, companyId);
    await notifyDeferredExecutionEligibility(tx, { companyId });
    await promoteDeferredWorkIntents(tx, { companyId, trigger: "pause_lifted" });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
    await notifyExternalObjectRefresh(tx, companyId);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    await notifyCompanyRetentionWork(tx, companyId);
    await notifyChatInboundWakeNotices(tx, { companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);

    await tx
      .update(companies)
      .set({
        status: "active",
        pauseReason: null,
        pausedAt: null,
        stopReason: null,
        stoppedAt: null,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));

    await logActivity(tx as unknown as Db, {
      companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId ?? null,
      runId: input.actor.runId ?? null,
      action: "company.emergency_resumed",
      entityType: "company",
      entityId: companyId,
      details: {
        reason: normalizedReason,
        previousStatus: existing.status,
        previousPauseReason: existing.pauseReason,
      },
    });
  });

  return getCompanyStopStatus(db, companyId);
}
