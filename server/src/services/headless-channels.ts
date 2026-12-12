import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  or,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  boardEvents,
  channels,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  ISSUE_PRIORITIES,
  isUuidLike,
  mergeLegacyLabelsIntoKvLabels,
  parseEventCursor,
  parseLabelFilterExpr,
  parseSchemaRef,
  SCHEMA_REF_REGEX,
  schemaBlockSchema,
  splitMessageIntoTitleAndDescription,
  type ChannelPage,
  type ChannelQueueConfig,
  type ChannelView,
  type CommentView,
  type HeadlessIssueView,
  type IssueStatus,
  type SchemaBlock,
} from "@paperclipai/shared";
import { badRequest, conflict } from "../errors.js";
import {
  assertChannelPathWritePreconditions,
  attachTagLabels,
  collectChannelAndAncestorPaths,
  ensureChannel,
  ensureCompanyTagLabels,
  normalizeChannelPathOrThrow,
  resolveAssigneeAgent,
  validateChannelPathWriteFromMap,
  validateWritableKvLabelsOrThrow,
  type EnsureChannelInput,
} from "./headless-channel-write-helpers.js";
import {
  assertChannelAccess,
  buildSqlIssueLabelFilterCondition,
  canAccessChannel,
  channelSubtreeCondition,
  enforceHeadlessScopes,
  getLatestCompanyEventCursor,
  loadHeadlessIssueView,
  loadHeadlessIssueViews,
  resolveIssueByIdOrIdentifier,
  serializeCommentView,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import {
  executeCoalescedChannelPost,
  executeImmediateChannelPost,
} from "./headless-post-group-commit.js";
import {
  assertSchemaExists,
  formatBlocksAsFencedJson,
  validateSchemaBlocks,
} from "./headless-schemas.js";
import { listIssueDependencyReadinessMap } from "./issues.js";

export {
  assertChannelPathWritePreconditions,
  attachTagLabels,
  collectChannelAndAncestorPaths,
  ensureChannel,
  ensureCompanyTagLabels,
  normalizeChannelPathOrThrow,
  resolveAssigneeAgent,
  validateChannelPathWriteFromMap,
  validateWritableKvLabelsOrThrow,
  type EnsureChannelInput,
};

function isChannelAllowedByScopes(
  actor: Pick<HeadlessActorContext, "scopes">,
  channelPath: string,
): boolean {
  try {
    enforceHeadlessScopes(actor, { channelPath });
    return true;
  } catch {
    return false;
  }
}

export async function buildChannelViews(
  dbOrTx: DbOrTx,
  companyId: string,
  channelRows: Array<typeof channels.$inferSelect>,
): Promise<ChannelView[]> {
  if (channelRows.length === 0) return [];

  const channelIds = channelRows.map((c) => c.id);
  const channelIssues = await dbOrTx
    .select({
      id: issues.id,
      channelId: issues.channelId,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      conversationAgentId: issues.conversationAgentId,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.channelId, channelIds),
        isNull(issues.hiddenAt),
      ),
    );

  const candidateReadyIds = channelIssues
    .filter(
      (i) =>
        i.status === "todo" &&
        !i.assigneeAgentId &&
        !i.assigneeUserId &&
        !i.conversationAgentId,
    )
    .map((i) => i.id);

  const blockedIssueIds = new Set<string>();
  if (candidateReadyIds.length > 0) {
    const readinessMap = await listIssueDependencyReadinessMap(
      dbOrTx as unknown as Db,
      companyId,
      candidateReadyIds,
      false,
    );
    for (const [issueId, readiness] of readinessMap) {
      if (!readiness.isDependencyReady) {
        blockedIssueIds.add(issueId);
      }
    }
  }

  const counts = new Map<
    string,
    { threadCount: number; openTaskCount: number; readyTaskCount: number }
  >();
  for (const chId of channelIds) {
    counts.set(chId, { threadCount: 0, openTaskCount: 0, readyTaskCount: 0 });
  }

  for (const row of channelIssues) {
    if (!row.channelId) continue;
    const c = counts.get(row.channelId);
    if (!c) continue;
    c.threadCount += 1;
    if (
      row.status === "todo" ||
      row.status === "in_progress" ||
      row.status === "in_review" ||
      row.status === "blocked"
    ) {
      c.openTaskCount += 1;
    }
    if (
      row.status === "todo" &&
      !row.assigneeAgentId &&
      !row.assigneeUserId &&
      !row.conversationAgentId &&
      !blockedIssueIds.has(row.id)
    ) {
      c.readyTaskCount += 1;
    }
  }

  return channelRows.map((ch) => {
    const c = counts.get(ch.id) ?? {
      threadCount: 0,
      openTaskCount: 0,
      readyTaskCount: 0,
    };
    return {
      id: ch.id,
      companyId: ch.companyId,
      path: ch.path,
      description: ch.description ?? null,
      visibility: ch.visibility,
      defaultProjectId: ch.defaultProjectId ?? null,
      queueConfig: (ch.queueConfig ?? {}) as ChannelQueueConfig,
      threadCount: c.threadCount,
      openTaskCount: c.openTaskCount,
      readyTaskCount: c.readyTaskCount,
      lastActivityAt: ch.lastActivityAt.toISOString(),
      createdAt: ch.createdAt.toISOString(),
      updatedAt: ch.updatedAt.toISOString(),
    };
  });
}

