import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  activityLog,
  authUsers,
  fastResponseRequests,
  heartbeatRuns,
  issueComments,
  type Db,
} from "@paperclipai/db";
import {
  issueCommentAuthorTypeSchema,
  issueCommentMetadataSchema,
  issueCommentPresentationSchema,
  type IssueCommentAuthorType,
  type IssueCommentDerivedAuthorSource,
  type IssueCommentMetadata,
  type IssueCommentPresentation,
} from "@paperclipai/shared";
import { parseObject } from "../adapters/utils.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { logger } from "../middleware/logger.js";
import {
  LEGACY_WITHHELD_RUN_COMMENT,
  projectHistoricalHeartbeatRunComment,
} from "./heartbeat-run-summary.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  deriveIssueCommentRunLogAttribution,
  readIssueCommentRunLogText,
} from "./issues.js";

/**
 * Tasks read at the same time by one chat bootstrap request. Shared per-issue
 * tables are batched ahead of this fan-out, so concurrency bounds top-level
 * parallel query waves against small database pools.
 */
export const ISSUE_CHAT_BOOTSTRAP_TASK_CONCURRENCY = 4;

const NON_HUMAN_SENTINEL_AUTHOR_USER_IDS = new Set<string>(["local-board"]);
const ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS = 60_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS = 8;

type RawIssueCommentRow = typeof issueComments.$inferSelect;

type DerivedIssueCommentAttribution = {
  derivedAuthorAgentId: string;
  derivedCreatedByRunId: string;
  derivedAuthorSource: IssueCommentDerivedAuthorSource;
};

export type IssueChatBootstrapCommentInput = {
  id: string;
  companyId: string;
  description?: string | null;
  conversationAgentId?: string | null;
};

function toTimestampMs(value: Date | string | null | undefined) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" && value.length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function deriveIssueCommentAuthorType(comment: {
  authorType?: string | null;
  authorAgentId?: string | null;
  authorUserId?: string | null;
}): IssueCommentAuthorType {
  const explicit = issueCommentAuthorTypeSchema.safeParse(comment.authorType);
  if (explicit.success) return explicit.data;
  if (comment.authorAgentId) return "agent";
  if (comment.authorUserId) return "user";
  return "system";
}

function redactIssueComment<
  T extends {
    body: string;
    authorType?: string | null;
    authorAgentId?: string | null;
    authorUserId?: string | null;
    presentation?: unknown;
    metadata?: unknown;
    deletedAt?: Date | string | null;
    deletedByType?: "agent" | "user" | null;
    deletedByAgentId?: string | null;
    deletedByUserId?: string | null;
    deletedByRunId?: string | null;
  },
>(
  comment: T,
  censorUsernameInLogs: boolean,
): T & {
  authorType: IssueCommentAuthorType;
  presentation: IssueCommentPresentation | null;
  metadata: IssueCommentMetadata | null;
} {
  const deletedAt = comment.deletedAt ?? null;
  if (deletedAt) {
    return {
      ...comment,
      authorType: deriveIssueCommentAuthorType(comment),
      body: "",
      presentation: null,
      metadata: null,
      ...("kvLabels" in comment ? { kvLabels: {} } : {}),
      ...("schemaBlocks" in comment ? { schemaBlocks: [] } : {}),
      deletedAt,
      deletedByType: comment.deletedByType ?? null,
      deletedByAgentId: comment.deletedByAgentId ?? null,
      deletedByUserId: comment.deletedByUserId ?? null,
      deletedByRunId: comment.deletedByRunId ?? null,
    };
  }

  return {
    ...comment,
    authorType: deriveIssueCommentAuthorType(comment),
    body: redactCurrentUserText(comment.body, {
      enabled: censorUsernameInLogs,
    }),
    presentation: issueCommentPresentationSchema
      .nullable()
      .catch(null)
      .parse(comment.presentation ?? null),
    metadata: issueCommentMetadataSchema
      .nullable()
      .catch(null)
      .parse(comment.metadata ?? null),
  };
}

