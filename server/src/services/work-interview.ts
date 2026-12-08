import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { authUsers, issueThreadInteractions, userCompanyPreferences, type Db, type issues } from "@paperclipai/db";
import { ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, questionSetToAskUserQuestionsPayload, type AskUserQuestionsAnswer, type AskUserQuestionsInteraction, type AskUserQuestionsResult } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { hasWorkIdentityClue } from "./work-interview-fallback.js";
import { interviewSearchProvider, searchPublicWork } from "./work-interview-search.js";
import { dashboardInterviewPayload, saveInterviewDashboard } from "./work-interview-dashboard.js";
import { persistActivity } from "./activity-log.js";

export const WORK_PROFILE_CHAT = "work_profile_chat";
export function isWorkInterviewChat(kind: string) {
  return kind === "onboarding_chat" || kind === WORK_PROFILE_CHAT;
}

const WORK_LOOKUP_KEY = "work-lookup:";
const WORK_PROFILE_KEY = "work-profile:";
const profileLimit = 3000;

export function workInterviewCard(key: string | null | undefined) {
  if (key?.startsWith(WORK_LOOKUP_KEY)) return "lookup";
  if (key?.startsWith("work-dashboard:")) return "dashboard";
  if (key?.startsWith(WORK_PROFILE_KEY)) return "profile";
  return null;
}

export function interviewQuestionPayload(kind: "lookup" | "profile" | "dashboard", draft?: string | null, responsibility?: string | null) {
  if (kind === "dashboard") return dashboardInterviewPayload(draft, responsibility);
  if (kind === "lookup") {
    return questionSetToAskUserQuestionsPayload({
      schema: "paperclip.question_set.v1",
      title: "How would you like to start?",
      questions: [{
        id: "work_lookup", prompt: "May I use your signup email and name with public search services to look up your work?",
        answerMode: "single_select", required: true, options: [
          { id: "lookup", label: "Look up my work" },
          { id: "manual", label: "I’ll tell you about my work" },
        ],
      }],
    });
  }
  return questionSetToAskUserQuestionsPayload({
    schema: "paperclip.question_set.v1", title: "Review your work profile", submitLabel: "Save profile",
    questions: [{
      id: "work_profile", prompt: "What should your agents remember about your work in this company?",
      helpText: "Edit the summary before saving. Clear the text to remove your saved profile, or cancel to keep it as it is.",
      answerMode: "text", required: false, initialText: (draft ?? "").slice(0, profileLimit),
      textValidation: { maxLength: profileLimit },
    }],
  });
}

export async function readWorkProfile(db: Db, companyId: string, userId: string) {
  const [row] = await db.select({ profile: userCompanyPreferences.workProfile }).from(userCompanyPreferences)
    .where(and(eq(userCompanyPreferences.companyId, companyId), eq(userCompanyPreferences.userId, userId)));
  return row?.profile ?? null;
}

// Called only inside the winning answer transaction, using the locked chat, the
// resolver's identity and the server-rendered form. Signed-in identity never
// appears on an unanswered form or a manual-interview receipt.
export async function applyWorkInterviewAnswer(db: Db, input: {
  kind: "lookup" | "profile" | "dashboard"; companyId: string; userId: string;
  ownerUserId: string | null; agentId: string | null; createdByAgentId: string | null;
  answers: AskUserQuestionsAnswer[];
}) {
  if (input.ownerUserId !== input.userId || !input.agentId || input.createdByAgentId !== input.agentId) {
    throw forbidden("Only the owner of this private chat can answer the work interview");
  }
  if (input.kind === "dashboard") return saveInterviewDashboard(db, input.companyId, input.userId, input.agentId, input.answers);
  if (input.kind !== "profile") return;
  const answer = input.answers.find(entry => entry.questionId === "work_profile");
  // An intentionally blank field clears the profile. A missing answer can
  // also come from an old client that never rendered the editable field.
  if (!answer) throw unprocessable("Submit the work profile field or cancel the review");
  const profile = answer.otherText?.trim() || null;
  if (profile && profile.length > profileLimit) throw unprocessable("Work profile is too long");
  await db.insert(userCompanyPreferences).values({ companyId: input.companyId, userId: input.userId, workProfile: profile })
    .onConflictDoUpdate({
      target: [userCompanyPreferences.companyId, userCompanyPreferences.userId],
      set: { workProfile: profile, updatedAt: new Date() },
    });
  await persistActivity(db, {
    companyId: input.companyId, actorType: "user", actorId: input.userId, action: profile ? "work_profile.saved" : "work_profile.cleared",
    entityType: "user_preference", entityId: input.userId,
  });
}