export async function listChannels(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  prefix?: string,
): Promise<ChannelView[]> {
  enforceHeadlessScopes(actor, { action: "read" });

  const conditions = [
    eq(channels.companyId, companyId),
    isNull(channels.archivedAt),
  ];

  if (prefix && prefix.trim().length > 0) {
    const norm = normalizeChannelPathOrThrow(prefix, {
      allowSubtreePrefix: true,
    });
    conditions.push(channelSubtreeCondition(norm.path));
  }

  const rows = await db
    .select()
    .from(channels)
    .where(and(...conditions))
    .orderBy(asc(channels.path));

  const visibleRows: Array<typeof channels.$inferSelect> = [];
  for (const row of rows) {
    if (!isChannelAllowedByScopes(actor, row.path)) continue;
    if (!(await canAccessChannel(db, row, actor))) continue;
    visibleRows.push(row);
  }

  return buildChannelViews(db, companyId, visibleRows);
}

const createChannelPostInputSchema = z
  .object({
    channel: z.string().min(1),
    status: z.enum(["backlog", "todo"]).optional(),
    for: z.string().min(1).optional(),
    assigneeAgentId: z.string().uuid().nullable().optional(),
    resultSchema: z
      .string()
      .refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
        message: "resultSchema must match <name>@<positive-integer>",
      })
      .optional(),
    labels: z.record(z.string(), z.string()).optional(),
    kvLabels: z.record(z.string(), z.string()).optional(),
    tagLabels: z.array(z.string().min(1).max(64)).optional(),
    blocks: z.array(schemaBlockSchema).optional(),
    schema: z
      .object({
        ref: z.string().refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
          message: "Invalid schema ref",
        }),
        data: z.record(z.string(), z.unknown()),
      })
      .strict()
      .optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    projectId: z.string().min(1).nullable().optional(),
    board: z.boolean().optional(),
    title: z.string().max(240).optional(),
    text: z.string().optional(),
    description: z.string().nullable().optional(),
    idempotencyKey: z.string().min(1).max(255).optional(),
    sourceTrust: z.string().min(1).max(64).optional(),
  })
  .passthrough();

