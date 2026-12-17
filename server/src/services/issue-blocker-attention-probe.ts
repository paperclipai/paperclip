import { sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";

export type BlockedRootProbeRow = {
  id: string;
  has_blocker_edge: boolean;
  has_active_work: boolean;
};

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
  return new Map(rows.map((row) => [row.id, row]));
}
