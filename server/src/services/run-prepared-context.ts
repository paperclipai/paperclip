import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";

const PREPARED_RUN_CONTEXT_KEYS = ["aiConnection", "aiCredentialHolder", "aiRouterTaskKey", "aiRouterSelection"] as const;

export function runContextKeepingPreparedKeys(next: Record<string, unknown>): SQL {
  const kept = PREPARED_RUN_CONTEXT_KEYS.map(key => sql`case when jsonb_exists(${heartbeatRuns.contextSnapshot}, ${key})
    then jsonb_build_object(${key}::text, ${heartbeatRuns.contextSnapshot} -> ${key}) else '{}'::jsonb end`);
  return sql`${JSON.stringify(next)}::jsonb || ${sql.join(kept, sql` || `)}`;
}

export async function markRunAsAiCredentialHolder(db: Db, input: { companyId: string; runId: string; grantId: string }): Promise<boolean> {
  const marked = await db.update(heartbeatRuns)
    .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ aiCredentialHolder: input.grantId })}::jsonb` })
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)))
    .returning({ id: heartbeatRuns.id });
  return marked.length > 0;
}

export async function anotherRunHoldsAiCredential(db: Db, input: { companyId: string; grantId: string; exceptRunId?: string }): Promise<boolean> {
  const [held] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.status, "running"),
    or(sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'grantId' = ${input.grantId}`, sql`${heartbeatRuns.contextSnapshot}->>'aiCredentialHolder' = ${input.grantId}`),
    ...(input.exceptRunId ? [ne(heartbeatRuns.id, input.exceptRunId)] : []),
  )).limit(1);
  return Boolean(held);
}
