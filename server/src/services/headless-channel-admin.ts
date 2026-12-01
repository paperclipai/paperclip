import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channelAccessMembers,
  channels,
  companyMemberships,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  channelMemberInputSchema,
  channelQueueConfigSchema,
  isUuidLike,
  updateChannelInputSchema,
  type ChannelMemberView,
  type ChannelQueueConfig,
  type ChannelView,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../errors.js";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import type { heartbeatService } from "./heartbeat.js";
import {
  buildChannelViews,
  normalizeChannelPathOrThrow,
  resolveAssigneeAgent,
} from "./headless-channels.js";
import {
  appendBoardEvent,
  assertChannelAccess,
  enforceHeadlessScopes,
  publishCommittedBoardEvent,
  resolveProjectReference,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";

function activityActorFields(actor: HeadlessActorContext) {
  return {
    actorType: actor.principalType === "agent" ? ("agent" as const) : ("user" as const),
    actorId:
      actor.principalType === "agent"
        ? actor.agentId ?? "unknown-agent"
        : actor.userId ?? "local-board",
    agentId: actor.agentId ?? null,
    responsibleUserIdOverride: actor.responsibleUserId ?? null,
  };
}

export async function resolveChannelByIdOrPath(
  dbOrTx: DbOrTx,
  companyId: string,
  channelRef: string,
): Promise<typeof channels.$inferSelect> {
  const trimmed = channelRef.trim();
  if (!trimmed) {
    throw badRequest("Channel path or ID is required");
  }
  if (isUuidLike(trimmed)) {
    const [byId] = await dbOrTx
      .select()
      .from(channels)
      .where(and(eq(channels.companyId, companyId), eq(channels.id, trimmed)))
      .limit(1);
    if (byId) return byId;
  }

  const normalized = normalizeChannelPathOrThrow(trimmed, {
    allowSubtreePrefix: false,
  });
  const [byPath] = await dbOrTx
    .select()
    .from(channels)
    .where(and(eq(channels.companyId, companyId), eq(channels.path, normalized.path)))
    .limit(1);

  if (!byPath) {
    throw notFound(`Channel '${normalized.path}' not found`, {
      error: "channel_not_found",
      code: "channel_not_found",
    });
  }
  return byPath;
}

async function assertCanManageChannel(
  dbOrTx: DbOrTx,
  companyId: string,
  channel: typeof channels.$inferSelect,
  actor: HeadlessActorContext,
): Promise<void> {
  enforceHeadlessScopes(actor, {
    action: "channels.manage",
    channelPath: channel.path,
  });
  await assertChannelAccess(dbOrTx, channel, actor);

  const isOwnerOrCreator =
    actor.isInstanceAdmin ||
    actor.principalType === "local_trusted" ||
    (Boolean(actor.userId) && channel.createdByUserId === actor.userId) ||
    (Boolean(actor.agentId) && channel.createdByAgentId === actor.agentId);
  let canManage = isOwnerOrCreator;

  if (!canManage && actor.userId && actor.principalType === "user") {
    const [membership] = await dbOrTx
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
          inArray(companyMemberships.membershipRole, ["owner", "admin"]),
        ),
      )
      .limit(1);
    canManage = Boolean(membership);
  }

  if (!canManage) {
    throw forbidden(
      "Only the channel creator or a company admin can update channel settings or membership",
      { code: "channel_manage_denied" },
    );
  }
}

