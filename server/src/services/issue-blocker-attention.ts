import { SQL, and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  agents,
  approvals,
  assets,
  heartbeatRuns,
  issueAccessGrants,
  issueApprovals,
  issueAttachments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import type {
  IssueBlockerAttention,
  IssueDisplayStatus,
  IssueRelationIssueSummary,
} from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import {
  activeBlockerRunStatusCondition,
  blockerAttentionActiveWakeStatusCondition,
  explicitBlockerCandidateCondition,
  openChildBlockerCondition,
  probeBlockedRootsFastPath,
} from "./issue-blocker-attention-probe.js";
import { issueDisplayStatusSql } from "./issue-display-status.js";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import {
  compileSqlTemplate,
  executeUnsafeSql,
  getUnsafeSqlClient,
  type CompiledSqlTemplate,
} from "./prepared-statements.js";
import {
  RECOVERY_ORIGIN_KINDS,
  parseIssueGraphLivenessIncidentKey,
} from "./recovery/origins.js";
import {
  ACTIVE_RUN_STATUSES,
  ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  chunkList,
  isDoneBlockerPendingFinalizeSql,
  listPendingFinalizeBlockerIssueIds,
  pendingFinalizeBlockerCondition,
  type DbReader,
  type DbTransaction,
  type IssueActiveRunRow,
  type IssueRow,
} from "./issues.js";

const BLOCKER_ATTENTION_OPEN_RECOVERY_TERMINAL_STATUSES = ["done", "cancelled"];
export const BLOCKER_ATTENTION_MAX_DEPTH = 8;
export const BLOCKER_ATTENTION_MAX_NODES = 2000;
const BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES = new Set([
  "active",
  "idle",
  "running",
  "error",
]);

export type IssueBlockerAttentionNode = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};
export type IssueBlockerAttentionInputNode = Pick<
  IssueBlockerAttentionNode,
  | "id"
  | "companyId"
  | "parentId"
  | "identifier"
  | "title"
  | "status"
  | "assigneeAgentId"
  | "assigneeUserId"
> & { executionRunId?: string | null };

export const blockerAttentionRootSelect = {
  id: issues.id,
  companyId: issues.companyId,
  parentId: issues.parentId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  priority: issues.priority,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  executionRunId: issues.executionRunId,
  unblockDescriptor: issues.unblockDescriptor,
  blockedTransitionAt: issues.blockedTransitionAt,
  createdAt: issues.createdAt,
  updatedAt: issues.updatedAt,
};
export type IssueBlockerAttentionRoot = Pick<IssueRow, keyof typeof blockerAttentionRootSelect>;

export type IssueBlockerAttentionEdge = {
  issueId: string;
  blockerIssueId: string;
};
export type IssueBlockerAttentionQueryRow = IssueBlockerAttentionNode & {
  executionWorkspaceId?: string | null;
  issueId: string | null;
  blockerIssueId: string;
};
export type IssueBlockerAttentionActivePathRow = {
  issueId: string | null;
};
export type IssueBlockerAttentionAgentRow = {
  id: string;
  companyId: string;
  status: string;
};

export type PreloadedBlockerAttentionFacts = {
  activeRuns?: readonly {
    id: string;
    companyId: string;
    status: string;
    recoveryActionId?: string | null;
  }[];
  activeWakes?: readonly {
    companyId: string;
    status: string;
    runId: string | null;
    payloadIssueId?: string | null;
    recoveryActionId?: string | null;
  }[];
  pendingInteractions?: readonly {
    companyId: string;
    issueId: string;
    status: string;
    continuationPolicy?: string;
  }[];
  pendingOrRevisionApprovals?: readonly {
    companyId: string;
    issueId: string;
    status: string;
  }[];
  livenessEscalationIssues?: readonly {
    id: string;
    companyId: string;
    originKind: string | null;
    originId: string | null;
    status: string;
  }[];
  activeRecoveryActions?: readonly {
    id: string;
    companyId: string;
    sourceIssueId: string;
    status: string;
    ownerType: string;
    ownerAgentId: string | null;
    ownerUserId: string | null;
  }[];
  agents?: readonly IssueBlockerAttentionAgentRow[];
};

export type PreloadedBlockerAttentionGraph =
  | { status: "loaded"; edges: Array<IssueBlockerAttentionQueryRow & { pendingFinalize: boolean }> }
  | { status: "capped" };

export type ListBlockerAttentionOptions = {
  preloaded?: PreloadedBlockerAttentionFacts;
  /** Optional single-query recursive graph result already preloaded for `roots` in the same read pass. */
  preloadedGraph?: PreloadedBlockerAttentionGraph;
  /** Escape hatch to go straight to the canonical depth-by-depth BFS loop (e.g. after cap fallback or in parity tests). */
  disableRecursiveFastPath?: boolean;
};

function literalPositiveIntLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`Expected positive integer SQL limit, received ${value}`);
  }
  return sql.raw(String(value)) as unknown as number;
}

export async function activeRunMapForIssues(
  dbOrTx: any,
  issueRows: Array<Pick<IssueRow, "companyId" | "executionRunId">>,
): Promise<Map<string, IssueActiveRunRow>> {
  const map = new Map<string, IssueActiveRunRow>();
  const runIds = issueRows
    .map((row) => row.executionRunId)
    .filter((id): id is string => id != null);
  if (runIds.length === 0) return map;

  for (const runIdChunk of chunkList(
    [...new Set(runIds)],
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        agentId: heartbeatRuns.agentId,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          inArray(heartbeatRuns.id, runIdChunk),
          inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
        ),
      );

    for (const row of rows) {
      map.set(row.id, row);
    }
  }
  for (const companyId of new Set(issueRows.map(row => row.companyId))) {
    const scopedIds = issueRows.filter(row => row.companyId === companyId).flatMap(row => row.executionRunId && map.has(row.executionRunId) ? [row.executionRunId] : []);
    const projections = await executionProjectionsForRuns(dbOrTx, companyId, scopedIds);
    for (const [runId, execution] of projections) {
      const row = map.get(runId);
      if (row) row.execution = execution;
    }
  }
  return map;
}

/**
 * `live` counts descendants with a queued or running run: work that covers a
 * blocked parent. `running` counts only descendants whose run started; a run
 * still waiting for its agent's slot is not running below.
 */
export type LiveDescendantCounts = { live: number; running: number };

export async function liveDescendantCountMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, LiveDescendantCounts>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const map = new Map<string, LiveDescendantCounts>();
  if (uniqueIssueIds.length === 0) return map;

  for (const issueIdChunk of chunkList(
    uniqueIssueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx.execute(sql<{
      issueId: string;
      liveDescendantCount: number;
    }>`
      WITH RECURSIVE
        target_issues(issue_id) AS (
          SELECT unnest(${sql.param(issueIdChunk)}::uuid[])
        ),
        live_runs AS MATERIALIZED (
          SELECT
            id,
            (status = 'running' OR started_at IS NOT NULL) AS started,
            COALESCE(
              native_issue_id,
              issue_id,
              CASE
                WHEN length(context_snapshot ->> 'issueId') = 36
                  AND (context_snapshot ->> 'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN (context_snapshot ->> 'issueId')::uuid
              END
            ) AS ctx_issue_id
          FROM heartbeat_runs
          WHERE company_id = ${companyId}
            AND status IN ('queued', 'running')
        ),
        live_issues(live_issue_id, parent_id, started) AS MATERIALIZED (
          SELECT DISTINCT live_issue.id, live_issue.parent_id, live_run.started
          FROM live_runs live_run
          JOIN issues live_issue ON live_issue.execution_run_id = live_run.id
          WHERE EXISTS (SELECT 1 FROM live_runs)
            AND live_issue.company_id = ${companyId}
            AND live_issue.execution_run_id IS NOT NULL
            AND live_issue.parent_id IS NOT NULL
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
          UNION
          SELECT DISTINCT live_issue.id, live_issue.parent_id, live_run.started
          FROM live_runs live_run
          JOIN issues live_issue ON live_issue.id = live_run.ctx_issue_id
          WHERE live_run.ctx_issue_id IS NOT NULL
            AND live_issue.company_id = ${companyId}
            AND live_issue.parent_id IS NOT NULL
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
        ),
        live_ancestors(live_issue_id, started, ancestor_id, next_parent_id, visited_issue_ids) AS (
          SELECT live_issues.live_issue_id, live_issues.started, parent.id, parent.parent_id, ARRAY[live_issues.live_issue_id, parent.id]
          FROM live_issues
          CROSS JOIN LATERAL (
            SELECT p.id, p.parent_id
            FROM issues p
            WHERE p.id = live_issues.parent_id
              AND p.company_id = ${companyId}
              AND p.hidden_at IS NULL
              AND p.harness_kind IS NULL
            LIMIT 1
          ) parent
          UNION ALL
          SELECT
            live_ancestors.live_issue_id,
            live_ancestors.started,
            parent.id,
            parent.parent_id,
            live_ancestors.visited_issue_ids || parent.id
          FROM live_ancestors
          CROSS JOIN LATERAL (
            SELECT p.id, p.parent_id
            FROM issues p
            WHERE p.id = live_ancestors.next_parent_id
              AND p.company_id = ${companyId}
              AND p.hidden_at IS NULL
              AND p.harness_kind IS NULL
            LIMIT 1
          ) parent
          WHERE NOT parent.id = ANY(live_ancestors.visited_issue_ids)
        )
      SELECT
        live_ancestors.ancestor_id::text AS "issueId",
        count(DISTINCT live_ancestors.live_issue_id)::int AS "liveDescendantCount",
        count(DISTINCT live_ancestors.live_issue_id) FILTER (WHERE live_ancestors.started)::int AS "runningDescendantCount"
      FROM live_ancestors
      JOIN target_issues ON target_issues.issue_id = live_ancestors.ancestor_id
      WHERE live_ancestors.ancestor_id <> live_ancestors.live_issue_id
      GROUP BY live_ancestors.ancestor_id
    `);

    const resultRows = Array.isArray(rows)
      ? rows
      : Array.from(rows as Iterable<unknown>);
    for (const row of resultRows) {
      if (typeof row !== "object" || row === null) continue;
      const issueId = (row as { issueId?: unknown }).issueId;
      if (typeof issueId !== "string") continue;
      const live = Number((row as { liveDescendantCount?: unknown }).liveDescendantCount);
      const running = Number((row as { runningDescendantCount?: unknown }).runningDescendantCount);
      if (Number.isFinite(live)) map.set(issueId, { live, running: Number.isFinite(running) ? running : 0 });
    }
  }

  return map;
}

