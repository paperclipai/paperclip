import { and, eq, isNull, sql } from "drizzle-orm";
import { agentWakeupRequests, issues, type Db } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import { hasInteractionContinuationWakeContext, isInteractionResolutionWakePayload } from "./heartbeat/run-preparation.js";
import {
  carriesWorkBeyondQueuedComments,
  EXECUTION_STAGE_WAKE_REASONS,
  INTERACTION_CONTINUATION_CONTEXT_KEYS,
  settleWakeAfterDeliveredComments,
  STALE_EXECUTION_WAKE_REASON,
} from "../modules/wake-queue/index.js";
import { queuedCommentIdsFromWakePayload, withQueuedCommentIdsInWakePayload } from "../lib/queued-comment-context.js";

const payload = agentWakeupRequests.payload;
const wakeReasonSql = sql`${payload}#>>'{_paperclipWakeContext,wakeReason}'`;
const savedStageIdSql = sql`coalesce(${payload}#>>'{executionStage,stageId}', ${payload}#>>'{_paperclipWakeContext,executionStage,stageId}')`;
const reasonList = (reasons: readonly string[]) => sql.join(reasons.map(reason => sql`${reason}`), sql`, `);

export const parkedExecutionWakePayloadSql = sql`(${wakeReasonSql} in (${reasonList(EXECUTION_STAGE_WAKE_REASONS)})
  and ${savedStageIdSql} is not null
  and coalesce(jsonb_array_length(case when jsonb_typeof(${payload}#>'{_paperclipWakeContext,wakeCommentIds}') = 'array'
    then ${payload}#>'{_paperclipWakeContext,wakeCommentIds}' end), 0) = 0
  and ${payload}->>'mutation' is distinct from 'interaction'
  and ${payload}#>>'{_paperclipWakeContext,resumeIntent}' is distinct from 'true'
  and not jsonb_exists_any(coalesce(${payload}->'_paperclipWakeContext', '{}'::jsonb),
    array[${reasonList(INTERACTION_CONTINUATION_CONTEXT_KEYS)}]::text[]))`;

export const parkedWakeRowVersionSql = {
  wake: sql<string>`${agentWakeupRequests}.xmin::text`,
  issue: sql<string>`${issues}.xmin::text`,
};

type ParkedWakeVersions = { wakeId: string; wakeVersion: string; issueId: string; issueVersion: string; now: Date };

async function writeParkedWakeIfUnchanged(
  db: Pick<Db, "update">,
  input: ParkedWakeVersions,
  values: Partial<typeof agentWakeupRequests.$inferInsert>,
): Promise<boolean> {
  const rows = await db.update(agentWakeupRequests)
    .set({ ...values, updatedAt: input.now })
    .where(and(
      eq(agentWakeupRequests.id, input.wakeId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests}.xmin::text = ${input.wakeVersion}`,
      sql`exists (select 1 from ${issues} where ${issues.id} = ${input.issueId}::uuid
        and ${issues}.xmin::text = ${input.issueVersion})`,
    ))
    .returning({ id: agentWakeupRequests.id });
  return rows.length > 0;
}

export function cancelStaleParkedWake(db: Pick<Db, "update">, input: ParkedWakeVersions): Promise<boolean> {
  return writeParkedWakeIfUnchanged(db, input, { status: "cancelled", error: STALE_EXECUTION_WAKE_REASON, finishedAt: input.now });
}

export const QUEUED_MESSAGES_DELIVERED_ERROR = "Queued messages were already delivered to a completed run";

export function cancelDeliveredParkedWake(db: Pick<Db, "update">, input: ParkedWakeVersions): Promise<boolean> {
  return writeParkedWakeIfUnchanged(db, input,
    { status: "cancelled", error: QUEUED_MESSAGES_DELIVERED_ERROR, finishedAt: input.now });
}

export function storeParkedWakePayload(
  db: Pick<Db, "update">,
  input: ParkedWakeVersions & { payload: Record<string, unknown> },
): Promise<boolean> {
  return writeParkedWakeIfUnchanged(db, input, { payload: input.payload });
}

export async function settleSavedWakesAfterDelivery(
  db: Pick<Db, "select" | "update">,
  input: { companyId: string; agentId: string; issueId: string;
    deliveredCommentIds(commentIds: string[]): Promise<Set<string>> },
): Promise<boolean> {
  const [issue] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId,
    executionState: issues.executionState, version: parkedWakeRowVersionSql.issue })
    .from(issues).where(and(eq(issues.companyId, input.companyId), sql`${issues.id}::text = ${input.issueId}`));
  if (!issue) return true;
  const saved = await db.select({ receipt: agentWakeupRequests, version: parkedWakeRowVersionSql.wake })
    .from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"), isNull(agentWakeupRequests.runId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${input.issueId}`));
  let settledAll = true;
  for (const { receipt, version } of saved) {
    const commentIds = queuedCommentIdsFromWakePayload(receipt.payload);
    const delivered = await input.deliveredCommentIds(commentIds);
    if (delivered.size === 0) continue;
    const remaining = commentIds.filter(commentId => !delivered.has(commentId));
    const settled = settleWakeAfterDeliveredComments({ agentId: receipt.agentId, rowReason: receipt.reason,
      payload: withQueuedCommentIdsInWakePayload(parseObject(receipt.payload), remaining) }, issue);
    const guard = { wakeId: receipt.id, wakeVersion: version, issueId: input.issueId, issueVersion: issue.version, now: new Date() };
    const written = settled.kind === "store" ? await storeParkedWakePayload(db, { ...guard, payload: settled.payload })
      : settled.kind === "cancel_stale" ? await cancelStaleParkedWake(db, guard)
      : await cancelDeliveredParkedWake(db, guard);
    if (!written) settledAll = false;
  }
  return settledAll;
}

export function adoptableAsQueuedCommentsOnly(wake: { idempotencyKey: string | null; reason: string | null; payload: unknown }) {
  const deferredPayload = parseObject(wake.payload);
  const deferredContext = parseObject(deferredPayload._paperclipWakeContext);
  return (
    !wake.idempotencyKey?.startsWith("chat-inbound:") &&
    !isInteractionResolutionWakePayload(deferredPayload) &&
    !hasInteractionContinuationWakeContext(deferredContext) &&
    !carriesWorkBeyondQueuedComments(deferredPayload) &&
    ["issue_commented", "issue_reopened_via_comment"].includes(String(deferredContext.wakeReason ?? wake.reason)) &&
    queuedCommentIdsFromWakePayload(wake.payload).length > 0
  );
}
