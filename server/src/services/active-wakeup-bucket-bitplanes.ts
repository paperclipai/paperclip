import { sql, type SQL } from "drizzle-orm";
import { agentWakeupRequests } from "@paperclipai/db";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";

/**
 * Builds 32-UUID bucket range-pruning + 5-bit (`0..4`) occupied-bucket bit-plane CTEs
 * for `loadBlockedInboxActiveWakes`, assuming `_candidate_arr(ids text[])` is already
 * defined in the enclosing `WITH` clause.
 *
 * Why 32-UUID buckets + 5 global bit-planes:
 * - Full-array bit-planes over `N = 7,200` candidate issue IDs execute `1 + 13` B-tree
 *   `= ANY(...)` passes (`~54,000` index probes) even when only `0..35` active wakes exist.
 * - Partitioning sorted candidate IDs into 32-item buckets (`bucketIdx = idxOffset >> 5`)
 *   and probing `agent_wakeup_requests_company_active_issue_idx` once per bucket with
 *   `>= minId AND <= maxId ORDER BY (payload ->> 'issueId') ASC LIMIT 1` prunes all empty
 *   buckets in `ceil(N / 32)` index descents (`225` probes for `N = 7,200`, or `1` probe
 *   when the company has zero active issue wakes).
 * - Matched wakes already carry their exact `bucketIdx`, so only the 5 lower bits (`0..4`)
 *   across `_matched_wake_buckets` are needed to reconstruct `localOffset` (`0..31`) without
 *   ever projecting or detoasting `agent_wakeup_requests.payload`.
 */
