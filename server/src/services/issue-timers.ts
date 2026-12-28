import { agentWakeupRequests, companies, issues, issueTimers, type Db, type IssueTimerRow } from "@paperclipai/db";
import type { CreateIssueTimerInput, IssueTimer, IssueTimerStatus, UpdateIssueTimerInput } from "@paperclipai/shared";
import { and, asc, desc, eq, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { inTextArray, inUuidArray } from "../database-id-filter.js";
import { isUniqueViolation as isDbUniqueViolation } from "../db-errors.js";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logActivitiesBatch, persistActivity, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";

const TIMER_STALE_CLAIM_MS = 2 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queue admission accepts one non-skipped wake per timer firing under this key. */
export const ISSUE_TIMER_WAKE_INDEX = "agent_wakeup_requests_issue_timer_due_uq";
export const ISSUE_TIMER_WAKE_KEY_PREFIX = "issue-timer:";
export const ISSUE_TIMER_WAKE_REASON = "issue_timer_due";

/**
 * Verifies that a wake or queued run is a genuine timer delivery for a completed
 * (`done`) task assigned to the target agent. Never revives `cancelled` tasks or
 * cancelled timers.
 */
export async function isAuthorizedIssueTimerWake(
  conn: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    reason: string | null;
    contextSnapshot: Record<string, unknown>;
  },
): Promise<boolean> {
  if (input.reason !== ISSUE_TIMER_WAKE_REASON) return false;
  const taskTimer =
    input.contextSnapshot.taskTimer &&
    typeof input.contextSnapshot.taskTimer === "object" &&
    !Array.isArray(input.contextSnapshot.taskTimer)
      ? (input.contextSnapshot.taskTimer as Record<string, unknown>)
      : null;
  const timerId = typeof taskTimer?.timerId === "string" ? taskTimer.timerId.trim() : "";
  if (!UUID_RE.test(timerId)) return false;

  const [row] = await conn
    .select({
      timerId: issueTimers.id,
      timerStatus: issueTimers.status,
      fireAt: issueTimers.fireAt,
      wakeRequestedAt: issueTimers.wakeRequestedAt,
      firedAt: issueTimers.firedAt,
      issueStatus: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issueTimers)
    .innerJoin(
      issues,
      and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)),
    )
    .where(
      and(
        eq(issueTimers.id, timerId),
        eq(issueTimers.companyId, input.companyId),
        eq(issueTimers.issueId, input.issueId),
      ),
    )
    .limit(1);

  if (!row) return false;
  if (row.issueStatus !== "done" || row.assigneeAgentId !== input.agentId) return false;
  if (row.timerStatus !== "scheduled" && row.timerStatus !== "fired") return false;
  if (row.wakeRequestedAt === null && row.firedAt === null) return false;
  if (typeof taskTimer?.fireAt === "string" && row.fireAt.toISOString() !== taskTimer.fireAt) {
    return false;
  }
  return true;
}

export interface IssueTimerActor {
  actorType: "agent" | "user" | "system";
  actorId: string;
  agentId?: string | null;
  userId?: string | null;
  runId?: string | null;
}

export type EnqueueIssueTimerWakeup = (
  agentId: string,
  opts: {
    source: "automation" | "on_demand";
    triggerDetail: "system" | "manual";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system" | "user";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
  },
) => Promise<unknown>;

export function serializeIssueTimer(row: IssueTimerRow): IssueTimer {
  return {
    id: row.id,
    companyId: row.companyId,
    issueId: row.issueId,
    status: row.status as IssueTimerStatus,
    fireAt: row.fireAt.toISOString(),
    timezone: row.timezone ?? null,
    label: row.label,
    prompt: row.prompt,
    idempotencyKey: row.idempotencyKey ?? null,
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    createdByRunId: row.createdByRunId ?? null,
    firedAt: row.firedAt ? row.firedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseIsoTimestamp(value: string): Date {
  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs)) {
    throw unprocessable("Timer fireAt must be a valid ISO-8601 timestamp");
  }
  return new Date(parsedMs);
}

function assertFutureTimestamp(fireAt: Date, now: Date): Date {
  if (fireAt.getTime() <= now.getTime()) {
    throw unprocessable("Timer fireAt must be in the future");
  }
  return fireAt;
}