export async function updateChannel(
  db: Db,
  companyId: string,
  channelRef: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
  opts?: { heartbeat?: ReturnType<typeof heartbeatService> },
): Promise<ChannelView> {
  const parsed = updateChannelInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
      {
        error: "validation_error",
        code: "validation_error",
        issues: parsed.error.issues,
      },
    );
  }
  const input = parsed.data;

  const publications: ActivityPublication[] = [];
  const committed = await db.transaction(async (tx) => {
    const resolved = await resolveChannelByIdOrPath(tx, companyId, channelRef);
    await tx.execute(
      sql`SELECT id FROM channels WHERE id = ${resolved.id} AND company_id = ${companyId} FOR UPDATE`,
    );
    const [existing] = await tx
      .select()
      .from(channels)
      .where(and(eq(channels.id, resolved.id), eq(channels.companyId, companyId)))
      .limit(1);
    if (!existing) {
      throw notFound(`Channel '${channelRef}' not found`);
    }

    await assertCanManageChannel(tx, companyId, existing, actor);

    const updates: Partial<typeof channels.$inferInsert> = {};
    if (input.description !== undefined) {
      updates.description = input.description;
    }
    if (input.defaultProjectId !== undefined) {
      updates.defaultProjectId =
        input.defaultProjectId === null
          ? null
          : await resolveProjectReference(tx, companyId, input.defaultProjectId, actor);
    }

    if (input.queueConfig !== undefined || input.managedPool !== undefined) {
      let nextQueueConfig: ChannelQueueConfig =
        input.queueConfig === null
          ? {}
          : input.queueConfig !== undefined
            ? { ...(existing.queueConfig ?? {}), ...input.queueConfig }
            : { ...(existing.queueConfig ?? {}) };

      if (input.managedPool !== undefined) {
        if (input.managedPool === null) {
          const { managedPool: _removed, ...rest } = nextQueueConfig;
          nextQueueConfig = rest;
        } else {
          const resolvedAgentId = await resolveAssigneeAgent(tx, companyId, {
            for: input.managedPool.agent,
          });
          if (!resolvedAgentId) {
            throw notFound(`Agent '${input.managedPool.agent}' not found`);
          }
          nextQueueConfig = {
            ...nextQueueConfig,
            managedPool: {
              agentId: resolvedAgentId,
              maxConcurrency: input.managedPool.maxConcurrency,
            },
          };
        }
      }

      const validatedQc = channelQueueConfigSchema.safeParse(nextQueueConfig);
      if (!validatedQc.success) {
        throw badRequest(
          validatedQc.error.issues
            .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
            .join("; "),
          {
            error: "validation_error",
            code: "validation_error",
            issues: validatedQc.error.issues,
          },
        );
      }
      updates.queueConfig = validatedQc.data;
    }

    const now = new Date();
    if (input.archived !== undefined) {
      updates.archivedAt = input.archived ? (existing.archivedAt ?? now) : null;
    }
    updates.updatedAt = now;

    const effectiveQueueConfig =
      (updates.queueConfig as ChannelQueueConfig | undefined) ?? existing.queueConfig;
    const effectiveArchivedAt =
      updates.archivedAt !== undefined ? updates.archivedAt : existing.archivedAt;
    if (effectiveQueueConfig?.managedPool && !effectiveArchivedAt) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.managedChannelPools, existing.id);
    }

    const [updated] = await tx
      .update(channels)
      .set(updates)
      .where(eq(channels.id, existing.id))
      .returning();

    await logActivity(
      tx as unknown as Db,
      {
        companyId,
        ...activityActorFields(actor),
        action: "channel.updated",
        entityType: "channel",
        entityId: updated!.id,
        details: {
          path: updated!.path,
          archived: Boolean(updated!.archivedAt),
          hasManagedPool: Boolean(updated!.queueConfig?.managedPool),
        },
      },
      publications,
    );

    const views = await buildChannelViews(tx, companyId, [updated!]);
    return { view: views[0]!, channel: updated! };
  });

  for (const pub of publications) {
    publishActivity(pub);
  }

  if (
    committed.channel.queueConfig?.managedPool &&
    !committed.channel.archivedAt &&
    opts?.heartbeat
  ) {
    await dispatchManagedChannelPool(db, companyId, committed.channel.id, {
      heartbeat: opts.heartbeat,
      actor,
    });
  }

  return committed.view;
}

export async function listChannelMembers(
  db: Db,
  companyId: string,
  channelRef: string,
  actor: HeadlessActorContext,
): Promise<ChannelMemberView[]> {
  const ch = await resolveChannelByIdOrPath(db, companyId, channelRef);
  enforceHeadlessScopes(actor, {
    action: "read",
    channelPath: ch.path,
  });
  await assertChannelAccess(db, ch, actor);

  const rows = await db
    .select()
    .from(channelAccessMembers)
    .where(
      and(
        eq(channelAccessMembers.companyId, companyId),
        eq(channelAccessMembers.channelId, ch.id),
      ),
    );

  const agentIds = rows
    .filter((r) => r.subjectType === "agent")
    .map((r) => r.subjectId);
  const agentNameMap = new Map<string, string>();
  if (agentIds.length > 0) {
    const agentRows = await db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)));
    for (const a of agentRows) {
      agentNameMap.set(a.id, a.name);
    }
  }

  return rows.map((r) => ({
    id: r.id,
    channelId: r.channelId,
    subjectType: r.subjectType === "agent" ? "agent" : "user",
    subjectId: r.subjectId,
    displayName:
      r.subjectType === "agent" ? (agentNameMap.get(r.subjectId) ?? null) : null,
    createdAt: r.createdAt.toISOString(),
  }));
}

