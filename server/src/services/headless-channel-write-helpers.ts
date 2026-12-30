import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channelAccessMembers,
  channels,
  companyMemberships,
  issueLabels,
  issues,
  labels,
  teams,
} from "@paperclipai/db";
import {
  channelQueueConfigSchema,
  CHANNEL_VISIBILITIES,
  deriveAgentUrlKey,
  isUuidLike,
  normalizeChannelPath,
  writableKvLabelsRecordSchema,
  type ChannelQueueConfig,
  type ChannelVisibility,
  type CreateChannelInput,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../errors.js";
import { teamService } from "./teams.js";
import {
  logActivity,
  type ActivityPublication,
} from "./activity-log.js";
import {
  assertChannelAccess,
  channelDescendantsCondition,
  enforceHeadlessScopes,
  resolveProjectReference,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import { assertCanConfigureManagedPool } from "./headless-managed-pool.js";

const DEFAULT_TAG_LABEL_COLOR = "#64748b";

export function collectChannelAndAncestorPaths(paths: string[]): string[] {
  const all = new Set<string>();
  for (const path of paths) {
    all.add(path);
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      all.add(parts.slice(0, i).join("/"));
    }
  }
  return Array.from(all);
}

export async function validateChannelPathWriteFromMap(
  dbOrTx: DbOrTx,
  actor: HeadlessActorContext,
  normalizedPath: string,
  channelByPath: ReadonlyMap<string, typeof channels.$inferSelect>,
): Promise<{
  existingChannel: typeof channels.$inferSelect | null;
  hasPrivateAncestor: boolean;
}> {
  enforceHeadlessScopes(actor, { channelPath: normalizedPath });

  let hasPrivateAncestor = false;
  const parts = normalizedPath.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const anc = channelByPath.get(parts.slice(0, i).join("/"));
    if (anc && anc.archivedAt === null && anc.visibility === "private") {
      await assertChannelAccess(dbOrTx, anc, actor);
      hasPrivateAncestor = true;
    }
  }

  const existing = channelByPath.get(normalizedPath) ?? null;
  if (existing) {
    if (existing.archivedAt !== null) {
      throw notFound(`Channel '${normalizedPath}' not found`);
    }
    if (existing.visibility === "private") {
      await assertChannelAccess(dbOrTx, existing, actor);
    }
  }

  return {
    existingChannel: existing,
    hasPrivateAncestor,
  };
}

export function normalizeChannelPathOrThrow(
  rawPath: string,
  opts?: { allowSubtreePrefix?: boolean },
) {
  try {
    return normalizeChannelPath(rawPath, opts);
  } catch (err) {
    throw badRequest(
      err instanceof Error ? err.message : `Invalid channel path "${rawPath}"`,
      {
        error: "invalid_channel_path",
        code: "invalid_channel_path",
      },
    );
  }
}

export function validateWritableKvLabelsOrThrow(
  rawLabels: Record<string, unknown>,
): Record<string, string> {
  for (const key of Object.keys(rawLabels)) {
    if (key.startsWith("paperclip.")) {
      throw badRequest(
        "Label keys starting with 'paperclip.' are reserved",
        {
          error: "reserved_label",
          code: "reserved_label",
          key,
        },
      );
    }
  }
  const parsed = writableKvLabelsRecordSchema.safeParse(rawLabels);
  if (!parsed.success) {
    throw badRequest(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
        .join("; "),
      {
        error: "validation_error",
        code: "validation_error",
        issues: parsed.error.issues,
      },
    );
  }
  return parsed.data;
}

