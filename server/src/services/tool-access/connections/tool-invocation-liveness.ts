import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, toolActionRequests, toolInvocations } from "@paperclipai/db";
import { STALE_EXECUTION_MS } from "../../tool-review-interruption.js";

const SETTLED_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
const UNSETTLED_INVOCATION_STATUSES = ["pending", "authorized", "awaiting_approval", "executing"];
export const UNSETTLED_ACTION_REQUEST_STATUSES = ["pending", "approved", "executing"];

export function listSql(values: string[]): SQL {
  return sql.join(values.map((value) => sql`${value}`), sql`, `);
}

export function settledRunSql(runId: SQL | typeof toolInvocations.runId): SQL {
  return sql`exists (select 1 from ${heartbeatRuns} r where r.id = ${runId}
    and r.status in (${listSql(SETTLED_RUN_STATUSES)})
    and r.finished_at is not null
    and r.cost_accounting_pending = false
    and not exists (select 1 from native_run_finalizations f where f.run_id = r.id
      and f.phase not in ('committed', 'terminal_failure', 'applied')))`;
}

function invocationWorkLiveSql(companyId: string): SQL {
  return sql`((${toolInvocations.runId} is not null and not ${settledRunSql(sql`${toolInvocations.runId}`)})
    or (${toolInvocations.runId} is null and ${toolInvocations.executionRunId} is null
      and ${toolInvocations.updatedAt} > now() - make_interval(secs => ${STALE_EXECUTION_MS / 1000}))
    or (${toolInvocations.executionRunId} is not null
      and exists (select 1 from ${heartbeatRuns} retry where retry.id = ${toolInvocations.executionRunId} and retry.company_id = ${companyId})
      and not ${settledRunSql(sql`${toolInvocations.executionRunId}`)})
    or exists (select 1 from ${toolActionRequests} request where request.company_id = ${companyId}
      and request.invocation_id = ${toolInvocations.id}
      and request.status in (${listSql(UNSETTLED_ACTION_REQUEST_STATUSES)})))`;
}

export function openInvocationSql(companyId: string): SQL {
  return sql`(${toolInvocations.status} in (${listSql(UNSETTLED_INVOCATION_STATUSES)}) and ${invocationWorkLiveSql(companyId)})`;
}

export function abandonedInvocationSql(companyId: string): SQL {
  return sql`(${toolInvocations.status} in (${listSql(UNSETTLED_INVOCATION_STATUSES)}) and not ${invocationWorkLiveSql(companyId)})`;
}
