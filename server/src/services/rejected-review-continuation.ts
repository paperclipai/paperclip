import { and, eq, inArray, sql } from "drizzle-orm";
import { issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

export type RejectedReviewState = { statusVersion: number };

export async function rejectedReviewContinuationState(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; agentId: string; context: unknown },
): Promise<RejectedReviewState | null> {
  const context = input.context && typeof input.context === "object" && !Array.isArray(input.context)
    ? input.context as Record<string, unknown>
    : {};
  const interactionId = typeof context.interactionId === "string" ? context.interactionId : null;
  if (!interactionId || !isUuidLike(interactionId) || context.interactionStatus !== "rejected") return null;
  const [row] = await db
    .select({ statusVersion: issues.statusVersion })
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
      eq(issueThreadInteractions.status, "rejected"),
      eq(issues.status, "todo"),
      eq(issues.assigneeAgentId, input.agentId),
      sql`${issueThreadInteractions.result}->>'rejectedReviewStatusVersion' = ${issues.statusVersion}::text`,
    ))
    .limit(1);
  return row ? { statusVersion: Number(row.statusVersion) } : null;
}
