import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, issues, dotRunnerAssignments, externalAgentHolds, museRunnerAssignments } from "@paperclipai/db";
import { and, eq, gt, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { conflict, forbidden } from "../../errors.js";
import { fenceEndedDotAssignments, TERMINAL_RUN_STATUSES } from "./dot-terminal-fence.js";
export type ExternalAdmissionTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Acquire only after the queue's issue/wake/run locks. Generation/stop operations acquire this guard before binding locks. */
export async function withExternalAdmissionGuard<T>(tx: ExternalAdmissionTransaction, companyId: string, agentId: string, action: () => Promise<T>): Promise<T> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:external-admission:${companyId}:${agentId}`},0))`);
  return action();
}
export async function withExternalExecutionAdmission<T>(tx:ExternalAdmissionTransaction,companyId:string,agentId:string,runId:string,action:()=>Promise<T>) {
  const [run]=await tx.select({issueId:heartbeatRuns.nativeIssueId}).from(heartbeatRuns).where(and(eq(heartbeatRuns.id,runId),eq(heartbeatRuns.companyId,companyId),eq(heartbeatRuns.agentId,agentId)));
  if(!run?.issueId)throw forbidden("Native run task unavailable.");
  await tx.select({id:issues.id}).from(issues).where(and(eq(issues.id,run.issueId),eq(issues.companyId,companyId))).for("update");
  const [locked]=await tx.select({issueId:heartbeatRuns.nativeIssueId}).from(heartbeatRuns).where(eq(heartbeatRuns.id,runId)).for("update");
  if(locked?.issueId!==run.issueId)throw conflict("Native run task changed during admission.");
  return withExternalAdmissionGuard(tx,companyId,agentId,action);
}
export async function assertNoExternalOverlap(tx: ExternalAdmissionTransaction, companyId: string, agentId: string): Promise<void> {
  const [hold] = await tx.select({ id: externalAgentHolds.id }).from(externalAgentHolds).where(and(eq(externalAgentHolds.companyId,companyId),eq(externalAgentHolds.agentId,agentId),isNull(externalAgentHolds.releasedAt),or(eq(externalAgentHolds.workerUnknown,true),eq(externalAgentHolds.nativeEffectsUnknown,true)))).limit(1);
  const [muse] = await tx.select({ id:museRunnerAssignments.id }).from(museRunnerAssignments).where(and(eq(museRunnerAssignments.companyId,companyId),eq(museRunnerAssignments.agentId,agentId),inArray(museRunnerAssignments.status,["offered","claimed","accepted"]))).limit(1);
  // An open Dot assignment blocks new work only while it still carries authority.
  // Authority ends when its run reaches a terminal status or the assignment expires
  // (authorizeAssignment rejects both). Counting those as live left an agent's queue
  // blocked for hours after a run failed without reaching the Runner's own
  // reconcileTerminalAssignments, which only runs after this check passes. Fence
  // them here first, so the Dot still gets its authority_revoked notice.
  await fenceEndedDotAssignments(tx, companyId, agentId);
  const [dot] = await tx.select({ id:dotRunnerAssignments.id }).from(dotRunnerAssignments)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId), eq(heartbeatRuns.companyId, dotRunnerAssignments.companyId)))
    .where(and(eq(dotRunnerAssignments.companyId,companyId),eq(dotRunnerAssignments.agentId,agentId),inArray(dotRunnerAssignments.status,["offered","accepted"]),
      gt(dotRunnerAssignments.expiresAt, sql`now()`), notInArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
  const [claimed] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId,companyId),eq(heartbeatRuns.agentId,agentId),eq(heartbeatRuns.status,"running"),or(inArray(heartbeatRuns.driverKind,["openai_dot_mcp","grok_bot_mcp","muse_external"]),sql`exists (select 1 from ${agents} where ${agents.id} = ${agentId}::uuid and ${agents.companyId} = ${companyId}::uuid and ${agents.adapterConfig}->>'provider' in ('openai_dot','grok_bot','muse'))`))).limit(1);
  if (hold || muse || dot || claimed) throw conflict("External work is live or unresolved for this agent. Reconcile the exact assignment before starting another run.", { code: "external_agent_overlap" });
}