export async function createChannelPost(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawBody: unknown,
): Promise<{ issue: HeadlessIssueView; created: boolean }> {
  const parsedBody = createChannelPostInputSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    throw badRequest(
      parsedBody.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; "),
      {
        error: "validation_error",
        code: "validation_error",
        issues: parsedBody.error.issues,
      },
    );
  }

  const input = parsedBody.data;
  const normalizedChannel = normalizeChannelPathOrThrow(input.channel, {
    allowSubtreePrefix: false,
  });
  const requestedStatus: IssueStatus = input.status ?? "backlog";
  const requiredAction = requestedStatus === "todo" ? "tasks.create" : "post";
  enforceHeadlessScopes(actor, {
    action: requiredAction,
    channelPath: normalizedChannel.path,
  });

  const validatedKvLabels = validateWritableKvLabelsOrThrow({
    ...(input.labels ?? {}),
    ...(input.kvLabels ?? {}),
  });
  const mergedKvLabels = mergeLegacyLabelsIntoKvLabels(
    validatedKvLabels,
    (input.tagLabels ?? []).map((name) => ({ name })),
  );

  const combinedBlocks: SchemaBlock[] = [...(input.blocks ?? [])];
  if (input.schema) {
    const parsedRef = parseSchemaRef(input.schema.ref);
    combinedBlocks.push({
      schema: parsedRef.name,
      version: parsedRef.version,
      data: input.schema.data,
    });
  }
  const validatedBlocks =
    combinedBlocks.length > 0
      ? await validateSchemaBlocks(db, companyId, combinedBlocks)
      : [];

  const resolvedResultSchemaRef = input.resultSchema
    ? await assertSchemaExists(db, companyId, input.resultSchema)
    : null;

  const originId = input.idempotencyKey
    ? `headless:${input.idempotencyKey}`
    : null;

  let resolvedTitle: string;
  let resolvedDescription: string | null;
  const trimmedTitle = input.title?.trim();
  if (trimmedTitle) {
    resolvedTitle = trimmedTitle;
    if (input.description !== undefined) {
      resolvedDescription = input.description;
    } else if (input.text !== undefined) {
      resolvedDescription = input.text.trim() ? input.text : null;
    } else if (validatedBlocks.length > 0) {
      resolvedDescription = formatBlocksAsFencedJson(validatedBlocks);
    } else {
      resolvedDescription = null;
    }
  } else if (
    (input.text && input.text.trim().length > 0) ||
    (input.description && input.description.trim().length > 0)
  ) {
    const rawText = input.text ?? input.description ?? "";
    const split = splitMessageIntoTitleAndDescription(rawText);
    resolvedTitle = split.title;
    resolvedDescription = split.description;
  } else if (validatedBlocks.length > 0) {
    resolvedTitle = `[${validatedBlocks[0]!.schema}@${validatedBlocks[0]!.version}]`;
    resolvedDescription = formatBlocksAsFencedJson(validatedBlocks);
  } else {
    throw badRequest("Post requires title, text, description, or blocks", {
      error: "validation_error",
      code: "validation_error",
    });
  }

  const requestHash = originId
    ? createHash("sha256")
        .update(
          JSON.stringify({
            channel: normalizedChannel.path,
            status: requestedStatus,
            title: resolvedTitle,
            description: resolvedDescription,
            projectId: input.projectId ?? null,
            board: Boolean(input.board),
            priority: input.priority ?? "medium",
            for: input.for ?? null,
            assigneeAgentId: input.assigneeAgentId ?? null,
            kvLabels: mergedKvLabels,
            tagLabels: input.tagLabels ?? [],
            blocks: validatedBlocks,
            resultSchema: resolvedResultSchemaRef,
          }),
        )
        .digest("hex")
    : null;

  if (originId) {
    const [existing] = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "manual"),
          eq(issues.originId, originId),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.channelId) {
        const [ch] = await db
          .select()
          .from(channels)
          .where(eq(channels.id, existing.channelId))
          .limit(1);
        if (ch) await assertChannelAccess(db, ch, actor);
      }
      if (existing.originFingerprint && existing.originFingerprint !== requestHash) {
        throw conflict(
          "Idempotency key has already been used for a different payload",
          {
            error: "idempotency_conflict",
            code: "idempotency_conflict",
          },
        );
      }
      const view = await loadHeadlessIssueView(db, existing.id);
      return { issue: view, created: false };
    }
  }

  const postPayload = {
    actor,
    channelPath: normalizedChannel.path,
    requestedStatus,
    resolvedTitle,
    resolvedDescription,
    projectIdInput: input.projectId,
    board: Boolean(input.board),
    priority: input.priority ?? "medium",
    forInput: input.for,
    assigneeAgentIdInput: input.assigneeAgentId,
    mergedKvLabels,
    tagLabelsInput: input.tagLabels ?? [],
    validatedBlocks,
    resolvedResultSchemaRef,
    originId,
    requestHash,
  };

  if (!originId) {
    return executeCoalescedChannelPost(db, companyId, postPayload);
  }
  return executeImmediateChannelPost(db, companyId, postPayload);
}

export interface ListChannelThreadsQuery {
  channel: string;
  status?: string | string[];
  label?: string | string[];
  after?: string;
  limit?: number;
  readCondition?: SQL;
}

