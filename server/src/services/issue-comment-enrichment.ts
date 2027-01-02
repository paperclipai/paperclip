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
import { HttpError } from "../errors.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { logger } from "../middleware/logger.js";
import {
  LEGACY_WITHHELD_RUN_COMMENT,
  projectHistoricalHeartbeatRunComment,
} from "./heartbeat-run-summary.js";
import { instanceSettingsService } from "./instance-settings.js";
import { recoverSettledNativeRunLog } from "./native-runtime/native-run-log-recovery.js";
import { getRunLogStore, isRunLogStoreType } from "./run-log-store.js";

// Non-human author sentinels that agents post under. These ARE eligible for
// agent-attribution derivation even though `local-board` is also materialized
// as a row in the `user` table (it is the implicit board admin). Genuine human
// users — real signups with their own ids — are never reattributed.
const NON_HUMAN_SENTINEL_AUTHOR_USER_IDS = new Set<string>(["local-board"]);
const ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_LOG_BYTES = 2_000_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_CHUNK_BYTES = 256_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS = 60_000;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_PARALLEL_READS = 8;
const ISSUE_COMMENT_RUN_LOG_DERIVATION_TIMEOUT_MS = 3_000;
const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type IssueCommentRunLogAttributionCandidate = {
  id: string;
  createdAt: Date | string;
  authorAgentId?: string | null;
  authorUserId?: string | null;
  createdByRunId?: string | null;
};

export type IssueCommentRunLogAttributionRun = {
  runId: string;
  agentId: string;
  createdAt: Date | string;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  // Best-effort run log text. May be empty when logs were not read for a tier
  // that does not need them (run-id / run-window-unique); only the
  // `run_log_comment_post` tier consults this.
  logContent: string;
};

export type DerivedIssueCommentAttribution = {
  derivedAuthorAgentId: string;
  derivedCreatedByRunId: string;
  derivedAuthorSource: IssueCommentDerivedAuthorSource;
};

function toTimestampMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const timestamp = date.getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Best-effort agent attribution for comments whose stored author is a non-human
 * sentinel (e.g. `local-board`). Callers MUST pre-filter `comments` to drop any
 * comment whose `authorUserId` maps to a genuine user profile so a real board /
 * user comment is never reattributed.
 *
 * Only LOSSLESS signals are used — a comment is reattributed solely when a run
 * provably authored it. Pure run-window timing overlap is intentionally NOT a
 * signal: because agents post through the `local-board` subprocess, an agent
 * comment and a genuine human board comment are indistinguishable rows, so any
 * timing-based guess mis-attributes human board comments that merely coincided
 * with an agent run (Option A).
 *
 * Tiers, in descending confidence (first match wins per comment):
 *  1. `run_id` — the comment's own `createdByRunId` resolves to an agent run
 *     (lossless: that run authored the comment).
 *  2. `run_log_comment_post` — an overlapping run log contains the explicit
 *     `comment id: {id}` post marker (lossless: the run recorded posting it).
 */
export function deriveIssueCommentRunLogAttribution(
  comments: readonly IssueCommentRunLogAttributionCandidate[],
  runs: readonly IssueCommentRunLogAttributionRun[],
) {
  const derivedByCommentId = new Map<string, DerivedIssueCommentAttribution>();
  const runById = new Map(runs.map((run) => [run.runId, run] as const));

  for (const comment of comments) {
    if (comment.authorAgentId || !comment.authorUserId) continue;

    // Tier 1: the comment carries the run that authored it. Lossless even when
    // the author was recorded as the `local-board` sentinel.
    if (comment.createdByRunId) {
      const ownRun = runById.get(comment.createdByRunId);
      if (ownRun?.agentId) {
        derivedByCommentId.set(comment.id, {
          derivedAuthorAgentId: ownRun.agentId,
          derivedCreatedByRunId: ownRun.runId,
          derivedAuthorSource: "run_id",
        });
        continue;
      }
    }

    const commentCreatedAtMs = toTimestampMs(comment.createdAt);
    if (commentCreatedAtMs === null) continue;

    const overlappingRuns: Array<{
      run: IssueCommentRunLogAttributionRun;
      runEndMs: number;
    }> = [];
    for (const run of runs) {
      const runStartMs = toTimestampMs(run.startedAt ?? run.createdAt);
      const runEndMs = toTimestampMs(run.finishedAt ?? run.createdAt);
      if (runStartMs === null || runEndMs === null) continue;
      if (
        commentCreatedAtMs < runStartMs ||
        commentCreatedAtMs >
          runEndMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS
      ) {
        continue;
      }
      overlappingRuns.push({ run, runEndMs });
    }

    // Tier 2: an overlapping run log explicitly recorded posting this comment.
    let bestLogMatch: {
      runId: string;
      agentId: string;
      distanceMs: number;
    } | null = null;
    for (const { run, runEndMs } of overlappingRuns) {
      if (!run.logContent.includes(`comment id: ${comment.id}`)) continue;
      const distanceMs = Math.abs(runEndMs - commentCreatedAtMs);
      if (!bestLogMatch || distanceMs < bestLogMatch.distanceMs) {
        bestLogMatch = { runId: run.runId, agentId: run.agentId, distanceMs };
      }
    }
    if (bestLogMatch) {
      derivedByCommentId.set(comment.id, {
        derivedAuthorAgentId: bestLogMatch.agentId,
        derivedCreatedByRunId: bestLogMatch.runId,
        derivedAuthorSource: "run_log_comment_post",
      });
    }
  }

  return derivedByCommentId;
}

