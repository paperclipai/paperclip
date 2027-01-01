import { foldableProviderActivities } from "@paperclipai/shared/provider-activity-presentations";
import { createBridgeCallPairing } from "@paperclipai/shared/bridge-call-pairing";
import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, workPreviewEventTypesSql, type Db } from "@paperclipai/db";
import { preparedStatement } from "../prepared-statements.js";

export interface WorkMark {
  at: string;
  name: string | null;
  kind: "tool" | "check" | "progress";
}

interface WorkFact extends WorkMark {
  id: string;
  execution: number | null;
  completed: number | null;
  bridge: number | null;
  namespace: string | null;
}

function compactMarks(facts: WorkFact[]): WorkMark[] {
  const pairing = createBridgeCallPairing();
  const boundaries = facts.flatMap(fact => [
    { seq: fact.execution, type: "tool.execution.started", fact },
    { seq: fact.completed, type: "tool.execution.completed", fact },
    { seq: fact.bridge, type: "bridge", fact },
  ]).filter(boundary => boundary.seq !== null).sort((a, b) => a.seq! - b.seq!);
  for (const { type, fact } of boundaries) {
    if (type === "bridge") pairing.bridgeCall(fact.id, fact.name);
    else pairing.execution(type, { executionId: fact.id, name: fact.name, namespace: fact.namespace });
  }
  return facts.filter(fact => fact.kind !== "tool" || !pairing.pairedExecution(fact.id))
    .map(({ at, kind, name }) => ({ at, kind, name }));
}

const sqlLiteral = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);
const foldableActivityTypesSql = sql.join(
  foldableProviderActivities.map(([type]) => sqlLiteral(type)),
  sql`, `,
);
const foldableActivityKindCasesSql = sql.join(
  foldableProviderActivities.map(([type, { schema, idKey }]) => {
    const kind =
      type === "terminal.input.sent" || type === "memory.citation.referenced" ? "'tool'" : "'progress'";
    return sql`when ev.event_type = ${sqlLiteral(type)} and pr.schema = ${sqlLiteral(schema)} and nullif(er.payload ->> ${sqlLiteral(idKey)}, '') is not null then ${sql.raw(kind)}`;
  }),
  sql` `,
);
const foldableActivityIdentityCasesSql = sql.join(
  foldableProviderActivities.map(
    ([type, { schema, idKey }]) =>
      sql`when ev.event_type = ${sqlLiteral(type)} and pr.schema = ${sqlLiteral(schema)} and nullif(er.payload ->> ${sqlLiteral(idKey)}, '') is not null then (${sqlLiteral(`${schema}:`)} || (er.payload ->> ${sqlLiteral(idKey)}))`,
  ),
  sql` `,
);
const foldableActivityNameCasesSql = sql.join(
  foldableProviderActivities.map(
    ([type, { schema, idKey, name }]) =>
      sql`when ev.event_type = ${sqlLiteral(type)} and pr.schema = ${sqlLiteral(schema)} and nullif(er.payload ->> ${sqlLiteral(idKey)}, '') is not null then ${sqlLiteral(name)}`,
  ),
  sql` `,
);

const workPreviewAggSql = sql<WorkFact[]>`coalesce(jsonb_agg(jsonb_build_object('at', first_at, 'kind', kind, 'name', name, 'id', identity,
  'execution', execution, 'completed', completed, 'bridge', bridge, 'namespace', namespace) order by first_at), '[]'::jsonb)`;