async function projectHistoricalRunCommentsBatch<
  T extends { body: string; createdByRunId: string | null },
>(db: Db, companyId: string, comments: T[]): Promise<T[]> {
  const runIds = [
    ...new Set(
      comments.flatMap((comment) =>
        comment.createdByRunId && comment.body === LEGACY_WITHHELD_RUN_COMMENT
          ? [comment.createdByRunId]
          : [],
      ),
    ),
  ];
  if (runIds.length === 0) return comments;
  const runResults = await db
    .select({ id: heartbeatRuns.id, resultJson: heartbeatRuns.resultJson })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds)));
  const resultByRunId = new Map(
    runResults.map((run) => [run.id, parseObject(run.resultJson)]),
  );
  return comments.map((comment) => {
    if (!comment.createdByRunId) return comment;
    const body = projectHistoricalHeartbeatRunComment(
      comment.body,
      resultByRunId.get(comment.createdByRunId),
    );
    return body === comment.body ? comment : { ...comment, body };
  });
}

async function enrichCommentsWithFastResponseSourceBatch<
  T extends {
    companyId: string;
    fastResponseRequestId?: string | null;
  },
>(
  db: Db,
  companyId: string,
  comments: readonly T[],
): Promise<Array<T & { fastResponseSourceCommentId?: string | null }>> {
  const requestIds = [
    ...new Set(
      comments
        .map((comment) => comment.fastResponseRequestId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  if (requestIds.length === 0) {
    return comments as Array<T & { fastResponseSourceCommentId?: string | null }>;
  }
  const rows = await db
    .select({
      id: fastResponseRequests.id,
      companyId: fastResponseRequests.companyId,
      sourceCommentId: fastResponseRequests.sourceCommentId,
    })
    .from(fastResponseRequests)
    .where(
      and(
        eq(fastResponseRequests.companyId, companyId),
        inArray(fastResponseRequests.id, requestIds),
      ),
    );
  const sourceByRequestKey = new Map(
    rows.map(
      (row) => [`${row.companyId}:${row.id}`, row.sourceCommentId ?? null] as const,
    ),
  );
  return comments.map((comment) =>
    comment.fastResponseRequestId
      ? {
          ...comment,
          fastResponseSourceCommentId:
            sourceByRequestKey.get(
              `${comment.companyId}:${comment.fastResponseRequestId}`,
            ) ?? null,
        }
      : comment,
  );
}

async function persistDerivedIssueCommentAttributionBatch(
  db: Db,
  derivedByCommentId: ReadonlyMap<string, DerivedIssueCommentAttribution>,
) {
  if (derivedByCommentId.size === 0) return;
  const rows = [...derivedByCommentId].map(
    ([commentId, derived]) =>
      sql`(${commentId}::uuid, ${derived.derivedAuthorAgentId}::uuid, ${derived.derivedCreatedByRunId}::uuid, ${derived.derivedAuthorSource}::text)`,
  );
  try {
    await db.execute(sql`
      UPDATE ${issueComments} AS c
      SET derived_author_agent_id = v.agent_id,
          derived_created_by_run_id = v.run_id,
          derived_author_source = v.source
      FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(comment_id, agent_id, run_id, source)
      WHERE c.id = v.comment_id AND c.derived_author_agent_id IS NULL
    `);
  } catch (err) {
    logger.warn(
      { err, commentIds: [...derivedByCommentId.keys()] },
      "failed to persist derived issue-comment attribution",
    );
  }
}

async function enrichCommentsWithDerivedAgentAttributionBatch(
  db: Db,
  companyId: string,
  comments: readonly RawIssueCommentRow[],
): Promise<readonly RawIssueCommentRow[]> {
  const preliminary = comments.filter(
    (comment) =>
      !comment.authorAgentId &&
      !!comment.authorUserId &&
      !comment.derivedAuthorAgentId,
  );
  if (preliminary.length === 0) return comments;

  const nonSentinelAuthorUserIds = [
    ...new Set(
      preliminary
        .map((comment) => comment.authorUserId)
        .filter(
          (id): id is string =>
            !!id && !NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(id),
        ),
    ),
  ];
  const genuineUserIds = nonSentinelAuthorUserIds.length > 0
    ? new Set(
        (
          await db
            .select({ id: authUsers.id })
            .from(authUsers)
            .where(inArray(authUsers.id, nonSentinelAuthorUserIds))
        ).map((row) => row.id),
      )
    : new Set<string>();

  const candidates = preliminary.filter(
    (comment) =>
      NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(comment.authorUserId!) ||
      !genuineUserIds.has(comment.authorUserId!),
  );
  if (candidates.length === 0) return comments;

  const candidatesByIssue = new Map<string, RawIssueCommentRow[]>();
  for (const candidate of candidates) {
    let bucket = candidatesByIssue.get(candidate.issueId);
    if (!bucket) {
      bucket = [];
      candidatesByIssue.set(candidate.issueId, bucket);
    }
    bucket.push(candidate);
  }

  type IssueAttributionScope = {
    issueId: string;
    issueCandidates: RawIssueCommentRow[];
    minCommentCreatedAtIso: string;
    maxCommentCreatedAtIso: string;
    ownRunIds: string[];
  };
  const scopes: IssueAttributionScope[] = [];
  for (const [issueId, issueCandidates] of candidatesByIssue) {
    let minCommentCreatedAtMs: number | null = null;
    let maxCommentCreatedAtMs: number | null = null;
    for (const comment of issueCandidates) {
      const timestamp = toTimestampMs(comment.createdAt);
      if (timestamp === null) continue;
      minCommentCreatedAtMs = minCommentCreatedAtMs === null ? timestamp : Math.min(minCommentCreatedAtMs, timestamp);
      maxCommentCreatedAtMs = maxCommentCreatedAtMs === null ? timestamp : Math.max(maxCommentCreatedAtMs, timestamp);
    }
    if (minCommentCreatedAtMs === null || maxCommentCreatedAtMs === null) continue;
    scopes.push({
      issueId,
      issueCandidates,
      minCommentCreatedAtIso: new Date(minCommentCreatedAtMs).toISOString(),
      maxCommentCreatedAtIso: new Date(
        maxCommentCreatedAtMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS,
      ).toISOString(),
      ownRunIds: [
        ...new Set(
          issueCandidates
            .map((comment) => comment.createdByRunId)
            .filter((id): id is string => !!id),
        ),
      ],
    });
  }
  if (scopes.length === 0) return comments;

  const scopeIssueIds = scopes.map((scope) => scope.issueId);
  const scopeMinIsos = scopes.map((scope) => scope.minCommentCreatedAtIso);
  const scopeMaxIsos = scopes.map((scope) => scope.maxCommentCreatedAtIso);
  const ownRunIssueIds: string[] = [];
  const ownRunIdsFlat: string[] = [];
  for (const scope of scopes) {
    for (const runId of scope.ownRunIds) {
      ownRunIssueIds.push(scope.issueId);
      ownRunIdsFlat.push(runId);
    }
  }

  const candidateRunBranches = [
    sql`
      select ti.issue_id::text as target_issue_id, window_run.run_id
      from unnest(
        ${sql.param(scopeIssueIds)}::uuid[],
        ${sql.param(scopeMinIsos)}::text[],
        ${sql.param(scopeMaxIsos)}::text[]
      ) as ti(issue_id, min_iso, max_iso)
      cross join lateral (
        select hr_ctx.id as run_id
        from ${heartbeatRuns} hr_ctx
        where hr_ctx.company_id = ${companyId}::uuid
          and (hr_ctx.context_snapshot ->> 'issueId') = ti.issue_id::text
          and coalesce(hr_ctx.finished_at, hr_ctx.created_at) >= ti.min_iso::timestamptz
          and coalesce(hr_ctx.started_at, hr_ctx.created_at) <= ti.max_iso::timestamptz
        union
        select al.run_id
        from ${activityLog} al
        inner join ${heartbeatRuns} hr_al
          on hr_al.id = al.run_id and hr_al.company_id = ${companyId}::uuid
        where al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ti.issue_id::text
          and al.run_id is not null
          and coalesce(hr_al.finished_at, hr_al.created_at) >= ti.min_iso::timestamptz
          and coalesce(hr_al.started_at, hr_al.created_at) <= ti.max_iso::timestamptz
      ) window_run
    `,
  ];
  if (ownRunIdsFlat.length > 0) {
    candidateRunBranches.push(sql`
      select own_pair.issue_id::text as target_issue_id, own_pair.run_id
      from unnest(
        ${sql.param(ownRunIssueIds)}::uuid[],
        ${sql.param(ownRunIdsFlat)}::uuid[]
      ) as own_pair(issue_id, run_id)
    `);
  }

  const matchedRunRows = await db
    .select({
      targetIssueId: sql<string>`matched_attr.target_issue_id`,
      runId: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      createdAt: heartbeatRuns.createdAt,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      logStore: heartbeatRuns.logStore,
      logRef: heartbeatRuns.logRef,
      logBytes: heartbeatRuns.logBytes,
    })
    .from(heartbeatRuns)
    .innerJoin(
      sql`(${sql.join(candidateRunBranches, sql` union `)}) as matched_attr`,
      sql`${heartbeatRuns.id} = matched_attr.run_id`,
    )
    .where(eq(heartbeatRuns.companyId, companyId))
    .orderBy(sql`matched_attr.target_issue_id asc`, desc(heartbeatRuns.createdAt));

  type AttributionRunRow = Omit<(typeof matchedRunRows)[number], "targetIssueId">;
  const runsByIssue = new Map<string, AttributionRunRow[]>();
  for (const row of matchedRunRows) {
    const { targetIssueId, ...run } = row;
    let list = runsByIssue.get(targetIssueId);
    if (!list) {
      list = [];
      runsByIssue.set(targetIssueId, list);
    }
    list.push(run);
  }

  const derivedByCommentId = new Map<string, DerivedIssueCommentAttribution>();
  const unresolvedScopes: Array<{
    issueCandidates: RawIssueCommentRow[];
    unresolved: RawIssueCommentRow[];
    runs: AttributionRunRow[];
  }> = [];
  const runIdsToRead = new Set<string>();
  const runByIdForLogRead = new Map<string, AttributionRunRow>();

  for (const scope of scopes) {
    const runs = runsByIssue.get(scope.issueId);
    if (!runs || runs.length === 0) continue;

    const runsWithoutLogs = runs.map((run) => ({ ...run, logContent: "" }));
    const issueDerived = new Map<string, DerivedIssueCommentAttribution>(
      deriveIssueCommentRunLogAttribution(scope.issueCandidates, runsWithoutLogs),
    );
    for (const [commentId, derived] of issueDerived) {
      derivedByCommentId.set(commentId, derived);
    }

    const unresolved = scope.issueCandidates.filter((comment) => !issueDerived.has(comment.id));
    if (unresolved.length === 0) continue;

    let hasOverlap = false;
    for (const run of runs) {
      const runStartMs = toTimestampMs(run.startedAt ?? run.createdAt);
      const runEndMs = toTimestampMs(run.finishedAt ?? run.createdAt);
      if (runStartMs === null || runEndMs === null) continue;
      for (const comment of unresolved) {
        const commentCreatedAtMs = toTimestampMs(comment.createdAt);
        if (commentCreatedAtMs === null) continue;
        if (
          commentCreatedAtMs >= runStartMs &&
          commentCreatedAtMs <= runEndMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS
        ) {
          runIdsToRead.add(run.runId);
          runByIdForLogRead.set(run.runId, run);
          hasOverlap = true;
          break;
        }
      }
    }
    if (hasOverlap) {
      unresolvedScopes.push({ issueCandidates: scope.issueCandidates, unresolved, runs });
    }
  }

  if (runIdsToRead.size > 0) {
    const runsToRead = [...runByIdForLogRead.values()];
    const logByRunId = new Map<string, string>();
    for (
      let index = 0;
      index < runsToRead.length;
      index += ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS
    ) {
      const batch = runsToRead.slice(
        index,
        index + ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS,
      );
      await Promise.all(
        batch.map(async (run) => {
          logByRunId.set(run.runId, await readIssueCommentRunLogText(run, db));
        }),
      );
    }
    for (const scope of unresolvedScopes) {
      const runsWithLogs = scope.runs.map((run) => ({
        ...run,
        logContent: logByRunId.get(run.runId) ?? "",
      }));
      for (const [commentId, derived] of deriveIssueCommentRunLogAttribution(
        scope.unresolved,
        runsWithLogs,
      )) {
        derivedByCommentId.set(commentId, derived);
      }
    }
  }

  if (derivedByCommentId.size === 0) return comments;
  await persistDerivedIssueCommentAttributionBatch(db, derivedByCommentId);
  return comments.map((comment) => {
    const derived = derivedByCommentId.get(comment.id);
    return derived ? { ...comment, ...derived } : comment;
  });
}

async function enrichIssueCommentsBatch(
  db: Db,
  companyId: string,
  rows: RawIssueCommentRow[],
) {
  if (rows.length === 0) return [];
  const instanceSettings = instanceSettingsService(db);
  const [
    { censorUsernameInLogs },
    projectedComments,
    attributedComments,
    fastResponseComments,
  ] = await Promise.all([
    instanceSettings.getGeneral(),
    projectHistoricalRunCommentsBatch(db, companyId, rows),
    enrichCommentsWithDerivedAgentAttributionBatch(db, companyId, rows),
    enrichCommentsWithFastResponseSourceBatch(db, companyId, rows),
  ]);
  return rows.map((row, index) => {
    const projected = projectedComments[index] ?? row;
    const attributed = attributedComments[index] ?? row;
    const fastResponse = fastResponseComments[index];
    const merged = {
      ...row,
      body: projected.body,
      derivedAuthorAgentId: attributed.derivedAuthorAgentId,
      derivedCreatedByRunId: attributed.derivedCreatedByRunId,
      derivedAuthorSource: attributed.derivedAuthorSource,
      ...(fastResponse && "fastResponseSourceCommentId" in fastResponse
        ? { fastResponseSourceCommentId: fastResponse.fastResponseSourceCommentId }
        : {}),
    };
    return redactIssueComment(merged, censorUsernameInLogs);
  });
}

export type EnrichedIssueChatBootstrapComment = Awaited<
  ReturnType<typeof enrichIssueCommentsBatch>
>[number];

function buildIssueChatBootstrapCommentWindow(
  isConversation: boolean,
  comments: EnrichedIssueChatBootstrapComment[],
  convRecent: RawIssueCommentRow[],
  ordRecent: RawIssueCommentRow[],
) {
  if (isConversation) {
    return {
      conversation: true as const,
      comments,
      latestCommentId: comments[0]?.id ?? null,
      oldestCommentId: comments.at(-1)?.id ?? null,
      hasMore: convRecent.length > 20,
    };
  }
  const included = new Set(comments.map((comment) => comment.id));
  return {
    conversation: false as const,
    comments,
    latestCommentId: ordRecent[0]?.id ?? null,
    hasMore: ordRecent.slice(4).some((comment) => !included.has(comment.id)),
  };
}

export type IssueChatBootstrapCommentWindow = ReturnType<
  typeof buildIssueChatBootstrapCommentWindow
>;

/**
 * Fetch bounded recent-comment windows across all readable issues in a single
 * batched lateral SQL query with inline integer LIMIT literals, then enrich
 * the deduplicated comment set in one batch pass.
 */
export async function readRecentCommentWindowsForIssues(
  db: Db,
  companyId: string,
  issues: readonly IssueChatBootstrapCommentInput[],
): Promise<Map<string, IssueChatBootstrapCommentWindow>> {
  const uniqueIssues: IssueChatBootstrapCommentInput[] = [];
  const seenIssueIds = new Set<string>();
  for (const issue of issues) {
    if (issue.companyId !== companyId || seenIssueIds.has(issue.id)) continue;
    seenIssueIds.add(issue.id);
    uniqueIssues.push(issue);
  }
  const result = new Map<string, IssueChatBootstrapCommentWindow>();
  if (uniqueIssues.length === 0) return result;

  const conversationIds: string[] = [];
  const ordinaryIds: string[] = [];
  const firstInstructionIds: string[] = [];
  for (const issue of uniqueIssues) {
    if (issue.conversationAgentId) {
      conversationIds.push(issue.id);
    } else {
      ordinaryIds.push(issue.id);
      if (!issue.description?.trim()) {
        firstInstructionIds.push(issue.id);
      }
    }
  }

  const branches = [];
  if (conversationIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'conv_recent'::text as slice_kind, r.ord, r.id as comment_id
      from unnest(${sql.param(conversationIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id, row_number() over (order by ic.created_at desc, ic.id desc)::int as ord
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
        order by ic.created_at desc, ic.id desc
        limit 21
      ) r
    `);
  }
  if (ordinaryIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_recent'::text as slice_kind, r.ord, r.id as comment_id
      from unnest(${sql.param(ordinaryIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id, row_number() over (order by ic.created_at desc, ic.id desc)::int as ord
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
        order by ic.created_at desc, ic.id desc
        limit 7
      ) r
    `);
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_human'::text as slice_kind, 1::int as ord, r.id as comment_id
      from unnest(${sql.param(ordinaryIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
          and (ic.author_type = 'user' or (ic.author_type is null and ic.author_user_id is not null))
        order by ic.created_at desc, ic.id desc
        limit 1
      ) r
    `);
  }
  if (firstInstructionIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_first'::text as slice_kind, 1::int as ord, r.id as comment_id
      from unnest(${sql.param(firstInstructionIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
          and (ic.author_type = 'user' or (ic.author_type is null and ic.author_user_id is not null))
        order by ic.created_at asc, ic.id asc
        limit 1
      ) r
    `);
  }

  const matchedRows = branches.length > 0
    ? await db
        .select({
          targetIssueId: sql<string>`matched.target_issue_id`,
          sliceKind: sql<string>`matched.slice_kind`,
          ord: sql<number>`matched.ord`,
          comment: issueComments,
        })
        .from(issueComments)
        .innerJoin(
          sql`(${sql.join(branches, sql` union all `)}) as matched`,
          and(
            eq(issueComments.companyId, companyId),
            sql`${issueComments.id} = matched.comment_id`,
          ),
        )
        .orderBy(sql`matched.target_issue_id asc`, sql`matched.slice_kind asc`, sql`matched.ord asc`)
    : [];

  type IssueSlices = {
    convRecent: RawIssueCommentRow[];
    ordRecent: RawIssueCommentRow[];
    ordHuman: RawIssueCommentRow[];
    ordFirst: RawIssueCommentRow[];
  };
  const slicesByIssue = new Map<string, IssueSlices>(
    uniqueIssues.map((issue) => [
      issue.id,
      { convRecent: [], ordRecent: [], ordHuman: [], ordFirst: [] },
    ]),
  );
  for (const row of matchedRows) {
    const slices = slicesByIssue.get(row.targetIssueId);
    if (!slices) continue;
    if (row.sliceKind === "conv_recent") slices.convRecent.push(row.comment);
    else if (row.sliceKind === "ord_recent") slices.ordRecent.push(row.comment);
    else if (row.sliceKind === "ord_human") slices.ordHuman.push(row.comment);
    else if (row.sliceKind === "ord_first") slices.ordFirst.push(row.comment);
  }

  const rawCommentsByIssue = new Map<string, RawIssueCommentRow[]>();
  const combinedUniqueById = new Map<string, RawIssueCommentRow>();
  for (const issue of uniqueIssues) {
    const slices = slicesByIssue.get(issue.id)!;
    const rawWindow = issue.conversationAgentId
      ? slices.convRecent.slice(0, 20)
      : [
          ...new Map(
            [...slices.ordFirst, ...slices.ordHuman, ...slices.ordRecent.slice(0, 4)].map((comment) => [
              comment.id,
              comment,
            ]),
          ).values(),
        ];
    rawCommentsByIssue.set(issue.id, rawWindow);
    for (const comment of rawWindow) {
      if (!combinedUniqueById.has(comment.id)) {
        combinedUniqueById.set(comment.id, comment);
      }
    }
  }

  const enrichedList = await enrichIssueCommentsBatch(
    db,
    companyId,
    [...combinedUniqueById.values()],
  );
  const enrichedById = new Map(enrichedList.map((comment) => [comment.id, comment] as const));

  for (const issue of uniqueIssues) {
    const slices = slicesByIssue.get(issue.id)!;
    const rawWindow = rawCommentsByIssue.get(issue.id)!;
    const comments = rawWindow.map((comment) => enrichedById.get(comment.id)!);
    result.set(
      issue.id,
      buildIssueChatBootstrapCommentWindow(
        Boolean(issue.conversationAgentId),
        comments,
        slices.convRecent,
        slices.ordRecent,
      ),
    );
  }

  return result;
}

export async function runTasksWithConcurrency(
  concurrency: number,
  tasks: ReadonlyArray<() => Promise<void>>,
): Promise<void> {
  if (tasks.length === 0) return;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length));
  let next = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (next < tasks.length) {
      const index = next++;
      await tasks[index]!();
    }
  });
  await Promise.all(workers);
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Resolve task references, keep the readable ones and read each in request
 * order. Missing, foreign and unreadable references are omitted without a
 * trace. The caller owns company scoping, authorization and the per-task
 * payloads, which must match the individual task endpoints. A task named twice
 * (by UUID and by identifier) is read once and returned under each reference.
 */
export async function readIssueChatBootstrapItems<TIssue extends { id: string; companyId: string }, TPayload extends object>(input: {
  companyId: string;
  refs: readonly string[];
  resolve?: (ref: string) => Promise<TIssue | null | undefined>;
  resolveBatch?: (refs: readonly string[]) => Promise<ReadonlyMap<string, TIssue>>;
  filterReadable: (issues: TIssue[]) => Promise<TIssue[]>;
  read?: (issue: TIssue) => Promise<TPayload>;
  readBatch?: (issues: TIssue[], concurrency: number) => Promise<ReadonlyMap<string, TPayload>>;
  concurrency?: number;
}): Promise<Array<{ ref: string } & TPayload>> {
  const concurrency = input.concurrency ?? ISSUE_CHAT_BOOTSTRAP_TASK_CONCURRENCY;
  let found: Array<{ ref: string; issue: TIssue }>;
  if (input.resolveBatch) {
    const resolvedByRef = await input.resolveBatch(input.refs);
    found = [];
    for (const ref of input.refs) {
      const issue = resolvedByRef.get(ref);
      if (issue && issue.companyId === input.companyId) {
        found.push({ ref, issue });
      }
    }
  } else {
    const resolve = input.resolve;
    if (!resolve) return [];
    const resolved = await mapWithConcurrency(input.refs, concurrency, async (ref) => {
      const issue = await resolve(ref);
      return issue && issue.companyId === input.companyId ? { ref, issue } : null;
    });
    found = resolved.filter((entry): entry is { ref: string; issue: TIssue } => entry !== null);
  }
  const issuesById = new Map<string, TIssue>();
  for (const entry of found) if (!issuesById.has(entry.issue.id)) issuesById.set(entry.issue.id, entry.issue);
  const readable = await input.filterReadable([...issuesById.values()]);
  if (readable.length === 0) return [];
  const payloads: ReadonlyMap<string, TPayload> = input.readBatch
    ? await input.readBatch(readable, concurrency)
    : new Map(
        await mapWithConcurrency(readable, concurrency, async (issue) => [issue.id, await input.read!(issue)] as const),
      );
  return found.flatMap(({ ref, issue }) => {
    const payload = payloads.get(issue.id);
    return payload ? [{ ref, ...payload }] : [];
  });
}
