import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, inArray, not, notInArray, or, sql } from "drizzle-orm";
import {
  externalOverlapSubqueriesSql,
  extractSingleSqlRow,
  resolveExternalOverlapCheck,
  type ExternalAdmissionTransaction,
} from "../../modules/external-agents/index.js";
import { maxConcurrentRunsSql } from "./timer-policy.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

function buildReplacedRunIds(run: ClaimingRun): string[] {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  return [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

function runningCountWhereSql(run: ClaimingRun) {
  const replaced = buildReplacedRunIds(run);
  return and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    eq(heartbeatRuns.status, "running"),
    replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined,
  );
}

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const [row] = await tx
    .select({
      limit: maxConcurrentRunsSql(),
      count: sql<number>`(SELECT count(*)::int FROM ${heartbeatRuns} WHERE ${runningCountWhereSql(run)})`,
    })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!row) return;
  const count = Number(row.count ?? 0);
  const limit = Number(row.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}

export async function assertNoExternalOverlapAndRunSlotFree(
  tx: ExternalAdmissionTransaction,
  run: ClaimingRun,
): Promise<void> {
  const rows = await tx.execute<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(sql`
    SELECT
      ${externalOverlapSubqueriesSql(run.companyId, run.agentId)},
      (
        SELECT count(*)::int FROM ${heartbeatRuns}
        WHERE ${runningCountWhereSql(run)}
      ) AS "runningCount",
      (
        SELECT ${maxConcurrentRunsSql()} FROM ${agents}
        WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
      ) AS "agentLimit"
  `);
  const row = extractSingleSqlRow<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(rows, "assertNoExternalOverlapAndRunSlotFree");
  await resolveExternalOverlapCheck(tx, run.companyId, run.agentId, {
    hasDirectWrite: Boolean(row.hasDirectWrite),
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
  if (row.agentLimit == null) return;
  const count = Number(row.runningCount ?? 0);
  const limit = Number(row.agentLimit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}

/**
 * Acquires the external-admission transaction advisory lock and reads the
 * agent's active slot count + external overlap flags in a single pipelined wire
 * round-trip (two FIFO statements on `tx`, so PostgreSQL acquires the advisory
 * lock before taking the READ COMMITTED snapshot for the slot count query).
 */
export async function pipelineExternalAdmissionGuardAndRunSlotCheck(
  tx: ExternalAdmissionTransaction,
  run: ClaimingRun,
): Promise<{ slotAvailable: boolean; runningCount: number; agentLimit: number | null }> {
  const lockKey = `paperclip:external-admission:${run.companyId}:${run.agentId}`;
  const lockPromise = tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const slotQueryPromise = tx.execute<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(sql`
      SELECT
        ${externalOverlapSubqueriesSql(run.companyId, run.agentId)},
        (
          SELECT count(*)::int FROM ${heartbeatRuns}
          WHERE ${runningCountWhereSql(run)}
        ) AS "runningCount",
        (
          SELECT ${maxConcurrentRunsSql()} FROM ${agents}
          WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
        ) AS "agentLimit"
    `);
  const [, rows] = await Promise.all([lockPromise, slotQueryPromise]);
  const row = extractSingleSqlRow<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(rows, "pipelineExternalAdmissionGuardAndRunSlotCheck");
  await resolveExternalOverlapCheck(tx, run.companyId, run.agentId, {
    hasDirectWrite: Boolean(row.hasDirectWrite),
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
  const runningCount = Number(row.runningCount ?? 0);
  const agentLimit = row.agentLimit == null ? null : Number(row.agentLimit);
  const slotAvailable = agentLimit == null || runningCount < agentLimit;
  return { slotAvailable, runningCount, agentLimit };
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
    heldBehindIssueIds?: readonly string[]; ownerHoldsSlot?: boolean },
) {
  const excluded = (input.excludeRunIds ?? []).filter(id => isUuidLike(id));
  const heldBehind = (input.heldBehindIssueIds ?? []).filter(id => isUuidLike(id));
  // A queued run cannot claim the slot the owner still holds, so while the owner's run is
  // "running" every queued run waits behind it. Exempt them all, or the owner and the queued
  // run block each other (the queued claim counts the running owner, this check counts the queued run).
  const queuedExemption = input.ownerHoldsSlot
    ? eq(heartbeatRuns.status, "queued")
    : heldBehind.length ? sql`coalesce(${and(
        eq(heartbeatRuns.status, "queued"),
        or(
          inArray(heartbeatRuns.issueId, heldBehind),
          inArray(heartbeatRuns.nativeIssueId, heldBehind),
          inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`, heldBehind),
        ),
      )!}, false)` : undefined;
  const [live] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
    inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
    excluded.length ? notInArray(heartbeatRuns.id, excluded) : undefined,
    queuedExemption ? not(queuedExemption) : undefined,
  ));
  const [agent] = await db.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  if (!agent) return false;
  return Number(live?.count ?? 0) >= Number(agent.limit);
}
