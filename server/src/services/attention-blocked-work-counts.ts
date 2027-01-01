import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { issueRelations, issues, type Db } from "@paperclipai/db";
import { BLOCKER_ATTENTION_MAX_DEPTH, BLOCKER_ATTENTION_MAX_NODES } from "./issues.js";

type BlockedWorkEdge = {
  fromIssueId: string | null;
  issueId: string;
};

const FALLBACK_CHUNK_SIZE = 1_000;
const MIN_RECURSIVE_WALK_CAP = 8_192;
const MAX_RECURSIVE_WALK_CAP = 32_768;

function chunkValues<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

async function blockedWorkCountMapMultiRoundFallback(
  db: Db,
  companyId: string,
  rootIds: readonly string[],
): Promise<Map<string, number>> {
  const seenByRoot = new Map(rootIds.map((rootId) => [rootId, new Set<string>()]));

  const loadEdges = async (fromIssueIds: string[], includeChildren: boolean) => {
    const rows: BlockedWorkEdge[] = [];
    for (const chunk of chunkValues(fromIssueIds, FALLBACK_CHUNK_SIZE)) {
      const dependentRowsPromise: Promise<BlockedWorkEdge[]> = db
        .select({
          fromIssueId: issueRelations.issueId,
          issueId: issues.id,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            sql`${issueRelations.issueId} = any(${sql.param(chunk)}::uuid[])`,
            eq(issues.companyId, companyId),
            isNull(issues.hiddenAt),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        );
      const childRowsPromise: Promise<BlockedWorkEdge[]> = includeChildren
        ? db
            .select({
              fromIssueId: issues.parentId,
              issueId: issues.id,
            })
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                sql`${issues.parentId} = any(${sql.param(chunk)}::uuid[])`,
                isNull(issues.hiddenAt),
                notInArray(issues.status, ["done", "cancelled"]),
              ),
            )
        : Promise.resolve([]);
      const [dependentRows, childRows] = await Promise.all([dependentRowsPromise, childRowsPromise]);
      rows.push(...dependentRows, ...childRows);
    }
    return rows;
  };

  let rootsByFrontierId = new Map<string, Set<string>>();
  for (const edge of await loadEdges([...rootIds], false)) {
    if (!edge.fromIssueId || edge.issueId === edge.fromIssueId) continue;
    const seen = seenByRoot.get(edge.fromIssueId);
    if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(edge.issueId)) continue;
    seen.add(edge.issueId);
    const roots = rootsByFrontierId.get(edge.issueId) ?? new Set<string>();
    roots.add(edge.fromIssueId);
    rootsByFrontierId.set(edge.issueId, roots);
  }

  for (let depth = 1; rootsByFrontierId.size > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const nextRootsByFrontierId = new Map<string, Set<string>>();
    const edges = await loadEdges([...rootsByFrontierId.keys()], true);
    for (const edge of edges) {
      if (!edge.fromIssueId) continue;
      const roots = rootsByFrontierId.get(edge.fromIssueId);
      if (!roots) continue;
      for (const rootId of roots) {
        if (edge.issueId === rootId) continue;
        const seen = seenByRoot.get(rootId);
        if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(edge.issueId)) continue;
        seen.add(edge.issueId);
        const nextRoots = nextRootsByFrontierId.get(edge.issueId) ?? new Set<string>();
        nextRoots.add(rootId);
        nextRootsByFrontierId.set(edge.issueId, nextRoots);
      }
    }
    rootsByFrontierId = nextRootsByFrontierId;
  }

  return new Map([...seenByRoot].map(([rootId, seen]) => [rootId, seen.size]));
}

/**
 * Counts open work held behind each blocker in one recursive SQL round-trip
 * (`O(1)` bind parameters via `unnest`). The walk starts with explicit `blocks`
 * dependents, then follows both further dependency edges and issue children up
 * to `BLOCKER_ATTENTION_MAX_DEPTH`, replaying per-root visited caps in memory
 * and falling back to multi-round BFS only if the subgraph exceeds `walkRowCap`.
 */
