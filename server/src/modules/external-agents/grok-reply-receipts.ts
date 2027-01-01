import { dotRunnerOperations as operations, type Db } from "@paperclipai/db";
import { and, eq, or, sql } from "drizzle-orm";
import { McpOAuthError } from "../../services/public-mcp/oauth.js";
import { grokOperationRequestId } from "./grok-wake-offer.js";

const conflict = (message: string) => new McpOAuthError("access_denied", message, 409);

export function grokReportScope(assignmentId: string, finishId: string, reportId: string) {
  const finishRequestId = finishId.toLowerCase();
  const reportRequestId = reportId.toLowerCase();
  if (reportRequestId === finishRequestId) throw conflict("Use a distinct finish requestId.");
  return {
    assignmentId: assignmentId.toLowerCase(), finishRequestId, reportRequestId,
    feedbackReceipt: (batch: string) =>
      grokOperationRequestId(assignmentId, JSON.stringify(["feedback", reportId, finishId, batch])),
  };
}

export function grokReplyRequest(assignmentId: string, finishId: string, explicit?: {
  acceptRequestId: string; reportRequestId: string;
}) {
  return {
    assignmentId: assignmentId.toLowerCase(), finishRequestId: finishId.toLowerCase(),
    submitted: { assignmentId, finishId },
    exactAcceptId: explicit?.acceptRequestId.toLowerCase() ?? grokOperationRequestId(`${assignmentId}:${finishId}`, "accept"),
    explicit: explicit && grokReportScope(assignmentId, finishId, explicit.reportRequestId),
  };
}

type ReplyRequest = ReturnType<typeof grokReplyRequest>;

function shortReplyScope(request: ReplyRequest, priorAcceptId?: string, recordedFinishId?: string) {
  const { assignmentId, finishRequestId, submitted } = request;
  const assignments = new Set([assignmentId, submitted.assignmentId, assignmentId.toUpperCase()]);
  const finishes = new Set([finishRequestId, submitted.finishId, finishRequestId.toUpperCase()]);
  if (recordedFinishId) {
    finishes.add(recordedFinishId);
    if (assignmentId === finishRequestId) assignments.add(recordedFinishId);
  }
  for (const assignment of assignments) {
    for (const finish of finishes) {
      const key = `${assignment}:${finish}`;
      const acceptRequestId = grokOperationRequestId(key, "accept");
      if (priorAcceptId && priorAcceptId !== acceptRequestId) continue;
      const report = grokReportScope(assignment, finish, grokOperationRequestId(key, "report"));
      return { acceptRequestId, report, legacyFinishId: finish !== finishRequestId ? finish : undefined };
    }
  }
}

export async function resolveGrokReplyReceipts(db: Db, companyId: string, request: ReplyRequest, settledReportDigest?: string) {
  const action = sql<string>`${operations.command}->>'action'`;
  const rows = await db.select({
    id: operations.requestId, status: operations.status, action, digest: operations.digest,
    originalId: sql<string>`${operations.command}->>'requestId'`,
    outcome: settledReportDigest ? operations.outcome : sql<null>`null`,
  }).from(operations).where(and(
    eq(operations.companyId, companyId), eq(operations.assignmentId, request.assignmentId),
    settledReportDigest ? eq(operations.status, "completed") : undefined,
    or(
      and(eq(action, "accept"), or(sql`${operations.status} <> 'rejected'`, eq(operations.requestId, request.exactAcceptId))),
      and(eq(action, "finish"), eq(operations.requestId, request.finishRequestId)),
      settledReportDigest ? and(eq(action, "tool"), eq(operations.digest, settledReportDigest),
        sql`${operations.outcome}->'result'->>'accepted' = 'true'`) : undefined,
    ),
  )).orderBy(operations.requestId).limit(4);
  const accepts = rows.filter(row => row.action === "accept" && row.status !== "rejected");
  if (rows.length > 3 || accepts.length > 1) throw conflict("Ambiguous receipts. Check the original operations.");
  const accept = accepts[0] ?? rows.find(row => row.action === "accept" && row.id === request.exactAcceptId);
  const finish = rows.find(row => row.action === "finish");
  if (finish && finish.originalId?.toLowerCase() !== request.finishRequestId) throw conflict("Check the original finish receipt.");
  const ids = request.explicit
    ? { acceptRequestId: request.exactAcceptId, report: request.explicit, legacyFinishId: undefined }
    : shortReplyScope(request, accept?.id, finish?.originalId);
  if (!ids || (accept && accept.id !== ids.acceptRequestId)) {
    throw conflict("Retry the compact chat reply with the original acceptance request ID.");
  }
  const { reportRequestId, finishRequestId } = ids.report;
  if (new Set([ids.acceptRequestId, reportRequestId, finishRequestId]).size !== 3) {
    throw conflict("Use distinct accept, report, and finish request IDs.");
  }
  const reported = rows.find(row => row.action === "tool" && row.id === reportRequestId);
  return { acceptRequestId: ids.acceptRequestId, scope: { ...ids.report, legacyFinishId: ids.legacyFinishId },
    accept, reported, finish };
}