function createIssueBlockerAttention(
  input: Partial<IssueBlockerAttention> = {},
): IssueBlockerAttention {
  return {
    state: input.state ?? "none",
    reason: input.reason ?? null,
    unresolvedBlockerCount: input.unresolvedBlockerCount ?? 0,
    coveredBlockerCount: input.coveredBlockerCount ?? 0,
    stalledBlockerCount: input.stalledBlockerCount ?? 0,
    attentionBlockerCount: input.attentionBlockerCount ?? 0,
    pendingFinalizeBlockerIssueIds: input.pendingFinalizeBlockerIssueIds ?? [],
    sampleBlockerIdentifier: input.sampleBlockerIdentifier ?? null,
    sampleStalledBlockerIdentifier:
      input.sampleStalledBlockerIdentifier ?? null,
    blockingTreeLive: input.blockingTreeLive ?? false,
    directBlockerIssueId: input.directBlockerIssueId ?? null,
    terminalBlockerIssueId: input.terminalBlockerIssueId ?? null,
    terminalBlocker: input.terminalBlocker ?? null,
  };
}

function blockerSampleIdentifier(
  node: IssueBlockerAttentionNode | null | undefined,
) {
  return node?.identifier ?? node?.id ?? null;
}

function appendBlockerAttentionEdges(
  edgesByIssueId: Map<string, IssueBlockerAttentionEdge[]>,
  rows: IssueBlockerAttentionEdge[],
) {
  for (const row of rows) {
    const existing = edgesByIssueId.get(row.issueId) ?? [];
    if (!existing.some((edge) => edge.blockerIssueId === row.blockerIssueId)) {
      existing.push(row);
      edgesByIssueId.set(row.issueId, existing);
    }
  }
}

export type IssueRelationSummaryRow = {
  displayStatus?: IssueDisplayStatus;
  relatedId: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

export function summarizeIssueRelationRow(
  row: IssueRelationSummaryRow,
): IssueRelationIssueSummary {
  return {
    id: row.relatedId,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueRelationIssueSummary["status"],
    displayStatus: row.displayStatus,
    priority: row.priority as IssueRelationIssueSummary["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
  };
}

/** Inline draft images become task attachments in the same transaction as publication. */
export async function attachOwnedDraftImages(tx: DbTransaction, issue: typeof issues.$inferSelect, body: string | null | undefined,
  actor: { userId?: string | null; agentId?: string | null }) {
  const ids = [...new Set(Array.from((body ?? "").matchAll(/\/api\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content/gi), match => match[1]!))];
  if (!ids.length || (!actor.userId && !actor.agentId)) return;
  const owned = await tx.select().from(assets).where(and(eq(assets.companyId, issue.companyId), inArray(assets.id, ids),
    actor.userId ? eq(assets.createdByUserId, actor.userId) : eq(assets.createdByAgentId, actor.agentId!)));
  for (const asset of owned) {
    if (!asset.objectKey.startsWith(`${issue.companyId}/assets/issues/drafts/`)) continue;
    await tx.insert(issueAttachments).values({ companyId: issue.companyId, issueId: issue.id, assetId: asset.id, issueLevel: true })
      .onConflictDoNothing();
  }
}

export async function ensureAssignmentIssueAccessGrant(
  dbOrTx: any,
  issue: typeof issues.$inferSelect,
  previous: Pick<typeof issues.$inferSelect, "assigneeAgentId" | "assigneeUserId" | "visibility"> | null,
  actor: { agentId?: string | null; userId?: string | null },
) {
  if (issue.visibility !== "private") return null;
  const subject = issue.assigneeAgentId
    ? { subjectType: "agent" as const, subjectId: issue.assigneeAgentId }
    : issue.assigneeUserId
      ? { subjectType: "user" as const, subjectId: issue.assigneeUserId }
      : null;
  if (!subject) return null;
  if (
    previous
    && previous.visibility === "private"
    && previous.assigneeAgentId === issue.assigneeAgentId
    && previous.assigneeUserId === issue.assigneeUserId
  ) return null;

  const grantIssueId = issue.id;
  const lockKey = `issue-access-grant:${grantIssueId}:${subject.subjectType}:${subject.subjectId}`;
  await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const active = await dbOrTx
    .select({ id: issueAccessGrants.id })
    .from(issueAccessGrants)
    .where(and(
      eq(issueAccessGrants.issueId, grantIssueId),
      eq(issueAccessGrants.subjectType, subject.subjectType),
      eq(issueAccessGrants.subjectId, subject.subjectId),
      isNull(issueAccessGrants.revokedAt),
    ))
    .limit(1)
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (active) return null;

  const grant = await dbOrTx
    .insert(issueAccessGrants)
    .values({
      issueId: grantIssueId,
      ...subject,
      source: "assignment",
      grantedByUserId: actor.userId ?? null,
      grantedByAgentId: actor.agentId ?? null,
    })
    .returning()
    .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0]!);
  await logActivity(dbOrTx as Db, {
    companyId: issue.companyId,
    actorType: actor.agentId ? "agent" : actor.userId ? "user" : "system",
    actorId: actor.agentId ?? actor.userId ?? "issue_service",
    agentId: actor.agentId ?? null,
    action: "issue_access_grant.created",
    entityType: "issue_access_grant",
    entityId: grant.id,
    details: {
      issueId: grant.issueId,
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      source: grant.source,
    },
  });
  return grant;
}

export async function ensurePreviousResponsibleUserAccessGrant(
  dbOrTx: any,
  issue: typeof issues.$inferSelect,
  previous: Pick<typeof issues.$inferSelect, "responsibleUserId" | "createdByUserId"> | null,
  actor: { agentId?: string | null; userId?: string | null },
) {
  if (
    issue.visibility !== "private" ||
    !previous?.responsibleUserId ||
    previous.responsibleUserId === issue.responsibleUserId ||
    issue.createdByUserId === previous.responsibleUserId
  ) {
    return null;
  }

  const grantIssueId = issue.id;
  const subjectId = previous.responsibleUserId;
  const lockKey = `issue-access-grant:${grantIssueId}:user:${subjectId}`;
  await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const active = await dbOrTx
    .select({ id: issueAccessGrants.id })
    .from(issueAccessGrants)
    .where(and(
      eq(issueAccessGrants.issueId, grantIssueId),
      eq(issueAccessGrants.subjectType, "user"),
      eq(issueAccessGrants.subjectId, subjectId),
      isNull(issueAccessGrants.revokedAt),
    ))
    .limit(1)
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (active) return null;

  const grant = await dbOrTx
    .insert(issueAccessGrants)
    .values({
      issueId: grantIssueId,
      subjectType: "user",
      subjectId,
      source: "explicit",
      grantedByUserId: actor.userId ?? null,
      grantedByAgentId: actor.agentId ?? null,
    })
    .returning()
    .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0]!);
  await logActivity(dbOrTx as Db, {
    companyId: issue.companyId,
    actorType: actor.agentId ? "agent" : actor.userId ? "user" : "system",
    actorId: actor.agentId ?? actor.userId ?? "issue_service",
    agentId: actor.agentId ?? null,
    action: "issue_access_grant.created",
    entityType: "issue_access_grant",
    entityId: grant.id,
    details: {
      issueId: grant.issueId,
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      source: grant.source,
    },
  });
  return grant;
}

