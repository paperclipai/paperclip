import { and, asc, eq, gt, inArray, isNull, isNotNull, lte, or, sql } from "drizzle-orm";
import { inUuidArray, textAsUuid } from "../database-id-filter.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { unionAll } from "drizzle-orm/pg-core";
import { issueThreadInteractions, toolActionRequests, toolInvocations, type Db } from "@paperclipai/db";
import { notifyToolReviewChange, writeToolReviewChange } from "./tool-review-work-notifications.js";
import { TOOL_APPROVAL_CONNECTION_REQUIRED } from "./tool-approval-connection.js";

export function toolReviewExpiryService(db: Db, onExpired: (input: {
  actionRequestId: string;
  invocationId: string;
  status: "expired";
  errorCode: string;
  errorMessage: string;
}) => Promise<void>, onCardsExpired: (rows: { actionRequestId: string; invocationId: string; interactionId: string }[],
  scope: { companyId: string; issueId: string }) => Promise<void>) {
  const pending = eq(toolActionRequests.status, "pending");
  const waiting = and(eq(toolActionRequests.status, "approved"),
    sql`exists (select 1 from ${toolInvocations} where ${toolInvocations.id} = ${toolActionRequests.invocationId}
      and ${toolInvocations.companyId} = ${toolActionRequests.companyId}
      and ${toolInvocations.status} = 'awaiting_approval' and ${toolInvocations.startedAt} is null
      and ${toolInvocations.errorCode} = ${TOOL_APPROVAL_CONNECTION_REQUIRED})`);
  const eligible = or(pending, waiting);
  return {
    async next(): Promise<number | null> {
      const earliest = (condition: typeof pending | typeof waiting) => db.select({
        at: sql<string | Date | null>`min(${toolActionRequests.expiresAt})`.as("at"),
      }).from(toolActionRequests).where(condition);
      const candidates = unionAll(earliest(pending), earliest(waiting)).as("review_deadlines");
      const [row] = await db.select({ at: sql<string | Date | null>`min(${candidates.at})` }).from(candidates);
      return row?.at == null ? null : new Date(row.at).getTime();
    },
    async expirePending(input: {
      companyId: string; issueId: string; agentId: string; providerType: string; toolNames: string[];
      matches: (row: { signedArguments: string | null; invocationId: string; toolName: string }) => boolean;
      errorCode: string; errorMessage: string;
    }) {
      const { companyId, issueId, agentId, errorCode, errorMessage } = input;
      const candidates = await db.select({
          interactionId: issueThreadInteractions.id,
          actionRequestId: toolActionRequests.id, invocationId: toolInvocations.id,
          signedArguments: toolActionRequests.signedArguments, toolName: toolInvocations.toolName,
        }).from(toolActionRequests)
          .innerJoin(toolInvocations, eq(toolInvocations.id, toolActionRequests.invocationId))
          .innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, toolActionRequests.interactionId))
          .where(and(
            pending, eq(toolActionRequests.companyId, companyId), eq(toolActionRequests.issueId, issueId),
            eq(toolActionRequests.requestedByAgentId, agentId), isNull(toolActionRequests.approvalId),
            eq(toolInvocations.companyId, companyId), eq(toolInvocations.issueId, issueId),
            eq(toolInvocations.agentId, agentId), eq(toolInvocations.providerType, input.providerType),
            inArray(toolInvocations.toolName, input.toolNames), eq(toolInvocations.status, "awaiting_approval"),
            eq(toolInvocations.approvalState, "pending"),
            eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
            eq(issueThreadInteractions.kind, "request_confirmation"), eq(issueThreadInteractions.status, "pending"),
            eq(issueThreadInteractions.sourceRunId, toolInvocations.runId),
            eq(toolActionRequests.id, textAsUuid(sql`${issueThreadInteractions.payload}->'toolAction'->>'actionRequestId'`)),
          )).orderBy(asc(issueThreadInteractions.id));
      const matches = candidates.filter(input.matches);
      if (!matches.length) return;
      const cards = matches.map(row => row.interactionId);
      const now = new Date();
      await db.transaction(async tx => {
        // Match human decision order. Roll back the batch if a decision won the race.
        const locked = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
          .where(and(inUuidArray(issueThreadInteractions.id, cards), eq(issueThreadInteractions.companyId, companyId),
            eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.status, "pending")))
          .orderBy(asc(issueThreadInteractions.id)).for("update");
        if (locked.length !== matches.length) throw new Error("Review cards changed during expiry");
        await notifyToolReviewChange(tx, companyId);
        await notifyChatRunMilestones(tx, { companyId, issueId });
        const requests = await tx.update(toolActionRequests).set(expiredRequest(now))
          .where(and(pending, eq(toolActionRequests.companyId, companyId), eq(toolActionRequests.issueId, issueId),
            eq(toolActionRequests.requestedByAgentId, agentId), isNull(toolActionRequests.approvalId),
            inUuidArray(toolActionRequests.interactionId, cards),
            inUuidArray(toolActionRequests.id, matches.map(row => row.actionRequestId))))
          .returning({ id: toolActionRequests.id });
        if (requests.length !== matches.length) throw new Error("Review requests changed during expiry");
        const invocations = await tx.update(toolInvocations).set(expiredInvocation(now, errorCode, errorMessage))
          .where(and(eq(toolInvocations.companyId, companyId), eq(toolInvocations.status, "awaiting_approval"),
            eq(toolInvocations.approvalState, "pending"),
            inUuidArray(toolInvocations.id, matches.map(row => row.invocationId))))
          .returning({ id: toolInvocations.id });
        if (invocations.length !== matches.length) throw new Error("Review invocations changed during expiry");
        await tx.update(issueThreadInteractions).set({
          status: "expired", resolvedAt: now, updatedAt: now,
          result: { version: 1, outcome: "stale_target", toolAction: {
            version: 1, status: "expired", errorCode, errorMessage, resultSummary: null, updatedAt: now.toISOString(),
          } } as NonNullable<typeof issueThreadInteractions.$inferInsert.result>,
        }).where(and(eq(issueThreadInteractions.companyId, companyId), inUuidArray(issueThreadInteractions.id, cards)));
      });
      await onCardsExpired(matches, { companyId, issueId });
    },
    sweep,
    sweepForCompany: (companyId: string) => sweep(new Date(), companyId, 1),
    async deadlines(companyId?: string) {
      // Keep the pending-only predicate in its own branch so PostgreSQL can
      // still read one entry from the partial deadline index on large backlogs.
      const deadlines = (condition: typeof pending | typeof waiting) => companyId === undefined
        ? db.select({ companyId: toolActionRequests.companyId,
          at: sql<string | Date>`min(${toolActionRequests.expiresAt})`.as("at") })
          .from(toolActionRequests).where(and(condition, isNotNull(toolActionRequests.expiresAt))).groupBy(toolActionRequests.companyId)
        : db.select({ companyId: toolActionRequests.companyId,
          at: sql<string | Date>`${toolActionRequests.expiresAt}`.as("at") })
          .from(toolActionRequests).where(and(condition, isNotNull(toolActionRequests.expiresAt), eq(toolActionRequests.companyId, companyId)))
          .orderBy(asc(toolActionRequests.expiresAt)).limit(1);
      const candidates = unionAll(deadlines(pending), deadlines(waiting)).as("review_deadlines");
      const rows = await db.select({ companyId: candidates.companyId,
        at: sql<string | Date>`min(${candidates.at})` }).from(candidates).groupBy(candidates.companyId);
      return rows.map(row => ({ companyId: row.companyId, dueAt: new Date(row.at).getTime() }));
    },
  };
  async function sweep(now = new Date(), companyId?: string, maxPages = Infinity) {
    let cursor: string | undefined;
    let scanned = 0;
    for (let page = 0; page < maxPages; page++) {
      const rows = await db.select().from(toolActionRequests).where(and(
        eligible, lte(toolActionRequests.expiresAt, now),
        cursor ? gt(toolActionRequests.id, cursor) : undefined,
        companyId === undefined ? undefined : eq(toolActionRequests.companyId, companyId),
      )).orderBy(asc(toolActionRequests.id)).limit(100);
      for (const row of rows) {
        const errorCode = "action_expired";
        const errorMessage = row.status === "approved" ? "The action deadline passed before execution."
          : "The approval request expired before a decision.";
        const changed = await writeToolReviewChange(db, row.companyId, async tx => {
          const [updated] = await tx.update(toolActionRequests)
            .set(expiredRequest(now)).where(and(
              eq(toolActionRequests.id, row.id), eq(toolActionRequests.status, row.status),
              eq(toolActionRequests.updatedAt, row.updatedAt),
            )).returning({ id: toolActionRequests.id });
          if (!updated) return false;
          await tx.update(toolInvocations).set(expiredInvocation(now, errorCode, errorMessage)).where(eq(toolInvocations.id, row.invocationId));
          return true;
        });
        if (changed) await onExpired({ actionRequestId: row.id, invocationId: row.invocationId,
          status: "expired", errorCode, errorMessage });
      }
      scanned += rows.length;
      if (rows.length < 100) break;
      cursor = rows[rows.length - 1].id;
    }
    return { scanned };
  }
}

function expiredRequest(now: Date) {
  return { status: "expired", resolvedAt: now, updatedAt: now } as const;
}

function expiredInvocation(now: Date, errorCode: string, errorMessage: string) {
  return { status: "failed", approvalState: "expired", errorCode, errorMessage, completedAt: now, updatedAt: now } as const;
}
