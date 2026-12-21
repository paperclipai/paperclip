import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";

// The redaction registries only grow, so the row's copy is never older than the merged one.
const PREPARED_RUN_CONTEXT_KEYS = ["aiConnection", "aiRouterTaskKey", "aiRouterSelection",
  "paperclipSecretRedactions", "paperclipOutputSecretRedactions"];

export function runContextKeepingPreparedKeys(next: Record<string, unknown>): SQL {
  const keys = sql.join(PREPARED_RUN_CONTEXT_KEYS.map(key => sql`${key}`), sql`, `);
  return sql`${JSON.stringify(next)}::jsonb || (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
      then ${heartbeatRuns.contextSnapshot} else '{}'::jsonb end) where key in (${keys}))`;
}
