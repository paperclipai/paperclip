import { and, eq, isNull, sql } from "drizzle-orm";
import { agentWakeupRequests, companies, companyOnboardingSeeds, goals, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { ONBOARDING_CHAT_ORIGIN_KIND, ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, onboardingWelcomeQuestionPayload } from "@paperclipai/shared";
import { issueService } from "./issues.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";

export async function ensureOnboardingChat(db: Db, input: {
  companyId: string; agentId: string; agentName: string; userId: string;
}) {
  const svc = issueService(db);
  const existing = await svc.getConversation(input.companyId, input.agentId, input.userId);
  if (existing) return existing;
  const [company] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, input.companyId));
  const [seed] = await db.select().from(companyOnboardingSeeds).where(eq(companyOnboardingSeeds.companyId, input.companyId));
  const companyGoals = await db.select({ title: goals.title, description: goals.description }).from(goals)
    .where(and(eq(goals.companyId, input.companyId), eq(goals.level, "company")));
  const issue = await svc.create(input.companyId, {
    title: `Chat with ${input.agentName}`,
    description: JSON.stringify({ organization: company?.name, goals: companyGoals,
      initialIdea: seed?.firstTaskTitle, initialDetails: seed?.firstTaskDetails }),
    originKind: ONBOARDING_CHAT_ORIGIN_KIND, originId: input.userId, visibility: "private",
    conversationAgentId: input.agentId, conversationUserId: input.userId,
    assigneeAgentId: input.agentId, createdByUserId: input.userId,
    conversationState: "waiting", status: "in_review",
  });
  await logActivity(db, { companyId: input.companyId, actorType: "user", actorId: input.userId,
    action: "issue.conversation_opened", entityType: "issue", entityId: issue.id,
    details: { agentId: input.agentId, onboarding: true } });
  return issue;
}

/** A typed reply or /new supersedes a welcome that has not started yet. */
export async function onboardingGreetingNeeded(db: Db, issue: {
  id: string; companyId: string; originKind?: string; conversationSessionGeneration: number;
}) {
  if (issue.originKind !== ONBOARDING_CHAT_ORIGIN_KIND || issue.conversationSessionGeneration !== 0) return false;
  const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id), isNull(issueComments.deletedAt),
  )).limit(1);
  return !comment;
}

export async function prepareOnboardingGreeting(db: Db, issueId: string, agentName: string) {
  const publications: ActivityPublication[] = [];
  const receipt = await db.transaction(async tx => {
    const store = tx as unknown as Db;
    const [issue] = await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
    if (!issue?.conversationAgentId || !(await onboardingGreetingNeeded(store, issue))) return { started: false, runId: null };

    const [legacy] = await tx.select({ runId: heartbeatRuns.id }).from(agentWakeupRequests)
      .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
      .where(and(eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.agentId, issue.conversationAgentId),
        eq(agentWakeupRequests.idempotencyKey, `onboarding-chat-greeting:${issue.id}`),
        sql`${agentWakeupRequests.status} in ('pending', 'queued', 'claimed', 'running', 'deferred_issue_execution')`,
        sql`(${heartbeatRuns.id} is null or ${heartbeatRuns.status} in ('queued', 'running'))`)).limit(1);
    if (legacy) return { started: false, runId: legacy.runId };

    const comment = await issueService(db).addComment(issue.id,
      `Welcome to Paperclip! I’m ${agentName}, your first agent teammate.`, {},
      { metadata: { version: 1, sections: [], onboardingWelcomeAgentId: issue.conversationAgentId } }, tx);
    await logActivity(store, {
      companyId: issue.companyId, actorType: "system", actorId: "onboarding",
      action: "issue.comment_added", entityType: "issue", entityId: issue.id,
      details: { commentId: comment.id },
    }, publications);
    await saveWelcomeChoice(store, issue, comment.id, publications);
    return { started: true, runId: null };
  });
  for (const publication of publications) publishActivity(publication);
  return receipt;
}

export async function ensureOnboardingWelcomeChoice(db: Db, issue: { id: string; companyId: string }, welcomeCommentId: string) {
  const publications: ActivityPublication[] = [];
  await saveWelcomeChoice(db, issue, welcomeCommentId, publications);
  for (const publication of publications) publishActivity(publication);
}

async function saveWelcomeChoice(db: Db, issue: { id: string; companyId: string }, welcomeCommentId: string, publications: ActivityPublication[]) {
  await issueThreadInteractionService(db).create(issue, {
    kind: "ask_user_questions",
    idempotencyKey: `${ONBOARDING_WELCOME_CHOICE_KEY_PREFIX}${issue.id}`,
    sourceCommentId: welcomeCommentId,
    resolverPolicy: "human_only",
    continuationPolicy: "wake_assignee",
    title: "Choose a starting point",
    payload: onboardingWelcomeQuestionPayload(),
  }, { systemId: "onboarding" }, {
    async afterInsertInTransaction(tx, row) {
      await logActivity(tx, {
        companyId: row.companyId, actorType: "system", actorId: "onboarding",
        action: "issue.thread_interaction_created", entityType: "issue", entityId: row.issueId,
        details: { interactionId: row.id, interactionKind: row.kind, interactionStatus: row.status },
      }, publications);
    },
  });
}
