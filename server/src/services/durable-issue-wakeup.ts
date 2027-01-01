import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { conflict } from "../errors.js";

/** A server-owned wake derived from a committed task change. The requester and
 * recipient may be different agents. The receipt ID is unique across retries. */
export type DurableIssueWake = {
  id: string;
  companyId: string;
  agentId: string;
  requestedByAgentId: string;
  issueId: string;
  commentId: string | null;
  idempotencyKey: string;
  requestedAt: Date;
};

export async function readDurableIssueWakeReceipt(db: Pick<Db, "select">, wake: DurableIssueWake) {
  const [receipt] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, wake.companyId),
  ));
  if (receipt && (
    receipt.agentId !== wake.agentId ||
    receipt.source !== (wake.commentId ? "automation" : "assignment") ||
    receipt.requestedByActorType !== "agent" ||
    receipt.requestedByActorId !== wake.requestedByAgentId ||
    receipt.idempotencyKey !== wake.idempotencyKey ||
    receipt.payload?.issueId !== wake.issueId ||
    (receipt.payload?.commentId ?? null) !== wake.commentId
  )) throw conflict("Task wake receipt does not match its original request.");
  return receipt ?? null;
}

export async function recordDurableIssueWakeRefusal(db: Pick<Db, "insert" | "select">, wake: DurableIssueWake, reason: string) {
  await db.insert(agentWakeupRequests).values({
    id: wake.id, companyId: wake.companyId, agentId: wake.agentId, requestedAt: wake.requestedAt,
    source: wake.commentId ? "automation" : "assignment", triggerDetail: "system",
    requestedByActorType: "agent", requestedByActorId: wake.requestedByAgentId, idempotencyKey: wake.idempotencyKey,
    reason, status: "skipped", finishedAt: new Date(),
    payload: { issueId: wake.issueId, ...(wake.commentId ? { commentId: wake.commentId } : {}) },
  }).onConflictDoNothing({ target: agentWakeupRequests.id });
  const receipt = await readDurableIssueWakeReceipt(db, wake);
  if (!receipt) throw conflict("Task wake receipt identity is unavailable.");
  return receipt;
}