export async function blockedWorkCountMap(
  db: Db,
  companyId: string,
  blockerIssueIds: string[],
): Promise<Map<string, number>> {
  const rootIds = [...new Set(blockerIssueIds)];
  if (rootIds.length === 0) return new Map<string, number>();

  const walkRowCap = Math.min(
    MAX_RECURSIVE_WALK_CAP,
    Math.max(MIN_RECURSIVE_WALK_CAP, BLOCKER_ATTENTION_MAX_NODES * 4, rootIds.length * 32),
  );

  const edgeRows = await db
    .select({
      edgeKind: sql<number>`"blocked_work_edges"."edge_kind"`,
      fromIssueId: sql<string | null>`"blocked_work_edges"."from_issue_id"`,
      issueId: sql<string | null>`"blocked_work_edges"."issue_id"`,
    })
    .from(
      sql`(
        with recursive
        "root_ids"("id") as (
          select unnest(${sql.param(rootIds)}::uuid[])
        ),
        "hop1_edges" as materialized (
          select ir.issue_id as "from_issue_id", dep.id as "issue_id"
          from "root_ids" r
          inner join ${issueRelations} ir
            on ir.company_id = ${companyId}::uuid
            and ir.type = 'blocks'
            and ir.issue_id = r."id"
          inner join ${issues} dep
            on dep.id = ir.related_issue_id
            and dep.company_id = ${companyId}::uuid
          where dep.id <> ir.issue_id
            and dep.hidden_at is null
            and dep.status not in ('done', 'cancelled')
        ),
        "walk"("node_id", "depth") as (
          select distinct "issue_id" as "node_id", 1 as "depth"
          from "hop1_edges"
          union
          select "next_edge"."issue_id", w."depth" + 1
          from "walk" w
          cross join lateral (
            select dep.id as "issue_id"
            from ${issueRelations} ir
            inner join ${issues} dep
              on dep.id = ir.related_issue_id
              and dep.company_id = ${companyId}::uuid
            where ir.company_id = ${companyId}::uuid
              and ir.type = 'blocks'
              and ir.issue_id = w."node_id"
              and dep.hidden_at is null
              and dep.status not in ('done', 'cancelled')
            union all
            select child.id as "issue_id"
            from ${issues} child
            where child.company_id = ${companyId}::uuid
              and child.parent_id = w."node_id"
              and child.hidden_at is null
              and child.status not in ('done', 'cancelled')
          ) as "next_edge"
          where w."depth" < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
        ),
        "bounded_walk" as materialized (
          select "node_id", "depth"
          from "walk"
          limit ${sql.raw(String(walkRowCap))}
        ),
        "walk_status" as materialized (
          select (count(*) >= ${sql.raw(String(walkRowCap))}) as "capped"
          from "bounded_walk"
        ),
        "expandable_nodes" as materialized (
          select distinct bw."node_id"
          from "bounded_walk" bw
          where bw."depth" < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
            and not (select "capped" from "walk_status")
        )
        select 0::int as "edge_kind", null::uuid as "from_issue_id", null::uuid as "issue_id"
        from "walk_status"
        where "capped"
        union all
        select 1::int as "edge_kind", h."from_issue_id", h."issue_id"
        from "hop1_edges" h
        where not (select "capped" from "walk_status")
        union all
        select 2::int as "edge_kind", en."node_id" as "from_issue_id", dep.id as "issue_id"
        from "expandable_nodes" en
        inner join ${issueRelations} ir
          on ir.company_id = ${companyId}::uuid
          and ir.type = 'blocks'
          and ir.issue_id = en."node_id"
        inner join ${issues} dep
          on dep.id = ir.related_issue_id
          and dep.company_id = ${companyId}::uuid
        where dep.hidden_at is null
          and dep.status not in ('done', 'cancelled')
        union all
        select 2::int as "edge_kind", en."node_id" as "from_issue_id", child.id as "issue_id"
        from "expandable_nodes" en
        inner join ${issues} child
          on child.company_id = ${companyId}::uuid
          and child.parent_id = en."node_id"
        where child.hidden_at is null
          and child.status not in ('done', 'cancelled')
      ) as "blocked_work_edges"`,
    );

  if (edgeRows.some((row) => row.edgeKind === 0)) {
    return blockedWorkCountMapMultiRoundFallback(db, companyId, rootIds);
  }

  const seenByRoot = new Map(rootIds.map((rootId) => [rootId, new Set<string>()]));
  const followupByFromId = new Map<string, string[]>();
  let rootsByFrontierId = new Map<string, Set<string>>();

  for (const row of edgeRows) {
    if (!row.fromIssueId || !row.issueId) continue;
    if (row.edgeKind === 1) {
      if (row.issueId === row.fromIssueId) continue;
      const seen = seenByRoot.get(row.fromIssueId);
      if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(row.issueId)) continue;
      seen.add(row.issueId);
      const roots = rootsByFrontierId.get(row.issueId) ?? new Set<string>();
      roots.add(row.fromIssueId);
      rootsByFrontierId.set(row.issueId, roots);
    } else if (row.edgeKind === 2) {
      const list = followupByFromId.get(row.fromIssueId);
      if (list) list.push(row.issueId);
      else followupByFromId.set(row.fromIssueId, [row.issueId]);
    }
  }

  for (let depth = 1; rootsByFrontierId.size > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const nextRootsByFrontierId = new Map<string, Set<string>>();
    for (const [fromIssueId, roots] of rootsByFrontierId) {
      const targets = followupByFromId.get(fromIssueId);
      if (!targets) continue;
      for (const targetIssueId of targets) {
        for (const rootId of roots) {
          if (targetIssueId === rootId) continue;
          const seen = seenByRoot.get(rootId);
          if (!seen || seen.size >= BLOCKER_ATTENTION_MAX_NODES || seen.has(targetIssueId)) continue;
          seen.add(targetIssueId);
          const nextRoots = nextRootsByFrontierId.get(targetIssueId) ?? new Set<string>();
          nextRoots.add(rootId);
          nextRootsByFrontierId.set(targetIssueId, nextRoots);
        }
      }
    }
    rootsByFrontierId = nextRootsByFrontierId;
  }

  return new Map([...seenByRoot].map(([rootId, seen]) => [rootId, seen.size]));
}
