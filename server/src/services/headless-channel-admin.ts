import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channelAccessMembers,
  channels,
  companyMemberships,
  teams,
} from "@paperclipai/db";
import {
  channelMemberInputSchema,
  channelQueueConfigSchema,
  isUuidLike,
  updateChannelInputSchema,
  type ChannelAccessSubjectType,
  type ChannelMemberView,
  type ChannelQueueConfig,
  type ChannelView,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../errors.js";
import {
  autoUnassignLowTrustAssignees,
  findPrivateSubtreeIssueIdsForChannels,
  isAgentPositivelyLowTrust,
  teamContainsStandardTrustAgents,
} from "./low-trust-privacy.js";
import { teamService } from "./teams.js";
import { logger } from "../middleware/logger.js";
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
  assertChannelAccess,
  enforceHeadlessScopes,
  resolveProjectReference,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import {
  assertCanConfigureManagedPool,
  dispatchManagedChannelPool,
  dispatchManagedChannelPoolBestEffort,
  dispatchManagedChannelPoolsForCompletedIssue,
  dispatchManagedChannelPoolsForCompletedIssueBestEffort,
} from "./headless-managed-pool.js";
import {
  createManagedChannelPoolWorker,
  recoverManagedChannelPools,
} from "./headless-managed-pool-worker.js";

export {
  assertCanConfigureManagedPool,
  createManagedChannelPoolWorker,
  dispatchManagedChannelPool,
  dispatchManagedChannelPoolBestEffort,
  dispatchManagedChannelPoolsForCompletedIssue,
  dispatchManagedChannelPoolsForCompletedIssueBestEffort,
  recoverManagedChannelPools,
};

function activityActorFields(actor: HeadlessActorContext) {
  return {
    actorType: actor.principalType === "agent" ? ("agent" as const) : ("user" as const),
    actorId:
      actor.principalType === "agent"
        ? actor.agentId ?? "unknown-agent"
        : actor.userId ?? "local-board",
    agentId: actor.agentId ?? null,
    apiKeyId: actor.keyId ?? null,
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
    if (typeof input.ownerTeamId === "string" && input.ownerTeamId.length > 0) {
      // Lock the team row FOR UPDATE before locking the channel row
      // (lock order: agents -> teams -> channels -> issues) so concurrent
      // addTeamMember / trust-preset changes serialize cleanly with ownerTeamId updates.
      await tx
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, input.ownerTeamId)))
        .for("update");
    }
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

    if (input.ownerTeamId !== undefined) {
      if (input.ownerTeamId !== null) {
        const [ownerTeam] = await tx
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.companyId, companyId),
              eq(teams.id, input.ownerTeamId),
              isNull(teams.archivedAt),
            ),
          )
          .limit(1);
        if (!ownerTeam) {
          throw unprocessable("Owner team must be an active team in this company");
        }
        if (input.ownerTeamId !== (existing.ownerTeamId ?? null)) {
          const authActor =
            actor.principalType === "agent" && actor.agentId
              ? {
                  type: "agent" as const,
                  agentId: actor.agentId,
                  companyId,
                  source: "agent_key" as const,
                  ...(actor.responsibleUserId ? { onBehalfOfUserId: actor.responsibleUserId } : {}),
                }
              : {
                  type: "board" as const,
                  userId: actor.userId ?? "local-board",
                  source:
                    actor.principalType === "local_trusted"
                      ? ("local_implicit" as const)
                      : ("session" as const),
                  isInstanceAdmin: actor.isInstanceAdmin,
                };
          await teamService(tx as unknown as Db).assertTeamGrantAllowed({
            companyId,
            teamId: input.ownerTeamId,
            actor: authActor,
            target: { resourceType: "channel", resourceId: existing.id, via: "owner_team" },
          });
        }
      }
      updates.ownerTeamId = input.ownerTeamId;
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
      if (validatedQc.data.managedPool) {
        const effectiveDefaultProjectId =
          updates.defaultProjectId !== undefined
            ? updates.defaultProjectId
            : existing.defaultProjectId;
        await assertCanConfigureManagedPool(
          tx,
          companyId,
          {
            id: existing.id,
            visibility: existing.visibility,
            createdByAgentId: existing.createdByAgentId,
            defaultProjectId: effectiveDefaultProjectId,
          },
          validatedQc.data.managedPool.agentId,
          actor,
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

    if (
      updated &&
      updated.visibility === "private" &&
      input.ownerTeamId &&
      input.ownerTeamId !== (existing.ownerTeamId ?? null) &&
      (await teamContainsStandardTrustAgents(tx, companyId, [input.ownerTeamId]))
    ) {
      const affectedIssueIds = await findPrivateSubtreeIssueIdsForChannels(tx, companyId, [updated.id]);
      if (affectedIssueIds.length > 0) {
        await autoUnassignLowTrustAssignees(tx, companyId, affectedIssueIds, {
          ...activityActorFields(actor),
          reason: "channel_owner_team_standard_agents",
        });
      }
    }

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
    }).catch((err) => {
      logger.warn(
        { err, companyId, channelId: committed.channel.id },
        "managed channel pool dispatch after channel update failed; background worker will retry",
      );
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
  const teamIds = rows
    .filter((r) => r.subjectType === "team")
    .map((r) => r.subjectId);
  const agentNameMap = new Map<string, string>();
  const teamNameMap = new Map<string, string>();
  await Promise.all([
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)))
          .then((agentRows) => {
            for (const a of agentRows) agentNameMap.set(a.id, a.name);
          })
      : Promise.resolve(),
    teamIds.length > 0
      ? db
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(and(eq(teams.companyId, companyId), inArray(teams.id, teamIds)))
          .then((teamRows) => {
            for (const t of teamRows) teamNameMap.set(t.id, t.name);
          })
      : Promise.resolve(),
  ]);

  return rows.map((r) => ({
    id: r.id,
    channelId: r.channelId,
    subjectType: (r.subjectType === "agent" || r.subjectType === "team"
      ? r.subjectType
      : "user") as ChannelAccessSubjectType,
    subjectId: r.subjectId,
    displayName:
      r.subjectType === "agent"
        ? (agentNameMap.get(r.subjectId) ?? null)
        : r.subjectType === "team"
          ? (teamNameMap.get(r.subjectId) ?? null)
          : null,
    createdAt: r.createdAt.toISOString(),
  }));
}

