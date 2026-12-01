import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  channels,
  issueComments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  applyKvLabelMutation,
  TaskAssignSchema,
  TaskCancelSchema,
  TaskDependenciesMutationSchema,
  TaskHandoffSchema,
  TaskReopenSchema,
  type BoardEventView,
  type HeadlessIssueView,
  type IssueStatus,
  type TaskDependenciesView,
  type TaskDependencyItemView,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import type { heartbeatService } from "./heartbeat.js";
import {
  ensureChannel,
  resolveAssigneeAgent,
  validateWritableKvLabelsOrThrow,
} from "./headless-channels.js";
import { dispatchManagedChannelPool } from "./headless-channel-admin.js";
import {
  appendBoardEvent,
  assertIssueChannelScopeAccess,
  enforceHeadlessScopes,
  getLatestCompanyEventCursor,
  loadHeadlessIssueView,
  publishCommittedBoardEvent,
  resolveIssueByIdOrIdentifier,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import { assertSchemaExists } from "./headless-schemas.js";
import { extractClaimToken, verifyClaimToken } from "./headless-task-queue.js";

function activityActorFields(actor: HeadlessActorContext) {
  return {
    actorType: actor.principalType === "agent" ? ("agent" as const) : ("user" as const),
    actorId:
      actor.principalType === "agent"
        ? actor.agentId ?? "unknown-agent"
        : actor.userId ?? "board",
    agentId: actor.agentId ?? null,
    responsibleUserId: actor.responsibleUserId ?? null,
  };
}

function commentAuthorFields(actor: HeadlessActorContext) {
  return {
    authorType: actor.principalType === "agent" ? ("agent" as const) : ("user" as const),
    authorAgentId: actor.agentId ?? null,
    authorUserId: actor.agentId ? null : (actor.userId ?? null),
    actorProfile: actor.actorProfile ?? null,
  };
}

function assertNoReservedKeys(keys: string[]): void {
  for (const key of keys) {
    if (key.startsWith("paperclip.")) {
      throw badRequest("Label keys starting with 'paperclip.' are reserved", {
        error: "reserved_label",
        code: "reserved_label",
        key,
      });
    }
  }
}

async function wakeAssignedAgent(
  heartbeat: ReturnType<typeof heartbeatService> | undefined,
  opts: {
    issueId: string;
    assigneeAgentId: string;
    reason: string;
    actor: HeadlessActorContext;
    channelPath?: string | null;
  },
): Promise<void> {
  if (!heartbeat) return;
  await heartbeat
    .wakeup(opts.assigneeAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: opts.reason,
      payload: {
        issueId: opts.issueId,
        ...(opts.channelPath ? { channelPath: opts.channelPath } : {}),
      },
      idempotencyKey: `assign:${opts.issueId}:${opts.assigneeAgentId}:${Date.now()}`,
      requestedByActorType: opts.actor.principalType === "agent" ? "agent" : "user",
      requestedByActorId:
        opts.actor.principalType === "agent"
          ? opts.actor.agentId ?? "unknown-agent"
          : opts.actor.userId ?? "board",
      contextSnapshot: {
        issueId: opts.issueId,
        taskId: opts.issueId,
        wakeReason: opts.reason,
      },
    })
    .catch(() => {
      // Best-effort wakeup; assignment is already durably committed
    });
}

