import { companies, issues, issueTimers, type Db, type IssueTimerRow } from "@paperclipai/db";
import type { CreateIssueTimerInput, IssueTimer, IssueTimerStatus, UpdateIssueTimerInput } from "@paperclipai/shared";
import { and, asc, desc, eq, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { conflict, notFound, unprocessable } from "../errors.js";
import { persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";

const TIMER_STALE_CLAIM_MS = 2 * 60_000;

export interface IssueTimerActor {
  actorType: "agent" | "user" | "system";
  actorId: string;
  agentId?: string | null;
  userId?: string | null;
  runId?: string | null;
}

export interface IssueTimerWakeupResult {
  enqueued?: boolean;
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

function parseFutureTimestamp(value: string, now: Date): Date {
  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs)) {
    throw unprocessable("Timer fireAt must be a valid ISO-8601 timestamp");
  }
  if (parsedMs <= now.getTime()) {
    throw unprocessable("Timer fireAt must be in the future");
  }
  return new Date(parsedMs);
}

function timerMatchesInput(row: IssueTimerRow, input: CreateIssueTimerInput, fireAt: Date): boolean {
  return (
    row.fireAt.getTime() === fireAt.getTime() &&
    row.label === input.label &&
    row.prompt === input.prompt &&
    (row.timezone ?? null) === (input.timezone ?? null)
  );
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
  ): Promise<{ timer: IssueTimer; replayed: boolean }> {
    const fireAt = parseFutureTimestamp(input.fireAt, now);
    const idempotencyKey = input.idempotencyKey?.trim() || null;

    let publication: ActivityPublication | null = null;
    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const [existing] = await tx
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
        if (existing) {
          if (!timerMatchesInput(existing, input, fireAt)) {
            throw conflict("A different timer already exists for this idempotencyKey");
          }
          return { timer: serializeIssueTimer(existing), replayed: true };
        }
      }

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

    if (publication) publishActivity(publication);
    return result;
  }

  async function reschedule(
    companyId: string,
    issueId: string,
    timerId: string,
    input: UpdateIssueTimerInput,
    actor: IssueTimerActor,
    now = new Date(),
  ): Promise<IssueTimer> {
    const nextFireAt = input.fireAt !== undefined ? parseFutureTimestamp(input.fireAt, now) : undefined;
    let publication: ActivityPublication | null = null;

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
        .limit(1);
      if (!existing) throw notFound("Timer not found");
      if (existing.status !== "scheduled") {
        throw unprocessable(`Cannot reschedule a ${existing.status} timer`);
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
          ...(nextFireAt ? { fireAt: nextFireAt, wakeRequestedAt: null } : {}),
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          updatedAt: now,
        })
        .where(and(eq(issueTimers.id, timerId), eq(issueTimers.companyId, companyId), eq(issueTimers.status, "scheduled")))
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
  ): Promise<{ timer: IssueTimer; alreadyCancelled: boolean }> {
    let publication: ActivityPublication | null = null;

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
        .limit(1);
      if (!existing) throw notFound("Timer not found");
      if (existing.status === "cancelled") {
        return { timer: serializeIssueTimer(existing), alreadyCancelled: true };
      }
      if (existing.status !== "scheduled") {
        throw unprocessable(`Cannot cancel a ${existing.status} timer`);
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
          cancelledAt: now,
          updatedAt: now,
        })
        .where(and(eq(issueTimers.id, timerId), eq(issueTimers.companyId, companyId), eq(issueTimers.status, "scheduled")))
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

    if (publication) publishActivity(publication);
    return result;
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
      source: "automation" | "on_demand";
      triggerDetail: "system" | "manual";
      actor: IssueTimerActor;
    },
  ): Promise<IssueTimer> {
    const fireAtIso = claimed.timer.fireAt.toISOString();
    await enqueueWakeup(claimed.assigneeAgentId, {
      source: opts.source,
      triggerDetail: opts.triggerDetail,
      reason: "issue_timer_due",
      payload: {
        issueId: claimed.timer.issueId,
        timerId: claimed.timer.id,
        label: claimed.timer.label,
        prompt: claimed.timer.prompt,
        fireAt: fireAtIso,
        timezone: claimed.timer.timezone,
      },
      idempotencyKey: `issue-timer:${claimed.timer.id}:${fireAtIso}`,
      requestedByActorType: opts.actor.actorType === "user" ? "user" : "system",
      requestedByActorId: opts.actor.actorId,
      contextSnapshot: {
        source: "issue.timer",
        issueId: claimed.timer.issueId,
        taskId: claimed.timer.issueId,
        wakeReason: "issue_timer_due",
        taskTimer: {
          timerId: claimed.timer.id,
          label: claimed.timer.label,
          prompt: claimed.timer.prompt,
          fireAt: fireAtIso,
          timezone: claimed.timer.timezone,
        },
      },
    });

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
        .where(and(eq(issueTimers.id, claimed.timer.id), eq(issueTimers.companyId, claimed.timer.companyId)))
        .returning();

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
      return row ?? { ...claimed.timer, status: "fired", firedAt: opts.now, updatedAt: opts.now };
    });

    if (publication) publishActivity(publication);
    return serializeIssueTimer(fired);
  }

  async function triggerNow(
    companyId: string,
    issueId: string,
    timerId: string,
    actor: IssueTimerActor,
    enqueueWakeup: EnqueueIssueTimerWakeup,
    now = new Date(),
  ): Promise<IssueTimer> {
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

      const [updated] = await tx
        .update(issueTimers)
        .set({ wakeRequestedAt: now, updatedAt: now })
        .where(and(eq(issueTimers.id, timerId), eq(issueTimers.status, "scheduled")))
        .returning();
      if (!updated) throw conflict("Timer state changed concurrently");

      return {
        timer: updated,
        issueIdentifier: row.issueIdentifier,
        assigneeAgentId: row.assigneeAgentId,
      };
    });

    return dispatchClaimedTimer(claimed, enqueueWakeup, {
      now,
      source: "on_demand",
      triggerDetail: "manual",
      actor,
    });
  }

  async function nextDueTimerAt(): Promise<number | null> {
    const [row] = await db
      .select({ at: sql<Date | string | null>`min(${issueTimers.fireAt})` })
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
      })
      .from(issueTimers)
      .innerJoin(issues, and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)))
      .innerJoin(companies, eq(companies.id, issueTimers.companyId))
      .where(
        and(
          eq(issueTimers.status, "scheduled"),
          lte(issueTimers.fireAt, now),
          eq(companies.status, "active"),
          ne(issues.status, "cancelled"),
          isNotNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
          or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
        ),
      )
      .orderBy(asc(issueTimers.fireAt), asc(issueTimers.createdAt))
      .limit(50);

    let triggered = 0;
    let failed = 0;

    for (const due of dueRows) {
      if (!canContinue()) break;
      if (!due.assigneeAgentId) continue;

      const claimed = await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
        const [updated] = await tx
          .update(issueTimers)
          .set({ wakeRequestedAt: now, updatedAt: now })
          .where(
            and(
              eq(issueTimers.id, due.timerId),
              eq(issueTimers.status, "scheduled"),
              lte(issueTimers.fireAt, now),
              or(isNull(issueTimers.wakeRequestedAt), lt(issueTimers.wakeRequestedAt, staleClaimThreshold)),
            ),
          )
          .returning();
        return updated ?? null;
      });

      if (!claimed) continue;
      if (!canContinue()) break;

      try {
        await dispatchClaimedTimer(
          {
            timer: claimed,
            issueIdentifier: due.issueIdentifier,
            assigneeAgentId: due.assigneeAgentId,
          },
          enqueueWakeup,
          {
            now,
            source: "automation",
            triggerDetail: "system",
            actor: {
              actorType: "system",
              actorId: "timer_scheduler",
              agentId: null,
              runId: null,
            },
          },
        );
        triggered += 1;
      } catch (err) {
        failed += 1;
        logger.error({ err, timerId: claimed.id, issueId: claimed.issueId }, "issue timer tick failed");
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