export async function resolveAssigneeAgent(
  dbOrTx: DbOrTx,
  companyId: string,
  opts: { assigneeAgentId?: string | null; for?: string },
): Promise<string | null> {
  if (opts.assigneeAgentId !== undefined) {
    if (opts.assigneeAgentId === null) return null;
    const [agent] = await dbOrTx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, opts.assigneeAgentId),
          eq(agents.companyId, companyId),
          ne(agents.status, "terminated"),
        ),
      )
      .limit(1);
    if (!agent) {
      throw notFound(`Agent '${opts.assigneeAgentId}' not found`, {
        error: "agent_not_found",
        code: "agent_not_found",
      });
    }
    return agent.id;
  }

  if (opts.for !== undefined && opts.for.trim().length > 0) {
    const target = opts.for.trim().replace(/^@+/, "").toLowerCase();
    if (isUuidLike(target)) {
      const [agent] = await dbOrTx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, target),
            eq(agents.companyId, companyId),
            ne(agents.status, "terminated"),
          ),
        )
        .limit(1);
      if (!agent) {
        throw notFound(`Agent '@${target}' not found`, {
          error: "agent_not_found",
          code: "agent_not_found",
        });
      }
      return agent.id;
    }

    const companyAgents = await dbOrTx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));

    const match = companyAgents.find(
      (a) =>
        a.name.trim().toLowerCase() === target ||
        deriveAgentUrlKey(a.name, a.id).toLowerCase() === target,
    );
    if (!match) {
      throw notFound(`Agent '@${target}' not found`, {
        error: "agent_not_found",
        code: "agent_not_found",
      });
    }
    return match.id;
  }

  return null;
}

export function normalizeTagLabelNames(tagNames: string[]): string[] {
  return Array.from(
    new Set(tagNames.map((t) => t.trim()).filter((t) => t.length > 0)),
  ).sort();
}

export async function ensureCompanyTagLabels(
  tx: DbOrTx,
  companyId: string,
  tagNames: string[],
): Promise<Array<{ id: string; name: string }>> {
  const uniqueNames = normalizeTagLabelNames(tagNames);
  if (uniqueNames.length === 0) return [];

  await tx
    .insert(labels)
    .values(
      uniqueNames.map((name) => ({
        companyId,
        name,
        color: DEFAULT_TAG_LABEL_COLOR,
      })),
    )
    .onConflictDoNothing({
      target: [labels.companyId, labels.name],
    });

  return tx
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(and(eq(labels.companyId, companyId), inArray(labels.name, uniqueNames)));
}

export async function attachTagLabelsToIssues(
  tx: DbOrTx,
  companyId: string,
  items: Array<{ issueId: string; tagNames: string[] }>,
): Promise<Map<string, string[]>> {
  const normalizedByIssue = items.map((item) => ({
    issueId: item.issueId,
    names: normalizeTagLabelNames(item.tagNames),
  }));
  const allTagNames = Array.from(
    new Set(normalizedByIssue.flatMap((entry) => entry.names)),
  ).sort();
  const result = new Map<string, string[]>();
  for (const entry of normalizedByIssue) {
    result.set(entry.issueId, []);
  }
  if (allTagNames.length === 0) {
    return result;
  }

  const labelRows = await ensureCompanyTagLabels(tx, companyId, allTagNames);
  const tagIdByName = new Map(labelRows.map((row) => [row.name, row.id]));
  const issueLabelValues: Array<{
    issueId: string;
    labelId: string;
    companyId: string;
  }> = [];

  for (const entry of normalizedByIssue) {
    const attached: string[] = [];
    for (const name of entry.names) {
      const labelId = tagIdByName.get(name);
      if (labelId) {
        attached.push(name);
        issueLabelValues.push({
          issueId: entry.issueId,
          labelId,
          companyId,
        });
      }
    }
    result.set(entry.issueId, attached);
  }

  issueLabelValues.sort((a, b) =>
    a.issueId !== b.issueId
      ? a.issueId.localeCompare(b.issueId)
      : a.labelId.localeCompare(b.labelId),
  );
  if (issueLabelValues.length > 0) {
    await tx
      .insert(issueLabels)
      .values(issueLabelValues)
      .onConflictDoNothing({
        target: [issueLabels.issueId, issueLabels.labelId],
      });
  }

  return result;
}

export async function attachTagLabels(
  tx: DbOrTx,
  companyId: string,
  issueId: string,
  tagNames: string[],
): Promise<string[]> {
  const attachedMap = await attachTagLabelsToIssues(tx, companyId, [
    { issueId, tagNames },
  ]);
  return attachedMap.get(issueId) ?? [];
}

