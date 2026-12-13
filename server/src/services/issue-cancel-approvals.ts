import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { approvals, issueApprovals, issues, type Db } from "@paperclipai/db";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { approvalRecords } from "./approvals.js";
import { logActivity } from "./activity-log.js";

export const CANCELLED_ISSUE_APPROVAL_NOTE = "Withdrawn because the linked task was cancelled.";

export async function cancelApprovalsForCancelledIssue(
  db: Db,
  issue: { id: string; companyId: string },
  actor: { agentId: string | null; userId: string | null },
) {
  const open = await db.select({ id: approvals.id, type: approvals.type }).from(approvals)
    .innerJoin(issueApprovals, and(eq(issueApprovals.approvalId, approvals.id), eq(issueApprovals.companyId, approvals.companyId)))
    .where(and(
      eq(approvals.companyId, issue.companyId),
      eq(issueApprovals.issueId, issue.id),
      inArray(approvals.status, resolvableApprovalStatuses),
      ne(approvals.type, "hire_agent"),
      sql`not exists (select 1 from ${issueApprovals} other
        inner join ${issues} on ${issues.id} = other.issue_id
        where other.approval_id = ${approvals.id} and other.issue_id <> ${issue.id}
          and ${issues.status} <> 'cancelled')`,
    ));
  const records = approvalRecords(db);
  const cancelled: Array<typeof approvals.$inferSelect> = [];
  for (const row of open) {
    const approval = await records.cancel(row.id, CANCELLED_ISSUE_APPROVAL_NOTE);
    if (!approval) continue;
    cancelled.push(approval);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.agentId ? "agent" : actor.userId ? "user" : "system",
      actorId: actor.agentId ?? actor.userId ?? "issue_service",
      agentId: actor.agentId,
      action: "approval.cancelled",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type, reason: CANCELLED_ISSUE_APPROVAL_NOTE, linkedIssueIds: [issue.id], source: "issue.status_transition.issue_cancelled" },
    });
  }
  return cancelled;
}
