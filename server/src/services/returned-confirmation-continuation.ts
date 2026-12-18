import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

/**
 * An agent-run confirmation accepted or rejected on a reviewed task returns
 * the task to its creator as todo. Its continuation may start the task from
 * todo, like an unstarted task question answer.
 *
 * Reads only server-owned rows: the interaction must be a confirmation on
 * this task that a run asked (sourceRunId) and the creating agent asked for
 * (createdByAgentId), and the task must be assigned back to that agent after
 * having started. A confirmation that no run asked keeps the stricter rule:
 * a stray card must not start a task that never ran.
 */
export async function isReturnedConfirmationContinuation(
  db: Db,
  input: { companyId: string; issueId: string; interactionId: unknown },
): Promise<boolean> {
  const interactionId = typeof input.interactionId === "string" ? input.interactionId : null;
  if (!interactionId || !isUuidLike(interactionId)) return false;
  const rows = await db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(
      eq(issues.id, issueThreadInteractions.issueId),
      eq(issues.companyId, issueThreadInteractions.companyId),
    ))
    .where(and(
      eq(issueThreadInteractions.id, interactionId),
      eq(issueThreadInteractions.companyId, input.companyId),
      eq(issueThreadInteractions.issueId, input.issueId),
      inArray(issueThreadInteractions.kind, ["request_confirmation", "request_checkbox_confirmation"]),
      inArray(issueThreadInteractions.status, ["accepted", "rejected"]),
      isNotNull(issueThreadInteractions.createdByAgentId),
      isNotNull(issueThreadInteractions.sourceRunId),
      eq(issues.assigneeAgentId, issueThreadInteractions.createdByAgentId),
      eq(issues.status, "todo"),
      isNotNull(issues.startedAt),
    ))
    .limit(1);
  return rows.length > 0;
}
