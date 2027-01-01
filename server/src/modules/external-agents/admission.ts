import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, issues, dotAgentBindings, dotRunnerAssignments, externalAgentHolds, museRunnerAssignments } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { conflict, forbidden } from "../../errors.js";
import { agentMutationInFlightSql } from "../../services/public-mcp/agent-mutation-fence.js";
import { fenceTerminalDotAssignments } from "./dot-assignment-fencing.js";
export type ExternalAdmissionTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

function externalAdmissionLock(companyId: string, agentId: string) {
  return sql`pg_advisory_xact_lock(hashtextextended(${`paperclip:external-admission:${companyId}:${agentId}`},0))`;
}

/** Acquire only after the queue's issue/wake/run locks. Generation/stop operations acquire this guard before binding locks. */
export async function withExternalAdmissionGuard<T>(tx: ExternalAdmissionTransaction, companyId: string, agentId: string, action: () => Promise<T>): Promise<T> {
  await tx.execute(sql`select ${externalAdmissionLock(companyId, agentId)}`);
  return action();
}

export async function waitForExternalBindingWriters(db: Db, companyId: string, agentId: string, bindingId: string) {
  await db.execute(sql`
    with admission as materialized (select ${externalAdmissionLock(companyId, agentId)})
    select b.id from admission cross join ${dotAgentBindings} b
    where b.id = ${bindingId} and b.company_id = ${companyId} and b.agent_id = ${agentId} and b.revoked_at is null
    for update of b
  `);
}

export async function fenceCancelledDuetRun(tx: ExternalAdmissionTransaction, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "runtimeMode" | "driverKind" | "status">) {
  if (run.runtimeMode !== "native" || run.driverKind !== "claude_duet_mcp" || run.status !== "cancelled") return;
  const { companyId, agentId, id: runId } = run;
  await withExternalAdmissionGuard(tx, companyId, agentId, async () => {
    const [active] = await tx.select({ bindingId: dotRunnerAssignments.bindingId }).from(dotRunnerAssignments).where(and(
      eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId),
      eq(dotRunnerAssignments.runId, runId), inArray(dotRunnerAssignments.status, ["offered", "accepted"]),
    )).limit(1);
    if (active) await fenceTerminalDotAssignments(tx, { companyId, agentId, runId, bindingId: active.bindingId, provider: "claude_duet" });
  });
}

