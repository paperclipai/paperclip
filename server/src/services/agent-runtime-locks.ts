import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";

type LockClient = Pick<Db | Parameters<Parameters<Db["transaction"]>[0]>[0], "select" | "execute">;

/**
 * Serializes with `paperclip_record_agent_runtime` without taking `FOR NO KEY UPDATE`
 * on `agents` (which conflicts with concurrent heartbeat/status updates).
 *
 * Acquires `FOR KEY SHARE` on the matching `agents` rows in `ORDER BY id` order,
 * then acquires each agent's `paperclip_agent_runtime` transaction advisory lock
 * in the same deterministic `ORDER BY id` order.
 */
export async function lockAgentRuntimeEvents(
  tx: LockClient,
  companyId: string,
  options: {
    allActive?: boolean;
    includeAllStatuses?: boolean;
    agentIds?: readonly string[];
  } = {},
) {
  const uniqueIds = [...new Set((options.agentIds ?? []).filter(Boolean))];
  if (!options.allActive && !options.includeAllStatuses && uniqueIds.length === 0) return;
  const rows = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        options.includeAllStatuses
          ? undefined
          : or(
              notInArray(agents.status, ["pending_approval", "terminated"]),
              uniqueIds.length > 0 ? inArray(agents.id, uniqueIds) : undefined,
            ),
        options.allActive || options.includeAllStatuses ? undefined : inArray(agents.id, uniqueIds),
      ),
    )
    .orderBy(agents.id)
    .for("key share");
  if (rows.length === 0) return;
  const values = sql.join(
    rows.map((row, index) => sql`(${row.id}::text, ${index})`),
    sql`, `,
  );
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('paperclip_agent_runtime:' || v.id, 0)) FROM (VALUES ${values}) AS v(id, ord) ORDER BY v.ord`,
  );
}