export async function terminalExplicitBlockersByRoot(
  companyId: string,
  roots: IssueRelationIssueSummary[],
  dbOrTx: DbReader,
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const rootIds = [...new Set(roots.map((root) => root.id))];
  const terminalByRoot = new Map<string, IssueRelationIssueSummary[]>();
  if (rootIds.length === 0) return terminalByRoot;

  const nodesById = new Map<string, IssueRelationIssueSummary>();
  const edgesByIssueId = new Map<string, string[]>();
  for (const root of roots) nodesById.set(root.id, root);

  let frontier = rootIds;
  for (
    let depth = 0;
    frontier.length > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH;
    depth += 1
  ) {
    const nextFrontier = new Set<string>();
    for (const chunk of chunkList(
      [...new Set(frontier)],
      ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    )) {
      const rows = await dbOrTx
        .select({
          currentIssueId: issueRelations.relatedIssueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          displayStatus: issueDisplayStatusSql(),
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            ne(issues.status, "done"),
          ),
        );

      for (const row of rows) {
        const existingEdges = edgesByIssueId.get(row.currentIssueId) ?? [];
        if (!existingEdges.includes(row.relatedId)) {
          existingEdges.push(row.relatedId);
          edgesByIssueId.set(row.currentIssueId, existingEdges);
        }
        if (!nodesById.has(row.relatedId)) {
          nodesById.set(row.relatedId, summarizeIssueRelationRow(row));
          nextFrontier.add(row.relatedId);
        }
      }
    }

    if (nodesById.size > BLOCKER_ATTENTION_MAX_NODES) break;
    frontier = [...nextFrontier];
  }

  const collectTerminal = (
    issueId: string,
    seen: Set<string>,
  ): IssueRelationIssueSummary[] => {
    if (seen.has(issueId)) return [];
    const node = nodesById.get(issueId);
    if (!node || node.status === "done") return [];
    const nextSeen = new Set(seen);
    nextSeen.add(issueId);
    const downstreamIds = edgesByIssueId.get(issueId) ?? [];
    if (downstreamIds.length === 0) return [node];
    return downstreamIds.flatMap((downstreamId) =>
      collectTerminal(downstreamId, nextSeen),
    );
  };

  for (const rootId of rootIds) {
    const deduped = new Map<string, IssueRelationIssueSummary>();
    for (const blocker of collectTerminal(rootId, new Set())) {
      if (blocker.id !== rootId) deduped.set(blocker.id, blocker);
    }
    if (deduped.size > 0) {
      terminalByRoot.set(
        rootId,
        [...deduped.values()].sort((a, b) => a.title.localeCompare(b.title)),
      );
    }
  }

  return terminalByRoot;
}

export async function listIssueBlockerAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueBlockerAttentionInputNode[],
  options?: ListBlockerAttentionOptions,
) {
  return (await readIssueBlockerAttentionBatch(dbOrTx, companyId, issueRows, options)).attention;
}

export type RecursiveBlockerGraphEdgeRow = IssueBlockerAttentionQueryRow & {
  pendingFinalize: boolean;
  capped: boolean;
};

/**
 * Single-round-trip `WITH RECURSIVE` traversal of the bounded blocker graph
 * (explicit `blocks` relations + open non-hidden child tasks up to
 * `BLOCKER_ATTENTION_MAX_DEPTH`), evaluating `pendingFinalizeBlockerCondition`
 * in Postgres for `done` workspace blockers so already-finalized blockers are
 * never sent over the wire or expanded.
 *
 * Bounds both `bounded_walk` (to `remainingNodeBudget + 1`, never > 2,001 rows)
 * and `raw_edges` (to `maxEdges + 1` = 4,001 rows) BEFORE deduplication/sorting,
 * short-circuiting edge expansion and sorting to zero work whenever the walk
 * caps out. Returns `null` when capped so callers fall back to the canonical
 * depth-by-depth BFS loop with exact per-root truncation order.
 */
export type BlockerGraphBindCtx = {
  companyId: string;
  rootIds: string[];
};

const BLOCKER_GRAPH_COMPANY_SENTINEL = "00000000-0000-4000-8000-000000000001";
const BLOCKER_GRAPH_ROOTS_SENTINEL = ["00000000-0000-4000-8000-000000000002"];
const MAX_BLOCKER_GRAPH_TEMPLATES = 64;
const blockerGraphTemplates = new Map<number, CompiledSqlTemplate<BlockerGraphBindCtx>>();

function buildBlockerGraphDrizzleSql(
  companyId: string,
  rootIds: string[],
  walkRowCap: number,
  maxEdges: number,
): SQL {
  return sql`
    with recursive
    admitted_roots(id) as (
      select unnest(${sql.param(rootIds)}::uuid[])
    ),
    walk(node_id, depth) as (
      select id, 0 as depth from admitted_roots
      union
      select next_edge.blocker_id, w.depth + 1
      from walk w
      cross join lateral (
        select blocker_id
        from (
          (
            select bi.id as blocker_id
            from ${issueRelations} ir
            inner join ${issues} bi
              on bi.id = ir.issue_id
              and bi.company_id = ${companyId}::uuid
            where ir.company_id = ${companyId}::uuid
              and ir.type = 'blocks'
              and ir.related_issue_id = w.node_id
              and bi.id <> w.node_id
              and bi.status <> 'done'
            limit ${sql.raw(String(walkRowCap))}
          )
          union all
          (
            select child.id as blocker_id
            from ${issues} child
            where child.company_id = ${companyId}::uuid
              and child.parent_id = w.node_id
              and child.id <> w.node_id
              and ${openChildBlockerCondition("child")}
              and not exists (
                select 1
                from ${issueRelations} ir_dup
                where ir_dup.company_id = ${companyId}::uuid
                  and ir_dup.type = 'blocks'
                  and ir_dup.related_issue_id = w.node_id
                  and ir_dup.issue_id = child.id
              )
            limit ${sql.raw(String(walkRowCap))}
          )
          union all
          (
            select bi.id as blocker_id
            from ${issueRelations} ir
            inner join ${issues} bi
              on bi.id = ir.issue_id
              and bi.company_id = ${companyId}::uuid
            where ir.company_id = ${companyId}::uuid
              and ir.type = 'blocks'
              and ir.related_issue_id = w.node_id
              and bi.id <> w.node_id
              and bi.status = 'done'
              and ${isDoneBlockerPendingFinalizeSql(companyId, sql`bi.id`, sql`bi.execution_workspace_id`)}
            limit ${sql.raw(String(walkRowCap))}
          )
        ) step_edges
        limit ${sql.raw(String(walkRowCap))}
      ) next_edge
      where w.depth < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
    ),
    bounded_walk as materialized (
      select node_id, depth
      from walk
      limit ${sql.raw(String(walkRowCap))}
    ),
    walk_status as materialized (
      select (count(*) >= ${sql.raw(String(walkRowCap))}) as capped
      from bounded_walk
    ),
    reachable_nodes as materialized (
      select distinct bw.node_id
      from bounded_walk bw
      where not (select capped from walk_status)
    ),
    expandable_nodes as materialized (
      select distinct bw.node_id
      from bounded_walk bw
      where bw.depth < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
        and not (select capped from walk_status)
    ),
    bounded_raw_edges as materialized (
      select *
      from (
        select
          ir.related_issue_id as "issueId",
          bi.id as "blockerIssueId",
          bi.id as "id",
          bi.company_id as "companyId",
          bi.parent_id as "parentId",
          bi.identifier as "identifier",
          bi.title as "title",
          bi.status as "status",
          bi.execution_run_id as "executionRunId",
          bi.execution_workspace_id as "executionWorkspaceId",
          bi.assignee_agent_id as "assigneeAgentId",
          bi.assignee_user_id as "assigneeUserId",
          (bi.status = 'done') as "pendingFinalize",
          0 as "edgeKind"
        from expandable_nodes en
        inner join ${issueRelations} ir
          on ir.company_id = ${companyId}::uuid
          and ir.type = 'blocks'
          and ir.related_issue_id = en.node_id
        inner join ${issues} bi
          on bi.id = ir.issue_id
          and bi.company_id = ${companyId}::uuid
        inner join reachable_nodes rn
          on rn.node_id = bi.id
        where bi.status <> 'done'
          or bi.execution_workspace_id is not null
        union all
        select
          child.parent_id as "issueId",
          child.id as "blockerIssueId",
          child.id as "id",
          child.company_id as "companyId",
          child.parent_id as "parentId",
          child.identifier as "identifier",
          child.title as "title",
          child.status as "status",
          child.execution_run_id as "executionRunId",
          child.execution_workspace_id as "executionWorkspaceId",
          child.assignee_agent_id as "assigneeAgentId",
          child.assignee_user_id as "assigneeUserId",
          false as "pendingFinalize",
          1 as "edgeKind"
        from expandable_nodes en
        inner join ${issues} child
          on child.company_id = ${companyId}::uuid
          and child.parent_id = en.node_id
          and ${openChildBlockerCondition("child")}
      ) raw_edges
      limit ${sql.raw(String(maxEdges + 1))}
    ),
    edge_status as materialized (
      select ((select capped from walk_status) or count(*) > ${sql.raw(String(maxEdges))}) as capped
      from bounded_raw_edges
    ),
    deduped_edges as (
      select distinct on ("issueId", "blockerIssueId")
        "issueId",
        "blockerIssueId",
        "id",
        "companyId",
        "parentId",
        "identifier",
        "title",
        "status",
        "executionRunId",
        "executionWorkspaceId",
        "assigneeAgentId",
        "assigneeUserId",
        "pendingFinalize",
        "edgeKind"
      from bounded_raw_edges
      where not (select capped from edge_status)
      order by "issueId", "blockerIssueId", "edgeKind" asc
    )
    (
      select
        e."issueId",
        e."blockerIssueId",
        e."id",
        e."companyId",
        e."parentId",
        e."identifier",
        e."title",
        e."status",
        e."executionRunId",
        e."executionWorkspaceId",
        e."assigneeAgentId",
        e."assigneeUserId",
        e."pendingFinalize",
        false as "capped"
      from deduped_edges e
      order by e."edgeKind" asc, case when e."status" <> 'done' then 0 else 1 end, e."blockerIssueId" asc, e."issueId" asc
    )
    union all
    (
      select
        null::uuid as "issueId",
        null::uuid as "blockerIssueId",
        null::uuid as "id",
        null::uuid as "companyId",
        null::uuid as "parentId",
        null::text as "identifier",
        null::text as "title",
        null::text as "status",
        null::uuid as "executionRunId",
        null::uuid as "executionWorkspaceId",
        null::uuid as "assigneeAgentId",
        null::text as "assigneeUserId",
        false as "pendingFinalize",
        true as "capped"
      where (select capped from edge_status)
    )
  `;
}

