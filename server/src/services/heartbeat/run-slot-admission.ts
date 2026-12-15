import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "./timer-policy.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

export class GlobalRunSlotsFull extends AgentRunSlotsFull {
  constructor(agentId: string, running: number, limit: number) {
    super(agentId, running, limit);
    this.message = "The instance already runs as many concurrent runs as PAPERCLIP_MAX_CONCURRENT_RUNS allows.";
    this.name = "GlobalRunSlotsFull";
  }
}

export function resolveGlobalMaxConcurrentRuns(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.PAPERCLIP_MAX_CONCURRENT_RUNS?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(
  tx: Pick<Db, "select"> & Partial<Pick<Db, "execute">>,
  run: ClaimingRun,
) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);

  const globalLimit = resolveGlobalMaxConcurrentRuns();
  if (globalLimit !== null) {
    // Serialize cross-agent slot admission under READ COMMITTED so two different
    // agents waking simultaneously cannot both observe globalCount === 0.
    if (typeof tx.execute === "function") {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('paperclip:global-run-slot-admission', 0))`);
    }
    const [globalRunning] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.status, "running"),
      replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined));
    const globalCount = Number(globalRunning?.count ?? 0);
    if (globalCount >= globalLimit) throw new GlobalRunSlotsFull(run.agentId, globalCount, globalLimit);
  }
}