async function addChannelCreatorMembership(
  dbOrTx: DbOrTx,
  companyId: string,
  channelId: string,
  actor: HeadlessActorContext,
): Promise<void> {
  const member = actor.agentId
    ? { subjectType: "agent", subjectId: actor.agentId }
    : actor.userId
      ? { subjectType: "user", subjectId: actor.userId }
      : null;

  if (!member) return;

  await dbOrTx
    .insert(channelAccessMembers)
    .values({
      companyId,
      channelId,
      subjectType: member.subjectType,
      subjectId: member.subjectId,
    })
    .onConflictDoNothing({
      target: [
        channelAccessMembers.channelId,
        channelAccessMembers.subjectType,
        channelAccessMembers.subjectId,
      ],
    });
}

export interface EnsureChannelInput {
  path: string;
  description?: string | null;
  visibility?: ChannelVisibility;
  ownerTeamId?: string | null;
  defaultProjectId?: string | null;
  queueConfig?: ChannelQueueConfig;
}

export async function assertChannelPathWritePreconditions(
  dbOrTx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  rawPath: string,
): Promise<{
  normalizedPath: string;
  existingChannel: typeof channels.$inferSelect | null;
  hasPrivateAncestor: boolean;
}> {
  const normalized = normalizeChannelPathOrThrow(rawPath, {
    allowSubtreePrefix: false,
  });
  const lookupPaths = collectChannelAndAncestorPaths([normalized.path]);
  const rows =
    lookupPaths.length === 1
      ? await dbOrTx
          .select()
          .from(channels)
          .where(
            and(
              eq(channels.companyId, companyId),
              eq(channels.path, lookupPaths[0]!),
            ),
          )
          .limit(1)
      : await dbOrTx
          .select()
          .from(channels)
          .where(
            and(
              eq(channels.companyId, companyId),
              inArray(channels.path, lookupPaths),
            ),
          );
  const channelByPath = new Map(rows.map((row) => [row.path, row]));
  const { existingChannel, hasPrivateAncestor } =
    await validateChannelPathWriteFromMap(
      dbOrTx,
      actor,
      normalized.path,
      channelByPath,
    );
  return {
    normalizedPath: normalized.path,
    existingChannel,
    hasPrivateAncestor,
  };
}

