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
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  boardEvents,
  channels,
  companies,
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
import { badRequest, conflict, notFound } from "../errors.js";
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
  escapeSqlLikePattern,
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

interface ChannelCountAggRow {
  channelId: string;
  threadCount: number;
  openTaskCount: number;
  definitelyReadyCount: number;
  ambiguousReadyIssueIds: string[] | string | null;
}

interface ChannelListQueryRow {
  companyExistsId?: string;
  id: string | null;
  companyId: string | null;
  path: string | null;
  description: string | null;
  visibility: string | null;
  defaultProjectId: string | null;
  queueConfig: ChannelQueueConfig | string | null;
  lastActivityAt: Date | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  threadCount: number;
  openTaskCount: number;
  definitelyReadyCount: number;
  ambiguousReadyIssueIds: string[] | string | null;
}

function extractExecuteRows<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { rows?: unknown }).rows)) {
    return (raw as { rows: T[] }).rows;
  }
  return [];
}

function parseUuidArray(value: string[] | string | null | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter((id): id is string => Boolean(id));
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const inner = trimmed.slice(1, -1);
  if (!inner) return [];
  return inner.split(",").map((part) => part.trim()).filter(Boolean);
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseQueueConfig(value: ChannelQueueConfig | string | null | undefined): ChannelQueueConfig {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? (parsed as ChannelQueueConfig) : {};
    } catch {
      return {};
    }
  }
  return value;
}

async function resolveAmbiguousReadyCounts(
  dbOrTx: DbOrTx,
  companyId: string,
  entries: Array<{ channelId: string; ambiguousIds: string[] }>,
): Promise<Map<string, number>> {
  const readyByChannel = new Map<string, number>();
  const allAmbiguousIds: string[] = [];
  for (const entry of entries) {
    for (const issueId of entry.ambiguousIds) {
      allAmbiguousIds.push(issueId);
    }
  }
  if (allAmbiguousIds.length === 0) return readyByChannel;

  const readinessMap = await listIssueDependencyReadinessMap(
    dbOrTx as unknown as Db,
    companyId,
    allAmbiguousIds,
    false,
  );
  for (const entry of entries) {
    let extraReady = 0;
    for (const issueId of entry.ambiguousIds) {
      const readiness = readinessMap.get(issueId);
      if (!readiness || readiness.isDependencyReady) {
        extraReady += 1;
      }
    }
    if (extraReady > 0) {
      readyByChannel.set(entry.channelId, extraReady);
    }
  }
  return readyByChannel;
}

