import { heartbeatRunEvents } from "@paperclipai/db";

export function serializeJsonbParam(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  const mapped = heartbeatRunEvents.payload.mapToDriverValue(payload);
  return typeof mapped === "string" ? mapped : JSON.stringify(mapped);
}

const BOUND_RUN_ISSUE_ID_RAW_SQL = `coalesce("native_issue_id"::text, "issue_id"::text,
  case when jsonb_typeof("context_snapshot"->'issueId') = 'string'
    then nullif(btrim("context_snapshot"->>'issueId'), '') end,
  case when jsonb_typeof("context_snapshot"->'taskId') = 'string'
    then nullif(btrim("context_snapshot"->>'taskId'), '') end)`;

const nativeLockProbeSqlCache = new Map<number, string>();

export function getNativeLockProbeSql(
  probes: boolean,
  needRuntimeMode: boolean,
  needIssueId: boolean,
  needXid: boolean,
): string {
  const key =
    (probes ? 1 : 0) |
    (needRuntimeMode ? 2 : 0) |
    (needIssueId ? 4 : 0) |
    (needXid ? 8 : 0);
  let text = nativeLockProbeSqlCache.get(key);
  if (!text) {
    const cols = `"company_id", "agent_id", ("native_source_cursors" ->> $1)::bigint as "source_cursor"${
      needRuntimeMode ? `, "runtime_mode"` : ""
    }${needIssueId ? `, ${BOUND_RUN_ISSUE_ID_RAW_SQL} as "issue_id"` : ""}${
      needXid ? `, pg_current_xact_id()::text as "xid"` : ""
    }`;
    text = probes
      ? `with "snapshot_run" as (select "next_event_seq" from "heartbeat_runs" where "id" = $2),
          "locked_run" as (select ${cols}, "next_event_seq" from "heartbeat_runs" where "id" = $2 for no key update)
        select "locked_run".*, "locked_run"."next_event_seq" = (select "next_event_seq" from "snapshot_run") as "probe_current",
          exists (select 1 from heartbeat_run_events where run_id = $2 and (source_event_id = $3
            or (source_instance_id = $1 and source_seq = $4::bigint))) as "replay_found"
        from "locked_run"`
      : `select ${cols} from "heartbeat_runs" where "id" = $2 for no key update`;
    nativeLockProbeSqlCache.set(key, text);
  }
  return text;
}

export const SELECT_REPLAYED_NATIVE_EVENT_SQL = `select * from heartbeat_run_events
  where run_id = $1::uuid and (source_event_id = $2::text
    or (source_instance_id = $3::text and source_seq = $4::bigint))
  limit 1`;

const APPEND_NATIVE_EVENT_INSERT_CTE = `appended as (
    insert into heartbeat_run_events
      (company_id, run_id, agent_id, seq, event_type, stream, level, color, message, payload,
        source_instance_id, source_event_id, source_seq, source_payload_sha256, protocol_schema_version)
    select $2::uuid, $1::uuid, $3::uuid, seq,
      $8::text, $9::text, $10::text, $11::text, $12::text, $13::jsonb,
      $4::text, $5::text, $6::bigint, $14::text, $15::integer
    from allocated
    returning *
  )`;

export const APPEND_NATIVE_EVENT_IN_ORDER_SAME_CURSOR_SQL = `
  with existing as (
    select * from heartbeat_run_events
    where run_id = $1::uuid and (source_event_id = $5::text
      or (source_instance_id = $4::text and source_seq = $6::bigint))
    limit 1
  ), allocated as (
    update heartbeat_runs
    set next_event_seq = next_event_seq + 1,
        updated_at = $7::timestamptz
    where id = $1::uuid and not exists (select 1 from existing)
    returning next_event_seq - 1 as seq
  ), ${APPEND_NATIVE_EVENT_INSERT_CTE}
  select true as appended, event.* from appended event
  union all
  select false as appended, event.* from existing event`;