export async function assignTask(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts?: { heartbeat?: ReturnType<typeof heartbeatService> },
): Promise<HeadlessIssueView> {
  enforceHeadlessScopes(actor, { action: "tasks.assign" });
  const parsed = TaskAssignSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;

  const wantsUnassign =
    input.unassign === true ||
    input.assignee === null ||
    input.assigneeAgentId === null;
  if (!wantsUnassign && !input.assignee && !input.assigneeAgentId) {
    throw badRequest("Provide 'assignee', 'assigneeAgentId', or 'unassign: true'");
  }

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    const { channel: targetChannel } = await assertIssueChannelScopeAccess(
      tx,
      issue,
      actor,
    );

    if (issue.claimTokenHash !== null && !input.force) {
      throw conflict(
        "Task currently has an active pool lease; pass --force to fence the active worker and reassign",
        {
          code: "task_claimed",
          claimEpoch: Number(issue.claimEpoch ?? 0),
          next: [`pc tasks assign ${issue.identifier ?? issue.id} --force`],
        },
      );
    }

    const resolvedAgentId = wantsUnassign
      ? null
      : await resolveAssigneeAgent(tx, issue.companyId, {
          ...(input.assigneeAgentId ? { assigneeAgentId: input.assigneeAgentId } : {}),
          ...(input.assignee ? { for: input.assignee } : {}),
        });

    const now = new Date();
    const shouldPromoteBacklog =
      resolvedAgentId !== null && issue.status === "backlog" && !input.keepStatus;
    const nextStatus: IssueStatus = shouldPromoteBacklog
      ? "todo"
      : (issue.status as IssueStatus);

    const clearingLease = issue.claimTokenHash !== null;
    if (clearingLease) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
    }

    const [updated] = await tx
      .update(issues)
      .set({
        assigneeAgentId: resolvedAgentId,
        assigneeUserId: null,
        status: nextStatus,
        ...(clearingLease
          ? {
              claimEpoch: Number(issue.claimEpoch ?? 0) + 1,
              claimTokenHash: null,
              claimLeasedAt: null,
              claimLeaseExpiresAt: null,
              claimHolderAgentId: null,
              claimHolderUserId: null,
              claimHolderProfile: null,
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(issues.id, issue.id))
      .returning();

    if (input.comment?.trim()) {
      await tx.insert(issueComments).values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.comment.trim(),
        ...commentAuthorFields(actor),
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      ...activityActorFields(actor),
      action: resolvedAgentId ? "issue.assigned" : "issue.unassigned",
      entityType: "issue",
      entityId: updated!.id,
      details: {
        assigneeAgentId: resolvedAgentId,
        status: nextStatus,
        forcedLeaseClear: clearingLease,
      },
    });

    const events: BoardEventView[] = [];
    const assignEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.assigned",
      channelId: updated!.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: updated!.id,
      identifier: updated!.identifier ?? updated!.id,
      actor,
      payload: {
        assigneeAgentId: resolvedAgentId,
        status: nextStatus,
        kvLabels: updated!.kvLabels ?? {},
      },
    });
    events.push(assignEvent);

    if (resolvedAgentId === null && nextStatus === "todo") {
      const readyEvent = await appendBoardEvent(tx, {
        companyId: issue.companyId,
        type: "task.ready",
        channelId: updated!.channelId,
        channelPath: targetChannel?.path ?? null,
        issueId: updated!.id,
        identifier: updated!.identifier ?? updated!.id,
        actor,
        payload: {
          kvLabels: updated!.kvLabels ?? {},
        },
      });
      events.push(readyEvent);
    }

    const view = await loadHeadlessIssueView(
      tx,
      updated!.id,
      events[events.length - 1]!.cursor,
    );

    return {
      view,
      events,
      resolvedAgentId,
      nextStatus,
      channelId: updated!.channelId,
      channelPath: targetChannel?.path ?? null,
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }

  if (
    committed.resolvedAgentId &&
    (committed.nextStatus === "todo" || committed.nextStatus === "in_progress")
  ) {
    await wakeAssignedAgent(opts?.heartbeat, {
      issueId: committed.view.id,
      assigneeAgentId: committed.resolvedAgentId,
      reason: "issue_assigned",
      actor,
      channelPath: committed.channelPath,
    });
  } else if (
    committed.resolvedAgentId === null &&
    committed.nextStatus === "todo" &&
    committed.channelId
  ) {
    await dispatchManagedChannelPool(db, actor.companyId, committed.channelId, {
      heartbeat: opts?.heartbeat,
      actor,
    });
  }

  return committed.view;
}