export async function readIssueCommentRunLogText(
  run: {
    runId?: string | null;
    logStore: string | null;
    logRef: string | null;
    logBytes: number | null;
  },
  db?: Db,
) {
  if (!isRunLogStoreType(run.logStore) || !run.logRef) return "";
  // A timed-out finalization leaves size unknown even when earlier entries
  // exist. Read those logs within the same byte budget as a known-size log.
  if (run.logBytes !== null && (!Number.isFinite(run.logBytes) || run.logBytes <= 0)) return "";

  const logRef = run.logRef;
  const storeType = run.logStore;
  const store = getRunLogStore();
  let offset = 0;
  let content = "";
  let nextOffset: number | undefined = 0;
  const controller = new AbortController();
  let readTimer: NodeJS.Timeout | undefined;

  const readChunks = async () => {
    if (db && storeType === "s3_segments") {
      await recoverSettledNativeRunLog(db, store, logRef, undefined, controller.signal)
        .catch(() => { controller.signal.throwIfAborted(); });
    }
    while (nextOffset !== undefined) {
      controller.signal.throwIfAborted();
      const remainingBytes =
        ISSUE_COMMENT_RUN_LOG_DERIVATION_MAX_LOG_BYTES -
        Buffer.byteLength(content, "utf8");
      if (remainingBytes <= 0) break;
      const chunk = await store.read(
        { store: storeType, logRef },
        {
          offset,
          limitBytes: Math.min(ISSUE_COMMENT_RUN_LOG_DERIVATION_CHUNK_BYTES, remainingBytes),
          signal: controller.signal,
        },
      );
      controller.signal.throwIfAborted();
      content += chunk.content;
      nextOffset = chunk.nextOffset;
      offset = chunk.nextOffset ?? 0;
    }
  };

  try {
    await Promise.race([
      readChunks(),
      new Promise<never>((_resolve, reject) => {
        readTimer = setTimeout(() => {
          const reason = new DOMException("Attribution log read timed out", "TimeoutError");
          reject(reason);
          controller.abort(reason);
        }, ISSUE_COMMENT_RUN_LOG_DERIVATION_TIMEOUT_MS);
        readTimer.unref?.();
      }),
    ]);
  } catch (err) {
    logger.warn(
      { runId: run.runId ?? undefined, logRef, status: err instanceof HttpError ? err.status : undefined },
      "could not read heartbeat run log while deriving optional issue comment metadata",
    );
  } finally {
    clearTimeout(readTimer);
  }

  return content;
}

