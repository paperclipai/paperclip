import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { agentWakeupRequests, dotAgentBindings, issues, type Db } from "@paperclipai/db";
import { McpOAuthError } from "../../services/public-mcp/oauth.js";
import type { ExternalAdmissionTransaction } from "./admission.js";
import { externalWorkReceiptCondition } from "./external-work-receipts.js";

type Binding = Pick<typeof dotAgentBindings.$inferSelect, "companyId" | "agentId" | "id" | "generation">;
export type WorkReceipt = Pick<typeof agentWakeupRequests.$inferSelect, "id" | "runId" | "status" | "payload">;

export const dotIntakeOriginPrefix = (binding: Pick<Binding, "id" | "generation">) =>
  `dot-intake:${binding.id}:${binding.generation}:`;
const workPrefix = (binding: Binding) => `dot-work:${binding.id}:${binding.generation}:`;
export function delegatedRequestId(raw: string) {
  const id = z.uuid().safeParse(raw);
  if (!id.success) throw new McpOAuthError("access_denied", "Use a stable UUID requestId.", 409);
  return id.data.toLowerCase();
}
export const dotWorkKey = (binding: Binding, requestId: string) => workPrefix(binding) + delegatedRequestId(requestId);

export async function findIntakeTask(db: Pick<Db, "select">, binding: Binding, requestId: string) {
  const [task, duplicate] = await db.select({
    id: issues.id, identifier: issues.identifier, originFingerprint: issues.originFingerprint,
  }).from(issues).where(and(
    eq(issues.companyId, binding.companyId), eq(issues.originKind, "manual"),
    sql`${issues.originId} like 'dot-intake:%'`,
    sql`lower(${issues.originId}) = ${dotIntakeOriginPrefix(binding) + delegatedRequestId(requestId)}`,
  )).limit(2);
  if (duplicate) throw new McpOAuthError("access_denied", "Multiple tasks match this request ID. Check the original tasks before continuing.", 409);
  return task;
}

export async function findWorkReceipt(db: Pick<Db, "select">, binding: Binding, requestId: string) {
  const w = agentWakeupRequests;
  const [receipt, duplicate] = await db.select({
    id: w.id, runId: w.runId, status: w.status, payload: w.payload,
  }).from(w).where(externalWorkReceiptCondition(binding, dotWorkKey(binding, requestId))).limit(2);
  if (duplicate) throw new McpOAuthError("access_denied", "Multiple receipts match this request ID. Check the original runs before continuing.", 409);
  return receipt;
}

export function matchesWorkTask(row: WorkReceipt, issueId: string) {
  const savedId = row.payload?.issueId;
  return typeof savedId === "string" && savedId.toLowerCase() === issueId.toLowerCase();
}

export async function lockDelegatedRequest(tx: ExternalAdmissionTransaction, binding: Binding, requestId: string) {
  const key = dotWorkKey(binding, requestId);
  const [row] = await tx.execute<{ locked: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as locked`,
  );
  if (!row?.locked) throw new McpOAuthError("access_denied", "Request is in progress. Retry with the same request ID and arguments.", 409);
}

export async function authorizeDelegatedWork(tx: ExternalAdmissionTransaction, binding: Binding, requestId: string, issueId: string) {
  await lockDelegatedRequest(tx, binding, requestId);
  const intake = await findIntakeTask(tx, binding, requestId);
  if (intake && intake.id !== issueId.toLowerCase()) {
    throw new McpOAuthError("access_denied", "requestId was reused for another task.", 409);
  }
}