export function buildBlockedInboxActiveWakesBucketBitPlaneCtesSql(companyId: string): SQL {
  return sql`
    _active_null_wake_count as materialized (
      select count(*)::int as "nullCount"
      from (
        select 1
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') is null
        order by ${agentWakeupRequests.companyId}, ${agentWakeupRequests.status}
      ) _active_null_wake_probe
    ),
    _has_active_issue_wakes as materialized (
      select (
        (
          select count(*)::int
          from (
            select 1
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
            limit (1 + (select "nullCount" from _active_null_wake_count))
          ) _active_probe
        ) > (select "nullCount" from _active_null_wake_count)
      ) as "active"
    ),
    _active_recovery_wakes as materialized (
      select
        ${agentWakeupRequests.id} as "id",
        ${agentWakeupRequests.companyId} as "companyId",
        coalesce(
          ${agentWakeupRequests.payload} ->> 'issueId',
          ${agentWakeupRequests.payload} ->> 'taskId',
          ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
          ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
        ) as "issueId",
        ${agentWakeupRequests.payload} ->> 'issueId' as "payloadIssueId",
        ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
        ${agentWakeupRequests.agentId} as "agentId",
        ${agentWakeupRequests.status} as "status",
        ${agentWakeupRequests.runId} as "runId"
      from ${agentWakeupRequests}
      where ${agentWakeupRequests.companyId} = ${companyId}
        and ${activeWakeupRequestStatusCondition()}
        and (${agentWakeupRequests.payload} ->> 'recoveryActionId') is not null
      order by (${agentWakeupRequests.payload} ->> 'recoveryActionId') asc
    ),
    _candidate_ord as materialized (
      select
        (row_number() over (order by d.issue_id asc) - 1)::int as "idxOffset",
        d.issue_id as "issueId"
      from (
        select distinct u.issue_id
        from _candidate_arr a
        cross join lateral unnest(a."ids") as u(issue_id)
        where (select "active" from _has_active_issue_wakes)
          and coalesce(array_length(a."ids", 1), 0) > 0
      ) d
      order by d.issue_id asc
    ),
    _candidate_buckets as materialized (
      select
        (co."idxOffset" >> 5)::int as "bucketIdx",
        min(co."issueId") as "minId",
        max(co."issueId") as "maxId",
        array_agg(co."issueId" order by co."idxOffset" asc) as "textIds"
      from _candidate_ord co
      group by (co."idxOffset" >> 5)
    ),
    _occupied_wake_buckets as materialized (
      select
        b."bucketIdx",
        b."textIds"
      from _candidate_buckets b
      where exists (
        select 1
        from (
          select 1
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') >= b."minId"
            and (${agentWakeupRequests.payload} ->> 'issueId') <= b."maxId"
          limit 1
          offset 0
        ) _bucket_probe
      )
    ),
    _matched_candidate_wakes as materialized (
      select
        ob."bucketIdx",
        matched."id",
        matched."companyId",
        matched."agentId",
        matched."status",
        matched."runId"
      from _occupied_wake_buckets ob
      cross join lateral (
        select
          ${agentWakeupRequests.id} as "id",
          ${agentWakeupRequests.companyId} as "companyId",
          ${agentWakeupRequests.agentId} as "agentId",
          ${agentWakeupRequests.status} as "status",
          ${agentWakeupRequests.runId} as "runId"
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') = any(ob."textIds")
        offset 0
      ) matched
    ),
    _matched_wake_buckets as materialized (
      select
        ob."bucketIdx",
        ob."textIds"
      from _occupied_wake_buckets ob
      where ob."bucketIdx" = any(
        array(select distinct mw."bucketIdx" from _matched_candidate_wakes mw)
      )
    ),
    _wake_bit_planes as materialized (
      select
        (1 << b.bit) as "bitVal",
        array(
          select mb."textIds"[g.slot]
          from _matched_wake_buckets mb
          cross join generate_series(1, 32) as g(slot)
          where g.slot <= coalesce(array_length(mb."textIds", 1), 0)
            and (((g.slot - 1) & (1 << b.bit)) <> 0)
          order by mb."bucketIdx" asc, g.slot asc
        ) as "sliceIds"
      from generate_series(0, 4) as b(bit)
      where exists (select 1 from _matched_wake_buckets)
    ),
    _wake_bit_offsets as materialized (
      select
        u."id",
        sum(u."bitVal")::int as "localOffset"
      from (
        select mw."id", 0::int as "bitVal"
        from _matched_candidate_wakes mw
        union all
        select hit."id", bp."bitVal"
        from _wake_bit_planes bp
        cross join lateral (
          select ${agentWakeupRequests.id} as "id"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') = any(bp."sliceIds")
          offset 0
        ) hit
        where coalesce(array_length(bp."sliceIds", 1), 0) > 0
      ) u
      group by u."id"
    ),
    _matched_wakes_indexed as materialized (
      select
        (max(u."idText"))::uuid as "id",
        (max(u."companyIdText"))::uuid as "companyId",
        (max(u."agentIdText"))::uuid as "agentId",
        max(u."status") as "status",
        (max(u."runIdText"))::uuid as "runId",
        max(u."bucketIdx")::int as "bucketIdx",
        sum(u."localOffset")::int as "localOffset"
      from (
        select
          mw."id" as "groupKey",
          mw."id"::text as "idText",
          mw."companyId"::text as "companyIdText",
          mw."agentId"::text as "agentIdText",
          mw."status",
          mw."runId"::text as "runIdText",
          mw."bucketIdx" as "bucketIdx",
          0::int as "localOffset",
          true as "isMatched"
        from _matched_candidate_wakes mw
        union all
        select
          bo."id" as "groupKey",
          null::text as "idText",
          null::text as "companyIdText",
          null::text as "agentIdText",
          null::text as "status",
          null::text as "runIdText",
          null::int as "bucketIdx",
          bo."localOffset",
          false as "isMatched"
        from _wake_bit_offsets bo
      ) u
      group by u."groupKey"
      having bool_or(u."isMatched")
    ),
    _combined_wakes as (
      select distinct on (w."id")
        w."id",
        w."companyId",
        w."issueId",
        w."payloadIssueId",
        w."recoveryActionId",
        w."agentId",
        w."status",
        w."runId"
      from (
        select
          mwi."id",
          mwi."companyId",
          b."textIds"[1 + mwi."localOffset"] as "issueId",
          b."textIds"[1 + mwi."localOffset"] as "payloadIssueId",
          rec."recoveryActionId" as "recoveryActionId",
          mwi."agentId",
          mwi."status",
          mwi."runId"
        from _matched_wakes_indexed mwi
        inner join _candidate_buckets b
          on b."bucketIdx" = mwi."bucketIdx"
        left join _active_recovery_wakes rec
          on rec."id" = mwi."id"
        union all
        select
          rec."id",
          rec."companyId",
          rec."issueId",
          rec."payloadIssueId",
          rec."recoveryActionId",
          rec."agentId",
          rec."status",
          rec."runId"
        from _active_recovery_wakes rec
        union all
        select
          ${agentWakeupRequests.id} as "id",
          ${agentWakeupRequests.companyId} as "companyId",
          coalesce(
            ${agentWakeupRequests.payload} ->> 'taskId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
          ) as "issueId",
          null::text as "payloadIssueId",
          ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
          ${agentWakeupRequests.agentId} as "agentId",
          ${agentWakeupRequests.status} as "status",
          ${agentWakeupRequests.runId} as "runId"
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') is null
      ) w
      order by w."id"
    )
  `;
}