function getCompiledBlockerGraphTemplate(walkRowCap: number, maxEdges: number): CompiledSqlTemplate<BlockerGraphBindCtx> {
  let template = blockerGraphTemplates.get(walkRowCap);
  if (!template) {
    template = compileSqlTemplate<BlockerGraphBindCtx>(
      buildBlockerGraphDrizzleSql(BLOCKER_GRAPH_COMPANY_SENTINEL, BLOCKER_GRAPH_ROOTS_SENTINEL, walkRowCap, maxEdges),
      (param) => {
        if (param === BLOCKER_GRAPH_COMPANY_SENTINEL) return (ctx) => ctx.companyId;
        if (param === BLOCKER_GRAPH_ROOTS_SENTINEL) return (ctx) => ctx.rootIds;
        return null;
      },
    );
    if (blockerGraphTemplates.size >= MAX_BLOCKER_GRAPH_TEMPLATES) {
      const oldest = blockerGraphTemplates.keys().next().value;
      if (oldest !== undefined) blockerGraphTemplates.delete(oldest);
    }
    blockerGraphTemplates.set(walkRowCap, template);
  }
  return template;
}

async function readBlockerGraphSingleQuery(
  dbOrTx: { execute: <T>(query: ReturnType<typeof sql>) => Promise<T[]> },
  companyId: string,
  rootIds: string[],
  existingNodeIds?: ReadonlySet<string>,
): Promise<Array<IssueBlockerAttentionQueryRow & { pendingFinalize: boolean }> | null> {
  const baseNodeCount = existingNodeIds ? existingNodeIds.size : rootIds.length;
  if (rootIds.length === 0 || baseNodeCount >= BLOCKER_ATTENTION_MAX_NODES) return null;
  const maxEdges = BLOCKER_ATTENTION_MAX_NODES * 2;
  // Cap `(node_id, depth)` rows strictly to the remaining node budget plus
  // `rootIds.length` (at most `BLOCKER_ATTENTION_MAX_NODES + 1` = 2,001 rows)
  // so dense or cyclic graphs bail out quickly into the canonical fallback
  // instead of re-expanding nodes across all 8 depths.
  const remainingNodes = BLOCKER_ATTENTION_MAX_NODES - baseNodeCount;
  const walkRowCap = Math.min(BLOCKER_ATTENTION_MAX_NODES, rootIds.length + remainingNodes) + 1;
  const unsafeClient = getUnsafeSqlClient(dbOrTx);
  const rows = unsafeClient
    ? await executeUnsafeSql<RecursiveBlockerGraphEdgeRow>(
        unsafeClient,
        getCompiledBlockerGraphTemplate(walkRowCap, maxEdges).sql,
        getCompiledBlockerGraphTemplate(walkRowCap, maxEdges).bind({ companyId, rootIds }),
      )
    : await dbOrTx.execute<RecursiveBlockerGraphEdgeRow>(
        buildBlockerGraphDrizzleSql(companyId, rootIds, walkRowCap, maxEdges),
      );
  if (rows.length >= maxEdges || rows.some((row) => row.capped)) {
    return null;
  }
  const distinctNodeIds = new Set<string>(existingNodeIds ?? rootIds);
  for (const id of rootIds) distinctNodeIds.add(id);
  for (const row of rows) {
    distinctNodeIds.add(row.blockerIssueId);
    if (distinctNodeIds.size >= BLOCKER_ATTENTION_MAX_NODES) {
      return null;
    }
  }
  return rows;
}

export async function preloadBlockerAttentionGraph(
  dbOrTx: unknown,
  companyId: string,
  roots: ReadonlyArray<Pick<IssueBlockerAttentionInputNode, "id" | "companyId" | "status">>,
): Promise<PreloadedBlockerAttentionGraph | undefined> {
  if (!dbOrTx || typeof (dbOrTx as { execute?: unknown }).execute !== "function") return undefined;
  const blockedRootIds = roots
    .filter((row) => row.companyId === companyId && row.status === "blocked")
    .map((row) => row.id);
  if (blockedRootIds.length === 0) return { status: "loaded", edges: [] };
  if (blockedRootIds.length >= BLOCKER_ATTENTION_MAX_NODES) return { status: "capped" };
  const edges = await readBlockerGraphSingleQuery(
    dbOrTx as { execute: <T>(query: ReturnType<typeof sql>) => Promise<T[]> },
    companyId,
    blockedRootIds,
  );
  return edges === null ? { status: "capped" } : { status: "loaded", edges };
}

