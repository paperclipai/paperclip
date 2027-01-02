import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { AGENT_SELF_HANDOFF_KEY } from "../run-task-ownership.js";

/**
 * A legacy run that hands its own task to another agent keeps running to
 * finish its turn. This run-scoped record names that hand-off, so the
 * ownership fence (assertHandedOffRunTaskOwnership) rejects the outgoing run's
 * later mutations of the task. It grants no task authority. A record left by a
 * failed update has no effect: the fence also requires another assignee.
 *
 * The record lives in the run's context, not its result: legacy completion
 * replaces resultJson with the adapter result, and the run's credentials stay
 * valid after it succeeds or fails, so the fence must outlive the run.
 */
export async function recordLegacyAgentSelfHandoff(db: Db, input: {
  companyId: string; runId: string; agentId: string; issueId: string; assigneeAgentId: string;
}): Promise<boolean> {
  const record = { issueId: input.issueId, assigneeAgentId: input.assigneeAgentId, recordedAt: new Date().toISOString() };
  const updated = await db.update(heartbeatRuns)
    .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)
      || jsonb_build_object(${AGENT_SELF_HANDOFF_KEY}::text, ${JSON.stringify(record)}::jsonb)` })
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.runtimeMode, "legacy"),
      eq(heartbeatRuns.status, "running"), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`))
    .returning({ id: heartbeatRuns.id });
  return updated.length > 0;
}
