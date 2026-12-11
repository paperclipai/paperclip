import { readOnboardingWelcomeAnswer } from "../services/onboarding-interview.js";
import * as interviewSearch from "../services/work-interview-search.js";
import { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import request from "supertest";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyOnboardingSeeds, goals, heartbeatRuns, issueComments, issueThreadInteractions, issues, projects } from "@paperclipai/db";
import { onboardingChatRoutes } from "../routes/onboarding-chat.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { documentService } from "../services/documents.js";
import { ONBOARDING_CHAT_GREETING_REASON } from "../services/onboarding-chat-prompt.js";
import { prepareConversationTurn, settleConversationTurn } from "../services/agent-conversations.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { describeEmbeddedPostgres, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("onboarding chat", () => {
  const ctx = useEmbeddedPostgres("onboarding-chat");
  async function setup() {
    const owner = await seedCompanyWithBoardAccess(ctx.db, "New company");
    await ctx.db.insert(authUsers).values({ id: owner.userId, name: "Owner", email: `${owner.userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    const [agent] = await ctx.db.insert(agents).values({ companyId: owner.companyId, name: "Ada", role: "ceo", status: "idle", adapterType: "process" }).returning();
    const app = routeApp(ctx.db, owner.actor, onboardingChatRoutes);
    const path = `/api/companies/${owner.companyId}/chats/${agent.id}/onboarding`;
    return { ...owner, agent, app, path };
  }

  it("keeps chats out of the task sequence, including repeated and concurrent onboarding opens", async () => {
    const { companyId, app, path } = await setup();
    const opened = await Promise.all([request(app).post(path), request(app).post(path)]);
    for (const response of opened) {
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ identifier: null, issueNumber: null });
    }
    const [colleague] = await ctx.db.insert(agents).values({ companyId, name: "Grace", role: "engineer", status: "idle", adapterType: "process" }).returning();
    const secondChat = await request(app).post(`/api/companies/${companyId}/chats/${colleague.id}/onboarding`);
    expect(secondChat.status).toBe(200);
    expect(secondChat.body).toMatchObject({ identifier: null, issueNumber: null });
    const [company] = await ctx.db.select().from(companies).where(eq(companies.id, companyId));
    expect(company.issueCounter).toBe(0);
    const tasks = await Promise.all(Array.from({ length: 3 }, (_, index) =>
      issueService(ctx.db).create(companyId, { title: `Accepted task ${index}`, status: "backlog" }),
    ));
    expect(tasks.map(task => task.issueNumber).sort()).toEqual([1, 2, 3]);
    expect(tasks.map(task => task.identifier).sort()).toEqual([1, 2, 3].map(number => `${company.issuePrefix}-${number}`));
  });

  it("opens one owner-bound chat with signup context, zero execution tasks, zero projects, and no early wake", async () => {
    const { companyId, userId, agent, app, path } = await setup();
    await ctx.db.insert(goals).values({ companyId, title: "Launch a robotics newsletter", level: "company", status: "active" });
    await ctx.db.insert(companyOnboardingSeeds).values({ companyId, revision: "one", firstTaskTitle: "Draft an editorial plan", firstTaskDetails: "One page" });
    const [first, retry] = await Promise.all([request(app).post(path), request(app).post(path)]);
    expect(first.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(first.body).toMatchObject({ conversationAgentId: agent.id, conversationUserId: userId,
      originKind: "onboarding_chat", projectId: null, parentId: null });
    expect(JSON.parse(first.body.description)).toMatchObject({ initialIdea: "Draft an editorial plan", initialDetails: "One page",
      goals: [{ title: "Launch a robotics newsletter" }] });
    expect(await issueService(ctx.db).list(companyId)).toEqual([]);
    expect(await ctx.db.select().from(projects).where(eq(projects.companyId, companyId))).toHaveLength(0);
    const greetings = await Promise.all([request(app).post(`${path}/greeting`), request(app).post(`${path}/greeting`)]);
    for (const response of greetings) expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(greetings.map(r => r.body.started).sort()).toEqual([false, true]);
    const comments = await ctx.db.select().from(issueComments).where(eq(issueComments.issueId, first.body.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ authorType: "system", createdByRunId: null,
      metadata: { onboardingWelcomeAgentId: agent.id },
      body: "Welcome to Paperclip! I’m Ada, your first agent teammate." });
    const cards = await issueThreadInteractionService(ctx.db).listForIssue(first.body.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ sourceCommentId: comments[0].id, continuationPolicy: "wake_assignee", addresseeUserId: userId });
    expect(await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agent.id))).toEqual([]);
    expect(await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id))).toEqual([]);
  });

  it("respects company access, keeps another person's chat private, and skips a welcome after a user reply", async () => {
    const { companyId, app, path, actor } = await setup();
    const opened = await request(app).post(path);
    const stranger = routeApp(ctx.db, { ...actor, companyIds: [], memberships: [] }, onboardingChatRoutes);
    expect((await request(stranger).post(path)).status).toBe(403);
    const colleague = routeApp(ctx.db, { ...actor, userId: "another-person" }, onboardingChatRoutes);
    expect((await request(colleague).post(`${path}/greeting`)).status).toBe(404);
    await issueService(ctx.db).addComment(opened.body.id, "Interview me", { userId: actor.userId });
    expect((await request(app).post(`${path}/greeting`)).body.started).toBe(false);
    expect(await ctx.db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(1);
  });

  it.each(["message", "new session"])("skips a queued welcome superseded by a %s before dispatch", async superseding => {
    const { companyId, agent, userId, app, path } = await setup();
    const opened = await request(app).post(path);
    const [receipt] = await ctx.db.insert(agentWakeupRequests).values({ companyId, agentId: agent.id,
      source: "on_demand", reason: ONBOARDING_CHAT_GREETING_REASON, status: "pending" }).returning();
    const [run] = await ctx.db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "queued",
      wakeupRequestId: receipt.id, contextSnapshot: { issueId: opened.body.id, wakeReason: ONBOARDING_CHAT_GREETING_REASON } }).returning();
    if (superseding === "message") await issueService(ctx.db).addComment(opened.body.id, "Interview me", { userId });
    else await ctx.db.update(issues).set({ conversationSessionGeneration: 1 }).where(eq(issues.id, opened.body.id));
    const deps = createHeartbeatQueueTestDependencies(ctx.db);
    deps.getAgent.mockResolvedValue(agent);
    const queue = createHeartbeatQueue(ctx.db, deps);
    expect(await queue.claimQueuedRun(run)).toBeNull();
    expect((await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0])
      .toMatchObject({ status: "cancelled", startedAt: null, errorCode: "onboarding_welcome_superseded" });
    expect(deps.setWakeupStatus).toHaveBeenCalledWith(receipt.id, "skipped", expect.anything());
    expect(deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }));
    expect(deps.executeRun).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps a reply sent during the welcome actionable (reply=%s)", async hasReply => {
    const { app, path, companyId, agent, userId } = await setup();
    const opened = await request(app).post(path);
    const [run] = await ctx.db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "running",
      contextSnapshot: { issueId: opened.body.id, wakeReason: ONBOARDING_CHAT_GREETING_REASON } }).returning();
    const prepared = await prepareConversationTurn(ctx.db, run);
    if (hasReply) await issueService(ctx.db).addComment(opened.body.id, "Interview me", { userId });
    const welcome = await issueService(ctx.db).addComment(opened.body.id, "Welcome!", { agentId: agent.id, runId: run.id });
    expect(await settleConversationTurn(ctx.db, { ...run, status: "succeeded", contextSnapshot: prepared.context })).toBe(true);
    const current = await issueService(ctx.db).getById(opened.body.id);
    expect(current?.conversationState).toBe(hasReply ? "active" : "waiting");
    expect(await settleConversationTurn(ctx.db, { ...run, status: "succeeded", contextSnapshot: prepared.context })).toBe(true);
    const [card, ...duplicates] = (await issueThreadInteractionService(ctx.db).listForIssue(current!.id))
      .filter(interaction => interaction.kind === "ask_user_questions");
    expect(duplicates).toEqual([]);
    if (hasReply) {
      expect(card).toBeUndefined();
    } else {
      expect(card).toMatchObject({ sourceCommentId: welcome.id, addresseeUserId: userId,
        status: "pending", continuationPolicy: "wake_assignee", payload: { questions: [{ options: [
          { id: "interview", label: "Interview me about my goals" },
          { id: "show_capabilities", label: "Tell me what Paperclip can do" },
          { id: "do_task", label: "Help me accomplish a task" },
        ] }, { id: "task_description", required: false }] } });
    }
  });

  it("requires a description for task help and upgrades an older pending card on submit", async () => {
    const { app, path, userId, agent } = await setup();
    const opened = await request(app).post(path);
    await request(app).post(`${path}/greeting`).expect(200);
    const chat = (await issueService(ctx.db).getById(opened.body.id))!;
    const svc = issueThreadInteractionService(ctx.db);
    const [card] = await svc.listForIssue(chat.id);
    if (card?.kind !== "ask_user_questions" || !card.payload.questionSet) throw new Error("Missing welcome question");
    const legacy = { ...card.payload, questions: card.payload.questions.slice(0, 1),
      questionSet: { ...card.payload.questionSet, questions: card.payload.questionSet.questions.slice(0, 1) } };
    await ctx.db.update(issueThreadInteractions).set({ payload: legacy }).where(eq(issueThreadInteractions.id, card.id));
    const choice = { questionId: "what_next", optionIds: ["do_task"] };
    const details = (otherText: string) => ({ questionId: "task_description", optionIds: [], otherText });
    await expect(svc.answerQuestions(chat, card.id, { answers: [choice, details("  ")] }, { userId })).rejects.toThrow("Describe your task");
    expect((await svc.listForIssue(chat.id))[0]?.status).toBe("pending");
    expect(await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agent.id))).toEqual([]);
    const answers = [choice, details("Draft a launch checklist")];
    const saved = await svc.answerQuestions(chat, card.id, { answers }, { userId });
    expect(saved).toMatchObject({ status: "answered", result: { answers } });
  });

  it("keeps a suggestion as chat context until acceptance creates its standalone task once", async () => {
    const { app, path, companyId, agent, userId } = await setup();
    const opened = await request(app).post(path);
    const chat = (await issueService(ctx.db).getById(opened.body.id))!;
    const interactions = issueThreadInteractionService(ctx.db);
    const plan = "Goal: launch a newsletter. Done: a one-page editorial plan with three topics and a publishing schedule.";
    const proposal = await interactions.create(chat, { kind: "suggest_tasks", idempotencyKey: "editorial-plan",
      payload: { version: 1, tasks: [{ clientKey: "plan", title: "Draft the editorial plan", description: plan,
        initialPlan: plan, assigneeAgentId: agent.id }] } }, { userId });
    expect(await issueService(ctx.db).list(companyId)).toEqual([]);
    expect(await ctx.db.select().from(projects).where(eq(projects.companyId, companyId))).toHaveLength(0);
    const accepted = await interactions.acceptInteraction(chat, proposal.id, {}, { userId });
    expect(accepted.createdIssues).toHaveLength(1);
    const [task] = await issueService(ctx.db).list(companyId);
    expect(task).toMatchObject({ title: "Draft the editorial plan", parentId: null, assigneeAgentId: agent.id, issueNumber: 1 });
    expect((await documentService(ctx.db).getIssueDocumentByKey(task.id, "plan"))?.body).toBe(plan);
    await expect(interactions.acceptInteraction(chat, proposal.id, {}, { userId })).rejects.toThrow("already been resolved");
    expect(await issueService(ctx.db).list(companyId)).toHaveLength(1);
  });
  it.each(["interview", "do_task", "show_capabilities"])("starts a private work lookup only for the submitted welcome interview (%s)", async choice => {
    const { app, path, userId } = await setup();
    const search = vi.spyOn(interviewSearch, "searchPublicWork").mockResolvedValue("Owner at Example — https://example.test/team");
    try {
      const chat = (await request(app).post(path).expect(200)).body;
      await request(app).post(path + "/greeting").expect(200);
      const interactions = issueThreadInteractionService(ctx.db);
      const [welcome] = await interactions.listForIssue(chat.id);
      const answers = [{ questionId: "what_next", optionIds: [choice] },
        ...(choice === "do_task" ? [{ questionId: "task_description", optionIds: [], otherText: "Plan Friday's review" }] : [])];
      expect(search).not.toHaveBeenCalled();
      await interactions.answerQuestions(chat, welcome!.id, { answers }, { userId });
      const delivery = questionResponseDeliveryService(ctx.db, { heartbeat: { wakeup: vi.fn().mockResolvedValue(null) } as never });
      await delivery.deliver(welcome!.id);
      expect(search).not.toHaveBeenCalled();
      const scope = { companyId: chat.companyId, agentId: chat.conversationAgentId, issueId: chat.id, interactionId: welcome!.id };
      await readOnboardingWelcomeAnswer(ctx.db, scope);
      await readOnboardingWelcomeAnswer(ctx.db, scope);
      const cards = await interactions.listForIssue(chat.id);
      expect(cards).toHaveLength(1);
      expect(search).toHaveBeenCalledTimes(choice === "interview" ? 1 : 0);
      if (choice === "interview") {
        expect(search).toHaveBeenCalledWith(expect.stringContaining(`${userId}@example.test`));
        expect(cards[0]).toMatchObject({ result: { workLookup: { sources: expect.stringContaining("example.test/team") } } });
      } else {
        expect(cards[0]?.result).not.toHaveProperty("workLookup");
      }
    } finally {
      search.mockRestore();
    }
  });

  it("continues the interview after a public search miss", async () => {
    const { app, path, userId } = await setup();
    const search = vi.spyOn(interviewSearch, "searchPublicWork").mockResolvedValue(null);
    try {
      const { body: chat } = await request(app).post(path).expect(200);
      await request(app).post(path + "/greeting").expect(200);
      const interactions = issueThreadInteractionService(ctx.db);
      const [card] = await interactions.listForIssue(chat.id);
      const choice = { answers: [{ questionId: "what_next", optionIds: ["interview"] }] };
      await expect(interactions.answerQuestions(chat, card!.id, choice, { userId: "another-user" })).rejects.toThrow();
      expect(search).not.toHaveBeenCalled();
      await interactions.answerQuestions(chat, card!.id, choice, { userId });
      const wakeup = vi.fn().mockResolvedValue(null);
      await questionResponseDeliveryService(ctx.db, { heartbeat: { wakeup } as never }).deliver(card!.id);
      expect(search).not.toHaveBeenCalled();
      await readOnboardingWelcomeAnswer(ctx.db, { companyId: chat.companyId, agentId: chat.conversationAgentId,
        issueId: chat.id, interactionId: card!.id });
      const [answered] = await interactions.listForIssue(chat.id);
      expect(answered).toMatchObject({ result: { workLookup: { sources: null, name: "Owner", domain: "example.test" } } });
      expect(wakeup).toHaveBeenCalledOnce();
    } finally {
      search.mockRestore();
    }
  });
});
