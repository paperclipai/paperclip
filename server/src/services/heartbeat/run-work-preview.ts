import { foldableProviderActivities } from "@paperclipai/shared/provider-activity-presentations";
import { createBridgeCallPairing } from "@paperclipai/shared/bridge-call-pairing";
import { sql } from "drizzle-orm";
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

const activityRows = sql.join(foldableProviderActivities.map(([type, { schema, idKey, name }]) =>
  sql`(${type}::text, ${schema}::text, ${idKey}::text, ${name}::text)`), sql`, `);

// Compact opens need call identities, never their arguments, output or log text.
// Project each call once across start, progress and completion receipts.
export const runWorkPreview = sql<WorkMark[]>`
  case when ${heartbeatRuns.runtimeMode} = 'native' then (
    select coalesce(jsonb_agg(jsonb_build_object('at', first_at, 'kind', kind, 'name', name, 'id', identity,
      'execution', execution, 'completed', completed, 'bridge', bridge, 'namespace', namespace) order by first_at), '[]'::jsonb)
    from (
      select kind, identity, min(observed_at) first_at,
        min(seq) filter (where event_type in ('tool.execution.started','tool.execution.progressed')) execution,
        min(seq) filter (where event_type = 'tool.execution.completed') completed,
        min(seq) filter (where event_type = 'item.started' and item_type = 'tooluse') bridge,
        max(namespace) namespace,
        (array_agg(name order by priority, seq desc) filter (where name is not null))[1] name
      from (
        select coalesce(envelope->>'emittedAt', to_jsonb(e.created_at)#>>'{}') observed_at, e.seq, e.event_type,
          lower(replace(i->>'type', '_', '')) item_type, p->>'namespace' namespace,
          case when e.event_type = 'verification.recorded' or p->>'kind' = 'verification' then 'check'
               when activity.type is not null and activity.type in ('terminal.input.sent', 'memory.citation.referenced') then 'tool'
               when activity.type is not null or p->>'channel' in ('progress','commentary') or p->>'kind' = 'reasoning' then 'progress'
               else 'tool' end kind,
          coalesce(activity.schema || ':' || (p ->> activity.id_key), p->>'executionId', i->>'tool_use_id', i->>'id', envelope->>'itemId', e.seq::text) identity,
          case when p->>'transport' = 'process' then case
            when p->>'operation' = 'search' then 'Grep'
            when p->>'operation' = 'read' and p->>'target' <> '' then 'Read'
            when p->>'operation' = 'list' and p->>'target' <> '' then 'Glob'
            else 'Bash' end
            else left(coalesce(activity.name, i->>'name', p->>'name', p->>'operation'), 160) end name,
          case when p ? 'executionId' then 0 else 1 end priority
        from heartbeat_run_events e
        cross join lateral (select e.payload->'prpEvent' as envelope) env
        cross join lateral (select envelope->'payload' as p) payload
        cross join lateral (select coalesce(p->'item', p) as i) item
        left join (values ${activityRows}) activity(type, schema, id_key, name)
          on activity.type = e.event_type and p->>'schema' = activity.schema and nullif(p ->> activity.id_key, '') is not null
        where e.company_id = ${heartbeatRuns.companyId} and e.run_id = ${heartbeatRuns.id}
          and e.event_type in (${workPreviewEventTypesSql})
          and envelope->>'schema' = 'paperclip.prp.event.v1' and envelope->'schemaVersion' = '1'::jsonb
          and envelope->>'runId' = e.run_id::text and envelope->>'eventType' = e.event_type
          and (
            (e.event_type in ('tool.execution.started','tool.execution.progressed','tool.execution.completed') and p->>'schema' = 'paperclip.tool.execution.v1')
            or (e.event_type in ('item.started','item.completed') and lower(replace(i->>'type', '_', '')) in ('tooluse','toolresult'))
            or activity.type is not null
            or e.event_type = 'verification.recorded'
            or (e.event_type = 'item.completed' and (p->>'kind' = 'verification' or ((p->>'kind' = 'reasoning' or p->>'channel' in ('progress','commentary')) and nullif(trim(coalesce(p->>'text', i->>'text')), '') is not null)))
          )
      ) facts group by kind, identity
    ) calls where name is distinct from 'paperclip_finish'
  ) else '[]'::jsonb end
`.mapWith(compactMarks);

