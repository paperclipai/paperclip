import { sql } from "drizzle-orm";
import { agentWakeupRequests, agents, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";

export const BLOCKER_ATTENTION_MAX_DEPTH = 8;
export const BLOCKER_ATTENTION_MAX_NODES = 2000;

export type BlockedRootProbeRow = {
  id: string;
  has_blocker_edge: boolean;
  has_active_work: boolean;
};

export type BlockerAttentionGraphNode = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId?: string | null;
  executionWorkspaceId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

export type BlockerAttentionResolvedNode = BlockerAttentionGraphNode & {
  pendingFinalize: boolean;
};

export type BlockerAttentionGraphEdgeRow = BlockerAttentionResolvedNode & {
  issueId: string | null;
  blockerIssueId: string;
};

export type PreloadedBlockerAttentionGraph =
  | { status: "loaded"; edges: BlockerAttentionGraphEdgeRow[] }
  | { status: "capped" };

export type BlockerGraphCaps = {
  maxEdges: number;
  walkRowCap: number;
};

type MinimalChildNode = {
  id: string;
  parentId: string | null;
  status: string;
};

type IndexedBlockerGraphAdjacency = {
  explicitBlockersByBlockedId: Map<string, string[]>;
  openChildrenByParentId: Map<string, string[]>;
};

/**
 * Single canonical adjacency indexer for explicit `blocks` relations and open
 * child-blocker edges (`id !== parentId` and `status NOT IN ('done', 'cancelled')`),
 * deduplicating `(blockedIssueId, blockerIssueId)` and child IDs identically across
 * reachability scoping and preloaded graph construction.
 */
export function indexBlockerGraphAdjacency(params: {
  relations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>;
  openChildSources: ReadonlyArray<Iterable<MinimalChildNode>>;
  allowExplicitTarget?: (blockerId: string) => boolean;
}): IndexedBlockerGraphAdjacency {
  const { relations, openChildSources, allowExplicitTarget } = params;
  const explicitBlockersByBlockedId = new Map<string, string[]>();
  const seenExplicitPairs = new Set<string>();
  for (const rel of relations) {
    if (rel.blockerIssueId === rel.blockedIssueId) continue;
    if (allowExplicitTarget && !allowExplicitTarget(rel.blockerIssueId)) continue;
    const pairKey = `${rel.blockedIssueId}:${rel.blockerIssueId}`;
    if (seenExplicitPairs.has(pairKey)) continue;
    seenExplicitPairs.add(pairKey);
    const list = explicitBlockersByBlockedId.get(rel.blockedIssueId);
    if (list) list.push(rel.blockerIssueId);
    else explicitBlockersByBlockedId.set(rel.blockedIssueId, [rel.blockerIssueId]);
  }

  const openChildrenByParentId = new Map<string, string[]>();
  const seenChildIds = new Set<string>();
  for (const source of openChildSources) {
    for (const child of source) {
      if (!child.parentId || child.id === child.parentId) continue;
      if (child.status === "done" || child.status === "cancelled") continue;
      if (seenChildIds.has(child.id)) continue;
      seenChildIds.add(child.id);
      const list = openChildrenByParentId.get(child.parentId);
      if (list) list.push(child.id);
      else openChildrenByParentId.set(child.parentId, [child.id]);
    }
  }

  return { explicitBlockersByBlockedId, openChildrenByParentId };
}

/**
 * Shared level-by-level bounded graph walk up to `maxDepth`, supporting both
 * deduplicated reachability closure (`dedupeAcrossLevels: true`) and exact
 * `(node_id, depth)` row-cap counting (`walkRowCap`, matching SQL `WITH RECURSIVE ... UNION`).
 */
function walkBlockerGraphLevels(params: {
  rootIds: readonly string[];
  adjacency: IndexedBlockerGraphAdjacency;
  maxDepth: number;
  walkRowCap?: number;
  dedupeAcrossLevels: boolean;
  onExplicitEdge?: (nodeId: string, blockerId: string) => void;
}): { status: "completed"; expandableNodes: Set<string> } | { status: "capped" } {
  const { rootIds, adjacency, maxDepth, walkRowCap, dedupeAcrossLevels, onExplicitEdge } = params;
  let currentLevel = new Set(rootIds);
  let walkRowCount = currentLevel.size;
  if (walkRowCap !== undefined && walkRowCount >= walkRowCap) {
    return { status: "capped" };
  }

  const visitedAcrossLevels = dedupeAcrossLevels ? new Set(currentLevel) : null;
  const expandableNodes = new Set<string>();

  for (let depth = 0; depth < maxDepth && currentLevel.size > 0; depth += 1) {
    const nextLevel = new Set<string>();
    for (const nodeId of currentLevel) {
      expandableNodes.add(nodeId);
      for (const blockerId of adjacency.explicitBlockersByBlockedId.get(nodeId) ?? []) {
        onExplicitEdge?.(nodeId, blockerId);
        if (!visitedAcrossLevels || !visitedAcrossLevels.has(blockerId)) {
          visitedAcrossLevels?.add(blockerId);
          nextLevel.add(blockerId);
        }
      }
      for (const childId of adjacency.openChildrenByParentId.get(nodeId) ?? []) {
        if (!visitedAcrossLevels || !visitedAcrossLevels.has(childId)) {
          visitedAcrossLevels?.add(childId);
          nextLevel.add(childId);
        }
      }
    }
    walkRowCount += nextLevel.size;
    if (walkRowCap !== undefined && walkRowCount >= walkRowCap) {
      return { status: "capped" };
    }
    currentLevel = nextLevel;
  }

  return { status: "completed", expandableNodes };
}

/**
 * Canonical cap math shared between `readBlockerGraphSingleQuery` (SQL recursive CTE)
 * and `createPreloadedBlockerGraphBuilder` (in-memory graph traversal).
 */
export function computeBlockerGraphCaps(
  rootCount: number,
  existingNodeCount: number,
  maxNodes = BLOCKER_ATTENTION_MAX_NODES,
): BlockerGraphCaps | null {
  if (rootCount === 0 || existingNodeCount >= maxNodes) return null;
  const maxEdges = maxNodes * 2;
  const remainingNodes = maxNodes - existingNodeCount;
  const walkRowCap = Math.min(maxNodes, rootCount + remainingNodes) + 1;
  return { maxEdges, walkRowCap };
}

/**
 * Canonical post-traversal node/edge cap validation shared between the SQL recursive
 * path and the in-memory preloaded graph builder.
 */
export function validateBlockerGraphEdgesWithinCaps<
  TEdge extends { blockerIssueId: string },
>(
  edges: readonly TEdge[],
  rootIds: readonly string[],
  existingNodeIds?: ReadonlySet<string>,
  maxNodes = BLOCKER_ATTENTION_MAX_NODES,
): boolean {
  const maxEdges = maxNodes * 2;
  if (edges.length >= maxEdges) return false;
  const distinctNodeIds = new Set<string>(existingNodeIds ?? rootIds);
  for (const id of rootIds) distinctNodeIds.add(id);
  for (const edge of edges) {
    distinctNodeIds.add(edge.blockerIssueId);
    if (distinctNodeIds.size >= maxNodes) {
      return false;
    }
  }
  return true;
}

/**
 * Canonical edge sort order matching `buildBlockerGraphDrizzleSql`:
 * `ORDER BY edgeKind ASC, (status <> 'done' ? 0 : 1) ASC, blockerIssueId ASC, issueId ASC`.
 */
export function compareBlockerGraphEdges(
  a: { edgeKind: 0 | 1; status: string; blockerIssueId: string; issueId: string | null },
  b: { edgeKind: 0 | 1; status: string; blockerIssueId: string; issueId: string | null },
): number {
  if (a.edgeKind !== b.edgeKind) return a.edgeKind - b.edgeKind;
  const aDoneRank = a.status !== "done" ? 0 : 1;
  const bDoneRank = b.status !== "done" ? 0 : 1;
  if (aDoneRank !== bDoneRank) return aDoneRank - bDoneRank;
  if (a.blockerIssueId !== b.blockerIssueId) {
    return a.blockerIssueId < b.blockerIssueId ? -1 : 1;
  }
  const aIssueId = a.issueId ?? "";
  const bIssueId = b.issueId ?? "";
  return aIssueId < bIssueId ? -1 : aIssueId > bIssueId ? 1 : 0;
}

/** Canonical explicit-blocker candidate predicate shared between the probe and BFS. */
export function explicitBlockerCandidateCondition(tableAlias?: "bi") {
  if (tableAlias) {
    return sql`(${sql.raw(tableAlias)}.status <> 'done' or ${sql.raw(tableAlias)}.execution_workspace_id is not null)`;
  }
  return sql`(${issues.status} <> 'done' or ${issues.executionWorkspaceId} is not null)`;
}

/** Canonical open non-hidden child-blocker predicate shared between the probe and BFS. */
export function openChildBlockerCondition(tableAlias?: "child") {
  if (tableAlias) {
    return sql`${sql.raw(tableAlias)}.hidden_at is null and ${sql.raw(tableAlias)}.status not in ('done', 'cancelled')`;
  }
  return sql`${issues.hiddenAt} is null and ${issues.status} not in ('done', 'cancelled')`;
}

/** Canonical live heartbeat-run status predicate shared between the probe and evidence queries. */
export function activeBlockerRunStatusCondition() {
  return sql`${heartbeatRuns.status} in ('queued', 'running')`;
}

/** Canonical active wake status predicate shared between the probe and evidence queries. */
export function blockerAttentionActiveWakeStatusCondition() {
  return sql`${agentWakeupRequests.status} in ('queued', 'deferred_issue_execution')`;
}

/**
 * Computes the bounded closure (`<= maxDepth`) of explicit `blocks` target IDs
 * reachable from `rootIds` that are not present in `knownIssuesById`, avoiding
 * company-wide scans of unrelated historical `done` or hidden blockers.
 */
export function collectReachableMissingExplicitBlockerIds(params: {
  rootIds: readonly string[];
  knownIssuesById: ReadonlyMap<string, MinimalChildNode>;
  additionalOpenChildren?: ReadonlyArray<MinimalChildNode>;
  relations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>;
  maxDepth?: number;
}): string[] {
  const {
    rootIds,
    knownIssuesById,
    additionalOpenChildren = [],
    relations,
    maxDepth = BLOCKER_ATTENTION_MAX_DEPTH,
  } = params;
  if (rootIds.length === 0 || relations.length === 0) return [];

  const adjacency = indexBlockerGraphAdjacency({
    relations,
    openChildSources: [knownIssuesById.values(), additionalOpenChildren],
  });

  const missingIds: string[] = [];
  const seenMissing = new Set<string>();
  walkBlockerGraphLevels({
    rootIds,
    adjacency,
    maxDepth,
    dedupeAcrossLevels: true,
    onExplicitEdge: (_nodeId, blockerId) => {
      if (!knownIssuesById.has(blockerId) && !seenMissing.has(blockerId)) {
        seenMissing.add(blockerId);
        missingIds.push(blockerId);
      }
    },
  });

  return missingIds;
}

/**
 * Collects ONLY `{ blockerIssueId, executionWorkspaceId }` pairs for `done` workspace
 * blockers that are reachable within `maxDepth` from `rootIds`, so unrelated `done`
 * workspace blockers elsewhere in the company never trigger `workspace_operations` reads.
 */
export function collectReachableDoneWorkspaceBlockerPairs(params: {
  rootIds: readonly string[];
  graphIssues: ReadonlyArray<BlockerAttentionGraphNode>;
  openHarnessChildrenRows: ReadonlyArray<BlockerAttentionGraphNode>;
  extraExplicitBlockerCandidateRows: ReadonlyArray<BlockerAttentionGraphNode>;
  graphRelations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>;
  maxDepth?: number;
}): Array<{ blockerIssueId: string; executionWorkspaceId: string }> {
  const {
    rootIds,
    graphIssues,
    openHarnessChildrenRows,
    extraExplicitBlockerCandidateRows,
    graphRelations,
    maxDepth = BLOCKER_ATTENTION_MAX_DEPTH,
  } = params;
  if (rootIds.length === 0 || extraExplicitBlockerCandidateRows.length === 0) return [];

  const doneCandidateById = new Map<string, string>();
  const traversableIds = new Set<string>();
  for (const issue of graphIssues) {
    if (issue.status !== "done") traversableIds.add(issue.id);
  }
  for (const child of openHarnessChildrenRows) {
    if (child.status !== "done" && child.status !== "cancelled") traversableIds.add(child.id);
  }
  for (const extra of extraExplicitBlockerCandidateRows) {
    if (extra.status !== "done") {
      traversableIds.add(extra.id);
    } else if (extra.executionWorkspaceId) {
      traversableIds.add(extra.id);
      doneCandidateById.set(extra.id, extra.executionWorkspaceId);
    }
  }
  if (doneCandidateById.size === 0) return [];

  const adjacency = indexBlockerGraphAdjacency({
    relations: graphRelations,
    openChildSources: [graphIssues, openHarnessChildrenRows],
    allowExplicitTarget: (blockerId) => traversableIds.has(blockerId),
  });

  const matchedPairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }> = [];
  const seenDoneIds = new Set<string>();
  walkBlockerGraphLevels({
    rootIds,
    adjacency,
    maxDepth,
    dedupeAcrossLevels: true,
    onExplicitEdge: (_nodeId, blockerId) => {
      const workspaceId = doneCandidateById.get(blockerId);
      if (workspaceId && !seenDoneIds.has(blockerId)) {
        seenDoneIds.add(blockerId);
        matchedPairs.push({ blockerIssueId: blockerId, executionWorkspaceId: workspaceId });
      }
    },
  });

  return matchedPairs;
}