export async function buildChannelViews(
  dbOrTx: DbOrTx,
  companyId: string,
  channelRows: Array<typeof channels.$inferSelect>,
): Promise<ChannelView[]> {
  if (channelRows.length === 0) return [];

  const channelIds = channelRows.map((c) => c.id);
  const channelIdList = sql.join(
    channelIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const rawAgg = await dbOrTx.execute(sql`
    WITH channel_issues AS (
      SELECT
        i.id,
        i.channel_id,
        i.status,
        (
          i.status = 'todo'
          AND i.assignee_agent_id IS NULL
          AND i.assignee_user_id IS NULL
          AND i.conversation_agent_id IS NULL
        ) AS is_candidate_ready
      FROM issues i
      WHERE i.company_id = ${companyId}::uuid
        AND i.channel_id IN (${channelIdList})
        AND i.hidden_at IS NULL
    ),
    candidate_blockers AS (
      SELECT
        r.related_issue_id AS issue_id,
        bool_or(b.status <> 'done') AS has_open_blocker,
        bool_or(b.status = 'done' AND b.execution_workspace_id IS NOT NULL) AS has_ws_done_blocker
      FROM issue_relations r
      INNER JOIN issues b ON b.id = r.issue_id
      WHERE r.company_id = ${companyId}::uuid
        AND r.type = 'blocks'
        AND r.related_issue_id IN (
          SELECT id FROM channel_issues WHERE is_candidate_ready
        )
      GROUP BY r.related_issue_id
    )
    SELECT
      ci.channel_id AS "channelId",
      count(*)::int AS "threadCount",
      count(*) FILTER (
        WHERE ci.status IN ('todo', 'in_progress', 'in_review', 'blocked')
      )::int AS "openTaskCount",
      count(*) FILTER (
        WHERE ci.is_candidate_ready
          AND COALESCE(cb.has_open_blocker, false) = false
          AND COALESCE(cb.has_ws_done_blocker, false) = false
      )::int AS "definitelyReadyCount",
      COALESCE(
        array_agg(ci.id) FILTER (
          WHERE ci.is_candidate_ready
            AND COALESCE(cb.has_open_blocker, false) = false
            AND COALESCE(cb.has_ws_done_blocker, false) = true
        ),
        ARRAY[]::uuid[]
      ) AS "ambiguousReadyIssueIds"
    FROM channel_issues ci
    LEFT JOIN candidate_blockers cb ON cb.issue_id = ci.id
    GROUP BY ci.channel_id
  `);

  const aggRows = extractExecuteRows<ChannelCountAggRow>(rawAgg);
  const counts = new Map<
    string,
    { threadCount: number; openTaskCount: number; readyTaskCount: number }
  >();
  const ambiguousEntries: Array<{ channelId: string; ambiguousIds: string[] }> = [];

  for (const row of aggRows) {
    counts.set(row.channelId, {
      threadCount: Number(row.threadCount ?? 0),
      openTaskCount: Number(row.openTaskCount ?? 0),
      readyTaskCount: Number(row.definitelyReadyCount ?? 0),
    });
    const ambiguousIds = parseUuidArray(row.ambiguousReadyIssueIds);
    if (ambiguousIds.length > 0) {
      ambiguousEntries.push({ channelId: row.channelId, ambiguousIds });
    }
  }

  if (ambiguousEntries.length > 0) {
    const extraReadyByChannel = await resolveAmbiguousReadyCounts(
      dbOrTx,
      companyId,
      ambiguousEntries,
    );
    for (const [chId, extra] of extraReadyByChannel) {
      const existing = counts.get(chId);
      if (existing) {
        existing.readyTaskCount += extra;
      }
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

function buildChannelPrivacySqlCondition(
  companyId: string,
  actor: HeadlessActorContext,
): SQL | null {
  if (actor.isInstanceAdmin || actor.principalType === "local_trusted") {
    return null;
  }
  const branches: SQL[] = [sql`c.visibility <> 'private'`];
  if (actor.agentId) {
    branches.push(sql`c.created_by_agent_id = ${actor.agentId}::uuid`);
  }
  if (actor.userId) {
    branches.push(sql`c.created_by_user_id = ${actor.userId}`);
  }
  const subjectBranches: SQL[] = [];
  if (actor.agentId) {
    subjectBranches.push(
      sql`(cam.subject_type = 'agent' AND cam.subject_id = ${actor.agentId})`,
    );
  }
  if (actor.userId) {
    subjectBranches.push(
      sql`(cam.subject_type = 'user' AND cam.subject_id = ${actor.userId})`,
    );
  }
  if (subjectBranches.length > 0) {
    const subjectCondition =
      subjectBranches.length === 1
        ? subjectBranches[0]!
        : sql`(${sql.join(subjectBranches, sql` OR `)})`;
    branches.push(sql`EXISTS (
      SELECT 1
      FROM channel_access_members cam
      WHERE cam.company_id = ${companyId}::uuid
        AND cam.channel_id = c.id
        AND ${subjectCondition}
    )`);
  }
  return sql`(${sql.join(branches, sql` OR `)})`;
}

export async function listChannels(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  prefix?: string,
  opts?: { verifyCompanyExists?: boolean },
): Promise<ChannelView[]> {
  enforceHeadlessScopes(actor, { action: "read" });

  const channelFilters: SQL[] = [sql`c.archived_at IS NULL`];
  if (!opts?.verifyCompanyExists) {
    channelFilters.unshift(sql`c.company_id = ${companyId}::uuid`);
  }

  if (prefix && prefix.trim().length > 0) {
    const norm = normalizeChannelPathOrThrow(prefix, {
      allowSubtreePrefix: true,
    });
    const likePattern = `${escapeSqlLikePattern(norm.path)}/%`;
    channelFilters.push(
      sql`(c.path = ${norm.path} OR c.path LIKE ${likePattern} ESCAPE '\\')`,
    );
  }

  if (actor.companyId !== companyId) {
    if (opts?.verifyCompanyExists) {
      const [company] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1);
      if (!company) {
        throw notFound("Company not found");
      }
    }
    return [];
  }

  const privacyCondition = buildChannelPrivacySqlCondition(companyId, actor);
  if (privacyCondition) {
    channelFilters.push(privacyCondition);
  }

  const channelWhereSql = sql.join(channelFilters, sql` AND `);

  const channelIssuesCteSql = sql`
    channel_issues AS MATERIALIZED (
      SELECT
        i.id,
        i.channel_id,
        i.status,
        (
          i.status = 'todo'
          AND i.assignee_agent_id IS NULL
          AND i.assignee_user_id IS NULL
          AND i.conversation_agent_id IS NULL
        ) AS is_candidate_ready
      FROM visible_channels vc
      INNER JOIN LATERAL (
        SELECT
          iss.id,
          iss.channel_id,
          iss.status,
          iss.assignee_agent_id,
          iss.assignee_user_id,
          iss.conversation_agent_id
        FROM issues iss
        WHERE iss.company_id = ${companyId}::uuid
          AND iss.channel_id = vc.id
          AND iss.hidden_at IS NULL
      ) i ON true
    ),
    candidate_blockers AS (
      SELECT
        r.related_issue_id AS issue_id,
        bool_or(b.status <> 'done') AS has_open_blocker,
        bool_or(b.status = 'done' AND b.execution_workspace_id IS NOT NULL) AS has_ws_done_blocker
      FROM issue_relations r
      INNER JOIN issues b ON b.id = r.issue_id
      WHERE r.company_id = ${companyId}::uuid
        AND r.type = 'blocks'
        AND r.related_issue_id IN (
          SELECT id FROM channel_issues WHERE is_candidate_ready
        )
      GROUP BY r.related_issue_id
    ),
    channel_counts AS (
      SELECT
        ci.channel_id,
        count(*)::int AS thread_count,
        count(*) FILTER (
          WHERE ci.status IN ('todo', 'in_progress', 'in_review', 'blocked')
        )::int AS open_task_count,
        count(*) FILTER (
          WHERE ci.is_candidate_ready
            AND COALESCE(cb.has_open_blocker, false) = false
            AND COALESCE(cb.has_ws_done_blocker, false) = false
        )::int AS definitely_ready_count,
        COALESCE(
          array_agg(ci.id) FILTER (
            WHERE ci.is_candidate_ready
              AND COALESCE(cb.has_open_blocker, false) = false
              AND COALESCE(cb.has_ws_done_blocker, false) = true
          ),
          ARRAY[]::uuid[]
        ) AS ambiguous_ready_issue_ids
      FROM channel_issues ci
      LEFT JOIN candidate_blockers cb ON cb.issue_id = ci.id
      GROUP BY ci.channel_id
    )
  `;

  const rawResult = opts?.verifyCompanyExists
    ? await db.execute(sql`
        WITH target_company AS (
          SELECT id FROM companies WHERE id = ${companyId}::uuid
        ),
        visible_channels AS MATERIALIZED (
          SELECT
            c.id,
            c.company_id,
            c.path,
            c.description,
            c.visibility,
            c.default_project_id,
            c.queue_config,
            c.last_activity_at,
            c.created_at,
            c.updated_at
          FROM target_company tc
          INNER JOIN channels c ON c.company_id = tc.id
          WHERE ${channelWhereSql}
        ),
        ${channelIssuesCteSql}
        SELECT
          tc.id AS "companyExistsId",
          c.id,
          c.company_id AS "companyId",
          c.path,
          c.description,
          c.visibility,
          c.default_project_id AS "defaultProjectId",
          c.queue_config AS "queueConfig",
          c.last_activity_at AS "lastActivityAt",
          c.created_at AS "createdAt",
          c.updated_at AS "updatedAt",
          COALESCE(counts.thread_count, 0)::int AS "threadCount",
          COALESCE(counts.open_task_count, 0)::int AS "openTaskCount",
          COALESCE(counts.definitely_ready_count, 0)::int AS "definitelyReadyCount",
          COALESCE(counts.ambiguous_ready_issue_ids, ARRAY[]::uuid[]) AS "ambiguousReadyIssueIds"
        FROM target_company tc
        LEFT JOIN visible_channels c ON true
        LEFT JOIN channel_counts counts ON counts.channel_id = c.id
        ORDER BY c.path ASC
      `)
    : await db.execute(sql`
        WITH visible_channels AS MATERIALIZED (
          SELECT
            c.id,
            c.company_id,
            c.path,
            c.description,
            c.visibility,
            c.default_project_id,
            c.queue_config,
            c.last_activity_at,
            c.created_at,
            c.updated_at
          FROM channels c
          WHERE ${channelWhereSql}
        ),
        ${channelIssuesCteSql}
        SELECT
          c.id,
          c.company_id AS "companyId",
          c.path,
          c.description,
          c.visibility,
          c.default_project_id AS "defaultProjectId",
          c.queue_config AS "queueConfig",
          c.last_activity_at AS "lastActivityAt",
          c.created_at AS "createdAt",
          c.updated_at AS "updatedAt",
          COALESCE(counts.thread_count, 0)::int AS "threadCount",
          COALESCE(counts.open_task_count, 0)::int AS "openTaskCount",
          COALESCE(counts.definitely_ready_count, 0)::int AS "definitelyReadyCount",
          COALESCE(counts.ambiguous_ready_issue_ids, ARRAY[]::uuid[]) AS "ambiguousReadyIssueIds"
        FROM visible_channels c
        LEFT JOIN channel_counts counts ON counts.channel_id = c.id
        ORDER BY c.path ASC
      `);

  const rows = extractExecuteRows<ChannelListQueryRow>(rawResult);
  if (opts?.verifyCompanyExists && rows.length === 0) {
    throw notFound("Company not found");
  }

  const scopedRows = rows.filter(
    (row): row is ChannelListQueryRow & { id: string; companyId: string; path: string; visibility: string; lastActivityAt: Date | string; createdAt: Date | string; updatedAt: Date | string } =>
      Boolean(row.id && row.path && isChannelAllowedByScopes(actor, row.path)),
  );
  if (scopedRows.length === 0) return [];

  const ambiguousEntries: Array<{ channelId: string; ambiguousIds: string[] }> = [];
  for (const row of scopedRows) {
    const ambiguousIds = parseUuidArray(row.ambiguousReadyIssueIds);
    if (ambiguousIds.length > 0) {
      ambiguousEntries.push({ channelId: row.id, ambiguousIds });
    }
  }

  const extraReadyByChannel =
    ambiguousEntries.length > 0
      ? await resolveAmbiguousReadyCounts(db, companyId, ambiguousEntries)
      : new Map<string, number>();

  return scopedRows.map((row) => ({
    id: row.id,
    companyId: row.companyId,
    path: row.path,
    description: row.description ?? null,
    visibility: row.visibility as ChannelView["visibility"],
    defaultProjectId: row.defaultProjectId ?? null,
    queueConfig: parseQueueConfig(row.queueConfig),
    threadCount: Number(row.threadCount ?? 0),
    openTaskCount: Number(row.openTaskCount ?? 0),
    readyTaskCount:
      Number(row.definitelyReadyCount ?? 0) +
      (extraReadyByChannel.get(row.id) ?? 0),
    lastActivityAt: toIsoTimestamp(row.lastActivityAt),
    createdAt: toIsoTimestamp(row.createdAt),
    updatedAt: toIsoTimestamp(row.updatedAt),
  }));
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
