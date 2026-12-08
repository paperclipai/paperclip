import { and, eq, sql } from "drizzle-orm";
import { authUsers, issueThreadInteractions, type Db, type issues } from "@paperclipai/db";
import { ONBOARDING_CHAT_ORIGIN_KIND, ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, type AskUserQuestionsInteraction } from "@paperclipai/shared";
import { searchPublicWork } from "./work-interview-search.js";

/** The question delivery lease covers this lookup. Reuse recorded evidence on redelivery. */
export async function completeWelcomeInterviewLookup(db: Db, issue: typeof issues.$inferSelect, card: AskUserQuestionsInteraction) {
  const owner = issue.conversationUserId;
  const result = card.result;
  const privateOwnerChat = owner && issue.conversationAgentId && issue.originKind === ONBOARDING_CHAT_ORIGIN_KIND
    && issue.visibility === "private" && issue.createdByUserId === owner;
  if (!privateOwnerChat || card.companyId !== issue.companyId || card.issueId !== issue.id) return;

  const systemWelcome = !card.createdByUserId && !card.createdByAgentId
    && card.idempotencyKey === ONBOARDING_WELCOME_CHOICE_KEY_PREFIX + issue.id;
  if (!systemWelcome || card.status !== "answered" || card.resolvedByUserId !== owner
    || card.resolvedByAgentId || card.resolvedByRunId || !result || result.workLookup) return;

  const wantsInterview = result.answers.some(answer => answer.questionId === "what_next" && answer.optionIds.includes("interview"));
  if (!wantsInterview) return;

  const [identity] = await db.select({ name: authUsers.name, email: authUsers.email })
    .from(authUsers).where(eq(authUsers.id, owner));
  if (!identity?.email) return;
  const sources = await searchPublicWork(
    `Public professional profile, workplace and role for ${JSON.stringify(identity.name)} with work email ${JSON.stringify(identity.email)}`,
  );
  const workLookup = { sources, name: identity.name, domain: identity.email.split("@").at(-1) ?? "" };
  await db.update(issueThreadInteractions).set({ result: { ...result, workLookup } }).where(and(
    eq(issueThreadInteractions.id, card.id), eq(issueThreadInteractions.companyId, issue.companyId),
    eq(issueThreadInteractions.status, "answered"), sql`${issueThreadInteractions.result}->'workLookup' is null`,
  ));
}