export async function readIssueBlockerAttentionBatch(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueBlockerAttentionInputNode[],
  options?: ListBlockerAttentionOptions,
) {
  const roots = issueRows.filter(
    (row) => row.companyId === companyId && row.status === "blocked",
  );
  const attentionMap = new Map<string, IssueBlockerAttention>();
  for (const row of issueRows) {
    if (row.status !== "blocked") {
      attentionMap.set(row.id, createIssueBlockerAttention());
    }
  }
  const deferredRootIds = new Set<string>(roots.slice(BLOCKER_ATTENTION_MAX_NODES).map(root => root.id));
  let edgeCount = 0, fetchedRows = 0;
  const result = () => ({ attention: attentionMap, deferredRootIds, nodeCount: nodesById.size, edgeCount, fetchedRows });
  if (roots.length === 0) return { attention: attentionMap, deferredRootIds, nodeCount: 0, edgeCount, fetchedRows };

  const nodesById = new Map<string, IssueBlockerAttentionNode>();
  const edgesByIssueId = new Map<string, IssueBlockerAttentionEdge[]>();
  // Returned rows are already bounded by the residual fetch budget. Keep their
  // positive live-work evidence even when they cannot enter the traversal graph.
  const observedNodes = new Map<string, IssueBlockerAttentionNode>();
  const observedChildrenByParent = new Map<string, Set<string>>();
  const admittedRoots = roots.slice(0, BLOCKER_ATTENTION_MAX_NODES);
  for (const root of admittedRoots) nodesById.set(root.id, { ...root });

  let graphRoots = admittedRoots;
  if (!options?.preloaded && admittedRoots.length > 0) {
    const probeById = await probeBlockedRootsFastPath(dbOrTx, companyId, admittedRoots);
    const remainingGraphRoots: IssueBlockerAttentionInputNode[] = [];
    for (const root of admittedRoots) {
      const probe = probeById.get(root.id);
      if (probe && !probe.has_blocker_edge) {
        attentionMap.set(
          root.id,
          probe.has_active_work
            ? createIssueBlockerAttention({ state: "covered", blockingTreeLive: true })
            : createIssueBlockerAttention({
                state: "needs_attention",
                reason: "attention_required",
                terminalBlockerIssueId: root.id,
              }),
        );
        continue;
      }
      remainingGraphRoots.push(root);
    }
    graphRoots = remainingGraphRoots;
    if (graphRoots.length === 0 && deferredRootIds.size === 0) {
      return result();
    }
  }

  type Traversal = { rootId: string; nodes: Set<string>; expanded: Set<string>; frontier: string[]; truncated: boolean };
  const traversals = new Map<string, Traversal>(graphRoots.map(root => [root.id, {
    rootId: root.id, nodes: new Set([root.id]), expanded: new Set<string>(), frontier: [root.id], truncated: false,
  }]));
  const expanded = new Set<string>();
  const queried = new Set<string>();
  const pendingFinalizeBlockerIssueIds = new Set<string>();
  const checkedDoneBlockerIds = new Set<string>();
  const recursiveFastEdges =
    !options?.disableRecursiveFastPath && graphRoots.length > 0
      ? options?.preloadedGraph !== undefined
        ? options.preloadedGraph.status === "loaded"
          ? options.preloadedGraph.edges
          : null
        : typeof dbOrTx.execute === "function"
          ? await readBlockerGraphSingleQuery(
              dbOrTx,
              companyId,
              graphRoots.map((root) => root.id),
              new Set(nodesById.keys()),
            )
          : null
      : null;
  if (recursiveFastEdges !== null) {
    fetchedRows = recursiveFastEdges.length;
    for (const row of recursiveFastEdges) {
      if (!row.issueId) continue;
      if (row.pendingFinalize) pendingFinalizeBlockerIssueIds.add(row.blockerIssueId);
      observedNodes.set(row.blockerIssueId, row);
      const observed = observedChildrenByParent.get(row.issueId) ?? new Set<string>();
      observed.add(row.blockerIssueId);
      observedChildrenByParent.set(row.issueId, observed);
      if (!nodesById.has(row.blockerIssueId)) {
        nodesById.set(row.blockerIssueId, {
          id: row.blockerIssueId,
          companyId: row.companyId,
          parentId: row.parentId,
          identifier: row.identifier,
          title: row.title,
          status: row.status,
          executionRunId: row.executionRunId,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
        });
      }
      const edges = edgesByIssueId.get(row.issueId) ?? [];
      if (edges.some((edge) => edge.blockerIssueId === row.blockerIssueId)) continue;
      edges.push({ issueId: row.issueId, blockerIssueId: row.blockerIssueId });
      edgesByIssueId.set(row.issueId, edges);
      edgeCount += 1;
    }
    for (let depth = 0; depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
      let anyActive = false;
      for (const traversal of traversals.values()) {
        if (traversal.truncated || traversal.frontier.length === 0) continue;
        anyActive = true;
        const nextFrontier = new Set<string>();
        for (const id of traversal.frontier) {
          traversal.expanded.add(id);
          for (const edge of edgesByIssueId.get(id) ?? []) {
            if (traversal.nodes.has(edge.blockerIssueId) || !nodesById.has(edge.blockerIssueId)) continue;
            traversal.nodes.add(edge.blockerIssueId);
            nextFrontier.add(edge.blockerIssueId);
          }
        }
        traversal.truncated = traversal.nodes.size > BLOCKER_ATTENTION_MAX_NODES;
        traversal.frontier = traversal.truncated ? [] : [...nextFrontier];
      }
      if (!anyActive) break;
    }
  } else {
  const checkPendingFinalizeRows = async (rows: IssueBlockerAttentionQueryRow[]) => {
    const uncheckedPairs = rows.flatMap((row) => {
      if (row.status !== "done" || !row.executionWorkspaceId || checkedDoneBlockerIds.has(row.blockerIssueId)) {
        return [];
      }
      checkedDoneBlockerIds.add(row.blockerIssueId);
      return [{ blockerIssueId: row.blockerIssueId, executionWorkspaceId: row.executionWorkspaceId }];
    });
    if (uncheckedPairs.length > 0) {
      const pendingFinalize = await listPendingFinalizeBlockerIssueIds(dbOrTx, companyId, uncheckedPairs);
      for (const id of pendingFinalize) pendingFinalizeBlockerIssueIds.add(id);
    }
  };
  for (let depth = 0; depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const active = [...traversals.values()].filter(traversal => !traversal.truncated && traversal.frontier.length > 0);
    if (active.length === 0) break;
    const unread = new Set<string>();
    for (const traversal of active) for (const id of traversal.frontier) if (!expanded.has(id)) unread.add(id);
    const frontier = [...unread];

    for (const chunk of chunkList(
      frontier,
      ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    )) {
      const remaining = Math.min(BLOCKER_ATTENTION_MAX_NODES - nodesById.size,
        BLOCKER_ATTENTION_MAX_NODES * 2 - edgeCount);
      if (remaining <= 0) break;
      const rowLimit = remaining + 1;
      const explicitFetchLimit = Math.max(rowLimit, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE);
      const explicitSelectFields = {
        issueId: issueRelations.relatedIssueId,
        blockerIssueId: issues.id,
        id: issues.id,
        companyId: issues.companyId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        executionRunId: issues.executionRunId,
        executionWorkspaceId: issues.executionWorkspaceId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      };
      const explicitBlockerRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select(explicitSelectFields)
        .from(issueRelations)
        .innerJoin(issues, eq(issues.id, issueRelations.issueId))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            sql`${issueRelations.type} = 'blocks'`,
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            explicitBlockerCandidateCondition(),
          ),
        )
        .orderBy(
          sql`case when ${issues.status} <> 'done' then 0 else 1 end`,
          asc(issues.id),
          asc(issueRelations.relatedIssueId),
        )
        .limit(literalPositiveIntLimit(explicitFetchLimit));
      const selectDoneWorkspaceBlockersPage = (
        cursor: { blockerIssueId: string; issueId: string | null } | null,
        pageLimit: number,
      ): Promise<IssueBlockerAttentionQueryRow[]> =>
        dbOrTx
          .select(explicitSelectFields)
          .from(issueRelations)
          .innerJoin(issues, eq(issues.id, issueRelations.issueId))
          .where(
            and(
              eq(issueRelations.companyId, companyId),
              sql`${issueRelations.type} = 'blocks'`,
              inArray(issueRelations.relatedIssueId, chunk),
              eq(issues.companyId, companyId),
              sql`(${issues.status} = 'done' and ${issues.executionWorkspaceId} is not null)`,
              cursor?.issueId
                ? sql`(${issues.id}, ${issueRelations.relatedIssueId}) > (${cursor.blockerIssueId}::uuid, ${cursor.issueId}::uuid)`
                : undefined,
            ),
          )
          .orderBy(asc(issues.id), asc(issueRelations.relatedIssueId))
          .limit(literalPositiveIntLimit(pageLimit));
      const childRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select({
          issueId: issues.parentId,
          blockerIssueId: issues.id,
          id: issues.id,
          companyId: issues.companyId,
          parentId: issues.parentId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          executionRunId: issues.executionRunId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.parentId, chunk),
            openChildBlockerCondition(),
          ),
        )
        .limit(literalPositiveIntLimit(rowLimit));
      const [explicitBlockerRows, childRows] = await Promise.all([
        explicitBlockerRowsPromise,
        childRowsPromise,
      ]);

      for (const id of chunk) queried.add(id);
      const allUnresolvedExplicitRows = explicitBlockerRows.filter((row) => row.status !== "done");
      const initialDoneWorkspaceRows = explicitBlockerRows.filter(
        (row) => row.status === "done" && Boolean(row.executionWorkspaceId),
      );
      const appendPendingFinalizeRows = async (rows: IssueBlockerAttentionQueryRow[]) => {
        for (const candidateChunk of chunkList(rows, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2)) {
          if (allUnresolvedExplicitRows.length >= rowLimit) break;
          await checkPendingFinalizeRows(candidateChunk);
          for (const row of candidateChunk) {
            if (pendingFinalizeBlockerIssueIds.has(row.blockerIssueId)) {
              allUnresolvedExplicitRows.push(row);
            }
          }
        }
      };
      const hitExplicitFetchCap = explicitBlockerRows.length >= explicitFetchLimit;
      if (allUnresolvedExplicitRows.length < rowLimit && initialDoneWorkspaceRows.length > 0) {
        await appendPendingFinalizeRows(initialDoneWorkspaceRows);
      }
      let exhaustedDonePages = !hitExplicitFetchCap;
      if (hitExplicitFetchCap && allUnresolvedExplicitRows.length < rowLimit) {
        const maxDoneRowsToScan = BLOCKER_ATTENTION_MAX_NODES * 4;
        let scannedDoneRows = initialDoneWorkspaceRows.length;
        let cursor = initialDoneWorkspaceRows.at(-1) ?? null;
        while (
          allUnresolvedExplicitRows.length < rowLimit &&
          scannedDoneRows < maxDoneRowsToScan
        ) {
          const pageLimit = Math.min(
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2,
            maxDoneRowsToScan - scannedDoneRows,
          );
          const donePage = await selectDoneWorkspaceBlockersPage(cursor, pageLimit);
          scannedDoneRows += donePage.length;
          if (donePage.length > 0) {
            await appendPendingFinalizeRows(donePage);
            cursor = donePage.at(-1) ?? cursor;
          }
          if (donePage.length < pageLimit) {
            exhaustedDonePages = true;
            break;
          }
        }
      }
      const explicitComplete =
        exhaustedDonePages && allUnresolvedExplicitRows.length < rowLimit;
      const unresolvedExplicitBlockerRows = allUnresolvedExplicitRows.slice(0, rowLimit);
      fetchedRows += unresolvedExplicitBlockerRows.length + childRows.length;
      let complete = explicitComplete && childRows.length < rowLimit;
      for (const row of [...unresolvedExplicitBlockerRows, ...childRows]) {
        if (!row.issueId) continue;
        observedNodes.set(row.blockerIssueId, row);
        const observed = observedChildrenByParent.get(row.issueId) ?? new Set<string>();
        observed.add(row.blockerIssueId);
        observedChildrenByParent.set(row.issueId, observed);
        if (!nodesById.has(row.blockerIssueId)) {
          if (nodesById.size >= BLOCKER_ATTENTION_MAX_NODES) { complete = false; continue; }
          nodesById.set(row.blockerIssueId, {
            id: row.blockerIssueId, companyId: row.companyId, parentId: row.parentId, identifier: row.identifier,
            title: row.title, status: row.status, executionRunId: row.executionRunId,
            assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId,
          });
        }
        const edges = edgesByIssueId.get(row.issueId) ?? [];
        if (edges.some(edge => edge.blockerIssueId === row.blockerIssueId)) continue;
        if (edgeCount >= BLOCKER_ATTENTION_MAX_NODES * 2) { complete = false; continue; }
        edges.push({ issueId: row.issueId, blockerIssueId: row.blockerIssueId });
        edgesByIssueId.set(row.issueId, edges);
        edgeCount++;
      }
      if (complete) for (const id of chunk) expanded.add(id);

    }

    for (const traversal of active) {
      if (traversal.frontier.some(id => !expanded.has(id))) {
        for (const id of traversal.frontier) if (queried.has(id)) {
          traversal.expanded.add(id);
          for (const edge of edgesByIssueId.get(id) ?? []) if (nodesById.has(edge.blockerIssueId)) traversal.nodes.add(edge.blockerIssueId);
        }
        traversal.truncated = true;
        traversal.frontier = [];
        deferredRootIds.add(traversal.rootId);
        continue;
      }
      const nextFrontier = new Set<string>();
      for (const id of traversal.frontier) {
        traversal.expanded.add(id);
        for (const edge of edgesByIssueId.get(id) ?? []) {
          if (traversal.nodes.has(edge.blockerIssueId) || !nodesById.has(edge.blockerIssueId)) continue;
          traversal.nodes.add(edge.blockerIssueId);
          nextFrontier.add(edge.blockerIssueId);
        }
      }
      traversal.truncated = traversal.nodes.size > BLOCKER_ATTENTION_MAX_NODES;
      traversal.frontier = traversal.truncated ? [] : [...nextFrontier];
    }
  }
  }
  for (const traversal of traversals.values()) {
    if (traversal.frontier.length > 0) traversal.truncated = true;
  }

  const evidenceNodes = new Map<string, IssueBlockerAttentionNode>();
  for (const root of graphRoots) evidenceNodes.set(root.id, nodesById.get(root.id) ?? root);
  for (const [id, node] of observedNodes) evidenceNodes.set(id, node);
  const nodeIds = [...evidenceNodes.keys()];
  const activeIssueIds = new Set<string>();
  const agentIds = new Set<string>();
  const issueIdByExecutionRunId = new Map<string, string>();
  for (const node of evidenceNodes.values()) {
    if (node.executionRunId)
      issueIdByExecutionRunId.set(node.executionRunId, node.id);
  }
  for (const node of observedNodes.values()) {
    if (node.assigneeAgentId) agentIds.add(node.assigneeAgentId);
  }

  // `classifyPath` and `pathHasLiveWork` only inspect downstream blocker/child
  // nodes (`observedNodes`). When `edgeCount === 0` (`observedNodes.size === 0`),
  // roots only check `activeIssueIds`, so all wait/recovery/agent queries skip.
  const explicitWaitCandidateIds = [...observedNodes.values()]
    .filter((node) => node.status !== "done")
    .map((node) => node.id);
  const explicitWaitingIssueIds = new Set<string>();

  const preloaded = options?.preloaded;
  const nodeIdSet = new Set(nodeIds);
  const explicitWaitCandidateIdSet = new Set(explicitWaitCandidateIds);
  const preloadedCompanyActiveRuns =
    preloaded?.activeRuns !== undefined
      ? preloaded.activeRuns.filter(
          (row) =>
            row.companyId === companyId &&
            (row.status === "queued" || row.status === "running"),
        )
      : undefined;
  const preloadedLiveRunIdSet =
    preloadedCompanyActiveRuns !== undefined
      ? new Set(preloadedCompanyActiveRuns.map((row) => row.id))
      : undefined;

  const [
    activeRunRows,
    activeWakeRows,
    explicitInteractionRows,
    explicitApprovalRows,
    recoveryRows,
    recoveryActionRows,
    agentRows,
  ] = await Promise.all([
    preloadedCompanyActiveRuns !== undefined
      ? Promise.resolve(
          preloadedCompanyActiveRuns
            .filter((row) => issueIdByExecutionRunId.has(row.id))
            .map((row) => ({ id: row.id })),
        )
      : (async () => {
          const out: Array<{ id: string }> = [];
          for (const chunk of chunkList(
            [...issueIdByExecutionRunId.keys()],
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({ id: heartbeatRuns.id })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, companyId),
                    activeBlockerRunStatusCondition(),
                    inArray(heartbeatRuns.id, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.activeWakes !== undefined && preloadedLiveRunIdSet !== undefined
      ? Promise.resolve(
          preloaded.activeWakes.flatMap((row) => {
            if (row.companyId !== companyId) return [];
            if (row.status !== "queued" && row.status !== "deferred_issue_execution") return [];
            if (row.runId !== null && !preloadedLiveRunIdSet.has(row.runId)) return [];
            const payloadIssueId = row.payloadIssueId ?? null;
            if (!payloadIssueId || !nodeIdSet.has(payloadIssueId)) return [];
            return [{ issueId: payloadIssueId }];
          }),
        )
      : (async () => {
          const out: IssueBlockerAttentionActivePathRow[] = [];
          for (const chunk of chunkList(nodeIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
            out.push(
              ...(await dbOrTx
                .select({
                  issueId: sql<
                    string | null
                  >`${agentWakeupRequests.payload} ->> 'issueId'`,
                })
                .from(agentWakeupRequests)
                .leftJoin(
                  heartbeatRuns,
                  and(
                    eq(heartbeatRuns.id, agentWakeupRequests.runId),
                    eq(heartbeatRuns.companyId, companyId),
                  ),
                )
                .where(
                  and(
                    eq(agentWakeupRequests.companyId, companyId),
                    blockerAttentionActiveWakeStatusCondition(),
                    or(
                      sql`${agentWakeupRequests.runId} is null`,
                      activeBlockerRunStatusCondition(),
                    ),
                    inArray(
                      sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`,
                      chunk,
                    ),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.pendingInteractions !== undefined
      ? Promise.resolve(
          preloaded.pendingInteractions
            .filter(
              (row) =>
                row.companyId === companyId &&
                row.status === "pending" &&
                explicitWaitCandidateIdSet.has(row.issueId),
            )
            .map((row) => ({
              issueId: row.issueId,
              continuationPolicy: row.continuationPolicy ?? "wake_assignee",
            })),
        )
      : (async () => {
          const out: Array<{ issueId: string; continuationPolicy: string }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({
                  issueId: issueThreadInteractions.issueId,
                  continuationPolicy: issueThreadInteractions.continuationPolicy,
                })
                .from(issueThreadInteractions)
                .where(
                  and(
                    eq(issueThreadInteractions.companyId, companyId),
                    sql`${issueThreadInteractions.status} = 'pending'`,
                    inArray(issueThreadInteractions.issueId, chunk),
                    reviewCoverageInteractionCondition(),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.pendingOrRevisionApprovals !== undefined
      ? Promise.resolve(
          preloaded.pendingOrRevisionApprovals
            .filter(
              (row) =>
                row.companyId === companyId &&
                (row.status === "pending" || row.status === "revision_requested") &&
                explicitWaitCandidateIdSet.has(row.issueId),
            )
            .map((row) => ({ issueId: row.issueId })),
        )
      : (async () => {
          const out: Array<{ issueId: string }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({ issueId: issueApprovals.issueId })
                .from(issueApprovals)
                .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
                .where(
                  and(
                    eq(issueApprovals.companyId, companyId),
                    sql`${approvals.status} in ('pending', 'revision_requested')`,
                    inArray(issueApprovals.issueId, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    // Recovery rows are intentionally company-wide: a liveness escalation for
    // the same leaf blocker represents an active waiting path even when that
    // blocker is reached through another blocked graph. Keep all partial-index
    // predicates as SQL literals so `force_generic_plan` uses
    // `issues_active_liveness_recovery_incident_uq` instead of scanning closed rows.
    explicitWaitCandidateIds.length === 0
      ? Promise.resolve([] as Array<{ id: string; originId: string | null }>)
      : preloaded?.livenessEscalationIssues !== undefined
        ? Promise.resolve(
            preloaded.livenessEscalationIssues
              .filter(
                (row) =>
                  row.companyId === companyId &&
                  row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation &&
                  row.originId !== null &&
                  row.status !== "done" &&
                  row.status !== "cancelled",
              )
              .map((row) => ({ id: row.id, originId: row.originId })),
          )
        : (dbOrTx
            .select({ id: issues.id, originId: issues.originId })
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                sql`${issues.originKind} = 'harness_liveness_escalation'`,
                isNotNull(issues.originId),
                visibleIssueCondition(),
                sql`${issues.status} not in ('done', 'cancelled')`,
              ),
            ) as Promise<Array<{ id: string; originId: string | null }>>),
    preloaded?.activeRecoveryActions !== undefined
      ? Promise.resolve(
          preloaded.activeRecoveryActions.filter(
            (row) =>
              row.companyId === companyId &&
              (row.status === "active" || row.status === "escalated") &&
              explicitWaitCandidateIdSet.has(row.sourceIssueId),
          ),
        )
      : (async () => {
          const out: Array<{
            id: string;
            sourceIssueId: string;
            status: string;
            ownerType: string;
            ownerAgentId: string | null;
            ownerUserId: string | null;
          }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({
                  id: issueRecoveryActions.id,
                  sourceIssueId: issueRecoveryActions.sourceIssueId,
                  status: issueRecoveryActions.status,
                  ownerType: issueRecoveryActions.ownerType,
                  ownerAgentId: issueRecoveryActions.ownerAgentId,
                  ownerUserId: issueRecoveryActions.ownerUserId,
                })
                .from(issueRecoveryActions)
                .where(
                  and(
                    eq(issueRecoveryActions.companyId, companyId),
                    sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
                    inArray(issueRecoveryActions.sourceIssueId, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.agents !== undefined
      ? Promise.resolve(
          preloaded.agents.filter(
            (row) => row.companyId === companyId && agentIds.has(row.id),
          ),
        )
      : (async () => {
          const out: IssueBlockerAttentionAgentRow[] = [];
          for (const chunk of chunkList([...agentIds], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
            out.push(
              ...(await dbOrTx
                .select({ id: agents.id, companyId: agents.companyId, status: agents.status })
                .from(agents)
                .where(and(eq(agents.companyId, companyId), inArray(agents.id, chunk)))),
            );
          }
          return out;
        })(),
  ]);

  for (const row of activeRunRows) {
    const issueId = issueIdByExecutionRunId.get(row.id);
    if (issueId) activeIssueIds.add(issueId);
  }
  for (const row of activeWakeRows) {
    if (row.issueId) activeIssueIds.add(row.issueId);
  }
  for (const row of explicitInteractionRows) {
    const interactionHost = evidenceNodes.get(row.issueId);
    const policyCanWake =
      row.continuationPolicy === "wake_assignee" ||
      row.continuationPolicy === "wake_assignee_on_accept";
    if (
      policyCanWake &&
      interactionHost?.assigneeAgentId &&
      interactionHost.status !== "done" &&
      interactionHost.status !== "cancelled"
    ) {
      explicitWaitingIssueIds.add(row.issueId);
    }
  }
  for (const row of explicitApprovalRows) explicitWaitingIssueIds.add(row.issueId);
  for (const row of recoveryRows) {
    const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
    if (!parsed || parsed.companyId !== companyId) continue;
    explicitWaitingIssueIds.add(row.id);
    explicitWaitingIssueIds.add(parsed.issueId);
    explicitWaitingIssueIds.add(parsed.leafIssueId);
  }

  if (recoveryActionRows.length > 0) {
    const agentOwnedRecoveryActionIds = recoveryActionRows
      .filter(
        (row) =>
          !(row.status === "escalated" && row.ownerType === "board") &&
          !row.ownerUserId &&
          Boolean(row.ownerAgentId),
      )
      .map((row) => row.id);
    const liveRecoveryActionIds = new Set<string>();
    if (agentOwnedRecoveryActionIds.length > 0) {
      if (preloadedCompanyActiveRuns !== undefined && preloaded?.activeWakes !== undefined) {
        const agentOwnedSet = new Set(agentOwnedRecoveryActionIds);
        for (const runRow of preloadedCompanyActiveRuns) {
          if (runRow.recoveryActionId && agentOwnedSet.has(runRow.recoveryActionId)) {
            liveRecoveryActionIds.add(runRow.recoveryActionId);
          }
        }
        for (const wakeRow of preloaded.activeWakes) {
          if (
            wakeRow.companyId === companyId &&
            (wakeRow.status === "queued" || wakeRow.status === "deferred_issue_execution") &&
            wakeRow.recoveryActionId &&
            agentOwnedSet.has(wakeRow.recoveryActionId)
          ) {
            liveRecoveryActionIds.add(wakeRow.recoveryActionId);
          }
        }
      } else {
        for (const chunk of chunkList(
          agentOwnedRecoveryActionIds,
          ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
        )) {
          const [runRows, wakeRows] = await Promise.all([
            dbOrTx
              .select({
                recoveryActionId: sql<
                  string | null
                >`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, companyId),
                  sql`${heartbeatRuns.status} in ('queued', 'running')`,
                  inArray(
                    sql<string>`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`,
                    chunk,
                  ),
                ),
              ),
            dbOrTx
              .select({
                recoveryActionId: sql<
                  string | null
                >`${agentWakeupRequests.payload} ->> 'recoveryActionId'`,
              })
              .from(agentWakeupRequests)
              .where(
                and(
                  eq(agentWakeupRequests.companyId, companyId),
                  blockerAttentionActiveWakeStatusCondition(),
                  sql`(${agentWakeupRequests.payload} ->> 'recoveryActionId') IS NOT NULL`,
                  inArray(
                    sql<string>`${agentWakeupRequests.payload} ->> 'recoveryActionId'`,
                    chunk,
                  ),
                ),
              ),
          ]);
          for (const row of [...runRows, ...wakeRows]) {
            if (row.recoveryActionId)
              liveRecoveryActionIds.add(row.recoveryActionId);
          }
        }
      }
    }
    for (const row of recoveryActionRows) {
      const healthy =
        (row.status === "escalated" && row.ownerType === "board") ||
        Boolean(row.ownerUserId) ||
        (Boolean(row.ownerAgentId) && liveRecoveryActionIds.has(row.id));
      if (healthy) explicitWaitingIssueIds.add(row.sourceIssueId);
    }
  }

  const agentsById = new Map(agentRows.map((agent) => [agent.id, agent]));

  type PathClassification = {
    covered: boolean;
    stalled: boolean;
    sampleBlockerIdentifier: string | null;
    sampleStalledBlockerIdentifier: string | null;
    terminalBlockerIssueId?: string | null;
  };
  const classifyPath = (
    nodeId: string,
    seen: Set<string>,
    truncated: boolean,
  ): PathClassification => {
    const sample = blockerSampleIdentifier(nodesById.get(nodeId));
    if (truncated || seen.has(nodeId)) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: sample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    const node = nodesById.get(nodeId);
    if (!node || node.companyId !== companyId) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeId,
        sampleStalledBlockerIdentifier: null,
      };
    }
    const nodeSample = blockerSampleIdentifier(node);
    if (
      node.status === "done" &&
      !pendingFinalizeBlockerIssueIds.has(node.id)
    ) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (explicitWaitingIssueIds.has(node.id)) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.assigneeUserId && node.status !== "cancelled") {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.status === "in_review") {
      const hasWaitingPath =
        activeIssueIds.has(node.id) || Boolean(node.assigneeUserId);
      if (hasWaitingPath) {
        return {
          covered: true,
          stalled: false,
          sampleBlockerIdentifier: nodeSample,
          sampleStalledBlockerIdentifier: null,
        };
      }
      return {
        covered: false,
        stalled: true,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: nodeSample,
        terminalBlockerIssueId: node.id,
      };
    }
    if (activeIssueIds.has(node.id)) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.status === "cancelled") {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
        terminalBlockerIssueId: node.id,
      };
    }
    if (node.status === "backlog" && node.assigneeAgentId) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
        terminalBlockerIssueId: node.id,
      };
    }

    const downstream = (edgesByIssueId.get(node.id) ?? []).filter((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      return (
        blocker?.status !== "done" ||
        pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      );
    });
    if (downstream.length > 0) {
      const nextSeen = new Set(seen);
      nextSeen.add(nodeId);
      const classified = downstream.map((edge) =>
        classifyPath(edge.blockerIssueId, nextSeen, truncated),
      );
      const stalledChild = classified.find(
        (result) => result.stalled || result.sampleStalledBlockerIdentifier,
      );
      const sampleStalled =
        stalledChild?.sampleStalledBlockerIdentifier ?? null;
      const hardAttention =
        classified.find(
          (result) =>
            !result.covered && !result.stalled && result.terminalBlockerIssueId,
        ) ?? classified.find((result) => !result.covered && !result.stalled);
      if (hardAttention) {
        return {
          covered: false,
          stalled: false,
          sampleBlockerIdentifier: hardAttention.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
          terminalBlockerIssueId: hardAttention.terminalBlockerIssueId ?? null,
        };
      }
      const stalledEntry = classified.find((result) => result.stalled);
      if (stalledEntry) {
        return {
          covered: false,
          stalled: true,
          sampleBlockerIdentifier: stalledEntry.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
          terminalBlockerIssueId: stalledEntry.terminalBlockerIssueId ?? null,
        };
      }
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier:
          classified[0]?.sampleBlockerIdentifier ?? nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }

    if (node.assigneeAgentId) {
      const assignee = agentsById.get(node.assigneeAgentId);
      if (
        !assignee ||
        assignee.companyId !== companyId ||
        !BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES.has(assignee.status)
      ) {
        return {
          covered: false,
          stalled: false,
          sampleBlockerIdentifier: nodeSample,
          sampleStalledBlockerIdentifier: null,
          terminalBlockerIssueId: node.id,
        };
      }
    }

    return {
      covered: false,
      stalled: false,
      sampleBlockerIdentifier: nodeSample,
      sampleStalledBlockerIdentifier: null,
      terminalBlockerIssueId: node.id,
    };
  };

  const nodeHasLiveWork = (node: IssueBlockerAttentionNode) =>
    node.status === "in_progress" || activeIssueIds.has(node.id) ||
    explicitWaitingIssueIds.has(node.id) || Boolean(node.assigneeUserId);
  const observedChildHasLiveWork = (parentId: string) =>
    [...observedChildrenByParent.get(parentId) ?? []].some(id => {
      const node = observedNodes.get(id);
      return node?.companyId === companyId && nodeHasLiveWork(node);
    });
  const pathHasLiveWork = (nodeId: string, seen: Set<string>, traversal: Traversal): boolean => {
    if (seen.has(nodeId) || !traversal.nodes.has(nodeId)) return false;
    const node = nodesById.get(nodeId);
    if (!node || node.companyId !== companyId) return false;
    if (nodeHasLiveWork(node)) return true;

    if (!traversal.expanded.has(nodeId)) return false;
    if (observedChildHasLiveWork(nodeId)) return true;
    const nextSeen = new Set(seen);
    nextSeen.add(nodeId);
    return (edgesByIssueId.get(node.id) ?? []).some((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      if (
        blocker?.status === "done" &&
        !pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      )
        return false;
      return pathHasLiveWork(edge.blockerIssueId, nextSeen, traversal);
    });
  };

  const issueIdForSample = (sample: string | null | undefined) => {
    if (!sample) return null;
    for (const node of nodesById.values()) {
      if (node.id === sample || node.identifier === sample) return node.id;
    }
    return null;
  };

  for (const root of roots) {
    if (attentionMap.has(root.id)) continue;
    const traversal = traversals.get(root.id)!;
    const topLevelEdges = (edgesByIssueId.get(root.id) ?? []).filter((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      return (
        blocker?.status !== "done" ||
        pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      );
    });
    if (topLevelEdges.length === 0) {
      if (activeIssueIds.has(root.id)) {
        attentionMap.set(
          root.id,
          createIssueBlockerAttention({ state: "covered", blockingTreeLive: true }),
        );
        continue;
      }
      attentionMap.set(
        root.id,
        createIssueBlockerAttention({
          state: "needs_attention",
          reason: "attention_required",
          terminalBlockerIssueId: root.id,
        }),
      );
      continue;
    }

    const classified = topLevelEdges.map((edge) => ({
      edge,
      result: classifyPath(edge.blockerIssueId, new Set([root.id]), traversal.truncated),
    }));
    const coveredBlockerCount = classified.filter(
      (entry) => entry.result.covered,
    ).length;
    const stalledBlockerCount = classified.filter(
      (entry) => entry.result.stalled,
    ).length;
    const attentionBlockerCount =
      classified.length - coveredBlockerCount - stalledBlockerCount;
    const hardAttentionEntry =
      classified.find(
        (entry) =>
          !entry.result.covered &&
          !entry.result.stalled &&
          entry.result.terminalBlockerIssueId,
      ) ??
      classified.find(
        (entry) => !entry.result.covered && !entry.result.stalled,
      );
    const stalledEntry =
      classified.find(
        (entry) => entry.result.stalled && entry.result.terminalBlockerIssueId,
      ) ?? classified.find((entry) => entry.result.stalled);
    const sampleEntry =
      hardAttentionEntry ?? stalledEntry ?? classified[0] ?? null;
    const sampleNode = sampleEntry
      ? nodesById.get(sampleEntry.edge.blockerIssueId)
      : null;
    const sampleStalledFromChain = classified
      .map((entry) => entry.result.sampleStalledBlockerIdentifier)
      .find((value) => value);
    const sampledTerminalIdentifier = sampleEntry?.result.stalled
      ? (sampleEntry.result.sampleStalledBlockerIdentifier ??
        sampleEntry.result.sampleBlockerIdentifier)
      : (sampleEntry?.result.sampleBlockerIdentifier ??
        blockerSampleIdentifier(sampleNode));
    const terminalBlockerIssueId =
      sampleEntry?.result.terminalBlockerIssueId ??
      issueIdForSample(sampledTerminalIdentifier);
    const terminalBlockerNode = terminalBlockerIssueId
      ? (nodesById.get(terminalBlockerIssueId) ?? null)
      : null;

    let state: IssueBlockerAttention["state"];
    let reason: IssueBlockerAttention["reason"];
    if (attentionBlockerCount > 0) {
      state = "needs_attention";
      reason = "attention_required";
    } else if (stalledBlockerCount > 0) {
      state = "stalled";
      reason = "stalled_review";
    } else {
      state = "covered";
      reason = topLevelEdges.every(
        (edge) => nodesById.get(edge.blockerIssueId)?.parentId === root.id,
      )
        ? "active_child"
        : "active_dependency";
    }

    attentionMap.set(
      root.id,
      createIssueBlockerAttention({
        state,
        reason,
        unresolvedBlockerCount: topLevelEdges.length,
        coveredBlockerCount,
        stalledBlockerCount,
        attentionBlockerCount,
        pendingFinalizeBlockerIssueIds: topLevelEdges
          .map((edge) => edge.blockerIssueId)
          .filter((blockerIssueId) =>
            pendingFinalizeBlockerIssueIds.has(blockerIssueId),
          ),
        sampleBlockerIdentifier:
          sampleEntry?.result.sampleBlockerIdentifier ??
          blockerSampleIdentifier(sampleNode),
        sampleStalledBlockerIdentifier:
          stalledEntry?.result.sampleStalledBlockerIdentifier ??
          sampleStalledFromChain ??
          null,
        blockingTreeLive: observedChildHasLiveWork(root.id) || topLevelEdges.some((edge) =>
          pathHasLiveWork(edge.blockerIssueId, new Set([root.id]), traversal),
        ),
        directBlockerIssueId: sampleEntry?.edge.blockerIssueId ?? null,
        terminalBlockerIssueId,
        terminalBlocker: terminalBlockerNode
          ? {
              id: terminalBlockerNode.id,
              identifier: terminalBlockerNode.identifier,
              title: terminalBlockerNode.title,
            }
          : null,
      }),
    );
  }

  return result();
}