export async function handoffTask(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  headerToken?: string,
  opts?: { heartbeat?: ReturnType<typeof heartbeatService> },
): Promise<HeadlessIssueView> {
  enforceHeadlessScopes(actor, { action: "tasks.handoff" });
  const parsed = TaskHandoffSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const token = extractClaimToken(input.claimToken, headerToken);

  if (input.labels) {
    validateWritableKvLabelsOrThrow(input.labels);
  }
  if (input.unsetLabels) {
    assertNoReservedKeys(input.unsetLabels);
  }

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    const { channel: sourceChannel } = await assertIssueChannelScopeAccess(
      tx,
      issue,
      actor,
    );

    // Fence active lease if one exists
    const epochMatches =
      input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
    const hadActiveLease = issue.claimTokenHash !== null;
    if (hadActiveLease) {
      if (
        issue.status !== "in_progress" ||
        !verifyClaimToken(issue.claimTokenHash, token) ||
        !epochMatches
      ) {
        throw conflict("claim_lost", {
          code: "claim_lost",
          currentEpoch: Number(issue.claimEpoch ?? 0),
          status: issue.status,
        });
      }
    } else if (token !== undefined || !epochMatches) {
      throw conflict("claim_lost", {
        code: "claim_lost",
        currentEpoch: Number(issue.claimEpoch ?? 0),
        status: issue.status,
      });
    }

    let finalChannel = sourceChannel;
    if (input.channel !== undefined) {
      finalChannel = await ensureChannel(tx, issue.companyId, actor, {
        path: input.channel,
      });
    }

    let nextKvLabels = (issue.kvLabels ?? {}) as Record<string, string>;
    let labelsChanged = false;
    if (
      input.labels !== undefined ||
      (input.unsetLabels && input.unsetLabels.length > 0) ||
      input.ifLabels !== undefined
    ) {
      const applied = applyKvLabelMutation(nextKvLabels, {
        ...(input.labels ? { set: input.labels } : {}),
        ...(input.unsetLabels ? { unset: input.unsetLabels } : {}),
        ...(input.ifLabels ? { if: input.ifLabels } : {}),
      });
      if (!applied.ok) {
        throw conflict("label_conflict", {
          code: "label_conflict",
          conflictingKeys: applied.conflictingKeys,
        });
      }
      nextKvLabels = applied.labels;
      labelsChanged = true;
    }

    let nextAssigneeAgentId = issue.assigneeAgentId;
    let nextAssigneeUserId = issue.assigneeUserId;
    if (input.unassign || input.assignee === null) {
      nextAssigneeAgentId = null;
      nextAssigneeUserId = null;
    } else if (input.assignee !== undefined) {
      nextAssigneeAgentId = await resolveAssigneeAgent(tx, issue.companyId, {
        for: input.assignee,
      });
      nextAssigneeUserId = null;
    }

    let nextResultSchemaRef = issue.resultSchemaRef;
    if (input.resultSchema !== undefined) {
      if (input.resultSchema === null) {
        nextResultSchemaRef = null;
      } else {
        const verified = await assertSchemaExists(
          tx as unknown as Db,
          issue.companyId,
          input.resultSchema,
        );
        nextResultSchemaRef = verified;
      }
    }

    const nextStatus: IssueStatus = input.status ?? "todo";
    const now = new Date();
    if (hadActiveLease) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
    }

    const nextEpoch = hadActiveLease
      ? Number(issue.claimEpoch ?? 0) + 1
      : Number(issue.claimEpoch ?? 0);

    const [updated] = await tx
      .update(issues)
      .set({
        status: nextStatus,
        channelId: finalChannel ? finalChannel.id : issue.channelId,
        ...(labelsChanged ? { kvLabels: nextKvLabels } : {}),
        assigneeAgentId: nextAssigneeAgentId,
        assigneeUserId: nextAssigneeUserId,
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        resultSchemaRef: nextResultSchemaRef,
        ...(hadActiveLease
          ? {
              claimEpoch: nextEpoch,
              claimTokenHash: null,
              claimLeasedAt: null,
              claimLeaseExpiresAt: null,
              claimHolderAgentId: null,
              claimHolderUserId: null,
              claimHolderProfile: null,
              claimAttemptCount: Math.max(0, (issue.claimAttemptCount ?? 0) - 1),
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(issues.id, issue.id))
      .returning();

    if (finalChannel && finalChannel.id !== issue.channelId) {
      await tx
        .update(channels)
        .set({ lastActivityAt: now, updatedAt: now })
        .where(eq(channels.id, finalChannel.id));
    }

    if (input.comment?.trim()) {
      await tx.insert(issueComments).values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.comment.trim(),
        ...commentAuthorFields(actor),
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      ...activityActorFields(actor),
      action: "issue.handed_off",
      entityType: "issue",
      entityId: updated!.id,
      details: {
        fromChannel: sourceChannel?.path ?? null,
        toChannel: finalChannel?.path ?? null,
        status: nextStatus,
        assigneeAgentId: nextAssigneeAgentId,
      },
    });

    const events: BoardEventView[] = [];
    const handoffEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.handed_off",
      channelId: updated!.channelId,
      channelPath: finalChannel?.path ?? null,
      issueId: updated!.id,
      identifier: updated!.identifier ?? updated!.id,
      actor,
      payload: {
        fromChannel: sourceChannel?.path ?? null,
        toChannel: finalChannel?.path ?? null,
        status: nextStatus,
        assigneeAgentId: nextAssigneeAgentId,
        kvLabels: updated!.kvLabels ?? {},
      },
    });
    events.push(handoffEvent);

    if (nextStatus === "todo" && nextAssigneeAgentId === null && nextAssigneeUserId === null) {
      const readyEvent = await appendBoardEvent(tx, {
        companyId: issue.companyId,
        type: "task.ready",
        channelId: updated!.channelId,
        channelPath: finalChannel?.path ?? null,
        issueId: updated!.id,
        identifier: updated!.identifier ?? updated!.id,
        actor,
        payload: {
          kvLabels: updated!.kvLabels ?? {},
        },
      });
      events.push(readyEvent);
    }

    const view = await loadHeadlessIssueView(
      tx,
      updated!.id,
      events[events.length - 1]!.cursor,
    );

    return {
      view,
      events,
      nextAssigneeAgentId,
      nextStatus,
      channelId: updated!.channelId,
      channelPath: finalChannel?.path ?? null,
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }

  if (committed.nextAssigneeAgentId && committed.nextStatus === "todo") {
    await wakeAssignedAgent(opts?.heartbeat, {
      issueId: committed.view.id,
      assigneeAgentId: committed.nextAssigneeAgentId,
      reason: "issue_handed_off",
      actor,
      channelPath: committed.channelPath,
    });
  } else if (
    committed.nextAssigneeAgentId === null &&
    committed.nextStatus === "todo" &&
    committed.channelId
  ) {
    await dispatchManagedChannelPool(db, actor.companyId, committed.channelId, {
      heartbeat: opts?.heartbeat,
      actor,
    });
  }

  return committed.view;
}