/**
 * Canonical in-memory blocker-graph builder consuming the exact same adjacency
 * indexer (`indexBlockerGraphAdjacency`), bounded walker (`walkBlockerGraphLevels`),
 * cap policy (`computeBlockerGraphCaps`, `validateBlockerGraphEdgesWithinCaps`),
 * and edge ordering (`compareBlockerGraphEdges`) as `readBlockerGraphSingleQuery`.
 */
export function createPreloadedBlockerGraphBuilder(params: {
  companyId: string;
  maxDepth?: number;
  maxNodes?: number;
  graphIssues: ReadonlyArray<BlockerAttentionGraphNode>;
  openHarnessChildrenRows: ReadonlyArray<BlockerAttentionGraphNode>;
  extraExplicitBlockerRows: ReadonlyArray<BlockerAttentionResolvedNode>;
  graphRelations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>;
}): (roots: ReadonlyArray<{ id: string; companyId: string; status: string }>) => PreloadedBlockerAttentionGraph {
  const {
    companyId,
    maxDepth = BLOCKER_ATTENTION_MAX_DEPTH,
    maxNodes = BLOCKER_ATTENTION_MAX_NODES,
    graphIssues,
    openHarnessChildrenRows,
    extraExplicitBlockerRows,
    graphRelations,
  } = params;

  const blockerNodesById = new Map<string, BlockerAttentionResolvedNode>();
  for (const issue of graphIssues) {
    if (issue.status !== "done") {
      blockerNodesById.set(issue.id, {
        id: issue.id,
        companyId: issue.companyId,
        parentId: issue.parentId,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        executionRunId: issue.executionRunId,
        executionWorkspaceId: issue.executionWorkspaceId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        pendingFinalize: false,
      });
    }
  }
  for (const child of openHarnessChildrenRows) {
    if (child.status !== "done" && child.status !== "cancelled" && !blockerNodesById.has(child.id)) {
      blockerNodesById.set(child.id, {
        ...child,
        pendingFinalize: false,
      });
    }
  }
  for (const extra of extraExplicitBlockerRows) {
    if (!blockerNodesById.has(extra.id)) {
      blockerNodesById.set(extra.id, extra);
    }
  }

  const adjacency = indexBlockerGraphAdjacency({
    relations: graphRelations,
    openChildSources: [graphIssues, openHarnessChildrenRows],
    allowExplicitTarget: (blockerId) => blockerNodesById.has(blockerId),
  });

  return (roots) => {
    const admittedRootIds = roots
      .filter((row) => row.companyId === companyId && row.status === "blocked")
      .slice(0, maxNodes)
      .map((row) => row.id);
    if (admittedRootIds.length === 0) return { status: "loaded", edges: [] };

    const existingNodeIds = new Set(admittedRootIds);
    const caps = computeBlockerGraphCaps(admittedRootIds.length, existingNodeIds.size, maxNodes);
    if (!caps) return { status: "capped" };
    const { maxEdges, walkRowCap } = caps;

    const walkResult = walkBlockerGraphLevels({
      rootIds: admittedRootIds,
      adjacency,
      maxDepth,
      walkRowCap,
      dedupeAcrossLevels: false,
    });
    if (walkResult.status === "capped") return { status: "capped" };
    const { expandableNodes } = walkResult;

    type InternalEdge = BlockerAttentionGraphEdgeRow & { edgeKind: 0 | 1 };
    const dedupedByPair = new Map<string, InternalEdge>();
    let rawEdgeCount = 0;

    for (const nodeId of expandableNodes) {
      for (const blockerId of adjacency.explicitBlockersByBlockedId.get(nodeId) ?? []) {
        const blockerNode = blockerNodesById.get(blockerId);
        if (!blockerNode) continue;
        rawEdgeCount += 1;
        if (rawEdgeCount > maxEdges) return { status: "capped" };
        const key = `${nodeId}:${blockerId}`;
        if (!dedupedByPair.has(key)) {
          dedupedByPair.set(key, {
            ...blockerNode,
            issueId: nodeId,
            blockerIssueId: blockerId,
            edgeKind: 0,
          });
        }
      }
    }

    for (const nodeId of expandableNodes) {
      for (const childId of adjacency.openChildrenByParentId.get(nodeId) ?? []) {
        const childNode = blockerNodesById.get(childId);
        if (!childNode) continue;
        rawEdgeCount += 1;
        if (rawEdgeCount > maxEdges) return { status: "capped" };
        const key = `${nodeId}:${childId}`;
        if (!dedupedByPair.has(key)) {
          dedupedByPair.set(key, {
            ...childNode,
            pendingFinalize: false,
            issueId: nodeId,
            blockerIssueId: childId,
            edgeKind: 1,
          });
        }
      }
    }

    const sortedEdges = [...dedupedByPair.values()].sort(compareBlockerGraphEdges);
    if (!validateBlockerGraphEdgesWithinCaps(sortedEdges, admittedRootIds, existingNodeIds, maxNodes)) {
      return { status: "capped" };
    }

    const edges: BlockerAttentionGraphEdgeRow[] = sortedEdges.map(
      ({ edgeKind: _edgeKind, ...edge }) => edge,
    );
    return { status: "loaded", edges };
  };
}