async function resolveChannelMemberTarget(
  dbOrTx: DbOrTx,
  companyId: string,
  input: {
    agent?: string;
    userId?: string;
    subjectType?: ChannelAccessSubjectType;
    subjectId?: string;
  },
): Promise<{ subjectType: ChannelAccessSubjectType; subjectId: string; displayName: string | null }> {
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
    if (input.subjectType === "team") {
      const teamId = input.subjectId.trim();
      const [teamRow] = await dbOrTx
        .select({ id: teams.id, name: teams.name })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            eq(teams.id, teamId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1);
      if (!teamRow) {
        throw unprocessable(`Active team '${teamId}' not found in this company`);
      }
      return {
        subjectType: "team",
        subjectId: teamRow.id,
        displayName: teamRow.name,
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
    if (target.subjectType === "team") {
      const authActor =
        actor.principalType === "agent" && actor.agentId
          ? {
              type: "agent" as const,
              agentId: actor.agentId,
              companyId,
              source: "agent_key" as const,
              ...(actor.responsibleUserId ? { onBehalfOfUserId: actor.responsibleUserId } : {}),
            }
          : {
              type: "board" as const,
              userId: actor.userId ?? "local-board",
              source:
                actor.principalType === "local_trusted"
                  ? ("local_implicit" as const)
                  : ("session" as const),
              isInstanceAdmin: actor.isInstanceAdmin,
            };
      await teamService(tx as unknown as Db).assertTeamGrantAllowed({
        companyId,
        teamId: target.subjectId,
        actor: authActor,
        target: { resourceType: "channel", resourceId: ch.id },
      });
      // Lock team row FOR UPDATE before inserting membership or checking
      // team agents (lock order: agents -> teams -> channels -> issues)
      // so concurrent addTeamMember / trust-preset changes serialize cleanly.
      await tx
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, target.subjectId)))
        .for("update");
    }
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

    if (ch.visibility === "private") {
      const addingStandardTrustToPrivateChannel =
        (target.subjectType === "agent" && !(await isAgentPositivelyLowTrust(tx, companyId, target.subjectId))) ||
        (target.subjectType === "team" && (await teamContainsStandardTrustAgents(tx, companyId, [target.subjectId])));
      if (addingStandardTrustToPrivateChannel) {
        const affectedIssueIds = await findPrivateSubtreeIssueIdsForChannels(tx, companyId, [ch.id]);
        if (affectedIssueIds.length > 0) {
          await autoUnassignLowTrustAssignees(tx, companyId, affectedIssueIds, {
            ...activityActorFields(actor),
            reason:
              target.subjectType === "team"
                ? "channel_member_standard_team"
                : "channel_member_standard_agent",
          });
        }
      }
    }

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
      subjectType: (row.subjectType === "agent" || row.subjectType === "team"
        ? row.subjectType
        : "user") as ChannelAccessSubjectType,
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
