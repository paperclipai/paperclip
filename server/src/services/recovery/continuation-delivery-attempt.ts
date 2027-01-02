import { and, eq, sql } from "drizzle-orm";
import { agents, issueRecoveryActions, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { SAME_RUN_RESUME_DISPOSITION } from "../native-runtime/same-run-resume-disposition.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";

export const CONTINUATION_AGENT_WAIT_BASE_MS = 60_000;
export const CONTINUATION_AGENT_WAIT_MAX_MS = 60 * 60_000;

type PendingAction = Pick<typeof issueRecoveryActions.$inferSelect, "companyId" | "id">;

const pendingDelivery = (action: PendingAction) => and(
  eq(issueRecoveryActions.companyId, action.companyId),
  eq(issueRecoveryActions.id, action.id),
  eq(issueRecoveryActions.status, "resolved"),
  sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
);

/** Records a delivery attempt for a pending continuation, so the next pass tries the records not yet tried first. */
export function recordContinuationDeliveryAttempt(db: Db, action: PendingAction) {
  return db.update(issueRecoveryActions)
    .set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify(
      { continuationDeliveryAttemptedAt: new Date().toISOString() })}::jsonb` })
    .where(pendingDelivery(action));
}

export function deferContinuationDelivery(db: Db, action: PendingAction, retryAt: Date, now = new Date()) {
  return db.update(issueRecoveryActions)
    .set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({ continuationDeliveryAttemptedAt: now.toISOString(),
      continuationDeliveryRetryAt: retryAt.toISOString() })}::jsonb` })
    .where(pendingDelivery(action));
}

export async function followsFailedSameRunRetry(db: Db, companyId: string, sourceRunId: string) {
  const [source] = await db.select({ phase: nativeRunFinalizations.phase, attempt: nativeRunFinalizations.attempt,
    recoveryHistory: nativeRunFinalizations.recoveryHistory }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, sourceRunId)));
  const history: unknown = source?.recoveryHistory;
  const last = Array.isArray(history) ? history.at(-1) as Record<string, unknown> | undefined : undefined;
  return source?.phase === "terminal_failure" && last?.disposition === SAME_RUN_RESUME_DISPOSITION
    && last.providerAttempt === source.attempt;
}

export function continuationAgentWait(evidence: Record<string, unknown>, now = new Date()) {
  const recorded = Number(evidence.continuationDeliveryAgentWaits ?? 0);
  const prior = Number.isSafeInteger(recorded) && recorded > 0 ? recorded : 0;
  const delay = Math.min(CONTINUATION_AGENT_WAIT_MAX_MS, CONTINUATION_AGENT_WAIT_BASE_MS * 2 ** Math.min(prior, 20));
  return { waits: prior + 1, retryAt: new Date(now.getTime() + delay) };
}

/**
 * Defers a pending continuation whose wake was refused. The first refusal only
 * records the attempt, so the next pass retries right away; every further
 * refusal applies the shared agent-wait backoff. The backoff keys on a prior
 * refusal (`continuationDeliveryRefusedAt`), not on any earlier attempt: a
 * brake hold or an erroring pass also records `continuationDeliveryAttemptedAt`
 * without refusing a wake, and must not make the first real refusal wait.
 * Without a retry deadline a wake that keeps refusing (for example against a
 * daily run cap) burns a skipped wakeup request on every pass until the reason
 * clears on its own.
 */
export function deferRefusedContinuationDelivery(db: Db,
  action: PendingAction & Pick<typeof issueRecoveryActions.$inferSelect, "evidence">, now = new Date()) {
  const fields: Record<string, unknown> = { continuationDeliveryAttemptedAt: now.toISOString(),
    continuationDeliveryRefusedAt: now.toISOString() };
  if (action.evidence.continuationDeliveryRefusedAt) {
    const { waits, retryAt } = continuationAgentWait(action.evidence, now);
    fields.continuationDeliveryRetryAt = retryAt.toISOString();
    fields.continuationDeliveryAgentWaits = waits;
  }
  return db.update(issueRecoveryActions)
    .set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify(fields)}::jsonb` })
    .where(pendingDelivery(action));
}

export async function deferForUnwakeableAssignee(db: Db,
  action: PendingAction & Pick<typeof issueRecoveryActions.$inferSelect, "evidence" | "returnOwnerAgentId">, now = new Date()) {
  if (!action.returnOwnerAgentId) return false;
  return db.transaction(async tx => {
    const [owner] = await tx.select().from(agents).where(and(eq(agents.companyId, action.companyId),
      eq(agents.id, action.returnOwnerAgentId!))).for("share");
    if (!owner || (await evaluateAgentInvokabilityFromDb(tx as unknown as Db,
      isAgentAwaitingSetup(owner) ? { ...owner, status: "idle" } : owner)).invokable) return false;
    const { waits, retryAt } = continuationAgentWait(action.evidence, now);
    await tx.update(issueRecoveryActions)
      .set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({ continuationDeliveryAttemptedAt: now.toISOString(),
        continuationDeliveryRetryAt: retryAt.toISOString(), continuationDeliveryAgentWaits: waits })}::jsonb` })
      .where(pendingDelivery(action));
    return true;
  });
}

export function continuationDeliveryDue(now: Date) {
  return sql`coalesce((${issueRecoveryActions.evidence}->>'continuationDeliveryRetryAt')::timestamptz <= ${now.toISOString()}::timestamptz, true)`;
}

export async function readmitAgentContinuations(tx: Db, input: { companyId: string; agentId: string }) {
  const waiting = and(
    eq(issueRecoveryActions.companyId, input.companyId),
    eq(issueRecoveryActions.returnOwnerAgentId, input.agentId),
    eq(issueRecoveryActions.status, "resolved"),
    sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
    sql`${issueRecoveryActions.evidence} ? 'continuationDeliveryRetryAt'`,
  );
  const [any] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(waiting).limit(1);
  if (!any) return;
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionContinuation);
  await tx.update(issueRecoveryActions)
    .set({ evidence: sql`${issueRecoveryActions.evidence} - 'continuationDeliveryRetryAt' - 'continuationDeliveryAgentWaits' - 'continuationDeliveryRefusedAt'` })
    .where(waiting);
}
