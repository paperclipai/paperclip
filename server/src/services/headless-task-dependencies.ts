import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  channels,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  TaskDependenciesMutationSchema,
  type IssueStatus,
  type TaskDependenciesView,
  type TaskDependencyItemView,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { prepareIssueCommentInsert } from "./issue-comment-writes.js";
import {
  allowsUnchanneledScope,
  appendBoardEvent,
  assertIssueChannelScopeAccess,
  canAccessChannel,
  enforceHeadlessScopes,
  getLatestCompanyEventCursor,
  publishCommittedBoardEvent,
  resolveIssueByIdOrIdentifier,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import { extractClaimToken, verifyClaimToken } from "./headless-task-queue.js";

function activityActorFields(actor: HeadlessActorContext) {
  return {
    actorType: actor.principalType === "agent" ? ("agent" as const) : ("user" as const),
    actorId:
      actor.principalType === "agent"
        ? actor.agentId ?? "unknown-agent"
        : actor.userId ?? "board",
    agentId: actor.agentId ?? null,
    apiKeyId: actor.keyId ?? null,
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

function isChannelAllowedByScopes(
  actor: Pick<HeadlessActorContext, "scopes" | "keyScope">,
  channelPath: string,
): boolean {
  try {
    enforceHeadlessScopes(actor, { channelPath });
    return true;
  } catch {
    return false;
  }
}

function toAuthorizationActor(actor: HeadlessActorContext): AuthorizationActor {
  if (actor.principalType === "agent" && actor.agentId) {
    return {
      type: "agent",
      agentId: actor.agentId,
      companyId: actor.companyId,
    };
  }
  if (actor.principalType === "local_trusted") {
    return {
      type: "board",
      userId: actor.userId ?? "local-board",
      source: "local_implicit",
      isInstanceAdmin: true,
    };
  }
  return {
    type: "board",
    userId: actor.userId ?? "unknown-user",
    source: "session",
    isInstanceAdmin: actor.isInstanceAdmin,
  };
}

async function canReadDependencyIssue(
  dbOrTx: DbOrTx,
  actor: HeadlessActorContext,
  companyId: string,
  row: {
    id: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  },
): Promise<boolean> {
  const decision = await authorizationService(dbOrTx as unknown as Db).decide({
    action: "issue:read",
    actor: toAuthorizationActor(actor),
    resource: {
      type: "issue",
      companyId,
      issueId: row.id,
      projectId: row.projectId,
      parentIssueId: row.parentId,
      assigneeAgentId: row.assigneeAgentId,
      assigneeUserId: row.assigneeUserId,
    },
    scope: { companyId },
  });
  return decision.allowed;
}

async function filterVisibleDependencyItems(
  dbOrTx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  rows: Array<{
    id: string;
    identifier: string | null;
    title: string;
    status: string;
    channelId: string | null;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  }>,
): Promise<TaskDependencyItemView[]> {
  if (rows.length === 0) return [];

  const channelIds = Array.from(
    new Set(rows.map((r) => r.channelId).filter((id): id is string => Boolean(id))),
  );
  const channelMap = new Map<string, typeof channels.$inferSelect>();
  if (channelIds.length > 0) {
    const chRows = await dbOrTx
      .select()
      .from(channels)
      .where(inArray(channels.id, channelIds));
    for (const ch of chRows) {
      channelMap.set(ch.id, ch);
    }
  }

  const unchanneledAllowed = allowsUnchanneledScope(actor);
  const visible: TaskDependencyItemView[] = [];
  for (const row of rows) {
    if (row.channelId) {
      const ch = channelMap.get(row.channelId);
      if (ch) {
        if (!isChannelAllowedByScopes(actor, ch.path)) continue;
        if (!(await canAccessChannel(dbOrTx, ch, actor))) continue;
      }
    } else if (!unchanneledAllowed) {
      continue;
    }
    if (!(await canReadDependencyIssue(dbOrTx, actor, companyId, row))) {
      continue;
    }
    visible.push({
      id: row.id,
      identifier: row.identifier ?? row.id,
      title: row.title,
      status: row.status as IssueStatus,
    });
  }
  return visible;
}

async function loadDependenciesView(
  dbOrTx: DbOrTx,
  issue: typeof issues.$inferSelect,
  actor: HeadlessActorContext,
  cursor: string,
): Promise<TaskDependenciesView> {
  const [incoming, outgoing] = await Promise.all([
    dbOrTx
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        channelId: issues.channelId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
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
        channelId: issues.channelId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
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

  const [blockedBy, blocks] = await Promise.all([
    filterVisibleDependencyItems(dbOrTx, issue.companyId, actor, incoming),
    filterVisibleDependencyItems(dbOrTx, issue.companyId, actor, outgoing),
  ]);

  return {
    issueId: issue.id,
    identifier: issue.identifier ?? issue.id,
    status: issue.status as IssueStatus,
    blockedBy,
    blocks,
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
  return loadDependenciesView(db, issue, actor, cursor);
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

  // Resolve and authorize bounded, deduplicated dependency references BEFORE
  // taking the company-wide dependency advisory lock so per-element lookups
  // and authorization checks never hold the lock.
  const uniqueAddRefs = Array.from(new Set((input.add ?? []).map((r) => r.trim()).filter(Boolean)));
  const uniqueRemoveRefs = Array.from(
    new Set((input.remove ?? []).map((r) => r.trim()).filter(Boolean)),
  );

  const addIds: string[] = [];
  for (const ref of uniqueAddRefs) {
    const dep = await resolveIssueByIdOrIdentifier(db, ref, actor.companyId);
    await assertIssueChannelScopeAccess(db, dep, actor);
    if (!(await canReadDependencyIssue(db, actor, actor.companyId, dep))) {
      throw notFound(`Issue '${ref}' not found`);
    }
    if (dep.id === issueId) {
      throw badRequest("A task cannot depend on itself", {
        code: "cyclic_dependencies",
      });
    }
    addIds.push(dep.id);
  }

  const removeIds: string[] = [];
  for (const ref of uniqueRemoveRefs) {
    const dep = await resolveIssueByIdOrIdentifier(db, ref, actor.companyId);
    await assertIssueChannelScopeAccess(db, dep, actor);
    if (!(await canReadDependencyIssue(db, actor, actor.companyId, dep))) {
      throw notFound(`Issue '${ref}' not found`);
    }
    removeIds.push(dep.id);
  }

  const committed = await db.transaction(async (tx) => {
    // Serialize company dependency graph mutations before locking/checking cycles
    // so concurrent requests on different target issues cannot create a cycle.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.companyId}:issue_deps`}, 0))`,
    );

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

    const epochMatches =
      input.claimEpoch === undefined || Number(issue.claimEpoch ?? 0) === input.claimEpoch;
    const hadActiveLease = issue.claimTokenHash !== null;
    if (hadActiveLease) {
      if (input.releaseLease || token !== undefined || input.claimEpoch !== undefined) {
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
      }
    } else if (token !== undefined || !epochMatches) {
      // Reject stale supplied credentials even when no lease currently exists,
      // while allowing `releaseLease: true` with no credentials on an unclaimed task.
      throw conflict("claim_lost", {
        code: "claim_lost",
        currentEpoch: Number(issue.claimEpoch ?? 0),
        status: issue.status,
      });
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
      if (issue.channelId) {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.managedChannelPools, issue.channelId);
      }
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
      const insertComment = await prepareIssueCommentInsert(tx, issue.companyId);
      await insertComment.values({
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

    const view = await loadDependenciesView(tx, currentIssue, actor, event.cursor);
    return { view, event };
  });

  publishCommittedBoardEvent(committed.event);
  return committed.view;
}
