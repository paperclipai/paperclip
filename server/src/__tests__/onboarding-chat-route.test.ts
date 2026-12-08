import request from "supertest";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyOnboardingSeeds, goals, heartbeatRuns, issueComments, issueThreadInteractions, issues, projects } from "@paperclipai/db";
import * as interviewSearch from "../services/work-interview-search.js";
import { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import { followUpWorkLookup } from "../services/work-interview-followup.js";
import { readWorkProfile } from "../services/work-interview.js";
import { dashboardConversationReadable } from "../services/responsibility-privacy.js";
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
      await delivery.deliver(welcome!.id);
      const cards = await interactions.listForIssue(chat.id);
      expect(cards).toHaveLength(1);
      expect(search).toHaveBeenCalledTimes(choice === "interview" ? 1 : 0);
      if (choice === "interview") expect(cards[0]).toMatchObject({ result: { workLookup: { kind: "sources" } } });
      else expect(cards[0]?.result).not.toHaveProperty("workLookup");
    } finally {
      search.mockRestore();
    }
  });

  it("runs the opted-in lookup with signup details and saves only the owner’s submitted correction", async () => {
    const { app, path, companyId, agent, userId } = await setup();
    const search = vi.spyOn(interviewSearch, "searchPublicWork").mockResolvedValue("Owner at Example — https://example.test/team");
    try {
      const chat = (await request(app).post(path).expect(200)).body;
      expect(chat).toMatchObject({ visibility: "private", projectId: null });
      expect(dashboardConversationReadable({ type: "board", userId: "another-user" }, chat)).toBe(false);
      const svc = issueThreadInteractionService(ctx.db);
      const card = (key: string, draft = "") => svc.create(chat, { kind: "ask_user_questions", idempotencyKey: key,
        payload: { version: 1, questions: [{ id: "q", prompt: "Draft", helpText: draft,
          selectionMode: "single", options: [{ id: "ok", label: "OK" }] }] } }, { agentId: agent.id });
      const first = await card("work-lookup:first");
      const choose = (id: string) => ({ answers: [{ questionId: "work_lookup", optionIds: [id] }] });
      await expect(svc.answerQuestions(chat, first.id, choose("lookup"), { userId: "another-user" })).rejects.toThrow();
      await svc.answerQuestions(chat, first.id, choose("manual"), { userId });
      const delivery = questionResponseDeliveryService(ctx.db, { heartbeat: { wakeup: vi.fn().mockResolvedValue(null) } as never });
      await delivery.deliver(first.id);
      expect(search).not.toHaveBeenCalled();
      const second = await card("work-lookup:retry");
      await svc.answerQuestions(chat, second.id, choose("lookup"), { userId });
      expect(search).not.toHaveBeenCalled();
      await delivery.deliver(second.id);
      const lookup = (await svc.listForIssue(chat.id)).find(row => row.id === second.id);
      expect(search).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`${userId}@example.test`), expect.objectContaining({ tool: "web_search_exa" }));
      expect(lookup).toMatchObject({ result: { workLookup: { kind: "sources" } } });
      expect(await readWorkProfile(ctx.db, companyId, userId)).toBeNull();
      await expect(svc.answerQuestions(chat, second.id, choose("lookup"), { userId })).rejects.toThrow();
      expect(search).toHaveBeenCalledTimes(1);
      const draft = await card("work-profile:initial", "Marketing lead at Example");
      expect(draft.payload).toMatchObject({ questionSet: { questions: [{ initialText: "Marketing lead at Example" }] } });
      const save = (id: string, otherText: string) => svc.answerQuestions(chat, id,
        { answers: [{ questionId: "work_profile", optionIds: [], otherText }] }, { userId });
      await save(draft.id, "Engineering lead. I own release reliability and use GitHub.");
      expect(await readWorkProfile(ctx.db, companyId, userId)).toBe("Engineering lead. I own release reliability and use GitHub.");
      expect(await readWorkProfile(ctx.db, companyId, "another-user")).toBeNull();
      await save((await card("work-profile:clear")).id, "");
      expect(await readWorkProfile(ctx.db, companyId, userId)).toBeNull();
    } finally {
      search.mockRestore();
    }
  });

  it("allows one targeted refinement and releases fallback skills only for a private opted-in lookup run", async () => {
    const { app, path, companyId, agent, userId } = await setup();
    const chat = (await request(app).post(path).expect(200)).body;
    const svc = issueThreadInteractionService(ctx.db);
    const create = (key: string) => svc.create(chat, { kind: "ask_user_questions", idempotencyKey: "work-lookup:" + key,
      payload: { version: 1, questions: [{ id: "q", prompt: "Interview", selectionMode: "single",
        options: [{ id: "ok", label: "OK" }] }] } }, { agentId: agent.id });
    await request(app).post(path + "/greeting").expect(200);
    const [card] = await svc.listForIssue(chat.id);
    if (!card) throw new Error("Missing welcome card");
    expect(JSON.stringify(card.payload)).not.toMatch(/\bexa\b/i);
    const [run] = await ctx.db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "running",
      contextSnapshot: { issueId: chat.id, interactionId: card.id } }).returning();
    const scope = { companyId, issueId: chat.id, agentId: agent.id, runId: run.id };
    const fallback = { action: "fallback", reason: "No matching professional source" } as const;
    const refine = { action: "refine", query: "Owner employer team page" } as const;
    const search = vi.spyOn(interviewSearch, "searchPublicWork").mockResolvedValue(null)
      .mockResolvedValueOnce("Unverified directory entry for Owner, no professional byline");
    try {
      await expect(followUpWorkLookup(ctx.db, scope, fallback)).rejects.toThrow("opted-in");
      const delivery = questionResponseDeliveryService(ctx.db, { heartbeat: { wakeup: vi.fn().mockResolvedValue(null) } as never });
      await svc.answerQuestions(chat, card.id, { answers: [{ questionId: "what_next", optionIds: ["interview"] }] }, { userId });
      await delivery.deliver(card.id);
      expect((await svc.listForIssue(chat.id)).find(c => c.id === card.id)).toMatchObject({
        result: { workLookup: { kind: "sources", subject: { name: "Owner" } } },
      });
      await expect(followUpWorkLookup(ctx.db, { ...scope, onBehalfOfUserId: "other" }, refine)).rejects.toThrow("opted-in");
      expect(await followUpWorkLookup(ctx.db, scope, refine)).toEqual({ text: null });
      expect(await followUpWorkLookup(ctx.db, scope, refine)).toEqual({ text: null });
      expect(search).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenLastCalledWith(refine.query, expect.anything());
      await expect(followUpWorkLookup(ctx.db, scope, { ...refine, query: "another" })).rejects.toThrow("already been used");
      expect(await followUpWorkLookup(ctx.db, scope, fallback)).toMatchObject({
        finder: expect.stringContaining("person-finder"), research: expect.stringContaining("person-research"),
      });
      expect((await svc.listForIssue(chat.id)).find(c => c.id === card.id)).toMatchObject({
        result: { workLookup: { fallbackReason: fallback.reason, refinement: { query: refine.query, text: null } } },
      });
      for (const [key, evidence] of [["empty", null], ["unrelated", "Professional bio of a different person"]] as const) {
        search.mockResolvedValueOnce(evidence);
        const miss = await create(key);
        await svc.answerQuestions(chat, miss.id, { answers: [{ questionId: "work_lookup", optionIds: ["lookup"] }] }, { userId });
        await delivery.deliver(miss.id);
        expect((await svc.listForIssue(chat.id)).find(c => c.id === miss.id)).toMatchObject({
          result: { workLookup: { kind: "no_sources", fallbackReason: expect.any(String) } },
        });
      }
      const manual = await create("manual");
      await svc.answerQuestions(chat, manual.id, { answers: [{ questionId: "work_lookup", optionIds: ["manual"] }] }, { userId });
      await delivery.deliver(manual.id);
      await ctx.db.update(heartbeatRuns).set({ contextSnapshot: { issueId: chat.id, interactionId: manual.id } }).where(eq(heartbeatRuns.id, run.id));
      await expect(followUpWorkLookup(ctx.db, scope, refine)).rejects.toThrow("opted-in");
      expect(search).toHaveBeenCalledTimes(4);
    } finally {
      search.mockRestore();
    }
  });

  it("keeps dashboard suggestions out of the private interview question queue", async () => {
    const { app, path, agent } = await setup();
    const chat = (await request(app).post(path).expect(200)).body;
    await expect(issueThreadInteractionService(ctx.db).create(chat, {
      kind: "ask_user_questions", idempotencyKey: "work-dashboard:ownership",
      payload: { version: 1, questions: [{ id: "area", prompt: "Area", selectionMode: "single",
        options: [{ id: "edit", label: "Edit", freeText: true }] }] },
    }, { agentId: agent.id })).rejects.toThrow("dashboard review");
    expect(await ctx.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, chat.id))).toEqual([]);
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
});