async function researchWorkForAnswer(db: Db, userId: string): Promise<NonNullable<AskUserQuestionsResult["workLookup"]>> {
  const provider = interviewSearchProvider();
  const [identity] = await db.select({ name: authUsers.name, email: authUsers.email }).from(authUsers)
    .where(eq(authUsers.id, userId));
  if (!identity?.email) return { kind: "unavailable", text: "No signup email is available. Continue the manual interview." };
  if (!provider) return { kind: "signup_identity", text: JSON.stringify(identity) };
  const query = `Public professional profile, workplace and role for ${JSON.stringify(identity.name)} with work email ${JSON.stringify(identity.email)}`;
  const evidence = await searchPublicWork(query, provider);
  if (evidence && hasWorkIdentityClue(evidence, identity)) return { kind: "sources", text: evidence, subject: identity };
  return { kind: "no_sources", text: evidence ?? "", subject: identity,
    fallbackReason: evidence ? "Search results contained no matching name, email or workplace domain." : "Public search returned no evidence." };
}


// The system welcome and a later agent-authored lookup question have different authors
// and answer IDs. Both must belong to the signed-in owner's private conversation.
export function interviewLookupTrigger(
  issue: Pick<typeof issues.$inferSelect, "id" | "originKind" | "conversationAgentId">,
  card: Pick<AskUserQuestionsInteraction, "idempotencyKey" | "createdByAgentId" | "createdByUserId">,
  answers: AskUserQuestionsAnswer[],
) {
  if (issue.originKind === "onboarding_chat" && !card.createdByAgentId && !card.createdByUserId
      && card.idempotencyKey === ONBOARDING_WELCOME_CHOICE_KEY_PREFIX + issue.id
      && answers.some(a => a.questionId === "what_next" && a.optionIds.includes("interview"))) return "welcome";
  if (issue.conversationAgentId && card.createdByAgentId === issue.conversationAgentId
      && workInterviewCard(card.idempotencyKey) === "lookup"
      && answers.some(a => a.questionId === "work_lookup" && a.optionIds.includes("lookup"))) return "lookup";
  return null;
}

// The question outbox owns the delivery lease. A lost race to a manual answer
// never sends an email. A retry after evidence was saved reuses the receipt.
export async function completeInterviewLookup(db: Db, issue: typeof issues.$inferSelect, card: AskUserQuestionsInteraction) {
  const result = card.result;
  if (!result || result.workLookup || card.status !== "answered" || !issue.conversationUserId
      || issue.companyId !== card.companyId || issue.id !== card.issueId || !isWorkInterviewChat(issue.originKind)
      || issue.visibility !== "private" || issue.originId !== issue.conversationUserId
      || issue.conversationUserId !== card.resolvedByUserId || card.resolvedByAgentId || card.resolvedByRunId
      || !issue.conversationAgentId) return;
  const trigger = interviewLookupTrigger(issue, card, result.answers);
  if (!trigger) return;
  const currentConsent = trigger === "welcome" || isDeepStrictEqual(card.payload.questionSet, interviewQuestionPayload("lookup").questionSet);
  const evidence = currentConsent ? await researchWorkForAnswer(db, issue.conversationUserId)
    : { kind: "unavailable" as const, text: "The lookup consent wording has changed. Continue manually or offer the current lookup card." };
  await db.update(issueThreadInteractions).set({ result: { ...result, workLookup: evidence } })
    .where(and(eq(issueThreadInteractions.id, card.id), eq(issueThreadInteractions.companyId, card.companyId),
      eq(issueThreadInteractions.status, "answered"), sql`${issueThreadInteractions.result}->'workLookup' is null`));
}
