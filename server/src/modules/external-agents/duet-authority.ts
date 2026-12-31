import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { and, eq, isNull } from "drizzle-orm";
import { inUuidArray } from "../../database-id-filter.js";
import { authorizationService, issueReadSqlCondition, readableAgentRunIds, type AuthorizationActor } from "../../services/authorization.js";
import { nativeRunHasStopRequest } from "../../services/native-runtime/native-tool-receipt-limit.js";
import type { ExternalAdmissionTransaction } from "./admission.js";

type Database = Db | ExternalAdmissionTransaction;
type Operator = { companyId: string; agentId: string; operatorId: string };
export const duetRunFields = {
  id: heartbeatRuns.id, nativeIssueId: heartbeatRuns.nativeIssueId, issueId: heartbeatRuns.issueId,
  responsibleUserId: heartbeatRuns.responsibleUserId, resultJson: heartbeatRuns.resultJson,
};
type Run = Pick<typeof heartbeatRuns.$inferSelect, keyof typeof duetRunFields>;

export function duetStopRequested(result: Run["resultJson"]) {
  // The run can still be running while a remote controller is processing Stop.
  return Boolean(result?.startupCancellation || result?.cancellation) || nativeRunHasStopRequest(result);
}

/** The connector operator and the person responsible for the run both constrain task access. */
function duetActor(binding: Operator, run?: Run): AuthorizationActor {
  return {
    type: "agent", agentId: binding.agentId, companyId: binding.companyId,
    authorizingUserId: binding.operatorId, onBehalfOfUserId: run?.responsibleUserId, runId: run?.id,
  };
}

export async function duetTaskCondition(db: Database, binding: Operator, run?: Run) {
  return and(eq(issues.companyId, binding.companyId), isNull(issues.hiddenAt), isNull(issues.harnessKind),
    await issueReadSqlCondition(db, duetActor(binding, run)));
}

export async function readableDuetTaskIds(
  db: Database, binding: Operator, ids: string[], run?: Run,
) {
  if (!ids.length) return new Set<string>();
  const candidates = await db.select({ id: issues.id }).from(issues).where(and(
    inUuidArray(issues.id, ids), await duetTaskCondition(db, binding, run),
  ));
  const decisions = await authorizationService(db).decideReads(duetActor(binding, run), candidates.map(({ id }) => ({
    type: "issue", companyId: binding.companyId, issueId: id,
  })), { requireExistingIssues: true });
  return new Set(candidates.filter((_, i) => decisions[i]?.allowed).map(({ id }) => id));
}

export async function duetCanReadRun(db: Database, binding: Operator, run: Run) {
  const issueId = run.nativeIssueId ?? run.issueId;
  return !!issueId && !duetStopRequested(run.resultJson)
    && (await readableDuetTaskIds(db, binding, [issueId], run)).has(issueId);
}

/** Preserve queue order even when a run or its responsible person has lost access. */
export async function firstReadableDuetPickup(db: Database, binding: Operator, candidates: readonly Run[]) {
  const runIds = candidates.filter(run => (run.nativeIssueId ?? run.issueId) && !duetStopRequested(run.resultJson))
    .map(run => run.id);
  const readable = await readableAgentRunIds(db, binding.companyId, new Map([[binding.agentId, binding.operatorId]]), runIds);
  const runId = runIds.find(id => readable.has(id));
  return runId ? { runId } : null;
}