function supportsPreparedStatements(db: Db): boolean {
  return typeof db === "object" && db !== null && typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const workPreviewsForRunsStatement = preparedStatement((db: Db) =>
  db
    .select({
      runId: sql<string>`run_id`,
      facts: sql<WorkFact[]>`coalesce(jsonb_agg(jsonb_build_object('at', first_at, 'kind', kind, 'name', name, 'id', identity,
        'execution', execution, 'completed', completed, 'bridge', bridge, 'namespace', namespace) order by first_at), '[]'::jsonb)`,
    })
    .from(
      sql`(
        select run_id, kind, identity, min(observed_at) first_at,
          min(seq) filter (where event_type in ('tool.execution.started','tool.execution.progressed')) execution,
          min(seq) filter (where event_type = 'tool.execution.completed') completed,
          min(seq) filter (where event_type = 'item.started' and item_type = 'tooluse') bridge,
          max(namespace) namespace,
          (array_agg(name order by priority, seq desc) filter (where name is not null))[1] name
        from (
          select e.run_id, coalesce(envelope->>'emittedAt', to_jsonb(e.created_at)#>>'{}') observed_at, e.seq, e.event_type,
            lower(replace(i->>'type', '_', '')) item_type, p->>'namespace' namespace,
            case when e.event_type = 'verification.recorded' or p->>'kind' = 'verification' then 'check'
                 when activity.type is not null and activity.type in ('terminal.input.sent', 'memory.citation.referenced') then 'tool'
                 when activity.type is not null or p->>'channel' in ('progress','commentary') or p->>'kind' = 'reasoning' then 'progress'
                 else 'tool' end kind,
            coalesce(activity.schema || ':' || (p ->> activity.id_key), p->>'executionId', i->>'tool_use_id', i->>'id', envelope->>'itemId', e.seq::text) identity,
            case when p->>'transport' = 'process' then case
              when p->>'operation' = 'search' then 'Grep'
              when p->>'operation' = 'read' and p->>'target' <> '' then 'Read'
              when p->>'operation' = 'list' and p->>'target' <> '' then 'Glob'
              else 'Bash' end
              else left(coalesce(activity.name, i->>'name', p->>'name', p->>'operation'), 160) end name,
            case when p ? 'executionId' then 0 else 1 end priority
          from heartbeat_run_events e
          cross join lateral (select e.payload->'prpEvent' as envelope) env
          cross join lateral (select envelope->'payload' as p) payload
          cross join lateral (select coalesce(p->'item', p) as i) item
          left join (values ${activityRows}) activity(type, schema, id_key, name)
            on activity.type = e.event_type and p->>'schema' = activity.schema and nullif(p ->> activity.id_key, '') is not null
          where e.company_id = ${sql.placeholder("companyId")}::uuid
            and e.run_id = any(${sql.placeholder("runIds")}::uuid[])
            and e.event_type in (${workPreviewEventTypesSql})
            and envelope->>'schema' = 'paperclip.prp.event.v1' and envelope->'schemaVersion' = '1'::jsonb
            and envelope->>'runId' = e.run_id::text and envelope->>'eventType' = e.event_type
            and (
              (e.event_type in ('tool.execution.started','tool.execution.progressed','tool.execution.completed') and p->>'schema' = 'paperclip.tool.execution.v1')
              or (e.event_type in ('item.started','item.completed') and lower(replace(i->>'type', '_', '')) in ('tooluse','toolresult'))
              or activity.type is not null
              or e.event_type = 'verification.recorded'
              or (e.event_type = 'item.completed' and (p->>'kind' = 'verification' or ((p->>'kind' = 'reasoning' or p->>'channel' in ('progress','commentary')) and nullif(trim(coalesce(p->>'text', i->>'text')), '') is not null)))
            )
        ) facts group by run_id, kind, identity
      ) calls`,
    )
    .where(sql`name is distinct from 'paperclip_finish'`)
    .groupBy(sql`run_id`)
    .prepare("activity_run_work_previews_for_runs"),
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
    : await db
        .select({
          runId: sql<string>`run_id`,
          facts: sql<WorkFact[]>`coalesce(jsonb_agg(jsonb_build_object('at', first_at, 'kind', kind, 'name', name, 'id', identity,
            'execution', execution, 'completed', completed, 'bridge', bridge, 'namespace', namespace) order by first_at), '[]'::jsonb)`,
        })
        .from(
          sql`(
            select run_id, kind, identity, min(observed_at) first_at,
              min(seq) filter (where event_type in ('tool.execution.started','tool.execution.progressed')) execution,
              min(seq) filter (where event_type = 'tool.execution.completed') completed,
              min(seq) filter (where event_type = 'item.started' and item_type = 'tooluse') bridge,
              max(namespace) namespace,
              (array_agg(name order by priority, seq desc) filter (where name is not null))[1] name
            from (
              select e.run_id, coalesce(envelope->>'emittedAt', to_jsonb(e.created_at)#>>'{}') observed_at, e.seq, e.event_type,
                lower(replace(i->>'type', '_', '')) item_type, p->>'namespace' namespace,
                case when e.event_type = 'verification.recorded' or p->>'kind' = 'verification' then 'check'
                     when activity.type is not null and activity.type in ('terminal.input.sent', 'memory.citation.referenced') then 'tool'
                     when activity.type is not null or p->>'channel' in ('progress','commentary') or p->>'kind' = 'reasoning' then 'progress'
                     else 'tool' end kind,
                coalesce(activity.schema || ':' || (p ->> activity.id_key), p->>'executionId', i->>'tool_use_id', i->>'id', envelope->>'itemId', e.seq::text) identity,
                case when p->>'transport' = 'process' then case
                  when p->>'operation' = 'search' then 'Grep'
                  when p->>'operation' = 'read' and p->>'target' <> '' then 'Read'
                  when p->>'operation' = 'list' and p->>'target' <> '' then 'Glob'
                  else 'Bash' end
                  else left(coalesce(activity.name, i->>'name', p->>'name', p->>'operation'), 160) end name,
                case when p ? 'executionId' then 0 else 1 end priority
              from heartbeat_run_events e
              cross join lateral (select e.payload->'prpEvent' as envelope) env
              cross join lateral (select envelope->'payload' as p) payload
              cross join lateral (select coalesce(p->'item', p) as i) item
              left join (values ${activityRows}) activity(type, schema, id_key, name)
                on activity.type = e.event_type and p->>'schema' = activity.schema and nullif(p ->> activity.id_key, '') is not null
              where e.company_id = ${companyId}::uuid
                and e.run_id = any(${[...runIds]}::uuid[])
                and e.event_type in (${workPreviewEventTypesSql})
                and envelope->>'schema' = 'paperclip.prp.event.v1' and envelope->'schemaVersion' = '1'::jsonb
                and envelope->>'runId' = e.run_id::text and envelope->>'eventType' = e.event_type
                and (
                  (e.event_type in ('tool.execution.started','tool.execution.progressed','tool.execution.completed') and p->>'schema' = 'paperclip.tool.execution.v1')
                  or (e.event_type in ('item.started','item.completed') and lower(replace(i->>'type', '_', '')) in ('tooluse','toolresult'))
                  or activity.type is not null
                  or e.event_type = 'verification.recorded'
                  or (e.event_type = 'item.completed' and (p->>'kind' = 'verification' or ((p->>'kind' = 'reasoning' or p->>'channel' in ('progress','commentary')) and nullif(trim(coalesce(p->>'text', i->>'text')), '') is not null)))
                )
            ) facts group by run_id, kind, identity
          ) calls`,
        )
        .where(sql`name is distinct from 'paperclip_finish'`)
        .groupBy(sql`run_id`);
  for (const row of rows) {
    result.set(row.runId, compactMarks(Array.isArray(row.facts) ? row.facts : []));
  }
  return result;
}