export async function cancelTask(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  headerToken?: string,
): Promise<HeadlessIssueView> {
  enforceHeadlessScopes(actor, { action: "tasks.cancel" });
  const parsed = TaskCancelSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const token = extractClaimToken(input.claimToken, headerToken);

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    const { channel: targetChannel } = await assertIssueChannelScopeAccess(
      tx,
      issue,
      actor,
    );

    const hadActiveLease = issue.claimTokenHash !== null;
    if (hadActiveLease && !input.force) {
      const epochMatches =
        input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
      if (!verifyClaimToken(issue.claimTokenHash, token) || !epochMatches) {
        throw conflict(
          "Task has an active lease held by another worker; pass --force to cancel anyway",
          {
            code: "task_claimed",
            currentEpoch: Number(issue.claimEpoch ?? 0),
          },
        );
      }
    }

    const now = new Date();
    if (hadActiveLease) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
    }

    const [updated] = await tx
      .update(issues)
      .set({
        status: "cancelled",
        cancelledAt: now,
        ...(hadActiveLease
          ? {
              claimEpoch: Number(issue.claimEpoch ?? 0) + 1,
              claimTokenHash: null,
              claimLeasedAt: null,
              claimLeaseExpiresAt: null,
              claimHolderAgentId: null,
              claimHolderUserId: null,
              claimHolderProfile: null,
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(issues.id, issue.id))
      .returning();

    if (input.reason?.trim()) {
      await tx.insert(issueComments).values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.reason.trim(),
        ...commentAuthorFields(actor),
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      ...activityActorFields(actor),
      action: "issue.cancelled",
      entityType: "issue",
      entityId: updated!.id,
      details: {
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      },
    });

    const event = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.cancelled",
      channelId: updated!.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: updated!.id,
      identifier: updated!.identifier ?? updated!.id,
      actor,
      payload: {
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        kvLabels: updated!.kvLabels ?? {},
      },
    });

    const view = await loadHeadlessIssueView(tx, updated!.id, event.cursor);
    return { view, event };
  });

  publishCommittedBoardEvent(committed.event);
  return committed.view;
}