function timerMatchesInput(row: IssueTimerRow, input: CreateIssueTimerInput, fireAt: Date): boolean {
  return (
    row.fireAt.getTime() === fireAt.getTime() &&
    row.label === input.label &&
    row.prompt === input.prompt &&
    (row.timezone ?? null) === (input.timezone ?? null)
  );
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown; cause?: { code?: unknown } }).code
    ?? (err as { cause?: { code?: unknown } }).cause?.code;
  return code === "23505";
}

function buildTimerWakeIdempotencyKey(timerId: string, fireAt: Date): string {
  return `${ISSUE_TIMER_WAKE_KEY_PREFIX}${timerId}:${fireAt.toISOString()}`;
}

async function hasDurableTimerWakeReceipt(
  conn: Pick<Db, "select">,
  companyId: string,
  timer: Pick<IssueTimerRow, "id" | "issueId" | "fireAt">,
): Promise<boolean> {
  const wakeIdempotencyKey = buildTimerWakeIdempotencyKey(timer.id, timer.fireAt);
  const [existing] = await conn
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.reason, ISSUE_TIMER_WAKE_REASON),
        eq(agentWakeupRequests.idempotencyKey, wakeIdempotencyKey),
        ne(agentWakeupRequests.status, "skipped"),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${timer.issueId}`,
        sql`${agentWakeupRequests.payload} ->> 'timerId' = ${timer.id}`,
      ),
    )
    .limit(1);
  return Boolean(existing);
}

export function issueTimerService(db: Db) {
  async function listForIssue(
    companyId: string,
    issueId: string,
    opts?: { includeCompleted?: boolean },
  ): Promise<IssueTimer[]> {
    const includeCompleted = opts?.includeCompleted ?? true;
    const rows = await db
      .select()
      .from(issueTimers)
      .where(
        and(
          eq(issueTimers.companyId, companyId),
          eq(issueTimers.issueId, issueId),
          includeCompleted ? undefined : eq(issueTimers.status, "scheduled"),
        ),
      )
      .orderBy(asc(issueTimers.fireAt), desc(issueTimers.createdAt))
      .limit(100);
    return rows.map(serializeIssueTimer);
  }

  async function schedule(
    companyId: string,
    issueId: string,
    input: CreateIssueTimerInput,
    actor: IssueTimerActor,
    now = new Date(),
    opts?: { deferActivityPublication?: boolean },
  ): Promise<{ timer: IssueTimer; replayed: boolean; activityPublication?: ActivityPublication | null }> {
    const fireAt = parseIsoTimestamp(input.fireAt);
    const idempotencyKey = input.idempotencyKey?.trim() || null;

    let publication: ActivityPublication | null = null;

    const findExistingByKey = async (conn: Pick<Db, "select">) => {
      if (!idempotencyKey) return null;
      const [existing] = await conn
        .select()
        .from(issueTimers)
        .where(
          and(
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.issueId, issueId),
            eq(issueTimers.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);
      return existing ?? null;
    };

    let result: { timer: IssueTimer; replayed: boolean };
    try {
      result = await db.transaction(async (tx) => {
        // Check saved idempotency key BEFORE rejecting an elapsed fireAt so
        // retrying a lost response for a short timer returns its receipt.
        const existing = await findExistingByKey(tx);
        if (existing) {
          if (!timerMatchesInput(existing, input, fireAt)) {
            throw conflict("A different timer already exists for this idempotencyKey");
          }
          return { timer: serializeIssueTimer(existing), replayed: true };
        }

        assertFutureTimestamp(fireAt, now);

        const [issue] = await tx
          .select({ id: issues.id, identifier: issues.identifier, status: issues.status })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
          .limit(1);
        if (!issue) throw notFound("Issue not found");
        if (issue.status === "cancelled") {
          throw unprocessable("Cannot schedule a timer on a cancelled task");
        }

        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);

        const [created] = await tx
          .insert(issueTimers)
          .values({
            companyId,
            issueId,
            status: "scheduled",
            fireAt,
            timezone: input.timezone ?? null,
            label: input.label,
            prompt: input.prompt,
            idempotencyKey,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
            createdByRunId: actor.runId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        const activity = await persistActivity(tx, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId ?? null,
          runId: actor.runId ?? null,
          action: "issue.timer_scheduled",
          entityType: "issue",
          entityId: issueId,
          details: {
            identifier: issue.identifier,
            timerId: created!.id,
            fireAt: created!.fireAt.toISOString(),
            timezone: created!.timezone,
            label: created!.label,
          },
        });
        publication = activity.publication;

        return { timer: serializeIssueTimer(created!), replayed: false };
      });
    } catch (err) {
      // Handle simultaneous identical POSTs racing on the unique idempotency index.
      if (idempotencyKey && isUniqueViolation(err)) {
        const winner = await findExistingByKey(db);
        if (winner) {
          if (!timerMatchesInput(winner, input, fireAt)) {
            throw conflict("A different timer already exists for this idempotencyKey");
          }
          return { timer: serializeIssueTimer(winner), replayed: true, activityPublication: null };
        }
      }
      throw err;
    }

    if (publication && !opts?.deferActivityPublication) {
      publishActivity(publication);
    }
    return { ...result, ...(opts?.deferActivityPublication ? { activityPublication: publication } : {}) };
  }

  async function reschedule(
    companyId: string,
    issueId: string,
    timerId: string,
    input: UpdateIssueTimerInput,
    actor: IssueTimerActor,
    now = new Date(),
  ): Promise<IssueTimer> {
    const nextFireAt =
      input.fireAt !== undefined ? assertFutureTimestamp(parseIsoTimestamp(input.fireAt), now) : undefined;
    let publication: ActivityPublication | null = null;

    const staleClaimThreshold = new Date(now.getTime() - TIMER_STALE_CLAIM_MS);

    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(issueTimers)
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.issueId, issueId),
          ),
        )
        .for("update", { noWait: true });
      if (!existing) throw notFound("Timer not found");
      if (existing.status !== "scheduled") {
        throw unprocessable(`Cannot reschedule a ${existing.status} timer`);
      }
      if (existing.wakeRequestedAt !== null) {
        if (existing.wakeRequestedAt.getTime() >= staleClaimThreshold.getTime()) {
          throw conflict("Timer is currently being dispatched and cannot be rescheduled");
        }
        const alreadyDelivered = await hasDurableTimerWakeReceipt(
          tx,
          companyId,
          existing,
        );
        if (alreadyDelivered) {
          throw conflict("Timer was already dispatched and cannot be rescheduled");
        }
      }

      const [issue] = await tx
        .select({ identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
        .limit(1);

      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);

      const [row] = await tx
        .update(issueTimers)
        .set({
          ...(nextFireAt ? { fireAt: nextFireAt } : {}),
          wakeRequestedAt: null,
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.status, "scheduled"),
            or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
          ),
        )
        .returning();

      if (!row) throw conflict("Timer state changed concurrently");

      const activity = await persistActivity(tx, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId ?? null,
        runId: actor.runId ?? null,
        action: "issue.timer_rescheduled",
        entityType: "issue",
        entityId: issueId,
        details: {
          identifier: issue?.identifier ?? null,
          timerId: row.id,
          fireAt: row.fireAt.toISOString(),
          timezone: row.timezone,
          label: row.label,
        },
      });
      publication = activity.publication;

      return serializeIssueTimer(row);
    });

    if (publication) publishActivity(publication);
    return updated;
  }

  async function cancel(
    companyId: string,
    issueId: string,
    timerId: string,
    actor: IssueTimerActor,
    now = new Date(),
    opts?: { deferActivityPublication?: boolean },
  ): Promise<{ timer: IssueTimer; alreadyCancelled: boolean; activityPublication?: ActivityPublication | null }> {
    let publication: ActivityPublication | null = null;

    const staleClaimThreshold = new Date(now.getTime() - TIMER_STALE_CLAIM_MS);

    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(issueTimers)
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.issueId, issueId),
          ),
        )
        .for("update", { noWait: true });
      if (!existing) throw notFound("Timer not found");
      if (existing.status === "cancelled") {
        return { timer: serializeIssueTimer(existing), alreadyCancelled: true };
      }
      if (existing.status !== "scheduled") {
        throw unprocessable(`Cannot cancel a ${existing.status} timer`);
      }
      if (existing.wakeRequestedAt !== null) {
        if (existing.wakeRequestedAt.getTime() >= staleClaimThreshold.getTime()) {
          throw conflict("Timer is currently being dispatched and cannot be cancelled");
        }
        const alreadyDelivered = await hasDurableTimerWakeReceipt(
          tx,
          companyId,
          existing,
        );
        if (alreadyDelivered) {
          throw conflict("Timer was already dispatched and cannot be cancelled");
        }
      }

      const [issue] = await tx
        .select({ identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
        .limit(1);

      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);

      const [row] = await tx
        .update(issueTimers)
        .set({
          status: "cancelled",
          wakeRequestedAt: null,
          cancelledAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.status, "scheduled"),
            or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
          ),
        )
        .returning();

      if (!row) throw conflict("Timer state changed concurrently");

      const activity = await persistActivity(tx, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId ?? null,
        runId: actor.runId ?? null,
        action: "issue.timer_cancelled",
        entityType: "issue",
        entityId: issueId,
        details: {
          identifier: issue?.identifier ?? null,
          timerId: row.id,
          label: row.label,
        },
      });
      publication = activity.publication;

      return { timer: serializeIssueTimer(row), alreadyCancelled: false };
    });

    if (publication && !opts?.deferActivityPublication) {
      publishActivity(publication);
    }
    return { ...result, ...(opts?.deferActivityPublication ? { activityPublication: publication } : {}) };
  }

  async function releaseUnadmittedFutureClaim(
    timer: IssueTimerRow,
    claimedAt: Date,
    now: Date,
  ): Promise<void> {
    if (timer.fireAt.getTime() <= now.getTime()) return;
    await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
      await tx
        .update(issueTimers)
        .set({ wakeRequestedAt: null, updatedAt: now })
        .where(
          and(
            eq(issueTimers.id, timer.id),
            eq(issueTimers.companyId, timer.companyId),
            eq(issueTimers.status, "scheduled"),
            eq(issueTimers.wakeRequestedAt, claimedAt),
          ),
        );
    });
  }

  async function dispatchClaimedTimer(
    claimed: {
      timer: IssueTimerRow;
      issueIdentifier: string | null;
      assigneeAgentId: string;
    },
    enqueueWakeup: EnqueueIssueTimerWakeup,
    opts: {
      now: Date;
      claimedAt: Date;
      source: "automation" | "on_demand";
      triggerDetail: "system" | "manual";
      actor: IssueTimerActor;
    },
  ): Promise<IssueTimer | null> {
    const fireAtIso = claimed.timer.fireAt.toISOString();
    const wakeIdempotencyKey = buildTimerWakeIdempotencyKey(claimed.timer.id, claimed.timer.fireAt);

    // Check durable wakeup receipt before sending again so a crash between
    // wake commit and timer finalization never delivers a one-shot timer twice.
    const existingWake = await hasDurableTimerWakeReceipt(
      db,
      claimed.timer.companyId,
      claimed.timer,
    );

    if (!existingWake) {
      const timerPayload = {
        timerId: claimed.timer.id,
        label: claimed.timer.label,
        prompt: claimed.timer.prompt,
        fireAt: fireAtIso,
        timezone: claimed.timer.timezone,
      };
      let wakeResult: unknown;
      try {
        wakeResult = await enqueueWakeup(claimed.assigneeAgentId, {
          source: opts.source,
          triggerDetail: opts.triggerDetail,
          reason: "issue_timer_due",
          payload: {
            issueId: claimed.timer.issueId,
            ...timerPayload,
          },
          idempotencyKey: wakeIdempotencyKey,
          requestedByActorType: opts.actor.actorType === "user" ? "user" : "system",
          requestedByActorId: opts.actor.actorId,
          contextSnapshot: {
            source: "issue.timer",
            issueId: claimed.timer.issueId,
            taskId: claimed.timer.issueId,
            wakeReason: "issue_timer_due",
            taskTimer: timerPayload,
            taskTimers: [timerPayload],
          },
        });
      } catch (err) {
        // Another concurrent dispatcher already saved this timer's wake receipt;
        // proceed to finalize the timer as fired without delivering again.
        if (isDbUniqueViolation(err, ISSUE_TIMER_WAKE_INDEX)) {
          wakeResult = "duplicate";
        } else {
          // If manual Run now failed before persisting a wake receipt for a future
          // timer, release the claim so Cancel/Reschedule are not locked until fireAt.
          if (claimed.timer.fireAt.getTime() > opts.now.getTime()) {
            const savedReceipt = await hasDurableTimerWakeReceipt(
              db,
              claimed.timer.companyId,
              claimed.timer,
            ).catch(() => true);
            if (!savedReceipt) {
              await releaseUnadmittedFutureClaim(claimed.timer, opts.claimedAt, opts.now).catch(() => {});
            }
          }
          throw err;
        }
      }
      // Do not consume the timer if wakeup admission returned null/skipped.
      if (wakeResult === null) {
        logger.warn(
          { timerId: claimed.timer.id, issueId: claimed.timer.issueId },
          "issue timer wakeup was not admitted; preserving scheduled timer for retry",
        );
        await releaseUnadmittedFutureClaim(claimed.timer, opts.claimedAt, opts.now);
        return null;
      }
    }

    let publication: ActivityPublication | null = null;
    const fired = await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
      const [row] = await tx
        .update(issueTimers)
        .set({
          status: "fired",
          firedAt: opts.now,
          updatedAt: opts.now,
        })
        .where(
          and(
            eq(issueTimers.id, claimed.timer.id),
            eq(issueTimers.companyId, claimed.timer.companyId),
            eq(issueTimers.status, "scheduled"),
            eq(issueTimers.fireAt, claimed.timer.fireAt),
            eq(issueTimers.wakeRequestedAt, opts.claimedAt),
          ),
        )
        .returning();

      if (!row) return null;

      const activity = await persistActivity(tx, {
        companyId: claimed.timer.companyId,
        actorType: opts.actor.actorType,
        actorId: opts.actor.actorId,
        agentId: opts.actor.agentId ?? null,
        runId: opts.actor.runId ?? null,
        action: "issue.timer_triggered",
        entityType: "issue",
        entityId: claimed.timer.issueId,
        details: {
          identifier: claimed.issueIdentifier,
          timerId: claimed.timer.id,
          fireAt: fireAtIso,
          label: claimed.timer.label,
          source: opts.triggerDetail,
        },
      });
      publication = activity.publication;
      return row;
    });

    if (publication) publishActivity(publication);
    return fired ? serializeIssueTimer(fired) : null;
  }

  async function triggerNow(
    companyId: string,
    issueId: string,
    timerId: string,
    actor: IssueTimerActor,
    enqueueWakeup: EnqueueIssueTimerWakeup,
    now = new Date(),
  ): Promise<IssueTimer> {
    const staleClaimThreshold = new Date(now.getTime() - TIMER_STALE_CLAIM_MS);
    const claimed = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          timer: issueTimers,
          issueIdentifier: issues.identifier,
          issueStatus: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issueTimers)
        .innerJoin(issues, and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)))
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.issueId, issueId),
          ),
        )
        .limit(1);

      if (!row) throw notFound("Timer not found");
      if (row.timer.status !== "scheduled") {
        throw unprocessable(`Cannot run a ${row.timer.status} timer`);
      }
      if (row.issueStatus === "cancelled") {
        throw unprocessable("Cannot run a timer on a cancelled task");
      }
      if (!row.assigneeAgentId || row.assigneeUserId) {
        throw unprocessable("Task must be assigned to an agent to run this timer");
      }

      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);

      const [updated] = await tx
        .update(issueTimers)
        .set({ wakeRequestedAt: now, updatedAt: now })
        .where(
          and(
            eq(issueTimers.id, timerId),
            eq(issueTimers.companyId, companyId),
            eq(issueTimers.status, "scheduled"),
            or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
          ),
        )
        .returning();
      if (!updated) throw conflict("Timer is already being dispatched");

      return {
        timer: updated,
        issueIdentifier: row.issueIdentifier,
        assigneeAgentId: row.assigneeAgentId,
      };
    });

    const dispatched = await dispatchClaimedTimer(claimed, enqueueWakeup, {
      now,
      claimedAt: now,
      source: "on_demand",
      triggerDetail: "manual",
      actor,
    });
    if (!dispatched) {
      throw conflict("Timer wakeup could not be admitted right now");
    }
    return dispatched;
  }

  async function nextDueTimerAt(): Promise<number | null> {
    const [row] = await db
      .select({
        at: sql<Date | string | null>`min(case when ${issueTimers.wakeRequestedAt} is not null then ${issueTimers.wakeRequestedAt} + interval '2 minutes' else ${issueTimers.fireAt} end)`,
      })
      .from(issueTimers)
      .innerJoin(issues, and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)))
      .innerJoin(companies, eq(companies.id, issueTimers.companyId))
      .where(
        and(
          eq(issueTimers.status, "scheduled"),
          eq(companies.status, "active"),
          ne(issues.status, "cancelled"),
          isNotNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
        ),
      );
    return row?.at == null ? null : new Date(row.at).getTime();
  }

  async function tickDueTimers(
    enqueueWakeup: EnqueueIssueTimerWakeup,
    now = new Date(),
    canContinue: () => boolean = () => true,
  ): Promise<{ checked: number; triggered: number; failed: number }> {
    const staleClaimThreshold = new Date(now.getTime() - TIMER_STALE_CLAIM_MS);

    const dueRows = await db
      .select({
        timerId: issueTimers.id,
        companyId: issueTimers.companyId,
        issueId: issueTimers.issueId,
        issueIdentifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        issueResponsibleUserId: issues.responsibleUserId,
        issueCreatedByUserId: issues.createdByUserId,
        companyDefaultResponsibleUserId: companies.defaultResponsibleUserId,
      })
      .from(issueTimers)
      .innerJoin(issues, and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)))
      .innerJoin(companies, eq(companies.id, issueTimers.companyId))
      .where(
        and(
          eq(issueTimers.status, "scheduled"),
          or(
            lte(issueTimers.fireAt, now),
            and(isNotNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
          ),
          eq(companies.status, "active"),
          ne(issues.status, "cancelled"),
          isNotNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
          or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
        ),
      )
      .orderBy(asc(issueTimers.fireAt), asc(issueTimers.createdAt))
      .limit(50);

    if (dueRows.length === 0 || !canContinue()) {
      return { checked: dueRows.length, triggered: 0, failed: 0 };
    }

    const metaByTimerId = new Map(dueRows.map((row) => [row.timerId, row]));
    const candidateIds = dueRows.filter((row) => row.assigneeAgentId !== null).map((row) => row.timerId);
    if (candidateIds.length === 0) {
      return { checked: dueRows.length, triggered: 0, failed: 0 };
    }

    // 1. Batch-claim all eligible due timers and expired manual claims in one transaction.
    const claimedRows = await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
      return tx
        .update(issueTimers)
        .set({ wakeRequestedAt: now, updatedAt: now })
        .where(
          and(
            inUuidArray(issueTimers.id, candidateIds),
            eq(issueTimers.status, "scheduled"),
            or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
          ),
        )
        .returning();
    });

    if (claimedRows.length === 0) {
      return { checked: dueRows.length, triggered: 0, failed: 0 };
    }

    // Preserve deterministic deadline order because UPDATE ... RETURNING does not guarantee row order.
    claimedRows.sort(
      (a, b) =>
        a.fireAt.getTime() - b.fireAt.getTime() ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );

    // 2. Batch-check durable wake receipts so crashes between wake commit and
    //    timer finalization never deliver a one-shot timer twice.
    const companyIds = Array.from(new Set(claimedRows.map((row) => row.companyId)));
    const wakeKeys = claimedRows.map((row) => buildTimerWakeIdempotencyKey(row.id, row.fireAt));
    const existingWakeRows = await db
      .select({
        companyId: agentWakeupRequests.companyId,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          inUuidArray(agentWakeupRequests.companyId, companyIds),
          eq(agentWakeupRequests.reason, ISSUE_TIMER_WAKE_REASON),
          inTextArray(agentWakeupRequests.idempotencyKey, wakeKeys),
          ne(agentWakeupRequests.status, "skipped"),
        ),
      );
    const existingWakeSet = new Set(
      existingWakeRows.flatMap((row) => {
        const payload = row.payload;
        const issueId = typeof payload?.issueId === "string" ? payload.issueId : null;
        const timerId = typeof payload?.timerId === "string" ? payload.timerId : null;
        if (!row.idempotencyKey || !issueId || !timerId) return [];
        return [`${row.companyId}:${row.idempotencyKey}:${issueId}:${timerId}`];
      }),
    );

    // 3. Dispatch wakeups outside DB transactions (no per-item DB queries).
    const toFinalize: IssueTimerRow[] = [];
    const toReleaseClaim: IssueTimerRow[] = [];
    let failed = 0;

    for (const claimed of claimedRows) {
      if (!canContinue()) break;
      const meta = metaByTimerId.get(claimed.id);
      if (!meta?.assigneeAgentId) continue;

      const fireAtIso = claimed.fireAt.toISOString();
      const wakeIdempotencyKey = buildTimerWakeIdempotencyKey(claimed.id, claimed.fireAt);
      if (existingWakeSet.has(`${claimed.companyId}:${wakeIdempotencyKey}:${claimed.issueId}:${claimed.id}`)) {
        toFinalize.push(claimed);
        continue;
      }

      // Expired manual Run now claim for a future timer with no saved wake:
      // release the stale claim so the timer returns to clean scheduled state.
      if (claimed.fireAt.getTime() > now.getTime()) {
        toReleaseClaim.push(claimed);
        continue;
      }

      try {
        const timerPayload = {
          timerId: claimed.id,
          label: claimed.label,
          prompt: claimed.prompt,
          fireAt: fireAtIso,
          timezone: claimed.timezone,
        };
        const wakeResult = await enqueueWakeup(meta.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_timer_due",
          payload: {
            issueId: claimed.issueId,
            ...timerPayload,
          },
          idempotencyKey: wakeIdempotencyKey,
          requestedByActorType: "system",
          requestedByActorId: "timer_scheduler",
          contextSnapshot: {
            source: "issue.timer",
            issueId: claimed.issueId,
            taskId: claimed.issueId,
            wakeReason: "issue_timer_due",
            taskTimer: timerPayload,
            taskTimers: [timerPayload],
          },
        });
        if (wakeResult === null) {
          logger.warn(
            { timerId: claimed.id, issueId: claimed.issueId },
            "issue timer wakeup was not admitted; preserving scheduled timer for retry",
          );
          failed += 1;
        } else {
          toFinalize.push(claimed);
        }
      } catch (err) {
        if (isDbUniqueViolation(err, ISSUE_TIMER_WAKE_INDEX)) {
          toFinalize.push(claimed);
        } else {
          failed += 1;
          logger.error({ err, timerId: claimed.id, issueId: claimed.issueId }, "issue timer tick failed");
        }
      }
    }

    // 4. Batch-commit finalizations, expired-claim releases, and activity logs.
    let triggered = 0;
    const postCommitPublications: ActivityPublication[] = [];

    if (toFinalize.length > 0 || toReleaseClaim.length > 0) {
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);

        if (toFinalize.length > 0) {
          const finalizeIds = toFinalize.map((row) => row.id);
          const finalizedRows = await tx
            .update(issueTimers)
            .set({
              status: "fired",
              firedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                inUuidArray(issueTimers.id, finalizeIds),
                eq(issueTimers.status, "scheduled"),
                eq(issueTimers.wakeRequestedAt, now),
              ),
            )
            .returning({ id: issueTimers.id });

          const finalizedIdSet = new Set(finalizedRows.map((row) => row.id));
          triggered = finalizedIdSet.size;

          const activityInputs: LogActivityInput[] = toFinalize
            .filter((row) => finalizedIdSet.has(row.id))
            .map((row) => {
              const meta = metaByTimerId.get(row.id);
              const responsibleUserIdOverride =
                meta?.issueResponsibleUserId ??
                meta?.issueCreatedByUserId ??
                meta?.companyDefaultResponsibleUserId ??
                null;
              return {
                companyId: row.companyId,
                actorType: "system",
                actorId: "timer_scheduler",
                agentId: null,
                runId: null,
                action: "issue.timer_triggered",
                entityType: "issue",
                entityId: row.issueId,
                responsibleUserIdOverride,
                details: {
                  identifier: meta?.issueIdentifier ?? null,
                  timerId: row.id,
                  fireAt: row.fireAt.toISOString(),
                  label: row.label,
                  source: "system",
                },
              };
            });

          if (activityInputs.length > 0) {
            await logActivitiesBatch(tx as unknown as Db, activityInputs, postCommitPublications);
          }
        }

        if (toReleaseClaim.length > 0) {
          const releaseIds = toReleaseClaim.map((row) => row.id);
          await tx
            .update(issueTimers)
            .set({
              wakeRequestedAt: null,
              updatedAt: now,
            })
            .where(
              and(
                inUuidArray(issueTimers.id, releaseIds),
                eq(issueTimers.status, "scheduled"),
                eq(issueTimers.wakeRequestedAt, now),
              ),
            );
        }
      });

      for (const publication of postCommitPublications) {
        publishActivity(publication);
      }
    }

    return { checked: dueRows.length, triggered, failed };
  }

  return {
    listForIssue,
    schedule,
    reschedule,
    cancel,
    triggerNow,
    nextDueTimerAt,
    tickDueTimers,
  };
}