export const APPEND_NATIVE_EVENT_IN_ORDER_ADVANCE_CURSOR_SQL = `
  with existing as (
    select * from heartbeat_run_events
    where run_id = $1::uuid and (source_event_id = $5::text
      or (source_instance_id = $4::text and source_seq = $6::bigint))
    limit 1
  ), allocated as (
    update heartbeat_runs
    set next_event_seq = next_event_seq + 1,
        updated_at = $7::timestamptz,
        native_source_cursors = jsonb_set(
          coalesce(native_source_cursors, '{}'::jsonb), array[$4::text], to_jsonb($16::bigint))
    where id = $1::uuid and not exists (select 1 from existing)
    returning next_event_seq - 1 as seq
  ), ${APPEND_NATIVE_EVENT_INSERT_CTE}
  select true as appended, event.* from appended event
  union all
  select false as appended, event.* from existing event`;

export const APPEND_NATIVE_EVENT_RECOUNT_CURSOR_SQL = `
  with existing as (
    select * from heartbeat_run_events
    where run_id = $1::uuid and (source_event_id = $5::text
      or (source_instance_id = $4::text and source_seq = $6::bigint))
    limit 1
  ), retained as (
    select count(*) as retained_count, max(source_seq) as retained_max
    from heartbeat_run_events
    where run_id = $1::uuid and source_instance_id = $4::text and source_seq >= 1
  ), allocated as (
    update heartbeat_runs
    set next_event_seq = next_event_seq + 1,
        updated_at = $7::timestamptz,
        native_source_cursors = case
          when retained.retained_count + $16::integer
            = greatest(coalesce(retained.retained_max, 0), $17::bigint)
          then jsonb_set(coalesce(native_source_cursors, '{}'::jsonb), array[$4::text],
            to_jsonb(retained.retained_count + $16::integer))
          else coalesce(native_source_cursors, '{}'::jsonb) - $4::text end
    from retained
    where id = $1::uuid and not exists (select 1 from existing)
    returning next_event_seq - 1 as seq
  ), ${APPEND_NATIVE_EVENT_INSERT_CTE}
  select true as appended, event.*, retained.* from appended event cross join retained
  union all
  select false as appended, event.*, retained.* from existing event cross join retained`;

export const LOCK_BATCH_RUN_SQL = `select "company_id", "agent_id", ("native_source_cursors" ->> $2::text)::bigint as "source_cursor"
  from "heartbeat_runs" where "id" = $1::uuid for no key update`;

export const CHECK_BATCH_REPLAYED_SQL = `select exists (
  select 1 from heartbeat_run_events where run_id = $1::uuid and (
    source_event_id = any(array(select jsonb_array_elements_text($2::jsonb)))
    or (source_instance_id = $3::text and source_seq > $4::bigint))) as replayed`;

export const INSERT_BATCH_NATIVE_EVENTS_SQL = `
  with allocated as (
    update heartbeat_runs
    set next_event_seq = next_event_seq + $5::integer,
        updated_at = $6::timestamptz,
        native_source_cursors = jsonb_set(coalesce(native_source_cursors, '{}'::jsonb),
          array[$4::text], to_jsonb($7::bigint))
    where id = $1::uuid
    returning next_event_seq - $5::integer as first_seq
  )
  insert into heartbeat_run_events
    (company_id, run_id, agent_id, seq, event_type, stream, level, color, message, payload,
      source_instance_id, source_event_id, source_seq, source_payload_sha256, protocol_schema_version)
  select $2::uuid, $1::uuid, $3::uuid, allocated.first_seq + event.ordinal - 1,
    event.value ->> 'eventType', event.value ->> 'stream', event.value ->> 'level', event.value ->> 'color',
    event.value ->> 'message', (event.value ->> 'payload')::jsonb,
    $4::text, event.value ->> 'sourceEventId', (event.value ->> 'sourceSeq')::bigint,
    event.value ->> 'sourcePayloadSha256', (event.value ->> 'protocolSchemaVersion')::integer
  from allocated cross join jsonb_array_elements($8::jsonb) with ordinality as event(value, ordinal)
  order by event.ordinal
  returning *`;