async function resolveChannelMemberTarget(
  dbOrTx: DbOrTx,
  companyId: string,
  input: {
    agent?: string;
    userId?: string;
    subjectType?: "user" | "agent";
    subjectId?: string;
  },
): Promise<{ subjectType: "user" | "agent"; subjectId: string; displayName: string | null }> {
  if (input.agent) {
    const agentId = await resolveAssigneeAgent(dbOrTx, companyId, {
      for: input.agent,
    });
    if (!agentId) {
      throw notFound(`Agent '${input.agent}' not found`);
    }
    const [agentRow] = await dbOrTx
      .select({ name: agents.name })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    return {
      subjectType: "agent",
      subjectId: agentId,
      displayName: agentRow?.name ?? null,
    };
  }
  if (input.userId) {
    return { subjectType: "user", subjectId: input.userId.trim(), displayName: null };
  }
  if (input.subjectType && input.subjectId) {
    if (input.subjectType === "agent") {
      const agentId = await resolveAssigneeAgent(dbOrTx, companyId, {
        for: input.subjectId,
      });
      if (!agentId) {
        throw notFound(`Agent '${input.subjectId}' not found`);
      }
      const [agentRow] = await dbOrTx
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, agentId))
        .limit(1);
      return {
        subjectType: "agent",
        subjectId: agentId,
        displayName: agentRow?.name ?? null,
      };
    }
    return {
      subjectType: "user",
      subjectId: input.subjectId.trim(),
      displayName: null,
    };
  }
  throw badRequest("Provide 'agent', 'userId', or both 'subjectType' and 'subjectId'");
}

export async function addChannelMember(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
): Promise<ChannelMemberView> {
  const parsed = channelMemberInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const publications: ActivityPublication[] = [];

  const view = await db.transaction(async (tx) => {
    const ch = await resolveChannelByIdOrPath(tx, companyId, input.channel);
    await assertCanManageChannel(tx, companyId, ch, actor);

    const target = await resolveChannelMemberTarget(tx, companyId, input);
    const [inserted] = await tx
      .insert(channelAccessMembers)
      .values({
        companyId,
        channelId: ch.id,
        subjectType: target.subjectType,
        subjectId: target.subjectId,
      })
      .onConflictDoNothing({
        target: [
          channelAccessMembers.channelId,
          channelAccessMembers.subjectType,
          channelAccessMembers.subjectId,
        ],
      })
      .returning();

    const row =
      inserted ??
      (
        await tx
          .select()
          .from(channelAccessMembers)
          .where(
            and(
              eq(channelAccessMembers.channelId, ch.id),
              eq(channelAccessMembers.subjectType, target.subjectType),
              eq(channelAccessMembers.subjectId, target.subjectId),
            ),
          )
          .limit(1)
      )[0]!;

    await logActivity(
      tx as unknown as Db,
      {
        companyId,
        ...activityActorFields(actor),
        action: "channel.member_added",
        entityType: "channel",
        entityId: ch.id,
        details: {
          path: ch.path,
          subjectType: target.subjectType,
          subjectId: target.subjectId,
        },
      },
      publications,
    );

    return {
      id: row.id,
      channelId: row.channelId,
      subjectType: row.subjectType === "agent" ? ("agent" as const) : ("user" as const),
      subjectId: row.subjectId,
      displayName: target.displayName,
      createdAt: row.createdAt.toISOString(),
    };
  });

  for (const pub of publications) {
    publishActivity(pub);
  }
  return view;
}

export async function removeChannelMember(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawInput: unknown,
): Promise<{ removed: boolean }> {
  const parsed = channelMemberInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
    );
  }
  const input = parsed.data;
  const publications: ActivityPublication[] = [];

  const removed = await db.transaction(async (tx) => {
    const ch = await resolveChannelByIdOrPath(tx, companyId, input.channel);
    await assertCanManageChannel(tx, companyId, ch, actor);

    const target = await resolveChannelMemberTarget(tx, companyId, input);
    const deleted = await tx
      .delete(channelAccessMembers)
      .where(
        and(
          eq(channelAccessMembers.companyId, companyId),
          eq(channelAccessMembers.channelId, ch.id),
          eq(channelAccessMembers.subjectType, target.subjectType),
          eq(channelAccessMembers.subjectId, target.subjectId),
        ),
      )
      .returning({ id: channelAccessMembers.id });

    if (deleted.length > 0) {
      await logActivity(
        tx as unknown as Db,
        {
          companyId,
          ...activityActorFields(actor),
          action: "channel.member_removed",
          entityType: "channel",
          entityId: ch.id,
          details: {
            path: ch.path,
            subjectType: target.subjectType,
            subjectId: target.subjectId,
          },
        },
        publications,
      );
    }

    return deleted.length > 0;
  });

  for (const pub of publications) {
    publishActivity(pub);
  }
  return { removed };
}

