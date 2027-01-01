import { sql, type SQL } from "drizzle-orm";
import { agentWakeupRequests } from "@paperclipai/db";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";

function buildCommonBucketBitPlaneCtesSql(params: {
  companyId: string;
  bucketsCteName: string;
  prefix: string;
  extraLateralSelect: SQL;
  extraMatchedSelect: SQL;
  extraIndexedSelect: SQL;
}): SQL {
  const {
    companyId,
    bucketsCteName,
    prefix,
    extraLateralSelect,
    extraMatchedSelect,
    extraIndexedSelect,
  } = params;
  const bucketsIdent = sql.raw(bucketsCteName);
  const occupiedIdent = sql.raw(`_${prefix}occupied_wake_buckets`);
  const matchedWakesIdent = sql.raw(`_${prefix}matched_candidate_wakes`);
  const matchedBucketsIdent = sql.raw(`_${prefix}matched_wake_buckets`);
  const bitPlanesIdent = sql.raw(`_${prefix}wake_bit_planes`);
  const bitOffsetsIdent = sql.raw(`_${prefix}wake_bit_offsets`);
  const indexedIdent = sql.raw(`_${prefix}matched_wakes_indexed`);

  return sql`
    ${occupiedIdent} as materialized (
      select
        b."bucketIdx",
        b."textIds"
      from ${bucketsIdent} b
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
    ${matchedWakesIdent} as materialized (
      select
        ob."bucketIdx",
        matched."id",
        matched."companyId",
        matched."agentId",
        matched."status",
        matched."runId"${extraMatchedSelect}
      from ${occupiedIdent} ob
      cross join lateral (
        select
          ${agentWakeupRequests.id} as "id",
          ${agentWakeupRequests.companyId} as "companyId",
          ${agentWakeupRequests.agentId} as "agentId",
          ${agentWakeupRequests.status} as "status",
          ${agentWakeupRequests.runId} as "runId"${extraLateralSelect}
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') = any(ob."textIds")
        offset 0
      ) matched
    ),
    ${matchedBucketsIdent} as materialized (
      select
        ob."bucketIdx",
        ob."textIds"
      from ${occupiedIdent} ob
      where ob."bucketIdx" = any(
        array(select distinct mw."bucketIdx" from ${matchedWakesIdent} mw)
      )
    ),
    ${bitPlanesIdent} as materialized (
      select
        (1 << b.bit) as "bitVal",
        array(
          select mb."textIds"[g.slot]
          from ${matchedBucketsIdent} mb
          cross join generate_series(1, 64) as g(slot)
          where g.slot <= coalesce(array_length(mb."textIds", 1), 0)
            and (((g.slot - 1) & (1 << b.bit)) <> 0)
          order by mb."bucketIdx" asc, g.slot asc
        ) as "sliceIds"
      from generate_series(0, 5) as b(bit)
      where exists (select 1 from ${matchedBucketsIdent})
    ),
    ${bitOffsetsIdent} as materialized (
      select
        hit."id",
        sum(bp."bitVal")::int as "localOffset"
      from ${bitPlanesIdent} bp
      cross join lateral (
        select ${agentWakeupRequests.id} as "id"
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'issueId') = any(bp."sliceIds")
        offset 0
      ) hit
      where coalesce(array_length(bp."sliceIds", 1), 0) > 0
      group by hit."id"
    ),
    ${indexedIdent} as materialized (
      select
        mw."id",
        mw."companyId",
        mw."agentId",
        mw."status",
        mw."runId"${extraIndexedSelect},
        mw."bucketIdx",
        coalesce(bo."localOffset", 0)::int as "localOffset"
      from ${matchedWakesIdent} mw
      left join ${bitOffsetsIdent} bo
        on bo."id" = mw."id"
    )
  `;
}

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
        (co."idxOffset" >> 6)::int as "bucketIdx",
        min(co."issueId") as "minId",
        max(co."issueId") as "maxId",
        array_agg(co."issueId" order by co."idxOffset" asc) as "textIds"
      from _candidate_ord co
      group by (co."idxOffset" >> 6)
    ),
    ${buildCommonBucketBitPlaneCtesSql({
      companyId,
      bucketsCteName: "_candidate_buckets",
      prefix: "",
      extraLateralSelect: sql``,
      extraMatchedSelect: sql``,
      extraIndexedSelect: sql``,
    })},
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
        (o."idxOffset" >> 6)::int as "bucketIdx",
        min(o."issueId") as "minId",
        max(o."issueId") as "maxId",
        array_agg(o."issueId" order by o."idxOffset" asc) as "textIds",
        array_agg(o."issueUuid" order by o."idxOffset" asc) as "uuidIds",
        array_agg(o."directEligible" order by o."idxOffset" asc) as "directFlags"
      from _shared_candidate_wake_issue_ord o
      where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(sparseActiveWakeThreshold))}
        and (select "len" from _shared_candidate_wake_count) > ${sql.raw(String(candidateProbeLimit))}
      group by (o."idxOffset" >> 6)
    ),
    ${buildCommonBucketBitPlaneCtesSql({
      companyId,
      bucketsCteName: "_shared_candidate_wake_issue_buckets",
      prefix: "shared_",
      extraLateralSelect: sql`,
          ${agentWakeupRequests.reason} as "reason",
          ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
          ${agentWakeupRequests.requestedAt} as "createdAt"`,
      extraMatchedSelect: sql`,
        matched."reason",
        matched."idempotencyKey",
        matched."createdAt"`,
      extraIndexedSelect: sql`,
        mw."reason",
        mw."idempotencyKey",
        mw."createdAt"`,
    })},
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