export async function reopenTask(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts?: { heartbeat?: ReturnType<typeof heartbeatService> },
): Promise<HeadlessIssueView> {
  enforceHeadlessScopes(actor, { action: "tasks.reopen" });
  const parsed = TaskReopenSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const targetStatus = input.status ?? "todo";

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    const { channel: targetChannel } = await assertIssueChannelScopeAccess(
      tx,
      issue,
      actor,
    );

    if (issue.claimTokenHash !== null) {
      throw conflict("Cannot reopen a task that currently holds an active lease", {
        code: "task_claimed",
        status: issue.status,
      });
    }

    const now = new Date();
    const [updated] = await tx
      .update(issues)
      .set({
        status: targetStatus,
        completedAt: null,
        cancelledAt: null,
        updatedAt: now,
      })
      .where(eq(issues.id, issue.id))
      .returning();

    if (input.comment?.trim()) {
      await tx.insert(issueComments).values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.comment.trim(),
        ...commentAuthorFields(actor),
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      ...activityActorFields(actor),
      action: "issue.reopened",
      entityType: "issue",
      entityId: updated!.id,
      details: {
        previousStatus: issue.status,
        status: targetStatus,
      },
    });

    const events: BoardEventView[] = [];
    const reopenEvent = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.reopened",
      channelId: updated!.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: updated!.id,
      identifier: updated!.identifier ?? updated!.id,
      actor,
      payload: {
        previousStatus: issue.status,
        status: targetStatus,
        kvLabels: updated!.kvLabels ?? {},
      },
    });
    events.push(reopenEvent);

    if (targetStatus === "todo" && !updated!.assigneeAgentId && !updated!.assigneeUserId) {
      const readyEvent = await appendBoardEvent(tx, {
        companyId: issue.companyId,
        type: "task.ready",
        channelId: updated!.channelId,
        channelPath: targetChannel?.path ?? null,
        issueId: updated!.id,
        identifier: updated!.identifier ?? updated!.id,
        actor,
        payload: {
          kvLabels: updated!.kvLabels ?? {},
        },
      });
      events.push(readyEvent);
    }

    const view = await loadHeadlessIssueView(
      tx,
      updated!.id,
      events[events.length - 1]!.cursor,
    );
    return {
      view,
      events,
      channelId: updated!.channelId,
      assigneeAgentId: updated!.assigneeAgentId,
      channelPath: targetChannel?.path ?? null,
    };
  });

  for (const ev of committed.events) {
    publishCommittedBoardEvent(ev);
  }

  if (targetStatus === "todo") {
    if (committed.assigneeAgentId) {
      await wakeAssignedAgent(opts?.heartbeat, {
        issueId: committed.view.id,
        assigneeAgentId: committed.assigneeAgentId,
        reason: "issue_reopened",
        actor,
        channelPath: committed.channelPath,
      });
    } else if (committed.channelId) {
      await dispatchManagedChannelPool(db, actor.companyId, committed.channelId, {
        heartbeat: opts?.heartbeat,
        actor,
      });
    }
  }

  return committed.view;
}