function buildWorkPreviewCallsFromSql(scopeWhere: SQL, includeRunId: boolean): SQL {
  const runIdSelect = includeRunId ? sql`run_id, ` : sql``;
  const eventRunIdSelect = includeRunId ? sql`e.run_id, ` : sql``;
  const runIdGroupBy = includeRunId ? sql`run_id, ` : sql``;
  // Parse `ev.payload->'prpEvent'` once per matching event via `jsonb_to_record`,
  // gate `ir` strictly on `jsonb_typeof(er.payload -> 'item') = 'object'`, omit
  // large `text`/`item` columns from `jsonb_to_record`, and compile foldable
  // provider activities into short-circuiting CASE expressions so PostgreSQL
  // neither materializes multi-KB tool outputs nor loops a 20-row VALUES join.
  return sql`(
    select ${runIdSelect}kind, identity, min(observed_at) first_at,
      min(seq) filter (where event_type in ('tool.execution.started','tool.execution.progressed')) execution,
      min(seq) filter (where event_type = 'tool.execution.completed') completed,
      min(seq) filter (where event_type = 'item.started' and item_type = 'tooluse') bridge,
      max(namespace) namespace,
      (array_agg(name order by priority, seq desc) filter (where name is not null))[1] name
    from (
      select ${eventRunIdSelect}coalesce(e.emitted_at, to_jsonb(e.created_at)#>>'{}') observed_at, e.seq, e.event_type,
        e.item_type, e.namespace,
        case when e.event_type = 'verification.recorded' or e.p_kind = 'verification' then 'check'
             when e.activity_kind is not null then e.activity_kind
             when e.p_channel in ('progress','commentary') or e.p_kind = 'reasoning' then 'progress'
             else 'tool' end kind,
        coalesce(e.activity_identity, e.execution_id, e.tool_use_id, e.item_id, e.env_item_id, e.seq::text) identity,
        case when e.transport = 'process' then case
          when e.operation = 'search' then 'Grep'
          when e.operation = 'read' and e.target <> '' then 'Read'
          when e.operation = 'list' and e.target <> '' then 'Glob'
          else 'Bash' end
          else left(coalesce(e.activity_name, e.item_name, e.p_name, e.operation), 160) end name,
        case when e.has_execution_id then 0 else 1 end priority
      from (
        select
          ${includeRunId ? sql`ev.run_id, ` : sql``}
          ev.seq,
          ev.event_type,
          ev.created_at,
          er."emittedAt" as emitted_at,
          er."itemId" as env_item_id,
          pr.schema as p_schema,
          pr.kind as p_kind,
          pr.channel as p_channel,
          pr."executionId" as execution_id,
          (er.payload ? 'executionId') as has_execution_id,
          pr.namespace,
          pr.transport,
          pr.operation,
          pr.target,
          pr.name as p_name,
          lower(replace(coalesce(ir.type, pr.type), '_', '')) as item_type,
          coalesce(ir.tool_use_id, pr.tool_use_id) as tool_use_id,
          coalesce(ir.id, pr.id) as item_id,
          coalesce(ir.name, pr.name) as item_name,
          case
            when ev.event_type = 'item.completed'
              and (pr.kind = 'reasoning' or pr.channel in ('progress', 'commentary'))
            then (nullif(trim(coalesce(er.payload ->> 'text', er.payload -> 'item' ->> 'text')), '') is not null)
            else false
          end as has_nonempty_text,
          case when ev.event_type in (${foldableActivityTypesSql})
            then case ${foldableActivityKindCasesSql} else null end
            else null end as activity_kind,
          case when ev.event_type in (${foldableActivityTypesSql})
            then case ${foldableActivityIdentityCasesSql} else null end
            else null end as activity_identity,
          case when ev.event_type in (${foldableActivityTypesSql})
            then case ${foldableActivityNameCasesSql} else null end
            else null end as activity_name
        from heartbeat_run_events ev
        cross join lateral (select ev.payload -> 'prpEvent' as raw_env offset 0) _env_raw
        cross join lateral jsonb_to_record(
          case when jsonb_typeof(_env_raw.raw_env) = 'object'
            then _env_raw.raw_env else '{}'::jsonb end
        ) as er(
          schema text,
          "schemaVersion" jsonb,
          "runId" text,
          "eventType" text,
          "emittedAt" text,
          "itemId" text,
          payload jsonb
        )
        cross join lateral jsonb_to_record(
          case when jsonb_typeof(er.payload) = 'object'
            then er.payload else '{}'::jsonb end
        ) as pr(
          schema text,
          kind text,
          channel text,
          "executionId" text,
          namespace text,
          transport text,
          operation text,
          target text,
          name text,
          type text,
          tool_use_id text,
          id text
        )
        left join lateral (
          select _ir.type, _ir.tool_use_id, _ir.id, _ir.name
          from jsonb_to_record(er.payload -> 'item') as _ir(
            type text,
            tool_use_id text,
            id text,
            name text
          )
          where ev.event_type in ('item.started', 'item.completed')
            and jsonb_typeof(er.payload -> 'item') = 'object'
          offset 0
        ) as ir on true
        where ${scopeWhere}
          and ev.event_type in (${workPreviewEventTypesSql})
          and er.schema = 'paperclip.prp.event.v1'
          and er."schemaVersion" = '1'::jsonb
          and er."runId" = ev.run_id::text
          and er."eventType" = ev.event_type
        offset 0
      ) e
      where (
          (e.event_type in ('tool.execution.started','tool.execution.progressed','tool.execution.completed') and e.p_schema = 'paperclip.tool.execution.v1')
          or (e.event_type in ('item.started','item.completed') and e.item_type in ('tooluse','toolresult'))
          or e.activity_kind is not null
          or e.event_type = 'verification.recorded'
          or (e.event_type = 'item.completed' and (e.p_kind = 'verification' or ((e.p_kind = 'reasoning' or e.p_channel in ('progress','commentary')) and e.has_nonempty_text)))
        )
    ) facts group by ${runIdGroupBy}kind, identity
  ) calls`;
}

