import { sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { classifyCandidateAction } from "./execution-blocker-candidates.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { readSystemRecovery, savedFilesUnrecoverable } from "./system-recovery-state.js";

type RecoveryAction = typeof issueRecoveryActions.$inferSelect;

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** A restore hold whose saved files are permanently lost and that no person owns. */
function isLostFilesHoldCandidate(action: RecoveryAction) {
  const runId = action.evidence.runId ?? action.evidence.sourceRunId;
  return !action.ownerUserId && typeof runId === "string" && GUID_RE.test(runId)
    && classifyCandidateAction(action).isRestoreHold
    && savedFilesUnrecoverable(readSystemRecovery(action.evidence));
}

/**
 * Restore holds whose saved files are permanently lost and that a fresh
 * continuation of a newer run of the same task has already moved past.
 *
 * Such a hold has nothing left to restore. Its own remedy is to continue the
 * task from its recorded work without those files, and the fresh continuation
 * of the newer run does exactly that: it starts from the task's last save and
 * never applies unverified files. Keeping the hold would withhold that
 * continuation forever: it names the older run, so the continuation never owns
 * it, and the older run is no longer the task's latest, so nothing else
 * settles it. A hold a person took over, or one whose files may still be
 * recovered, keeps blocking.
 *
 * Issues one query, and only when a candidate lost-files hold is present.
 */
export async function supersededLostFilesHoldIds(
  db: Db,
  companyId: string,
  actions: readonly RecoveryAction[],
): Promise<Set<string>> {
  const candidates = actions.filter(isLostFilesHoldCandidate);
  if (!candidates.length) return new Set();
  const heldRunId = canonicalExecutionUuid(sql`coalesce(hold.evidence->>'runId', hold.evidence->>'sourceRunId')`);
  const continuedRunId = canonicalExecutionUuid(sql`continued.evidence#>>'{freshContinuation,sourceRunId}'`);
  const rows = await db.execute<{ id: string }>(sql`select hold.id from ${issueRecoveryActions} hold
    join ${heartbeatRuns} held on held.company_id = hold.company_id and held.id = ${heldRunId}
    where hold.company_id = ${companyId}
      and hold.id in (${sql.join(candidates.map((action) => sql`${action.id}::uuid`), sql`, `)})
      and exists (select 1 from ${issueRecoveryActions} continued
        join ${heartbeatRuns} newer on newer.company_id = continued.company_id and newer.id = ${continuedRunId}
        where continued.company_id = hold.company_id and continued.source_issue_id = hold.source_issue_id
          and continued.id <> hold.id
          and (newer.native_issue_id = hold.source_issue_id or newer.issue_id = hold.source_issue_id
            or newer.context_snapshot->>'issueId' = hold.source_issue_id::text)
          and (newer.created_at, newer.id) > (held.created_at, held.id))`);
  return new Set([...rows].map((row) => row.id));
}

/** Drops restore holds that `supersededLostFilesHoldIds` reports as moved past. */
export async function withoutSupersededLostFilesHolds<T extends RecoveryAction>(
  db: Db,
  companyId: string,
  actions: T[],
): Promise<T[]> {
  const superseded = await supersededLostFilesHoldIds(db, companyId, actions);
  return superseded.size ? actions.filter((action) => !superseded.has(action.id)) : actions;
}
