import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";

// The redaction registries only grow, so the row's copy is never older than the merged one.
const PREPARED_RUN_CONTEXT_KEYS = ["aiConnection", "aiRouterTaskKey", "aiRouterSelection",
  "paperclipSecretRedactions", "paperclipOutputSecretRedactions"] as const;

export function runContextKeepingPreparedKeys(next: Record<string, unknown>): SQL {
  const kept = PREPARED_RUN_CONTEXT_KEYS.map(key => sql`case when jsonb_exists(${heartbeatRuns.contextSnapshot}, ${key})
    then jsonb_build_object(${key}::text, ${heartbeatRuns.contextSnapshot} -> ${key}) else '{}'::jsonb end`);
  return sql`${JSON.stringify(next)}::jsonb || ${sql.join(kept, sql` || `)}`;
}