async function loadDependenciesView(
  dbOrTx: DbOrTx,
  issue: typeof issues.$inferSelect,
  cursor: string,
): Promise<TaskDependenciesView> {
  const [incoming, outgoing] = await Promise.all([
    dbOrTx
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.issueId))
      .where(
        and(
          eq(issueRelations.companyId, issue.companyId),
          eq(issueRelations.relatedIssueId, issue.id),
          eq(issueRelations.type, "blocks"),
        ),
      ),
    dbOrTx
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
      .where(
        and(
          eq(issueRelations.companyId, issue.companyId),
          eq(issueRelations.issueId, issue.id),
          eq(issueRelations.type, "blocks"),
        ),
      ),
  ]);

  const mapItem = (row: {
    id: string;
    identifier: string | null;
    title: string;
    status: string;
  }): TaskDependencyItemView => ({
    id: row.id,
    identifier: row.identifier ?? row.id,
    title: row.title,
    status: row.status as IssueStatus,
  });

  return {
    issueId: issue.id,
    identifier: issue.identifier ?? issue.id,
    status: issue.status as IssueStatus,
    blockedBy: incoming.map(mapItem),
    blocks: outgoing.map(mapItem),
    cursor,
  };
}

async function wouldIntroduceDependencyCycle(
  tx: DbOrTx,
  companyId: string,
  targetIssueId: string,
  candidateBlockerIds: string[],
): Promise<boolean> {
  // Adding edge: blocker -> targetIssueId.
  // A cycle exists iff targetIssueId can already reach any candidateBlocker via existing `blocks` edges.
  const targetSet = new Set(candidateBlockerIds);
  if (targetSet.has(targetIssueId)) return true;

  const visited = new Set<string>([targetIssueId]);
  let frontier: string[] = [targetIssueId];

  while (frontier.length > 0) {
    const rows = await tx
      .select({ relatedIssueId: issueRelations.relatedIssueId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          inArray(issueRelations.issueId, frontier),
          eq(issueRelations.type, "blocks"),
        ),
      );
    const nextFrontier: string[] = [];
    for (const row of rows) {
      if (targetSet.has(row.relatedIssueId)) return true;
      if (!visited.has(row.relatedIssueId)) {
        visited.add(row.relatedIssueId);
        nextFrontier.push(row.relatedIssueId);
      }
    }
    frontier = nextFrontier;
  }

  return false;
}

export async function listTaskDependencies(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
): Promise<TaskDependenciesView> {
  enforceHeadlessScopes(actor, { action: "read" });
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)))
    .limit(1);
  if (!issue) {
    throw notFound("Issue not found");
  }
  await assertIssueChannelScopeAccess(db, issue, actor);
  const cursor = await getLatestCompanyEventCursor(db, issue.companyId);
  return loadDependenciesView(db, issue, cursor);
}