/**
 * Single-query pre-probe for blocked roots when `listBlockerAttention` is
 * called without preloaded company-wide run/wake facts. Identifies which
 * blocked roots actually have an unresolved explicit `blocks` relation (or a
 * `done` blocker with an execution workspace that may still be pending
 * finalize) or an open non-hidden child task. Roots with no edges only depend
 * on whether the root itself has a live run or active wake, avoiding extra BFS
 * and evidence round-trips.
 */
export async function probeBlockedRootsFastPath(
  dbOrTx: { execute: <T>(query: ReturnType<typeof sql>) => Promise<T[]> },
  companyId: string,
  roots: ReadonlyArray<{ id: string; executionRunId?: string | null }>,
  invokableAgentStatuses: ReadonlySet<string>,
): Promise<Map<string, BlockedRootProbeRow>> {
  if (roots.length === 0) return new Map();
  const rootIds = roots.map((root) => root.id);
  const executionRunIds = roots.map((root) => root.executionRunId ?? "");
  const rows = await dbOrTx.execute<BlockedRootProbeRow>(sql`
    with blocked_roots as (
      select
        root.id,
        nullif(root.execution_run_id, '')::uuid as execution_run_id
      from unnest(
        ${sql.param(rootIds)}::uuid[],
        ${sql.param(executionRunIds)}::text[]
      ) as root(id, execution_run_id)
    ), probed as (
      select
        b.id,
        b.execution_run_id,
        (
          exists (
            select 1
            from ${issueRelations}
            inner join ${issues} as bi on bi.id = ${issueRelations.issueId}
            where ${issueRelations.companyId} = ${companyId}
              and ${issueRelations.type} = 'blocks'
              and ${issueRelations.relatedIssueId} = b.id
              and bi.company_id = ${companyId}
              and ${explicitBlockerCandidateCondition("bi")}
          )
          or exists (
            select 1
            from ${issues} as child
            where child.company_id = ${companyId}
              and child.parent_id = b.id
              and ${openChildBlockerCondition("child")}
          )
        ) as has_blocker_edge
      from blocked_roots b
    )
    select
      p.id,
      p.has_blocker_edge,
      case
        when p.has_blocker_edge then false
        else (
          (
            p.execution_run_id is not null
            and exists (
              select 1
              from ${heartbeatRuns}
              where ${heartbeatRuns.companyId} = ${companyId}
                and ${heartbeatRuns.id} = p.execution_run_id
                and ${activeBlockerRunStatusCondition()}
            )
          )
          or exists (
            select 1
            from ${agentWakeupRequests}
            left join ${heartbeatRuns}
              on ${heartbeatRuns.id} = ${agentWakeupRequests.runId}
              and ${heartbeatRuns.companyId} = ${companyId}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${blockerAttentionActiveWakeStatusCondition()}
              and (${agentWakeupRequests.runId} is null or ${activeBlockerRunStatusCondition()})
              and (${agentWakeupRequests.payload} ->> 'issueId') = p.id::text
              and exists (
                select 1
                from ${agents}
                where ${agents.id} = ${agentWakeupRequests.agentId}
                  and ${agents.companyId} = ${companyId}
                  and ${agents.status} = any(${sql.param([...invokableAgentStatuses])}::text[])
              )
          )
        )
      end as has_active_work
    from probed p
  `);
  return new Map(rows.map((row) => [row.id, row]));
}
