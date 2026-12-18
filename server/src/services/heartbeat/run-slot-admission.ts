import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, inArray, not, notInArray, or, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "./timer-policy.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}

export async function findLiveAgentRun(db: Pick<Db, "select">, input: { companyId: string; agentId: string }) {
  const [run] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
    inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
  )).limit(1);
  return run ?? null;
}

export async function agentRunLimitReached(
  db: Pick<Db, "select">,
  input: { companyId: string; agentId: string; excludeRunIds?: readonly string[];
    heldBehindIssueIds?: readonly string[] },
) {
  const excluded = (input.excludeRunIds ?? []).filter(id => isUuidLike(id));
  const heldBehind = (input.heldBehindIssueIds ?? []).filter(id => isUuidLike(id));
  const [live] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
    inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
    excluded.length ? notInArray(heartbeatRuns.id, excluded) : undefined,
    heldBehind.length ? not(sql`coalesce(${and(
      eq(heartbeatRuns.status, "queued"),
      or(
        inArray(heartbeatRuns.issueId, heldBehind),
        inArray(heartbeatRuns.nativeIssueId, heldBehind),
        inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`, heldBehind),
      ),
    )!}, false)`) : undefined,
  ));
  const [agent] = await db.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  if (!agent) return false;
  return Number(live?.count ?? 0) >= Number(agent.limit);
}