export function deriveIssueCommentAuthorType(comment: {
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

export function redactIssueComment<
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

export async function projectHistoricalRunComments<
  T extends { body: string; createdByRunId: string | null; companyId?: string | null },
>(db: Db, comments: T[]): Promise<T[]> {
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
  const companyIds = [
    ...new Set(
      comments
        .map((comment) => comment.companyId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const runResults = await db
    .select({ id: heartbeatRuns.id, resultJson: heartbeatRuns.resultJson })
    .from(heartbeatRuns)
    .where(
      companyIds.length === 1
        ? and(eq(heartbeatRuns.companyId, companyIds[0]!), inArray(heartbeatRuns.id, runIds))
        : companyIds.length > 1
          ? and(inArray(heartbeatRuns.companyId, companyIds), inArray(heartbeatRuns.id, runIds))
          : inArray(heartbeatRuns.id, runIds),
    );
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

export async function enrichCommentsWithFastResponseSource<
  T extends {
    companyId: string;
    fastResponseRequestId?: string | null;
  },
>(
  db: Db,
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
  const companyIds = [...new Set(comments.map((comment) => comment.companyId))];
  const rows = await db
    .select({
      id: fastResponseRequests.id,
      companyId: fastResponseRequests.companyId,
      sourceCommentId: fastResponseRequests.sourceCommentId,
    })
    .from(fastResponseRequests)
    .where(
      and(
        companyIds.length === 1
          ? eq(fastResponseRequests.companyId, companyIds[0]!)
          : inArray(fastResponseRequests.companyId, companyIds),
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

// Persist a resolved attribution so subsequent reads stop re-scanning run
// logs (and old "Board" threads stay fixed durably). Best-effort: a write
// failure must never break the read path. The `IS NULL` guard keeps this
// idempotent and avoids clobbering a value another reader just stored.
async function persistDerivedIssueCommentAttribution(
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

async function loadAttributionOwnRunRows(db: Db, companyId: string, ownRunIds: string[]) {
  if (ownRunIds.length === 0) return [];
  return await db
    .select({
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
    .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, ownRunIds)));
}

type AttributionRunRow = Awaited<ReturnType<typeof loadAttributionOwnRunRows>>[number];

type IssueAttributionScope<T> = {
  companyId: string;
  issueId: string;
  issueCandidates: T[];
  minCommentCreatedAtIso: string;
  maxCommentCreatedAtIso: string;
  ownRunIds: string[];
};

async function resolveCompanyAttribution<
  T extends {
    id: string;
    createdByRunId?: string | null;
    createdAt: Date | string;
  },
>(
  db: Db,
  companyId: string,
  scopes: readonly IssueAttributionScope<T>[],
  prefetchedOwnRuns: ReadonlyMap<string, AttributionRunRow> | null,
  derivedByCommentId: Map<string, DerivedIssueCommentAttribution>,
) {
  const companyOwnRunIds = [...new Set(scopes.flatMap((scope) => scope.ownRunIds))];
  const ownRunById =
    prefetchedOwnRuns ??
    new Map(
      (await loadAttributionOwnRunRows(db, companyId, companyOwnRunIds)).map(
        (run) => [run.runId, run] as const,
      ),
    );

  const fallbackScopes: Array<{
    scope: IssueAttributionScope<T>;
    unresolved: T[];
    minCommentCreatedAtIso: string;
    maxCommentCreatedAtIso: string;
  }> = [];

  for (const scope of scopes) {
    const unresolved: T[] = [];
    for (const comment of scope.issueCandidates) {
      const ownRun = comment.createdByRunId ? ownRunById.get(comment.createdByRunId) : undefined;
      if (ownRun?.agentId) {
        derivedByCommentId.set(comment.id, {
          derivedAuthorAgentId: ownRun.agentId,
          derivedCreatedByRunId: ownRun.runId,
          derivedAuthorSource: "run_id",
        });
      } else {
        unresolved.push(comment);
      }
    }
    if (unresolved.length === 0) continue;

    let minUnresolvedMs: number | null = null;
    let maxUnresolvedMs: number | null = null;
    for (const comment of unresolved) {
      const timestamp = toTimestampMs(comment.createdAt);
      if (timestamp === null) continue;
      minUnresolvedMs = minUnresolvedMs === null ? timestamp : Math.min(minUnresolvedMs, timestamp);
      maxUnresolvedMs = maxUnresolvedMs === null ? timestamp : Math.max(maxUnresolvedMs, timestamp);
    }
    if (minUnresolvedMs === null || maxUnresolvedMs === null) continue;

    fallbackScopes.push({
      scope,
      unresolved,
      minCommentCreatedAtIso: new Date(
        minUnresolvedMs - ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS,
      ).toISOString(),
      maxCommentCreatedAtIso: new Date(
        maxUnresolvedMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS,
      ).toISOString(),
    });
  }

  if (fallbackScopes.length === 0) return;

  const scopeIssueIds = fallbackScopes.map((entry) => entry.scope.issueId);
  const scopeMinIsos = fallbackScopes.map((entry) => entry.minCommentCreatedAtIso);
  const scopeMaxIsos = fallbackScopes.map((entry) => entry.maxCommentCreatedAtIso);

  const windowRunBranch = sql`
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
  `;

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
      sql`(${windowRunBranch}) as matched_attr`,
      sql`${heartbeatRuns.id} = matched_attr.run_id`,
    )
    .where(eq(heartbeatRuns.companyId, companyId))
    .orderBy(sql`matched_attr.target_issue_id asc`, desc(heartbeatRuns.createdAt));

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

  const unresolvedScopes: Array<{
    unresolved: T[];
    runs: AttributionRunRow[];
  }> = [];
  const runByIdForLogRead = new Map<string, AttributionRunRow>();

  for (const { scope, unresolved } of fallbackScopes) {
    const windowRuns = runsByIssue.get(scope.issueId) ?? [];
    const seenRunIds = new Set(windowRuns.map((run) => run.runId));
    const mergedRuns = [...windowRuns];
    for (const ownRunId of scope.ownRunIds) {
      if (seenRunIds.has(ownRunId)) continue;
      const ownRun = ownRunById.get(ownRunId);
      if (ownRun) {
        seenRunIds.add(ownRunId);
        mergedRuns.push(ownRun);
      }
    }
    if (mergedRuns.length === 0) continue;

    let hasOverlap = false;
    for (const run of mergedRuns) {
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
          runByIdForLogRead.set(run.runId, run);
          hasOverlap = true;
          break;
        }
      }
    }
    if (hasOverlap) {
      unresolvedScopes.push({ unresolved, runs: mergedRuns });
    }
  }

  if (runByIdForLogRead.size > 0) {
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
}

export async function enrichCommentsWithDerivedAgentAttribution<
  T extends {
    id: string;
    companyId: string;
    issueId: string;
    authorAgentId?: string | null;
    authorUserId?: string | null;
    createdByRunId?: string | null;
    derivedAuthorAgentId?: string | null;
    derivedCreatedByRunId?: string | null;
    derivedAuthorSource?: IssueCommentDerivedAuthorSource | null;
    createdAt: Date | string;
  },
>(db: Db, comments: readonly T[], knownGenuineUserIds?: ReadonlySet<string>) {
  const preliminary = comments.filter(
    (comment) =>
      !comment.authorAgentId &&
      !!comment.authorUserId &&
      !comment.derivedAuthorAgentId,
  );
  if (preliminary.length === 0) return comments;

  let prefetchedOwnRunsByCompany: Map<string, Map<string, AttributionRunRow>> | null = null;
  let genuineUserIds: ReadonlySet<string>;
  if (knownGenuineUserIds) {
    genuineUserIds = knownGenuineUserIds;
  } else {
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
    if (nonSentinelAuthorUserIds.length > 0) {
      const preliminaryOwnRunIdsByCompany = new Map<string, Set<string>>();
      for (const comment of preliminary) {
        if (
          !comment.createdByRunId ||
          !CANONICAL_UUID_PATTERN.test(comment.companyId) ||
          !CANONICAL_UUID_PATTERN.test(comment.issueId) ||
          !CANONICAL_UUID_PATTERN.test(comment.createdByRunId)
        ) {
          continue;
        }
        let ids = preliminaryOwnRunIdsByCompany.get(comment.companyId);
        if (!ids) {
          ids = new Set<string>();
          preliminaryOwnRunIdsByCompany.set(comment.companyId, ids);
        }
        ids.add(comment.createdByRunId);
      }

      const loadGenuineUserIds = async () =>
        new Set(
          (
            await db
              .select({ id: authUsers.id })
              .from(authUsers)
              .where(inArray(authUsers.id, nonSentinelAuthorUserIds))
          ).map((row) => row.id),
        );

      const [resolvedGenuineUserIds, prefetchedEntries] = await Promise.all([
        loadGenuineUserIds(),
        Promise.all(
          [...preliminaryOwnRunIdsByCompany.entries()].map(async ([companyId, runIdSet]) => ({
            companyId,
            rows: await loadAttributionOwnRunRows(db, companyId, [...runIdSet]),
          })),
        ),
      ]);

      genuineUserIds = resolvedGenuineUserIds;
      prefetchedOwnRunsByCompany = new Map(
        prefetchedEntries.map(({ companyId, rows }) => [
          companyId,
          new Map(rows.map((row) => [row.runId, row] as const)),
        ]),
      );
    } else {
      genuineUserIds = new Set<string>();
    }
  }

  const candidates = preliminary.filter(
    (comment) =>
      NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(comment.authorUserId!) ||
      !genuineUserIds.has(comment.authorUserId!),
  );
  if (candidates.length === 0) return comments;

  const candidatesByCompanyIssue = new Map<string, { companyId: string; issueId: string; list: T[] }>();
  for (const candidate of candidates) {
    if (!CANONICAL_UUID_PATTERN.test(candidate.companyId) || !CANONICAL_UUID_PATTERN.test(candidate.issueId)) {
      continue;
    }
    const key = `${candidate.companyId}\0${candidate.issueId}`;
    let bucket = candidatesByCompanyIssue.get(key);
    if (!bucket) {
      bucket = { companyId: candidate.companyId, issueId: candidate.issueId, list: [] };
      candidatesByCompanyIssue.set(key, bucket);
    }
    bucket.list.push(candidate);
  }

  const scopesByCompany = new Map<string, IssueAttributionScope<T>[]>();
  for (const { companyId, issueId, list } of candidatesByCompanyIssue.values()) {
    let minCommentCreatedAtMs: number | null = null;
    let maxCommentCreatedAtMs: number | null = null;
    for (const comment of list) {
      const timestamp = toTimestampMs(comment.createdAt);
      if (timestamp === null) continue;
      minCommentCreatedAtMs = minCommentCreatedAtMs === null ? timestamp : Math.min(minCommentCreatedAtMs, timestamp);
      maxCommentCreatedAtMs = maxCommentCreatedAtMs === null ? timestamp : Math.max(maxCommentCreatedAtMs, timestamp);
    }
    if (minCommentCreatedAtMs === null || maxCommentCreatedAtMs === null) continue;
    let companyScopes = scopesByCompany.get(companyId);
    if (!companyScopes) {
      companyScopes = [];
      scopesByCompany.set(companyId, companyScopes);
    }
    companyScopes.push({
      companyId,
      issueId,
      issueCandidates: list,
      minCommentCreatedAtIso: new Date(minCommentCreatedAtMs).toISOString(),
      maxCommentCreatedAtIso: new Date(
        maxCommentCreatedAtMs + ISSUE_COMMENT_RUN_LOG_DERIVATION_END_SLACK_MS,
      ).toISOString(),
      ownRunIds: [
        ...new Set(
          list
            .map((comment) => comment.createdByRunId)
            .filter((id): id is string => !!id && CANONICAL_UUID_PATTERN.test(id)),
        ),
      ],
    });
  }
  if (scopesByCompany.size === 0) return comments;

  const derivedByCommentId = new Map<string, DerivedIssueCommentAttribution>();
  await Promise.all(
    [...scopesByCompany.entries()].map(([companyId, scopes]) =>
      resolveCompanyAttribution(
        db,
        companyId,
        scopes,
        prefetchedOwnRunsByCompany ? (prefetchedOwnRunsByCompany.get(companyId) ?? new Map()) : null,
        derivedByCommentId,
      ),
    ),
  );

  if (derivedByCommentId.size === 0) return comments;
  await persistDerivedIssueCommentAttribution(db, derivedByCommentId);

  return comments.map((comment) => {
    const derived = derivedByCommentId.get(comment.id);
    return derived ? { ...comment, ...derived } : comment;
  });
}

async function readConversationSessionStarts(db: Db, rows: Array<typeof issueComments.$inferSelect>) {
  const boundaries = rows.filter(row => !row.deletedAt && row.origin !== "fast_response" && (row.conversationSessionGeneration ?? 0) > 0);
  const starts = new Map<string, Date>();
  if (boundaries.length === 0) return starts;
  const byId = new Map(boundaries.map(row => [row.id, row]));
  const companies = [...new Set(boundaries.map(row => row.companyId))];
  const issues = [...new Set(boundaries.map(row => row.issueId))];
  const earliest = boundaries.reduce((start, row) => row.createdAt < start ? row.createdAt : start, boundaries[0]!.createdAt);
  const context = heartbeatRuns.contextSnapshot;
  const issueId = sql<string>`${context}->>'issueId'`;
  const wakeId = sql<string>`coalesce(${context}->>'wakeCommentId', ${context}->>'commentId', ${context}->'wakeCommentIds'->>-1)`;
  const resets = await db.select({
    companyId: heartbeatRuns.companyId,
    issueId,
    generation: sql<number>`${context}->'conversationSessionGeneration'`,
    commentId: wakeId,
    finishedAt: heartbeatRuns.finishedAt,
  }).from(heartbeatRuns).where(and(
    sql`${heartbeatRuns.companyId} = any(${sql.param(companies)}::uuid[])`,
    sql`${issueId} = any(${sql.param(issues)}::text[])`,
    sql`${heartbeatRuns.createdAt} >= ${earliest.toISOString()}::timestamptz`,
    sql`${wakeId} = any(${sql.param([...byId.keys()])}::text[])`,
    eq(heartbeatRuns.status, "succeeded"),
    sql`${context}->'conversationReset' = 'true'::jsonb`,
  ));
  for (const reset of resets) {
    const boundary = byId.get(reset.commentId);
    if (!boundary || !reset.finishedAt || boundary.companyId !== reset.companyId ||
        boundary.issueId !== reset.issueId || boundary.conversationSessionGeneration !== reset.generation) continue;
    const prior = starts.get(boundary.id);
    if (!prior || reset.finishedAt < prior) starts.set(boundary.id, reset.finishedAt);
  }
  return starts;
}

export async function enrichIssueCommentsWithDb(
  db: Db,
  rows: Array<typeof issueComments.$inferSelect>,
  options?: {
    knownGenuineUserIds?: ReadonlySet<string>;
    knownFastResponseSourceByRequestKey?: ReadonlyMap<string, string | null>;
    instanceSettings?: Pick<ReturnType<typeof instanceSettingsService>, "getGeneral">;
  },
) {
  if (rows.length === 0) return [];
  const hasHistoricalWithheld = rows.some(
    (row) => Boolean(row.createdByRunId && row.body === LEGACY_WITHHELD_RUN_COMMENT),
  );
  const knownGenuineUserIds = options?.knownGenuineUserIds;
  const knownFastResponseSourceByRequestKey = options?.knownFastResponseSourceByRequestKey;
  const hasAttributionCandidates = rows.some(
    (row) =>
      !row.authorAgentId &&
      Boolean(row.authorUserId) &&
      !row.derivedAuthorAgentId &&
      (!knownGenuineUserIds ||
        NON_HUMAN_SENTINEL_AUTHOR_USER_IDS.has(row.authorUserId!) ||
        !knownGenuineUserIds.has(row.authorUserId!)),
  );
  const hasFastResponseRefs = rows.some(
    (row) => typeof row.fastResponseRequestId === "string" && row.fastResponseRequestId.length > 0,
  );
  const settings = options?.instanceSettings ?? instanceSettingsService(db);
  const [
    { censorUsernameInLogs },
    projectedComments,
    attributedComments,
    fastResponseComments,
    sessionStarts,
  ] = await Promise.all([
    settings.getGeneral(),
    hasHistoricalWithheld ? projectHistoricalRunComments(db, rows) : rows,
    hasAttributionCandidates
      ? enrichCommentsWithDerivedAgentAttribution(db, rows, options?.knownGenuineUserIds)
      : rows,
    hasFastResponseRefs
      ? knownFastResponseSourceByRequestKey
        ? rows.map((comment) =>
            comment.fastResponseRequestId
              ? {
                  ...comment,
                  fastResponseSourceCommentId:
                    knownFastResponseSourceByRequestKey.get(
                      `${comment.companyId}:${comment.fastResponseRequestId}`,
                    ) ?? null,
                }
              : comment,
          )
        : enrichCommentsWithFastResponseSource(db, rows)
      : rows,
    readConversationSessionStarts(db, rows),
  ]);
  return rows.map((row, index) => {
    const projected = projectedComments[index] ?? row;
    const attributed = attributedComments[index] ?? row;
    const fastResponse = fastResponseComments[index];
    const sessionStart = sessionStarts.get(row.id);
    const merged = {
      ...row,
      ...(sessionStart ? { conversationSessionStartedAt: sessionStart } : {}),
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
