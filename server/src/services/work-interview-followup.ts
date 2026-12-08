import { workInterviewFallbackSkills } from "./work-interview-fallback.js";
import { and, desc, eq, exists, or, sql } from "drizzle-orm";
import { heartbeatRuns, issues, issueQuestionResponseDeliveries, issueThreadInteractions, type Db } from "@paperclipai/db";
import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { persistActivity } from "./activity-log.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { interviewLookupTrigger, isWorkInterviewChat } from "./work-interview.js";
import { interviewSearchProvider, searchPublicWork } from "./work-interview-search.js";

export const interviewFollowupSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("refine"), query: z.string().trim().min(1).max(500) }),
  z.object({ action: z.literal("fallback"), reason: z.string().trim().min(1).max(300) }),
]);

// Bind the capability to the run woken by this owner's affirmative answer.
// Later chat turns, other agents and generic API keys cannot initiate searches.
export async function followUpWorkLookup(db: Db, scope: {
  companyId: string; issueId: string; agentId: string; runId: string; onBehalfOfUserId?: string | null;
}, input: z.infer<typeof interviewFollowupSchema>) {
  const { companyId, issueId, agentId, runId } = scope;
  const i = issueThreadInteractions;
  const reservation = await db.transaction(async tx => {
    const [row] = await tx.select({ card: i, chat: issues }).from(heartbeatRuns)
      .innerJoin(issues, and(eq(issues.id, issueId), eq(issues.companyId, companyId),
        eq(issues.conversationAgentId, agentId), eq(issues.visibility, "private")))
      .innerJoin(i, and(eq(i.issueId, issueId), eq(i.companyId, companyId),
        or(sql`${i.id}::text = ${heartbeatRuns.contextSnapshot}->>'interactionId'`,
          exists(tx.select({ id: issueQuestionResponseDeliveries.id }).from(issueQuestionResponseDeliveries)
            .where(and(eq(issueQuestionResponseDeliveries.interactionId, i.id), eq(issueQuestionResponseDeliveries.companyId, companyId),
              eq(issueQuestionResponseDeliveries.issueId, issueId), eq(issueQuestionResponseDeliveries.targetRunId, runId))))),
        eq(i.status, "answered"), eq(i.kind, "ask_user_questions")))
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running"), eq(boundRunIssueIdSql(), issueId)))
      .orderBy(desc(i.resolvedAt)).limit(1).for("update", { of: i });
    const cardResult = row?.card.result;
    const result = cardResult && "answers" in cardResult ? cardResult : null;
    const receipt = result?.workLookup;
    if (!row || !result || !receipt?.subject || !["sources", "no_sources"].includes(receipt.kind)
        || !interviewLookupTrigger(row.chat, row.card, result.answers)
        || !isWorkInterviewChat(row.chat.originKind)
        || !row.chat.conversationUserId || row.chat.originId !== row.chat.conversationUserId
        || row.card.resolvedByUserId !== row.chat.conversationUserId || row.card.resolvedByAgentId || row.card.resolvedByRunId
        || (scope.onBehalfOfUserId && scope.onBehalfOfUserId !== row.chat.conversationUserId)) {
      throw forbidden("An opted-in private work lookup is required for this run");
    }

    if (input.action === "refine") {
      if (receipt.fallbackReason) throw conflict("The lookup has already moved to the fallback");
      if (receipt.refinement) {
        if (receipt.refinement.query !== input.query) throw conflict("The refinement has already been used");
        if (receipt.refinement.text === undefined) throw conflict("The refinement is in progress");
        return { action: "cached" as const, text: receipt.refinement.text };
      }
    } else if (receipt.fallbackReason) {
      return { action: "fallback" as const };
    }

    const updated = input.action === "refine" ? { ...receipt, refinement: { query: input.query } }
      : { ...receipt, fallbackReason: input.reason };
    await tx.update(i).set({ result: { ...result, workLookup: updated } }).where(eq(i.id, row.card.id));
    await persistActivity(tx as unknown as Db, { companyId, actorType: "agent", actorId: agentId, agentId, runId,
      action: "work_lookup." + input.action, entityType: "issue", entityId: issueId, issueId });
    return { action: input.action, cardId: row.card.id };
  });

  if (reservation.action === "fallback") return workInterviewFallbackSkills();
  if (reservation.action === "cached") return { text: reservation.text };
  if (input.action !== "refine") throw conflict("Unexpected lookup action");
  const provider = interviewSearchProvider();
  const text = provider ? await searchPublicWork(input.query, provider) : null;
  await db.update(i).set({ result: sql`jsonb_set(${i.result}, '{workLookup,refinement,text}', ${JSON.stringify(text)}::jsonb)` })
    .where(and(eq(i.id, reservation.cardId), eq(i.companyId, companyId)));
  return { text };
}
