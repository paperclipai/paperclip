import { and, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueRelations, issues, type Db } from "@paperclipai/db";
import type { IssueBlockerAttention } from "@paperclipai/shared";
import { issueService } from "./issues.js";

/**
 * Blocker state for task status glyphs on bounded summary surfaces (recent
 * tasks, search results, case work). Every view resolves the same glyph from
 * it (covered → "in queue"), so a blocked task never looks different in a
 * sidebar than in its detail pane.
 *
 * The blocker walk is company-scoped, so the result carries only what the
 * glyph needs: state, reason and counts. Blocker titles and IDs never leave
 * this helper. A sampled blocker identifier is kept only when the caller
 * confirms that the actor can read that blocker.
 */
type StatusBlockerNodeRow = {
  id: string;
  status: string;
  companyId?: string;
  parentId?: string | null;
  identifier?: string | null;
  title?: string;
  executionRunId?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

function hasFullBlockerNodeFields(row: StatusBlockerNodeRow, companyId: string): row is {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
} {
  return (
    row.companyId === companyId &&
    row.parentId !== undefined &&
    row.identifier !== undefined &&
    row.title !== undefined &&
    row.executionRunId !== undefined &&
    row.assigneeAgentId !== undefined &&
    row.assigneeUserId !== undefined
  );
}

export async function listIssueStatusBlockerAttention(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<StatusBlockerNodeRow>,
  readableIssueIds?: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<Map<string, IssueBlockerAttention>> {
  const blockedById = new Map<string, StatusBlockerNodeRow>();
  for (const row of rows) {
    if (row.status === "blocked" && !blockedById.has(row.id)) {
      blockedById.set(row.id, row);
    }
  }
  const blockedIds = [...blockedById.keys()];
  if (blockedIds.length === 0) return new Map();
  const providedNodes = [...blockedById.values()];
  const nodes = providedNodes.every((row) => hasFullBlockerNodeFields(row, companyId))
    ? providedNodes
    : await db.select({
        id: issues.id,
        companyId: issues.companyId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        executionRunId: issues.executionRunId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, blockedIds)));
  if (nodes.length === 0) return new Map();

  // Pre-probe which blocked roots actually have an unresolved explicit blocker
  // relation (or done blocker with an execution workspace that may still be
  // pending finalize) or an open child task. Roots with no edges only depend
  // on whether the root itself has a live run or active wake, so they can be
  // resolved in this single query without invoking full graph traversal.
  const nodeIds = nodes.map((node) => node.id);
  const executionRunIds = nodes.map((node) => node.executionRunId ?? "");
  const probeRows = await db.execute<{
    id: string;
    has_blocker_edge: boolean;
    has_active_work: boolean;
  }>(sql`
    with blocked_roots as (
      select
        root.id,
        nullif(root.execution_run_id, '')::uuid as execution_run_id
      from unnest(
        ${sql.param(nodeIds)}::uuid[],
        ${sql.param(executionRunIds)}::text[]
      ) as root(id, execution_run_id)
    ), probed as (
      select
        b.id,
        b.execution_run_id,
        (
          exists (
            select 1
            from ${issueRelations} ir
            inner join ${issues} bi on bi.id = ir.issue_id
            where ir.company_id = ${companyId}
              and ir.type = 'blocks'
              and ir.related_issue_id = b.id
              and bi.company_id = ${companyId}
              and (bi.status <> 'done' or bi.execution_workspace_id is not null)
          )
          or exists (
            select 1
            from ${issues} child
            where child.company_id = ${companyId}
              and child.parent_id = b.id
              and child.hidden_at is null
              and child.status not in ('done', 'cancelled')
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
              from ${heartbeatRuns} hr
              where hr.company_id = ${companyId}
                and hr.id = p.execution_run_id
                and hr.status in ('queued', 'running')
            )
          )
          or exists (
            select 1
            from ${agentWakeupRequests} awr
            left join ${heartbeatRuns} hr
              on hr.id = awr.run_id
              and hr.company_id = ${companyId}
            where awr.company_id = ${companyId}
              and awr.status in ('queued', 'deferred_issue_execution')
              and (awr.run_id is null or hr.status in ('queued', 'running'))
              and (awr.payload ->> 'issueId') = p.id::text
          )
        )
      end as has_active_work
    from probed p
  `);

  const probeById = new Map(probeRows.map((row) => [row.id, row]));
  const result = new Map<string, IssueBlockerAttention>();
  const nodesWithEdges: typeof nodes = [];
  for (const node of nodes) {
    const probe = probeById.get(node.id);
    if (probe && !probe.has_blocker_edge) {
      result.set(node.id, probe.has_active_work
        ? {
            state: "covered",
            reason: null,
            unresolvedBlockerCount: 0,
            coveredBlockerCount: 0,
            stalledBlockerCount: 0,
            attentionBlockerCount: 0,
            sampleBlockerIdentifier: null,
            sampleStalledBlockerIdentifier: null,
          }
        : {
            state: "needs_attention",
            reason: "attention_required",
            unresolvedBlockerCount: 0,
            coveredBlockerCount: 0,
            stalledBlockerCount: 0,
            attentionBlockerCount: 0,
            sampleBlockerIdentifier: null,
            sampleStalledBlockerIdentifier: null,
          });
      continue;
    }
    nodesWithEdges.push(node);
  }

  if (nodesWithEdges.length === 0) return result;

  const attention = await issueService(db).listBlockerAttention(companyId, nodesWithEdges);
  const sampledIds = [
    ...new Set(
      [...attention.values()].flatMap((item) =>
        item.terminalBlocker &&
        (item.sampleBlockerIdentifier !== null || item.sampleStalledBlockerIdentifier !== null)
          ? [item.terminalBlocker.id]
          : [],
      ),
    ),
  ];
  const readable = readableIssueIds && sampledIds.length > 0 ? await readableIssueIds(sampledIds) : new Set<string>();

  for (const [issueId, item] of attention) {
    const sample = item.terminalBlocker;
    const readableSample = sample && readable.has(sample.id) ? (sample.identifier ?? sample.id) : null;
    result.set(issueId, {
      state: item.state,
      reason: item.reason,
      unresolvedBlockerCount: item.unresolvedBlockerCount,
      coveredBlockerCount: item.coveredBlockerCount,
      stalledBlockerCount: item.stalledBlockerCount,
      attentionBlockerCount: item.attentionBlockerCount,
      sampleBlockerIdentifier: readableSample && item.sampleBlockerIdentifier === readableSample ? readableSample : null,
      sampleStalledBlockerIdentifier: readableSample && item.sampleStalledBlockerIdentifier === readableSample ? readableSample : null,
    });
  }
  return result;
}
