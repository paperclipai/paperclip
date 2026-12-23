import type { Db } from "@paperclipai/db";

const SESSION_RETENTION_BLOCKERS_SQL = `
with input as materialized (
  select * from jsonb_to_recordset($1::jsonb) as i(key text, run_id uuid, session_id uuid, scope_digest text, lease_id uuid)
), owner as (
  select i.*, r.company_id, r.agent_id, coalesce(r.native_issue_id, r.issue_id) as owner_issue_id
  from input i join heartbeat_runs r on r.id = i.run_id
), sessions as materialized (
  select o.key, o.run_id, o.session_id, o.scope_digest, o.lease_id, o.company_id, o.agent_id, o.owner_issue_id,
    coalesce(array_agg(r.id order by r.id) filter (where r.id is not null), '{}') as run_ids,
    coalesce(array_agg(distinct coalesce(r.native_issue_id, r.issue_id)) filter (where coalesce(r.native_issue_id, r.issue_id) is not null), '{}') as issue_ids,
    coalesce(bool_or(r.status in ('queued', 'scheduled_retry', 'running') or r.finished_at is null), false) as live,
    coalesce(bool_or((r.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
      and r.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb) is true), false) as incomplete,
    coalesce(bool_or(r.finished_at >= $2::timestamptz), false) as recent
  from owner o
  left join heartbeat_runs r on r.company_id = o.company_id and r.agent_id = o.agent_id and r.native_session_id = o.session_id
  group by o.key, o.run_id, o.session_id, o.scope_digest, o.lease_id, o.company_id, o.agent_id, o.owner_issue_id
), matched_task_sessions as materialized (
  select t.company_id, t.agent_id, t.last_run_id, (t.session_params_json->>'sessionId') as session_id_text
  from (select distinct company_id, agent_id from sessions) scope
  join agent_task_sessions t on t.company_id = scope.company_id and t.agent_id = scope.agent_id
  where t.last_run_id in (select r_id from sessions s, unnest(s.run_ids) as r_id)
     or (t.session_params_json->>'sessionId') in (select s.session_id::text from sessions s where s.session_id is not null)
), pre_lease as materialized (
  select s.*,
    iss.closed_at,
    case
      when s.live then 'live_run'
      when s.incomplete then 'native_recovery_incomplete'
      when $3::boolean and s.recent then 'recent_run'
      when cardinality(s.issue_ids) = 0 or iss.issues_found <> cardinality(s.issue_ids) then 'issue_unknown'
      when iss.issue_open then 'issue_open'
      when $3::boolean and iss.issue_executing then 'live_run'
      when iss.issue_recent then 'recently_closed'
      when ($3::boolean and fin.finalizations <> cardinality(s.run_ids)) or fin.finalization_pending then 'pending_finalization'
    end as pre_reason,
    coalesce((select array_agg(distinct referenced.id order by referenced.id) from (
      select l.id from environment_leases l where l.company_id = s.company_id and l.heartbeat_run_id = any(s.run_ids || s.run_id)
      union all select l.id from environment_leases l where l.company_id = s.company_id
        and l.metadata->'nativeHarnessBackup'->>'sessionScopeSha256' = s.scope_digest
      union all select l.id from environment_leases l where l.company_id = s.company_id and l.id = s.lease_id
    ) referenced), '{}') as lease_ids,
    exists (select 1 from matched_task_sessions m where m.company_id = s.company_id and m.agent_id = s.agent_id
      and (m.last_run_id = any(s.run_ids) or m.session_id_text = s.session_id::text)) as resumable
  from sessions s
  left join lateral (
    select
      count(*) as issues_found,
      coalesce(bool_or(x.status not in ('done', 'cancelled')), false) as issue_open,
      coalesce(bool_or(x.execution_run_id is not null), false) as issue_executing,
      coalesce(bool_or(coalesce(x.completed_at, x.cancelled_at) is null or coalesce(x.completed_at, x.cancelled_at) >= $2::timestamptz), false) as issue_recent,
      (extract(epoch from max(coalesce(x.completed_at, x.cancelled_at))) * 1000)::float8 as closed_at
    from issues x
    where x.company_id = s.company_id and x.id = any(s.issue_ids)
  ) iss on true
  left join lateral (
    select
      count(*) as finalizations,
      coalesce(bool_or(f.phase not in ('committed', 'terminal_failure') or f.lease_owner is not null), false) as finalization_pending
    from native_run_finalizations f
    where f.run_id = any(s.run_ids)
  ) fin on true
), pre_lease_indexed as materialized (
  select p.*,
    case when p.pre_reason is null then
      exists (select 1 from (
        select l.status from environment_leases l where l.company_id = p.company_id and l.heartbeat_run_id = any(p.run_ids)
        union all select l.status from environment_leases l
          where l.metadata->'nativeHarnessBackup'->>'sessionScopeSha256' = p.scope_digest
        union all select l.status from environment_leases l where $3::boolean and l.company_id = p.company_id and l.issue_id = any(p.issue_ids)
        union all select l.status from environment_leases l where l.id = p.lease_id
      ) referenced where referenced.status in ('active', 'released', 'retained', 'pending_cleanup'))
    else false end as indexed_lease_live
  from pre_lease p
), unindexed_lease_companies as materialized (
  select p.company_id,
    jsonb_object_agg(p.session_id::text, true) as session_id_set
  from (
    select distinct company_id, session_id
    from pre_lease_indexed
    where $3::boolean and pre_reason is null and not indexed_lease_live and session_id is not null
  ) p
  group by p.company_id
), unindexed_live_lease_sessions as materialized (
  select distinct l.company_id, (l.metadata->'nativeHarnessBackup'->>'normalizedSessionId') as session_id_text
  from unindexed_lease_companies c
  join environment_leases l on l.company_id = c.company_id
  where l.status in ('active', 'retained', 'pending_cleanup')
    and l.status not in ('released', 'expired', 'failed')
    and l.metadata ? 'nativeHarnessBackup'
    and c.session_id_set ? (l.metadata->'nativeHarnessBackup'->>'normalizedSessionId')
  union
  select distinct l.company_id, (l.metadata->'nativeHarnessBackup'->>'normalizedSessionId') as session_id_text
  from unindexed_lease_companies c
  join environment_leases l on l.company_id = c.company_id
  where l.status = 'released'
    and (l.metadata->'nativeHarnessBackup'->>'sessionScopeSha256') is not null
    and (l.metadata->'nativeHarnessBackup'->>'sessionScopeSha256') > ''
    and c.session_id_set ? (l.metadata->'nativeHarnessBackup'->>'normalizedSessionId')
)
select i.key, p.company_id, p.agent_id, p.run_ids, p.issue_ids, p.owner_issue_id, p.lease_ids, p.closed_at,
  coalesce(p.resumable, false) as resumable,
  case
    when p.key is null then 'run_missing'
    when p.pre_reason is not null then p.pre_reason
    when p.indexed_lease_live or ($3::boolean and exists (
      select 1 from unindexed_live_lease_sessions u
      where u.company_id = p.company_id and u.session_id_text = p.session_id::text
    )) then 'live_lease'
  end as reason
from input i left join pre_lease_indexed p on p.key = i.key`;