/**
 * Builds the dense-regime (`sample_count > sparseActiveWakeThreshold` and
 * `candidate_count > candidateProbeLimit`) 32-UUID bucket range-pruning + 5-bit
 * (`0..4`) occupied-bucket bit-plane CTE chain for `loadSharedAttentionLivenessFacts`,
 * assuming `_shared_active_issue_wake_bounds` and `_shared_candidate_wake_issue_ord`
 * are defined earlier in the enclosing `WITH` clause.
 */
export function buildSharedAttentionActiveWakeBucketBitPlaneCtesSql(params: {
  companyId: string;
  sparseActiveWakeThreshold: number;
  candidateProbeLimit: number;
}): SQL {
  const { companyId, sparseActiveWakeThreshold, candidateProbeLimit } = params;
  return sql`
    _shared_candidate_wake_count as materialized (
      select count(*)::int as "len"
      from _shared_candidate_wake_issue_ord
    ),
    _shared_candidate_wake_issue_buckets as materialized (
      select
        (o."idxOffset" >> 5)::int as "bucketIdx",
        min(o."issueId") as "minId",
        max(o."issueId") as "maxId",
        array_agg(o."issueId" order by o."idxOffset" asc) as "textIds",
        array_agg(o."issueUuid" order by o."idxOffset" asc) as "uuidIds",
        array_agg(o."directEligible" order by o."idxOffset" asc) as "directFlags"
      from _shared_candidate_wake_issue_ord o
      where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(sparseActiveWakeThreshold))}
        and (select "len" from _shared_candidate_wake_count) > ${sql.raw(String(candidateProbeLimit))}
      group by (o."idxOffset" >> 5)
    ),
    _shared_occupied_wake_buckets as materialized (
      select
        b."bucketIdx",
        b."textIds"
      from _shared_candidate_wake_issue_buckets b
      where exists (
        select 1
        from (
          select 1
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') >= b."minId"
            and (${agentWakeupRequests.payload} ->> 'issueId') <= b."maxId"
          limit 1
          offset 0
        ) _bucket_probe
      )
    ),
    _shared_matched_candidate_wakes as materialized (
      select
        ob."bucketIdx",
        matched."id",
        matched."companyId",
        matched."agentId",
        matched."status",
        matched."reason",
        matched."idempotencyKey",
        matched."runId",
        matched."createdAt"
      from _shared_occupied_wake_buckets ob
      cross join lateral (
        select
          ${agentWakeupRequests.id} as "id",
          ${agentWakeupRequests.companyId} as "companyId",
          ${agentWakeupRequests.agentId} as "agentId",
          ${agentWakeupRequests.status} as "status",
          ${agentWakeupRequests.reason} as "reason",
          ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
          ${agentWakeupRequests.runId} as "runId",
          ${agentWakeupRequests.requestedAt} as "createdAt"
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') = any(ob."textIds")
        offset 0
      ) matched
    ),
    _shared_matched_wake_buckets as materialized (
      select
        ob."bucketIdx",
        ob."textIds"
      from _shared_occupied_wake_buckets ob
      where ob."bucketIdx" = any(
        array(select distinct mw."bucketIdx" from _shared_matched_candidate_wakes mw)
      )
    ),
    _shared_wake_bit_planes as materialized (
      select
        (1 << b.bit) as "bitVal",
        array(
          select mb."textIds"[g.slot]
          from _shared_matched_wake_buckets mb
          cross join generate_series(1, 32) as g(slot)
          where g.slot <= coalesce(array_length(mb."textIds", 1), 0)
            and (((g.slot - 1) & (1 << b.bit)) <> 0)
          order by mb."bucketIdx" asc, g.slot asc
        ) as "sliceIds"
      from generate_series(0, 4) as b(bit)
      where exists (select 1 from _shared_matched_wake_buckets)
    ),
    _shared_wake_bit_offsets as materialized (
      select
        u."id",
        sum(u."bitVal")::int as "localOffset"
      from (
        select mw."id", 0::int as "bitVal"
        from _shared_matched_candidate_wakes mw
        union all
        select hit."id", bp."bitVal"
        from _shared_wake_bit_planes bp
        cross join lateral (
          select ${agentWakeupRequests.id} as "id"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') = any(bp."sliceIds")
          offset 0
        ) hit
        where coalesce(array_length(bp."sliceIds", 1), 0) > 0
      ) u
      group by u."id"
    ),
    _shared_matched_wakes_indexed as materialized (
      select
        (max(u."idText"))::uuid as "id",
        (max(u."companyIdText"))::uuid as "companyId",
        (max(u."agentIdText"))::uuid as "agentId",
        max(u."status") as "status",
        max(u."reason") as "reason",
        max(u."idempotencyKey") as "idempotencyKey",
        (max(u."runIdText"))::uuid as "runId",
        max(u."createdAt") as "createdAt",
        max(u."bucketIdx")::int as "bucketIdx",
        sum(u."localOffset")::int as "localOffset"
      from (
        select
          mw."id" as "groupKey",
          mw."id"::text as "idText",
          mw."companyId"::text as "companyIdText",
          mw."agentId"::text as "agentIdText",
          mw."status",
          mw."reason",
          mw."idempotencyKey",
          mw."runId"::text as "runIdText",
          mw."createdAt",
          mw."bucketIdx" as "bucketIdx",
          0::int as "localOffset",
          true as "isMatched"
        from _shared_matched_candidate_wakes mw
        union all
        select
          bo."id" as "groupKey",
          null::text as "idText",
          null::text as "companyIdText",
          null::text as "agentIdText",
          null::text as "status",
          null::text as "reason",
          null::text as "idempotencyKey",
          null::text as "runIdText",
          null::timestamptz as "createdAt",
          null::int as "bucketIdx",
          bo."localOffset",
          false as "isMatched"
        from _shared_wake_bit_offsets bo
      ) u
      group by u."groupKey"
      having bool_or(u."isMatched")
    ),
    _shared_matched_wakes_resolved as materialized (
      select
        mwi."id",
        mwi."companyId",
        b."uuidIds"[1 + mwi."localOffset"] as "issueUuid",
        b."directFlags"[1 + mwi."localOffset"] as "directEligible",
        mwi."agentId",
        mwi."status",
        mwi."reason",
        mwi."idempotencyKey",
        mwi."runId",
        mwi."createdAt"
      from _shared_matched_wakes_indexed mwi
      inner join _shared_candidate_wake_issue_buckets b
        on b."bucketIdx" = mwi."bucketIdx"
    )
  `;
}