export async function mutateTaskDependencies(
  db: Db,
  issueId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  headerToken?: string,
): Promise<TaskDependenciesView> {
  enforceHeadlessScopes(actor, { action: "tasks.dependencies" });
  const parsed = TaskDependenciesMutationSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const token = extractClaimToken(input.claimToken, headerToken);

  const committed = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM issues WHERE id = ${issueId} AND company_id = ${actor.companyId} FOR UPDATE`,
    );
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, actor.companyId)));
    if (!issue) {
      throw notFound("Issue not found");
    }

    const { channel: targetChannel } = await assertIssueChannelScopeAccess(
      tx,
      issue,
      actor,
    );

    const addIds: string[] = [];
    for (const ref of input.add ?? []) {
      const dep = await resolveIssueByIdOrIdentifier(tx, ref, issue.companyId);
      if (dep.id === issue.id) {
        throw badRequest("A task cannot depend on itself", {
          code: "cyclic_dependencies",
        });
      }
      addIds.push(dep.id);
    }

    const removeIds: string[] = [];
    for (const ref of input.remove ?? []) {
      const dep = await resolveIssueByIdOrIdentifier(tx, ref, issue.companyId);
      removeIds.push(dep.id);
    }

    if (addIds.length > 0) {
      const hasCycle = await wouldIntroduceDependencyCycle(
        tx,
        issue.companyId,
        issue.id,
        addIds,
      );
      if (hasCycle) {
        throw badRequest("Adding dependency would create a cycle", {
          code: "cyclic_dependencies",
        });
      }

      await tx
        .insert(issueRelations)
        .values(
          Array.from(new Set(addIds)).map((blockerId) => ({
            companyId: issue.companyId,
            issueId: blockerId,
            relatedIssueId: issue.id,
            type: "blocks" as const,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.agentId ? null : (actor.userId ?? null),
          })),
        )
        .onConflictDoNothing();
    }

    if (removeIds.length > 0) {
      await tx
        .delete(issueRelations)
        .where(
          and(
            eq(issueRelations.companyId, issue.companyId),
            eq(issueRelations.relatedIssueId, issue.id),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.issueId, removeIds),
          ),
        );
    }

    let currentIssue = issue;
    if (input.releaseLease && issue.claimTokenHash !== null) {
      const epochMatches =
        input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
      if (
        issue.status !== "in_progress" ||
        !verifyClaimToken(issue.claimTokenHash, token) ||
        !epochMatches
      ) {
        throw conflict("claim_lost", {
          code: "claim_lost",
          currentEpoch: Number(issue.claimEpoch ?? 0),
          status: issue.status,
        });
      }

      const now = new Date();
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.claimLeaseExpiry, issue.id);
      const [updated] = await tx
        .update(issues)
        .set({
          status: "todo",
          claimEpoch: Number(issue.claimEpoch ?? 0) + 1,
          claimTokenHash: null,
          claimLeasedAt: null,
          claimLeaseExpiresAt: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimHolderProfile: null,
          claimAttemptCount: Math.max(0, (issue.claimAttemptCount ?? 0) - 1),
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id))
        .returning();
      currentIssue = updated!;
    }

    if (input.comment?.trim()) {
      await tx.insert(issueComments).values({
        companyId: issue.companyId,
        issueId: issue.id,
        body: input.comment.trim(),
        ...commentAuthorFields(actor),
      });
    }

    await tx.insert(activityLog).values({
      companyId: issue.companyId,
      ...activityActorFields(actor),
      action: "issue.dependencies_changed",
      entityType: "issue",
      entityId: issue.id,
      details: {
        added: addIds,
        removed: removeIds,
        releasedLease: Boolean(input.releaseLease && issue.claimTokenHash !== null),
      },
    });

    const event = await appendBoardEvent(tx, {
      companyId: issue.companyId,
      type: "task.dependencies_changed",
      channelId: currentIssue.channelId,
      channelPath: targetChannel?.path ?? null,
      issueId: currentIssue.id,
      identifier: currentIssue.identifier ?? currentIssue.id,
      actor,
      payload: {
        added: addIds,
        removed: removeIds,
        status: currentIssue.status,
      },
    });

    const view = await loadDependenciesView(tx, currentIssue, event.cursor);
    return { view, event };
  });

  publishCommittedBoardEvent(committed.event);
  return committed.view;
}