/**
 * Event-driven managed pool auto-dispatcher (zero idle polling).
 * When a channel has `queueConfig.managedPool = { agentId, maxConcurrency }`,
 * assigns up to `maxConcurrency - activeCount` ready unassigned tasks in that
 * channel to the managed pool agent and wakes it via `heartbeat.wakeup`.
 */
export async function dispatchManagedChannelPool(
  db: Db,
  companyId: string,
  channelId: string,
  opts: {
    heartbeat?: ReturnType<typeof heartbeatService>;
    actor?: HeadlessActorContext;
  },
): Promise<{ dispatchedIssueIds: string[] }> {
  const assignedInTx = await db.transaction(async (tx) => {
    // Lock the channel row FIRST, then reload channel settings and pool agent
    // under the lock so concurrent updates/archivals/pool removals are never overwritten
    // and concurrent dispatchers cannot exceed maxConcurrency.
    await tx.execute(
      sql`SELECT id FROM channels WHERE id = ${channelId} AND company_id = ${companyId} FOR UPDATE`,
    );

    const [ch] = await tx
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.companyId, companyId),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);

    const pool = ch?.queueConfig?.managedPool;
    if (!ch || !pool) {
      return {
        items: [] as Array<{ id: string; identifier: string }>,
        events: [],
        channel: null as typeof channels.$inferSelect | null,
        poolAgentId: null as string | null,
      };
    }

    const [agentRow] = await tx
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(
        and(
          eq(agents.id, pool.agentId),
          eq(agents.companyId, companyId),
          ne(agents.status, "terminated"),
          ne(agents.status, "paused"),
        ),
      )
      .limit(1);

    if (!agentRow) {
      return {
        items: [] as Array<{ id: string; identifier: string }>,
        events: [],
        channel: null as typeof channels.$inferSelect | null,
        poolAgentId: null as string | null,
      };
    }

    // Count active tasks already assigned to this managed pool agent in this channel
    const activeRows = await tx.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt
      FROM issues i
      WHERE i.company_id = ${companyId}
        AND i.channel_id = ${channelId}
        AND i.assignee_agent_id = ${pool.agentId}
        AND i.status IN ('todo', 'in_progress')
        AND i.hidden_at IS NULL
    `);
    const activeCount = Number(activeRows[0]?.cnt ?? 0);
    const slots = Math.max(0, pool.maxConcurrency - activeCount);
    if (slots === 0) {
      return {
        items: [] as Array<{ id: string; identifier: string }>,
        events: [],
        channel: ch,
        poolAgentId: pool.agentId,
      };
    }

    const strictFifo = ch.queueConfig?.ordering === "strict_fifo";
    const orderClause = strictFifo
      ? sql`i.created_at ASC`
      : sql`CASE i.priority
          WHEN 'critical' THEN 0
          WHEN 'high' THEN 1
          WHEN 'medium' THEN 2
          WHEN 'low' THEN 3
          ELSE 4
        END ASC, i.created_at ASC`;

    const candidates = await tx.execute<{ id: string }>(sql`
      SELECT i.id
      FROM issues i
      WHERE i.company_id = ${companyId}
        AND i.channel_id = ${channelId}
        AND i.status = 'todo'
        AND i.assignee_agent_id IS NULL
        AND i.assignee_user_id IS NULL
        AND i.claim_token_hash IS NULL
        AND i.claim_lease_expires_at IS NULL
        AND i.checkout_run_id IS NULL
        AND i.execution_run_id IS NULL
        AND i.hidden_at IS NULL
        AND i.conversation_agent_id IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM issue_relations ir
          INNER JOIN issues bi ON bi.id = ir.issue_id
          WHERE ir.company_id = i.company_id
            AND ir.related_issue_id = i.id
            AND ir.type = 'blocks'
            AND bi.status <> 'done'
        )
      ORDER BY ${orderClause}
      LIMIT ${slots}
      FOR UPDATE OF i SKIP LOCKED
    `);

    if (candidates.length === 0) {
      return {
        items: [] as Array<{ id: string; identifier: string }>,
        events: [],
        channel: ch,
        poolAgentId: pool.agentId,
      };
    }

    const now = new Date();
    const items: Array<{ id: string; identifier: string }> = [];
    const events = [];

    for (const row of candidates) {
      const [updated] = await tx
        .update(issues)
        .set({
          assigneeAgentId: pool.agentId,
          updatedAt: now,
        })
        .where(eq(issues.id, row.id))
        .returning({ id: issues.id, identifier: issues.identifier, kvLabels: issues.kvLabels });
      if (!updated) continue;

      const identifier = updated.identifier ?? updated.id;
      items.push({ id: updated.id, identifier });

      const ev = await appendBoardEvent(tx, {
        companyId,
        type: "task.assigned",
        channelId: ch.id,
        channelPath: ch.path,
        issueId: updated.id,
        identifier,
        actor: opts.actor ?? {
          principalType: "system" as const,
          actorProfile: "managed-pool-dispatcher",
        },
        payload: {
          assigneeAgentId: pool.agentId,
          managedPool: true,
          kvLabels: updated.kvLabels ?? {},
        },
      });
      events.push(ev);
    }

    return { items, events, channel: ch, poolAgentId: pool.agentId };
  });

  for (const ev of assignedInTx.events) {
    publishCommittedBoardEvent(ev);
  }

  if (opts.heartbeat && assignedInTx.channel && assignedInTx.poolAgentId) {
    for (const item of assignedInTx.items) {
      await opts.heartbeat
        .wakeup(assignedInTx.poolAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: {
            issueId: item.id,
            channelId: assignedInTx.channel.id,
            channelPath: assignedInTx.channel.path,
            managedPool: true,
          },
          idempotencyKey: `managed-pool:${assignedInTx.channel.id}:${item.id}`,
          requestedByActorType: "system",
          requestedByActorId: "managed_channel_pool",
          contextSnapshot: {
            issueId: item.id,
            taskId: item.id,
            wakeReason: "issue_assigned",
          },
        })
        .catch(() => {
          // Best-effort wakeup; task stays assigned to pool agent for pickup
        });
    }
  }

  return { dispatchedIssueIds: assignedInTx.items.map((i) => i.id) };
}

/**
 * Dispatches managed pools for a completed issue's own channel (freeing a concurrency slot)
 * AND for the distinct channels of any dependent issues that may now be unblocked.
 */
export async function dispatchManagedChannelPoolsForCompletedIssue(
  db: Db,
  companyId: string,
  completedIssueId: string,
  completedChannelId: string | null | undefined,
  opts: {
    heartbeat?: ReturnType<typeof heartbeatService>;
    actor?: HeadlessActorContext;
  },
): Promise<void> {
  const channelIds = new Set<string>();
  if (completedChannelId) {
    channelIds.add(completedChannelId);
  }

  const depChannels = await db
    .select({ channelId: issues.channelId })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.issueId, completedIssueId),
        eq(issueRelations.type, "blocks"),
      ),
    );
  for (const row of depChannels) {
    if (row.channelId) {
      channelIds.add(row.channelId);
    }
  }

  for (const chId of channelIds) {
    await dispatchManagedChannelPool(db, companyId, chId, opts);
  }
}

/**
 * One-shot startup recovery for managed channel pools (zero idle polling).
 * Wakes any assigned `todo` tasks whose wakeup was interrupted before an agent run started,
 * and fills any remaining free concurrency slots up to `maxConcurrency`.
 */
export async function recoverManagedChannelPools(
  db: Db,
  heartbeat: ReturnType<typeof heartbeatService>,
): Promise<{ recoveredChannels: number; wokenIssueIds: string[]; dispatchedIssueIds: string[] }> {
  const poolChannels = await db
    .select()
    .from(channels)
    .where(
      and(
        isNull(channels.archivedAt),
        sql`jsonb_exists(${channels.queueConfig}, 'managedPool')`,
      ),
    );

  const wokenIssueIds: string[] = [];
  const dispatchedIssueIds: string[] = [];

  for (const ch of poolChannels) {
    const pool = ch.queueConfig?.managedPool;
    if (!pool) continue;

    // 1. Re-wake any todo tasks already assigned to this pool agent that never started a run
    const stranded = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, ch.companyId),
          eq(issues.channelId, ch.id),
          eq(issues.assigneeAgentId, pool.agentId),
          eq(issues.status, "todo"),
          isNull(issues.executionRunId),
          isNull(issues.checkoutRunId),
          isNull(issues.hiddenAt),
        ),
      );

    for (const row of stranded) {
      await heartbeat
        .wakeup(pool.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: {
            issueId: row.id,
            channelId: ch.id,
            channelPath: ch.path,
            managedPool: true,
            startupRecovery: true,
          },
          idempotencyKey: `managed-pool-recovery:${ch.id}:${row.id}`,
          requestedByActorType: "system",
          requestedByActorId: "managed_channel_pool_recovery",
          contextSnapshot: {
            issueId: row.id,
            taskId: row.id,
            wakeReason: "issue_assigned",
          },
        })
        .catch(() => {
          // Best-effort startup wakeup
        });
      wokenIssueIds.push(row.id);
    }

    // 2. Dispatch any remaining free capacity in this channel
    const res = await dispatchManagedChannelPool(db, ch.companyId, ch.id, {
      heartbeat,
    });
    dispatchedIssueIds.push(...res.dispatchedIssueIds);
  }

  return {
    recoveredChannels: poolChannels.length,
    wokenIssueIds,
    dispatchedIssueIds,
  };
}

/**
 * Sleep-aware managed channel pool worker registered on the shared deliveryWork coordinator.
 * Runs automatically on startup (recovering interrupted wakeups/slots) and whenever
 * `DELIVERY_QUEUES.managedChannelPools` is signalled, with retries and graceful shutdown drain.
 */
export function createManagedChannelPoolWorker(
  db: Db,
  heartbeat: ReturnType<typeof heartbeatService>,
) {
  return {
    recoverManagedChannelPools: () => recoverManagedChannelPools(db, heartbeat),
    deliveryTask: {
      retryMs: 5_000,
      coalesceMs: 50,
      pausePassiveMaintenance: true,
      run: async (signal: AbortSignal) => {
        if (signal.aborted) return;
        await recoverManagedChannelPools(db, heartbeat);
      },
      hasPending: async (runAllowed = true) => {
        if (!runAllowed) return false;
        const [pending] = await db
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              isNull(channels.archivedAt),
              sql`jsonb_exists(${channels.queueConfig}, 'managedPool')`,
              sql`EXISTS (
                SELECT 1
                FROM agents a
                WHERE a.id = (${channels.queueConfig}->'managedPool'->>'agentId')::uuid
                  AND a.company_id = ${channels.companyId}
                  AND a.status NOT IN ('terminated', 'paused')
              )`,
              sql`(
                EXISTS (
                  SELECT 1
                  FROM issues i
                  WHERE i.company_id = ${channels.companyId}
                    AND i.channel_id = ${channels.id}
                    AND i.status = 'todo'
                    AND i.hidden_at IS NULL
                    AND i.execution_run_id IS NULL
                    AND i.checkout_run_id IS NULL
                    AND i.assignee_agent_id = (${channels.queueConfig}->'managedPool'->>'agentId')::uuid
                )
                OR (
                  (
                    SELECT count(*)::int
                    FROM issues active_i
                    WHERE active_i.company_id = ${channels.companyId}
                      AND active_i.channel_id = ${channels.id}
                      AND active_i.assignee_agent_id = (${channels.queueConfig}->'managedPool'->>'agentId')::uuid
                      AND active_i.status IN ('todo', 'in_progress')
                      AND active_i.hidden_at IS NULL
                  ) < COALESCE((${channels.queueConfig}->'managedPool'->>'maxConcurrency')::int, 1)
                  AND EXISTS (
                    SELECT 1
                    FROM issues i
                    WHERE i.company_id = ${channels.companyId}
                      AND i.channel_id = ${channels.id}
                      AND i.status = 'todo'
                      AND i.hidden_at IS NULL
                      AND i.assignee_agent_id IS NULL
                      AND i.assignee_user_id IS NULL
                      AND i.claim_token_hash IS NULL
                      AND i.claim_lease_expires_at IS NULL
                      AND i.checkout_run_id IS NULL
                      AND i.execution_run_id IS NULL
                      AND i.conversation_agent_id IS NULL
                      AND NOT EXISTS (
                        SELECT 1
                        FROM issue_relations ir
                        INNER JOIN issues bi ON bi.id = ir.issue_id
                        WHERE ir.company_id = i.company_id
                          AND ir.related_issue_id = i.id
                          AND ir.type = 'blocks'
                          AND bi.status <> 'done'
                      )
                  )
                )
              )`,
            ),
          )
          .limit(1);
        return Boolean(pending);
      },
    },
  };
}