export async function ensureChannel(
  dbOrTx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  input: EnsureChannelInput | CreateChannelInput,
  opts: { allowUpdateExisting?: boolean; publications?: ActivityPublication[]; requestApiKeyId?: string | null } = {},
): Promise<typeof channels.$inferSelect> {
  const { normalizedPath, existingChannel, hasPrivateAncestor } =
    await assertChannelPathWritePreconditions(dbOrTx, companyId, actor, input.path);
  const normalized = { path: normalizedPath };

  let resolvedDefaultProjectId: string | null | undefined;
  if (input.defaultProjectId !== undefined) {
    resolvedDefaultProjectId =
      input.defaultProjectId === null
        ? null
        : await resolveProjectReference(dbOrTx, companyId, input.defaultProjectId, actor);
  }

  let validatedQueueConfig: ChannelQueueConfig | undefined;
  if (input.queueConfig !== undefined) {
    const parsedQc = channelQueueConfigSchema.safeParse(input.queueConfig);
    if (!parsedQc.success) {
      throw badRequest(
        parsedQc.error.issues
          .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
          .join("; "),
        {
          error: "validation_error",
          code: "validation_error",
          issues: parsedQc.error.issues,
        },
      );
    }
    validatedQueueConfig = parsedQc.data;
  }

  let visibility: ChannelVisibility | undefined = input.visibility;
  if (visibility !== undefined && !CHANNEL_VISIBILITIES.includes(visibility)) {
    throw badRequest(`Invalid channel visibility '${visibility}'`, {
      error: "validation_error",
      code: "validation_error",
    });
  }

  let resolvedOwnerTeamId: string | null | undefined = input.ownerTeamId;
  if (resolvedOwnerTeamId) {
    const [ownerTeam] = await dbOrTx
      .select({ id: teams.id, defaultResourceVisibility: teams.defaultResourceVisibility })
      .from(teams)
      .where(
        and(
          eq(teams.companyId, companyId),
          eq(teams.id, resolvedOwnerTeamId),
          isNull(teams.archivedAt),
        ),
      )
      .limit(1);
    if (!ownerTeam) {
      throw unprocessable("Owner team must be an active team in this company");
    }
    const isAssigningOwnerTeam =
      !existingChannel ||
      (opts.allowUpdateExisting && resolvedOwnerTeamId !== (existingChannel.ownerTeamId ?? null));
    if (isAssigningOwnerTeam) {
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
      await teamService(dbOrTx as unknown as Db).assertTeamGrantAllowed({
        companyId,
        teamId: resolvedOwnerTeamId,
        actor: authActor,
        target: {
          resourceType: "channel",
          ...(existingChannel ? { resourceId: existingChannel.id } : {}),
          via: "owner_team",
        },
      });
    }
    if (visibility === undefined && !hasPrivateAncestor) {
      visibility =
        ownerTeam.defaultResourceVisibility === "team_private" ? "private" : "open";
    }
  }

  if (hasPrivateAncestor) {
    if (visibility === "open") {
      throw forbidden("Cannot create or expose an open channel under a private ancestor", {
        code: "private_ancestor_required",
      });
    }
    visibility = "private";
  }

  if (existingChannel && !opts.allowUpdateExisting) {
    return existingChannel;
  }

  let existing = existingChannel;
  if (!existing) {
    if (validatedQueueConfig?.managedPool) {
      await assertCanConfigureManagedPool(
        dbOrTx,
        companyId,
        {
          visibility: visibility ?? "open",
          createdByAgentId: actor.agentId,
          defaultProjectId: resolvedDefaultProjectId ?? null,
        },
        validatedQueueConfig.managedPool.agentId,
        actor,
      );
    }

    const now = new Date();
    const [inserted] = await dbOrTx
      .insert(channels)
      .values({
        companyId,
        path: normalized.path,
        description: input.description ?? null,
        visibility: visibility ?? "open",
        ownerTeamId: resolvedOwnerTeamId ?? null,
        defaultProjectId: resolvedDefaultProjectId ?? null,
        queueConfig: validatedQueueConfig ?? {},
        createdByAgentId: actor.agentId,
        createdByUserId: actor.agentId ? null : actor.userId,
        createdByProfile: actor.actorProfile,
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [channels.companyId, channels.path],
      })
      .returning();

    if (inserted) {
      if (inserted.visibility === "private" && !inserted.ownerTeamId) {
        await addChannelCreatorMembership(dbOrTx, companyId, inserted.id, actor);
      }
      if (opts.publications) {
        await logActivity(
          dbOrTx as unknown as Db,
          {
            companyId,
            actorType: actor.principalType === "agent" ? "agent" : "user",
            actorId:
              actor.principalType === "agent"
                ? actor.agentId!
                : (actor.userId ?? "local-board"),
            agentId: actor.agentId,
            responsibleUserIdOverride: actor.responsibleUserId,
            action: "channel.created",
            entityType: "channel",
            entityId: inserted.id,
            details: {
              path: inserted.path,
              visibility: inserted.visibility,
            },
          },
          opts.publications,
          opts.requestApiKeyId === undefined ? undefined : { requestApiKeyId: opts.requestApiKeyId },
        );
      }
      return inserted;
    }

    const [raced] = await dbOrTx
      .select()
      .from(channels)
      .where(and(eq(channels.companyId, companyId), eq(channels.path, normalized.path)))
      .limit(1);

    if (!raced || raced.archivedAt !== null) {
      throw notFound(`Channel '${normalized.path}' not found`);
    }

    if (raced.visibility === "private") {
      await assertChannelAccess(dbOrTx, raced, actor);
    }

    if (!opts.allowUpdateExisting) {
      return raced;
    }
    existing = raced;
  }

  const updates: Partial<typeof channels.$inferInsert> = {};
  if (input.description !== undefined && input.description !== existing.description) {
    updates.description = input.description;
  }
  if (input.visibility !== undefined && input.visibility !== existing.visibility) {
    updates.visibility = input.visibility;
  }
  if (resolvedOwnerTeamId !== undefined && resolvedOwnerTeamId !== existing.ownerTeamId) {
    updates.ownerTeamId = resolvedOwnerTeamId;
  }
  if (
    resolvedDefaultProjectId !== undefined &&
    resolvedDefaultProjectId !== existing.defaultProjectId
  ) {
    updates.defaultProjectId = resolvedDefaultProjectId;
  }
  if (
    validatedQueueConfig !== undefined &&
    JSON.stringify(validatedQueueConfig) !== JSON.stringify(existing.queueConfig ?? {})
  ) {
    updates.queueConfig = validatedQueueConfig;
  }

  if (Object.keys(updates).length > 0) {
    enforceHeadlessScopes(actor, {
      action: "channels.manage",
      channelPath: existing.path,
    });
    const isOwnerOrCreator =
      actor.isInstanceAdmin ||
      actor.principalType === "local_trusted" ||
      (Boolean(actor.userId) && existing.createdByUserId === actor.userId) ||
      (Boolean(actor.agentId) && existing.createdByAgentId === actor.agentId);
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
      throw forbidden("Only the channel creator or a company admin can update channel settings");
    }

    if (updates.queueConfig?.managedPool) {
      await assertCanConfigureManagedPool(
        dbOrTx,
        companyId,
        {
          id: existing.id,
          visibility: updates.visibility ?? existing.visibility,
          createdByAgentId: existing.createdByAgentId,
          defaultProjectId:
            updates.defaultProjectId !== undefined
              ? updates.defaultProjectId
              : existing.defaultProjectId,
        },
        updates.queueConfig.managedPool.agentId,
        actor,
      );
    }

    updates.updatedAt = new Date();
    const privatizingTree =
      updates.visibility === "private" && existing.visibility !== "private";

    let childChannels: Array<{ id: string; visibility: string }> = [];
    let affectedChannelIds: string[] = [];
    if (privatizingTree) {
      childChannels = await dbOrTx
        .select({ id: channels.id, visibility: channels.visibility })
        .from(channels)
        .where(
          and(
            eq(channels.companyId, companyId),
            isNull(channels.archivedAt),
            channelDescendantsCondition(existing.path),
          ),
        );
      affectedChannelIds = [existing.id, ...childChannels.map((c) => c.id)].sort();

      await dbOrTx.execute(
        sql`SELECT id FROM issues WHERE company_id = ${companyId} AND channel_id IN (${sql.join(
          affectedChannelIds.map((id) => sql`${id}`),
          sql`, `,
        )}) AND visibility <> 'private' ORDER BY id FOR UPDATE`,
      );
      await dbOrTx.execute(
        sql`SELECT id FROM channels WHERE company_id = ${companyId} AND id IN (${sql.join(
          affectedChannelIds.map((id) => sql`${id}`),
          sql`, `,
        )}) ORDER BY id FOR UPDATE`,
      );
    }

    const [updated] = await dbOrTx
      .update(channels)
      .set(updates)
      .where(eq(channels.id, existing.id))
      .returning();
    if (updated?.visibility === "private" && existing.visibility !== "private") {
      await addChannelCreatorMembership(dbOrTx, companyId, updated.id, actor);
      const newlyPrivatizedChildIds = childChannels
        .filter((c) => c.visibility !== "private")
        .map((c) => c.id)
        .sort();
      if (newlyPrivatizedChildIds.length > 0) {
        await dbOrTx
          .update(channels)
          .set({ visibility: "private", updatedAt: updates.updatedAt })
          .where(inArray(channels.id, newlyPrivatizedChildIds));
        for (const childId of newlyPrivatizedChildIds) {
          await addChannelCreatorMembership(dbOrTx, companyId, childId, actor);
        }
      }
      await dbOrTx
        .update(issues)
        .set({
          visibility: "private",
          privacyRootIssueId: sql`coalesce(${issues.privacyRootIssueId}, ${issues.id})`,
          updatedAt: updates.updatedAt,
        })
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.channelId, affectedChannelIds),
            ne(issues.visibility, "private"),
          ),
        );
    }
    if (updated && opts.publications) {
      await logActivity(
        dbOrTx as unknown as Db,
        {
          companyId,
          actorType: actor.principalType === "agent" ? "agent" : "user",
          actorId:
            actor.principalType === "agent"
              ? actor.agentId!
              : (actor.userId ?? "local-board"),
          agentId: actor.agentId,
          responsibleUserIdOverride: actor.responsibleUserId,
          action: "channel.updated",
          entityType: "channel",
          entityId: updated.id,
          details: {
            path: updated.path,
            visibility: updated.visibility,
          },
        },
        opts.publications,
      );
    }
    return updated ?? existing;
  }

  return existing;
}