function toStringArray(val: string | string[] | undefined): string[] {
  if (val === undefined) return [];
  const arr = Array.isArray(val) ? val : [val];
  return arr
    .flatMap((item) => item.split(","))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function listChannelThreads(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  query: ListChannelThreadsQuery,
): Promise<ChannelPage> {
  const normalized = normalizeChannelPathOrThrow(query.channel, {
    allowSubtreePrefix: true,
  });
  enforceHeadlessScopes(actor, {
    action: "read",
    channelPath: normalized.path,
  });

  const channelDisplay = normalized.isSubtreePrefix
    ? `${normalized.path}/`
    : normalized.path;

  const statusFilters = toStringArray(query.status);
  const rawLabelFilters = toStringArray(query.label);
  const parsedLabelFilters = rawLabelFilters.map((expr) => {
    try {
      return parseLabelFilterExpr(expr);
    } catch (err) {
      throw badRequest(
        err instanceof Error ? err.message : `Invalid label filter "${expr}"`,
        { error: "invalid_label_filter", code: "invalid_label_filter" },
      );
    }
  });

  const rawLimit = query.limit ?? 50;
  const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)));

  const matchedChannels = await db
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.companyId, companyId),
        isNull(channels.archivedAt),
        normalized.isSubtreePrefix
          ? channelSubtreeCondition(normalized.path)
          : eq(channels.path, normalized.path),
      ),
    );

  if (!normalized.isSubtreePrefix) {
    const exact = matchedChannels[0];
    if (!exact) {
      return {
        kind: "channel",
        channel: channelDisplay,
        items: [],
        cursor: await getLatestCompanyEventCursor(db, companyId),
      };
    }
    await assertChannelAccess(db, exact, actor);
  }

  const accessibleChannelIds: string[] = [];
  for (const ch of matchedChannels) {
    if (!isChannelAllowedByScopes(actor, ch.path)) continue;
    if (!(await canAccessChannel(db, ch, actor))) continue;
    accessibleChannelIds.push(ch.id);
  }

  if (accessibleChannelIds.length === 0) {
    return {
      kind: "channel",
      channel: channelDisplay,
      items: [],
      cursor: await getLatestCompanyEventCursor(db, companyId),
    };
  }

  const issueConditions = [
    eq(issues.companyId, companyId),
    inArray(issues.channelId, accessibleChannelIds),
    isNull(issues.hiddenAt),
    ...(query.readCondition ? [query.readCondition] : []),
  ];
  if (statusFilters.length > 0) {
    issueConditions.push(inArray(issues.status, statusFilters));
  }
  for (const expr of parsedLabelFilters) {
    issueConditions.push(buildSqlIssueLabelFilterCondition(expr));
  }

  if (query.after && query.after.trim().length > 0) {
    const afterTrimmed = query.after.trim();
    const afterSeq = parseEventCursor(afterTrimmed);
    if (afterSeq !== null) {
      const eventIssueRows = await db
        .selectDistinct({ issueId: boardEvents.issueId })
        .from(boardEvents)
        .where(
          and(
            eq(boardEvents.companyId, companyId),
            gt(boardEvents.seq, afterSeq),
            inArray(boardEvents.channelId, accessibleChannelIds),
          ),
        );
      const matchingIds = eventIssueRows
        .map((r) => r.issueId)
        .filter((id): id is string => Boolean(id));
      if (matchingIds.length === 0) {
        return {
          kind: "channel",
          channel: channelDisplay,
          items: [],
          cursor: await getLatestCompanyEventCursor(db, companyId),
        };
      }
      issueConditions.push(inArray(issues.id, matchingIds));
    } else if (isUuidLike(afterTrimmed)) {
      const refIssue = await resolveIssueByIdOrIdentifier(
        db,
        afterTrimmed,
        companyId,
      );
      issueConditions.push(
        refIssue.issueNumber !== null
          ? (or(
              gt(issues.createdAt, refIssue.createdAt),
              and(
                eq(issues.createdAt, refIssue.createdAt),
                gt(issues.issueNumber, refIssue.issueNumber),
              ),
            ) as SQL<boolean>)
          : (or(
              gt(issues.createdAt, refIssue.createdAt),
              and(
                eq(issues.createdAt, refIssue.createdAt),
                gt(issues.id, refIssue.id),
              ),
            ) as SQL<boolean>),
      );
    } else {
      const parsedDate = Date.parse(afterTrimmed);
      if (!Number.isFinite(parsedDate)) {
        throw badRequest(`Invalid 'after' cursor '${afterTrimmed}'`, {
          error: "invalid_cursor",
          code: "invalid_cursor",
        });
      }
      issueConditions.push(gt(issues.updatedAt, new Date(parsedDate)));
    }
  }

  const snapshotCursor = await getLatestCompanyEventCursor(db, companyId);

  const candidateRows = await db
    .select()
    .from(issues)
    .where(and(...issueConditions))
    .orderBy(desc(issues.createdAt), desc(issues.issueNumber), desc(issues.id))
    .limit(limit);

  const pageViews = await loadHeadlessIssueViews(db, candidateRows);
  const pageIssueIds = pageViews.map((v) => v.id);

  const replyCounts = new Map<string, number>();
  const latestReplies = new Map<string, CommentView>();

  if (pageIssueIds.length > 0) {
    const commentRows = await db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, pageIssueIds),
          isNull(issueComments.deletedAt),
        ),
      )
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id));

    const identifierByIssueId = new Map(
      pageViews.map((v) => [v.id, v.identifier]),
    );
    const cursorByIssueId = new Map(pageViews.map((v) => [v.id, v.cursor]));

    for (const c of commentRows) {
      replyCounts.set(c.issueId, (replyCounts.get(c.issueId) ?? 0) + 1);
      if (!latestReplies.has(c.issueId)) {
        latestReplies.set(
          c.issueId,
          serializeCommentView(
            c,
            identifierByIssueId.get(c.issueId) ?? c.issueId,
            cursorByIssueId.get(c.issueId) ?? "evt_0",
          ),
        );
      }
    }
  }

  const items: ChannelPage["items"] = pageViews.map((view) => ({
    ...view,
    replyCount: replyCounts.get(view.id) ?? 0,
    latestReply: latestReplies.get(view.id) ?? null,
  }));

  return {
    kind: "channel",
    channel: channelDisplay,
    items,
    cursor: snapshotCursor,
  };
}