export async function withExternalExecutionAdmission<T>(tx:ExternalAdmissionTransaction,companyId:string,agentId:string,runId:string,action:()=>Promise<T>) {
  const [run]=await tx.select({issueId:heartbeatRuns.nativeIssueId}).from(heartbeatRuns).where(and(eq(heartbeatRuns.id,runId),eq(heartbeatRuns.companyId,companyId),eq(heartbeatRuns.agentId,agentId)));
  if(!run?.issueId)throw forbidden("Native run task unavailable.");
  await tx.select({id:issues.id}).from(issues).where(and(eq(issues.id,run.issueId),eq(issues.companyId,companyId))).for("update");
  const [locked]=await tx.select({issueId:heartbeatRuns.nativeIssueId}).from(heartbeatRuns).where(eq(heartbeatRuns.id,runId)).for("update");
  if(locked?.issueId!==run.issueId)throw conflict("Native run task changed during admission.");
  return withExternalAdmissionGuard(tx,companyId,agentId,action);
}
export function externalOverlapSubqueriesSql(companyId: string, agentId: string, mode: "managed" | "direct" = "managed") {
  const directWrite = mode === "direct" ? sql`false`
    : sql`case when exists (
        select 1 from ${dotAgentBindings}
        where ${dotAgentBindings.companyId} = ${companyId} and ${dotAgentBindings.agentId} = ${agentId}
          and ${dotAgentBindings.providerKind} in ('grok_bot', 'openai_dot', 'claude_duet')
      ) then ${agentMutationInFlightSql(companyId, agentId)} else false end`;
  return sql`
    ${directWrite} AS "hasDirectWrite",
    EXISTS (
      SELECT 1 FROM ${externalAgentHolds}
      WHERE ${externalAgentHolds.companyId} = ${companyId}
        AND ${externalAgentHolds.agentId} = ${agentId}
        AND ${externalAgentHolds.releasedAt} IS NULL
        AND (${externalAgentHolds.workerUnknown} = true OR ${externalAgentHolds.nativeEffectsUnknown} = true)
    ) AS "hasHold",
    EXISTS (
      SELECT 1 FROM ${museRunnerAssignments}
      WHERE ${museRunnerAssignments.companyId} = ${companyId}
        AND ${museRunnerAssignments.agentId} = ${agentId}
        AND ${museRunnerAssignments.status} IN ('offered', 'claimed', 'accepted')
    ) AS "hasMuse",
    (
      SELECT ${dotRunnerAssignments.bindingId} FROM ${dotRunnerAssignments}
      WHERE ${dotRunnerAssignments.companyId} = ${companyId}
        AND ${dotRunnerAssignments.agentId} = ${agentId}
        AND ${dotRunnerAssignments.status} IN ('offered', 'accepted')
      LIMIT 1
    ) AS "dotBindingId",
    EXISTS (
      SELECT 1 FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${companyId}
        AND ${heartbeatRuns.agentId} = ${agentId}
        AND ${heartbeatRuns.status} = 'running'
        AND (
          ${heartbeatRuns.driverKind} IN ('openai_dot_mcp', 'grok_bot_mcp', 'claude_duet_mcp', 'muse_external')
          OR EXISTS (
            SELECT 1 FROM ${agents}
            WHERE ${agents.id} = ${agentId}::uuid
              AND ${agents.companyId} = ${companyId}::uuid
              AND ${agents.adapterConfig}->>'provider' IN ('openai_dot', 'grok_bot', 'claude_duet', 'muse')
          )
        )
    ) AS "hasClaimed"
  `;
}

export async function resolveExternalOverlapCheck(
  tx: ExternalAdmissionTransaction,
  companyId: string,
  agentId: string,
  snapshot: { hasHold: boolean; hasMuse: boolean; dotBindingId: string | null; hasClaimed: boolean; hasDirectWrite: boolean },
): Promise<void> {
  if (snapshot.hasDirectWrite) {
    throw conflict("A direct task change is in progress. Retry managed admission when it finishes.", { code: "external_direct_write_in_progress" });
  }
  const { hasHold, hasMuse, dotBindingId, hasClaimed } = snapshot;
  if (!hasHold && !hasMuse && !hasClaimed && dotBindingId && await fenceTerminalDotAssignments(tx, { companyId, agentId, bindingId: dotBindingId, provider: "openai_dot" })) {
    const activeDot = and(eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId), inArray(dotRunnerAssignments.status, ["offered", "accepted"]));
    const [remaining] = await tx.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments).where(activeDot).limit(1);
    if (!remaining) return;
  }
  if (hasHold || hasMuse || dotBindingId || hasClaimed) {
    throw conflict("External work is live or unresolved for this agent. Reconcile the exact assignment before starting another run.", { code: "external_agent_overlap" });
  }
}

export function extractSingleSqlRow<T>(rows: unknown, operation: string): T {
  const row = Array.isArray(rows)
    ? (rows[0] as T | undefined)
    : (rows as { rows?: T[] } | null | undefined)?.rows?.[0];
  if (row === undefined) {
    throw new Error(`${operation}: expected a single SQL result row`);
  }
  return row;
}

export async function assertNoExternalOverlap(tx: ExternalAdmissionTransaction, companyId: string, agentId: string): Promise<void> {
  const rows = await tx.execute<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
  }>(sql`SELECT ${externalOverlapSubqueriesSql(companyId, agentId)}`);
  const row = extractSingleSqlRow<{
    hasDirectWrite: boolean;
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
  }>(rows, "assertNoExternalOverlap");
  await resolveExternalOverlapCheck(tx, companyId, agentId, {
    hasDirectWrite: Boolean(row.hasDirectWrite),
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
}