export type SessionRetentionAssessment = {
  reason: string | null; companyId: string | null; agentId: string | null; runIds: string[]; issueIds: string[];
  ownerIssueId: string | null; leaseIds: string[]; closedAt: number | null; resumable: boolean;
};

export async function assessSessionRetention(db: Db, sessions: Array<{ key: string; identity: { runId: string; normalizedSessionId: string; environmentLeaseId: string | null }; scopeDigest: string | null }>,
  options: { closedBefore: Date | "infinity"; checkpoint: boolean }): Promise<Map<string, SessionRetentionAssessment>> {
  if (sessions.length === 0) return new Map();
  const rows = await db.$client.unsafe<Array<{ key: string; company_id: string | null; agent_id: string | null; run_ids: string[] | null;
    issue_ids: string[] | null; owner_issue_id: string | null; lease_ids: string[] | null; closed_at: number | null; resumable: boolean; reason: string | null }>>(
    SESSION_RETENTION_BLOCKERS_SQL, [JSON.stringify(sessions.map(session => ({ key: session.key, run_id: session.identity.runId,
      session_id: session.identity.normalizedSessionId, scope_digest: session.scopeDigest, lease_id: session.identity.environmentLeaseId }))),
    options.closedBefore === "infinity" ? "infinity" : options.closedBefore.toISOString(), options.checkpoint]);
  return new Map(rows.map(row => [row.key, { reason: row.reason, companyId: row.company_id, agentId: row.agent_id,
    runIds: row.run_ids ?? [], issueIds: row.issue_ids ?? [], ownerIssueId: row.owner_issue_id, leaseIds: row.lease_ids ?? [],
    closedAt: row.closed_at === null ? null : Number(row.closed_at), resumable: row.resumable }]));
}