// Compact opens need call identities, never their arguments, output or log text.
// Project each call once across start, progress and completion receipts.
export const runWorkPreview = sql<WorkMark[]>`
  case when ${heartbeatRuns.runtimeMode} = 'native' then (
    select ${workPreviewAggSql}
    from ${buildWorkPreviewCallsFromSql(
      sql`ev.company_id = ${heartbeatRuns.companyId} and ev.run_id = ${heartbeatRuns.id}`,
      false,
    )}
    where name is distinct from 'paperclip_finish'
  ) else '[]'::jsonb end
`.mapWith(compactMarks);

function supportsPreparedStatements(db: Db): boolean {
  return typeof db === "object" && db !== null && typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

function buildWorkPreviewsForRunsQuery(db: Db, scopeWhere: SQL) {
  return db
    .select({
      runId: sql<string>`run_id`,
      facts: sql<WorkFact[]>`facts`,
    })
    .from(
      sql`(
        select run_id, ${workPreviewAggSql} as facts
        from ${buildWorkPreviewCallsFromSql(scopeWhere, true)}
        where name is distinct from 'paperclip_finish'
        group by run_id
      ) previews`,
    )
    .where(sql`true`);
}

// Fence `ev.company_id` so multi-tenant `force_generic_plan` always probes the
// partial `heartbeat_run_events_work_preview_run_idx` `(run_id, event_type)`
// instead of choosing or BitmapAnd-ing `heartbeat_run_events_company_run_idx`
// across tens of thousands of `item.delta` rows.
const workPreviewsForRunsStatement = preparedStatement((db: Db) =>
  buildWorkPreviewsForRunsQuery(
    db,
    sql`coalesce(ev.company_id, ev.company_id) = ${sql.placeholder("companyId")}::uuid and ev.run_id = any(${sql.placeholder("runIds")}::uuid[])`,
  ).prepare("activity_run_work_previews_for_runs"),
);

export async function queryWorkPreviewsForRuns(
  db: Db,
  companyId: string,
  runIds: readonly string[],
): Promise<Map<string, WorkMark[]>> {
  const result = new Map<string, WorkMark[]>();
  if (runIds.length === 0) return result;
  const rows = supportsPreparedStatements(db)
    ? await workPreviewsForRunsStatement(db).execute({ companyId, runIds: [...runIds] })
    : await buildWorkPreviewsForRunsQuery(
        db,
        sql`coalesce(ev.company_id, ev.company_id) = ${companyId}::uuid and ev.run_id = any(${[...runIds]}::uuid[])`,
      );
  for (const row of rows) {
    result.set(row.runId, compactMarks(Array.isArray(row.facts) ? row.facts : []));
  }
  return result;
}
