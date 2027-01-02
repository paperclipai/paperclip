import { randomUUID } from "node:crypto";
import { eq, like, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  chatTaskFollows,
  chatTaskHandoffs,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueThreadInteractions,
  projects,
} from "@paperclipai/db";
import type { ConversationTaskHandoffPage, ProjectChatTaskPage, ProjectChatTimelinePage } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { headlessQueuesEventsRoutes } from "../routes/headless-queues-events.js";
import { projectChatConversationGuard } from "../middleware/project-chat-conversation-guard.js";
import { issueRoutes } from "../routes/issues.js";
import { projectRoutes } from "../routes/projects.js";
import { getConversationByAgentRefWithReadState } from "../services/agent-chat-read-state.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { loadProjectChatRoomContext } from "../services/project-chat.js";
import { loadTaskGroupFacts, loadTaskGroups } from "../services/task-groups.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";

const stubStorage = {} as StorageService;

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GET /api/projects/:id/chat-tasks", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let projectId: string;
  let agentId: string;
  const userId = "user-project-chat-tasks";

  function createApp(actorOverride?: Partial<Express.Request["actor"]>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        source: "session",
        isInstanceAdmin: false,
        ...actorOverride,
      } as Express.Request["actor"];
      next();
    });
    app.use("/api", projectChatConversationGuard(db));
    app.use("/api", headlessQueuesEventsRoutes(db, { deploymentMode: "authenticated", heartbeat: { wakeup: async () => null } as never }));
    app.use("/api", projectRoutes(db, stubStorage));
    app.use("/api", issueRoutes(db, stubStorage));
    app.use(errorHandler);
    return app;
  }

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-project-chat-tasks-");
    db = createDb(temp.connectionString);

    const [co] = await db.insert(companies).values({ name: "Chat Tasks Co", issuePrefix: "PCT" }).returning();
    const [other] = await db.insert(companies).values({ name: "Other Co", issuePrefix: "OTH" }).returning();
    companyId = co.id;
    otherCompanyId = other.id;

    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "admin", status: "active" },
    ]);

    const [agent] = await db
      .insert(agents)
      .values({ companyId, name: "Codie", status: "idle", adapterType: "process" })
      .returning();
    agentId = agent.id;

    const [project] = await db
      .insert(projects)
      .values({ companyId, name: "Paperclip Core", status: "in_progress" })
      .returning();
    projectId = project.id;

    const baseTime = new Date("2026-12-28T10:00:00.000Z").getTime();

    const [blockerTask] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        identifier: "PCT-1",
        title: "Build upstream API",
        status: "in_progress",
        assigneeAgentId: agentId,
        updatedAt: new Date(baseTime + 5_000),
      })
      .returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: blockerTask.id,
      status: "running",
      invocationSource: "assignment",
    });

    const [blockedOnTask] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        identifier: "PCT-2",
        title: "Integrate upstream API in UI",
        status: "blocked",
        assigneeAgentId: agentId,
        updatedAt: new Date(baseTime + 4_000),
      })
      .returning();
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerTask.id,
      relatedIssueId: blockedOnTask.id,
      type: "blocks",
    });

    const [questionTask] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        identifier: "PCT-3",
        title: "Clarify billing copy",
        status: "in_progress",
        assigneeAgentId: agentId,
        updatedAt: new Date(baseTime + 3_000),
      })
      .returning();
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: questionTask.id,
      kind: "ask_user_questions",
      status: "pending",
      title: "Pick copy variant",
      payload: {
        version: 1,
        questions: [{ id: "q1", prompt: "Variant?", selectionMode: "single", required: true, options: [{ id: "a", label: "A" }] }],
      },
      createdByAgentId: agentId,
    });

    await db.insert(issues).values({
      companyId,
      projectId,
      identifier: "PCT-4",
      title: "Legacy migration 100%_complete",
      status: "done",
      assigneeAgentId: agentId,
      updatedAt: new Date(baseTime + 2_000),
    });

    await db.insert(issues).values({
      companyId,
      projectId,
      identifier: "PCT-5",
      title: "Backlog archive cleanup",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: new Date(baseTime + 1_000),
    });

    await db.insert(issues).values([
      {
        companyId,
        projectId,
        identifier: "PCT-6",
        title: "Hidden internal record",
        status: "todo",
        hiddenAt: new Date(baseTime + 6_000),
        updatedAt: new Date(baseTime + 6_000),
      },
      {
        companyId,
        projectId,
        identifier: "PCT-7",
        title: "Chat with Codie",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "waiting",
        updatedAt: new Date(baseTime + 7_000),
      },
    ]);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temp?.cleanup();
  });

  it("computes real server task groups (blocked-on-task as working, pending question as waiting_on_you) and excludes hidden/conversation issues", async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 20 })
      .expect(200);

    const body = res.body as ProjectChatTaskPage;
    expect(body.nextCursor).toBeNull();
    expect(body.items.map((item) => item.identifier)).toEqual(["PCT-1", "PCT-2", "PCT-3", "PCT-4", "PCT-5"]);

    const byIdentifier = new Map(body.items.map((item) => [item.identifier, item]));
    expect(byIdentifier.get("PCT-1")?.group).toBe("working");
    expect(byIdentifier.get("PCT-2")?.group).toBe("working");
    expect(byIdentifier.get("PCT-3")?.group).toBe("waiting_on_you");
    expect(byIdentifier.get("PCT-4")?.group).toBe("resolved");
    expect(byIdentifier.get("PCT-5")?.group).toBe("not_started");
    expect(byIdentifier.get("PCT-1")?.assigneeAgentId).toBe(agentId);
  });

  it("puts a waiting task on the first page too, paginates older project tasks without gaps and searches across all pages", async () => {
    const app = createApp();
    const page1 = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2 })
      .expect(200);
    const body1 = page1.body as ProjectChatTaskPage;
    expect(body1.items.map((item) => item.identifier)).toEqual(["PCT-1", "PCT-2", "PCT-3"]);
    expect(body1.nextCursor).toBeTruthy();

    const page2 = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2, cursor: body1.nextCursor! })
      .expect(200);
    const body2 = page2.body as ProjectChatTaskPage;
    expect(body2.items.map((item) => item.identifier)).toEqual(["PCT-3", "PCT-4"]);
    expect(body2.nextCursor).toBeTruthy();

    const page3 = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2, cursor: body2.nextCursor! })
      .expect(200);
    const body3 = page3.body as ProjectChatTaskPage;
    expect(body3.items.map((item) => item.identifier)).toEqual(["PCT-5"]);
    expect(body3.nextCursor).toBeNull();

    const searchByTitle = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2, q: "100%_complete" })
      .expect(200);
    expect((searchByTitle.body as ProjectChatTaskPage).items.map((item) => item.identifier)).toEqual(["PCT-4"]);

    const searchByIdentifier = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2, q: "pct-5" })
      .expect(200);
    expect((searchByIdentifier.body as ProjectChatTaskPage).items.map((item) => item.identifier)).toEqual(["PCT-5"]);
  });

  it("rejects non-board callers, mismatched companyId, and malformed cursors", async () => {
    const agentApp = createApp({ type: "agent", agentId, userId: undefined } as unknown as Partial<Express.Request["actor"]>);
    await request(agentApp)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .expect(403);

    const app = createApp();
    await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId: otherCompanyId })
      .expect(404);

    await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, cursor: "not-a-valid-cursor" })
      .expect(400);
  });

  describe("one chat with several people and agents", () => {
    const dana = "user-room-dana";
    const sam = "user-room-sam";
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 9, minute));
    let roomId: string;
    let mayerId: string;
    let cliptoonId: string;
    let privateAgentId: string;
    const lanes: Record<string, string> = {};

    const as = (user: string) => createApp({ userId: user });
    const openLane = async (user: string, agent: string) =>
      (await request(as(user)).post(`/api/projects/${roomId}/chats/${agent}`).send({}).expect(200)).body;
    const readTimeline = async (user: string, query: Record<string, unknown> = {}) =>
      (await request(as(user)).get(`/api/projects/${roomId}/chat-timeline`).query(query).expect(200)).body as ProjectChatTimelinePage;
    const say = async (lane: string, author: { user?: string; agent?: string }, body: string, minute: number) => {
      const [comment] = await db.insert(issueComments).values({
        companyId, issueId: lane, body, createdAt: at(minute),
        authorUserId: author.user ?? null, authorAgentId: author.agent ?? null,
      }).returning();
      return comment!.id;
    };

    beforeAll(async () => {
      await db.insert(authUsers).values([dana, sam].map((id) => ({
        id, name: id === dana ? "Dana" : "Sam", email: `${id}@example.test`, emailVerified: true,
        createdAt: at(0), updatedAt: at(0),
      })));
      await db.insert(companyMemberships).values([dana, sam].map((principalId) => ({
        companyId, principalType: "user", principalId, membershipRole: "operator", status: "active",
      })));
      const created = await db.insert(agents).values([
        { companyId, name: "Mayer", status: "idle", adapterType: "process" },
        { companyId, name: "Cliptoon", status: "idle", adapterType: "process" },
        { companyId, name: "Private Penny", status: "idle", adapterType: "process", visibility: "private", createdByUserId: dana, privacyOwnerUserId: dana },
      ]).returning();
      [mayerId, cliptoonId, privateAgentId] = created.map((agent) => agent.id) as [string, string, string];
      const [room] = await db.insert(projects).values({ companyId, name: "Website relaunch", status: "in_progress" }).returning();
      roomId = room!.id;
      lanes.danaMayer = (await openLane(dana, mayerId)).id;
      lanes.danaCliptoon = (await openLane(dana, cliptoonId)).id;
      lanes.samMayer = (await openLane(sam, mayerId)).id;
    });

    it("keeps one conversation for each person and agent, also when two tabs open it at once", async () => {
      const opened = await Promise.all([openLane(sam, cliptoonId), openLane(sam, cliptoonId), openLane(sam, cliptoonId)]);
      expect(new Set(opened.map((lane) => lane.id)).size).toBe(1);
      expect(new Set([lanes.danaMayer, lanes.danaCliptoon, lanes.samMayer, opened[0].id]).size).toBe(4);
      expect(opened[0]).toMatchObject({ conversationAgentId: cliptoonId, conversationUserId: sam, conversationProjectId: roomId, projectId: roomId });
      const again = await request(as(sam)).get(`/api/projects/${roomId}/chats/${cliptoonId}`).expect(200);
      expect(again.body.id).toBe(opened[0].id);
    });

    it("leaves a person's direct chat with the same agent alone", async () => {
      const direct = await getConversationByAgentRefWithReadState(db, { companyId, userId: dana, agentRef: mayerId, readCondition: sql`true` });
      expect(direct).toMatchObject({ status: "found", conversation: null });
    });

    it("shows everyone the same messages with who wrote them and who they are for", async () => {
      const question = await say(lanes.danaMayer!, { user: dana }, "Plan the launch page", 1);
      await say(lanes.samMayer!, { user: sam }, "Write the pricing copy", 2);
      await say(lanes.danaCliptoon!, { user: dana }, "Make the hero video", 3);
      await say(lanes.samMayer!, { agent: mayerId }, "Pricing copy is ready", 4);
      const [reply] = await db.insert(issueComments).values({
        companyId, issueId: lanes.danaMayer!, body: "Launch page is planned", authorAgentId: mayerId,
        replyToCommentId: question, createdAt: at(5),
      }).returning();
      const forDana = await readTimeline(dana);
      const forSam = await readTimeline(sam);
      expect(forSam.entries).toEqual(forDana.entries);
      expect(forDana.entries.map((entry) => [entry.author.name, entry.recipient.name, entry.body])).toEqual([
        ["Dana", "Mayer", "Plan the launch page"],
        ["Sam", "Mayer", "Write the pricing copy"],
        ["Dana", "Cliptoon", "Make the hero video"],
        ["Mayer", "Sam", "Pricing copy is ready"],
        ["Mayer", "Dana", "Launch page is planned"],
      ]);
      expect(forDana.entries.find((entry) => entry.id === reply!.id)?.replyTo).toMatchObject({ id: question, authorName: "Dana" });
      expect(forDana.lanes.filter((lane) => lane.mine).map((lane) => lane.agentName).sort()).toEqual(["Cliptoon", "Mayer"]);
      expect(forSam.lanes.find((lane) => lane.issueId === lanes.danaMayer)?.mine).toBe(false);
    });

    it("pages through a busy chat without gaps or repeats", async () => {
      const whole = await readTimeline(dana);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: ProjectChatTimelinePage = await readTimeline(dana, { limit: 2, ...(cursor ? { cursor } : {}) });
        seen.unshift(...page.entries.map((entry) => entry.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(whole.entries.map((entry) => entry.id));
    });

    it("posts a message to people once, even when the request is repeated", async () => {
      const send = (body: string, clientRequestId: string, user = sam) =>
        request(as(user)).post(`/api/projects/${roomId}/chat-messages`).send({ body, clientRequestId });
      const [first, second] = await Promise.all([send("I am out tomorrow", "people-1"), send("I am out tomorrow", "people-1")]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(first.body.id).toBe(second.body.id);
      await send("Something else", "people-1").expect(409);
      await send("Thanks", "people-1", dana).expect(201);
      const { entries } = await readTimeline(dana);
      const people = entries.filter((entry) => entry.recipient.type === "people");
      expect(people.map((entry) => [entry.author.name, entry.body, entry.laneId])).toEqual([
        ["Sam", "I am out tomorrow", null], ["Dana", "Thanks", null],
      ]);
    });

    it("gives an agent what others said as background, without the messages of its own conversation", async () => {
      const context = await loadProjectChatRoomContext(db, { companyId, issueId: lanes.danaMayer!, agentId: mayerId });
      for (const body of ["Write the pricing copy", "Make the hero video", "I am out tomorrow"]) expect(context).toContain(body);
      expect(context).not.toContain("Plan the launch page");
      const task = await db.select({ id: issues.id }).from(issues).where(eq(issues.identifier, "PCT-1"));
      expect(await loadProjectChatRoomContext(db, { companyId, issueId: task[0]!.id, agentId: mayerId })).toBeNull();
    });

    describe("tasks of other projects", () => {
      let elsewhere: { id: string; status: string; identifier: string | null }[];
      const asAgent = (issueId: string) => async () => {
        const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: mayerId, status: "running", invocationSource: "automation",
          issueId, nativeIssueId: issueId, contextSnapshot: { issueId, conversationSessionGeneration: 0 } }).returning();
        return createApp({ type: "agent", agentId: mayerId, companyId, runId: run!.id, userId: undefined, source: "agent_jwt" } as Partial<Express.Request["actor"]>);
      };
      const handoffs = async (chatId: string, query: Record<string, unknown> = {}) =>
        (await request(as(dana)).get(`/api/issues/${chatId}/chat-handoffs`).query(query).expect(200)).body as ConversationTaskHandoffPage;
      const listed = async (user: string) => ((await request(as(user)).get(`/api/projects/${roomId}/chat-tasks`).expect(200)).body as ProjectChatTaskPage).items;

      beforeAll(async () => {
        const [other] = await db.insert(projects).values({ companyId, name: "Product launches", status: "in_progress" }).returning();
        elsewhere = await db.insert(issues).values(["in_review", "done", "in_review", "in_progress"].map((status, index) => ({
          companyId, projectId: other!.id, identifier: `PCT-5${index}`, title: `Launch part ${index}`, status, assigneeAgentId: mayerId,
        }))).returning();
      });

      it("lists a task once an agent reopens it from this chat, and names its project", async () => {
        expect((await listed(dana)).map((task) => task.identifier)).not.toContain("PCT-50");
        const agentTurn = await asAgent(lanes.danaMayer!)();
        await request(agentTurn).patch(`/api/issues/${elsewhere[0]!.id}`).send({ status: "todo", comment: "Rewrite the beats first" }).expect(200);
        await request(agentTurn).patch(`/api/issues/${elsewhere[1]!.id}`).send({ status: "todo" }).expect(200);
        for (const user of [dana, sam]) {
          const tasks = (await listed(user)).filter((task) => task.identifier?.startsWith("PCT-5"));
          expect(tasks.map((task) => [task.identifier, task.otherProjectName]).sort()).toEqual([
            ["PCT-50", "Product launches"], ["PCT-51", "Product launches"],
          ]);
        }
        const page = (await request(as(dana)).get(`/api/issues/${lanes.danaMayer}/chat-handoffs`).expect(200)).body;
        expect(page.items.map((item: { identifier: string }) => item.identifier).sort()).toEqual(["PCT-50", "PCT-51"]);
      });

      it("does not list a task that the chat only commented on, or that was reopened outside a chat", async () => {
        await request(await asAgent(lanes.danaMayer!)()).patch(`/api/issues/${elsewhere[3]!.id}`).send({ comment: "For your information" }).expect(200);
        await request(await asAgent(elsewhere[2]!.id)()).patch(`/api/issues/${elsewhere[2]!.id}`).send({ status: "in_progress" }).expect(200);
        const identifiers = (await listed(dana)).map((task) => task.identifier);
        expect(identifiers).not.toContain("PCT-52");
        expect(identifiers).not.toContain("PCT-53");
      });

      it("shows an agent's requests here only for tasks in this chat's list, and all of them in the agent's own chat", async () => {
        const [own] = await db.insert(issues).values({ companyId, title: "Chat with Mayer", status: "in_review", conversationState: "waiting",
          assigneeAgentId: mayerId, conversationAgentId: mayerId, conversationUserId: dana }).returning();
        const task = (identifier: string, projectOfTask: string | null, assigneeAgentId = mayerId) => ({ companyId, projectId: projectOfTask, identifier,
          title: identifier, status: "in_review", assigneeAgentId, createdByUserId: dana });
        const [, , reopened, , handedOver] = await db.insert(issues).values([task("PCT-70", roomId), task("PCT-71", projectId),
          task("PCT-72", projectId), task("PCT-73", null), task("PCT-74", roomId, cliptoonId)]).returning();
        const agentTurn = await asAgent(lanes.danaMayer!)();
        for (const sent of [reopened!, handedOver!]) {
          await request(agentTurn).patch(`/api/issues/${sent.id}`).send({ status: "todo", comment: "One more round" }).expect(200);
        }
        const asked = await db.select().from(issues).where(like(issues.identifier, "PCT-7%"));
        const ask = (issueId: string) => ({ companyId, issueId, kind: "ask_user_questions" as const, createdByAgentId: mayerId,
          payload: { version: 1 as const, questions: [{ id: "logo", prompt: "Which logo?", selectionMode: "single" as const, required: true, options: [{ id: "new", label: "New" }] }] } });
        await db.insert(issueThreadInteractions).values(asked.flatMap(({ id }) => [
          { ...ask(id), status: "pending" as const },
          { ...ask(id), status: "answered" as const, resolvedByUserId: dana, resolvedAt: new Date(),
            result: { version: 1 as const, answers: [{ questionId: "logo", optionIds: ["new"] }] } },
        ]));
        const names = new Map(asked.map(({ id, identifier }) => [id, identifier]));
        const shown = async (chatId: string) => {
          const questions = (await request(as(dana)).get(`/api/issues/${chatId}/pending-questions`).expect(200)).body as { relatedIssue: { id: string } }[];
          const receipts = (await request(as(dana)).get(`/api/issues/${chatId}/decision-receipts`).expect(200)).body as { items: unknown[] };
          return {
            questions: questions.flatMap(({ relatedIssue }) => names.get(relatedIssue.id) ?? []).sort(),
            receipts: [...names].flatMap(([id, identifier]) => receipts.items.some((item) => JSON.stringify(item).includes(id)) ? [identifier] : []).sort(),
          };
        };
        const both = (identifiers: string[]) => ({ questions: identifiers, receipts: identifiers });
        expect(await shown(lanes.danaMayer!)).toEqual(both(["PCT-70", "PCT-72", "PCT-74"]));
        expect(await shown(lanes.danaCliptoon!)).toEqual(both(["PCT-74"]));
        expect(await shown(own!.id)).toEqual(both(["PCT-70", "PCT-71", "PCT-72", "PCT-73"]));
        const inOwnChat = (await handoffs(own!.id)).items.map((item) => [item.identifier, item.group, item.origin]).sort();
        expect(inOwnChat).toEqual(["PCT-70", "PCT-71", "PCT-72", "PCT-73"].map((identifier) => [identifier, "waiting_on_you", "asked"]));
        expect((await listed(dana)).filter((item) => item.identifier?.startsWith("PCT-7")).map((item) => [item.identifier, item.group]).sort())
          .toEqual(["PCT-70", "PCT-72", "PCT-74"].map((identifier) => [identifier, "waiting_on_you"]));
      });

      describe("tasks that ask something in the agent's own chat", () => {
        let own: string;
        const question = { version: 1 as const, questions: [{ id: "logo", prompt: "Which logo?", selectionMode: "single" as const, required: true, options: [{ id: "new", label: "New" }] }] };
        const makeTask = async (identifier: string, extra: Partial<typeof issues.$inferInsert> = {}) => (await db.insert(issues).values({ companyId,
          identifier, title: identifier, status: "in_progress", assigneeAgentId: cliptoonId, createdByUserId: dana, ...extra }).returning())[0]!.id;
        const ask = async (issueId: string, extra: Partial<typeof issueThreadInteractions.$inferInsert> = {}) => (await db.insert(issueThreadInteractions)
          .values({ companyId, issueId, kind: "ask_user_questions", status: "pending", createdByAgentId: cliptoonId, payload: question, ...extra }).returning())[0]!.id;
        const groups = async (query = {}) => Object.fromEntries((await handoffs(own, query)).items.filter((item) => item.identifier?.startsWith("PCT-8")).map((item) => [item.identifier, item.group]));

        beforeAll(async () => {
          own = (await db.insert(issues).values({ companyId, title: "Chat with Cliptoon", status: "in_review", conversationState: "waiting", createdAt: at(0),
            assigneeAgentId: cliptoonId, conversationAgentId: cliptoonId, conversationUserId: dana }).returning())[0]!.id;
        });

        it("keeps a task in the list after its question is answered, withdrawn or passed over in a comment", async () => {
          const quiet = await makeTask("PCT-80");
          const beforeTheChat = new Date(at(0).getTime() - 60_000);
          const [answered, withdrawn, passedOver, finished] = await Promise.all(["PCT-81", "PCT-82", "PCT-83", "PCT-84"].map((name) => makeTask(name)));
          const asked = await Promise.all([answered!, withdrawn!, passedOver!, finished!].map((id) =>
            ask(id, id === passedOver ? { createdAt: beforeTheChat } : {})));
          await db.update(issues).set({ status: "done" }).where(eq(issues.id, finished!));
          expect(await groups()).toEqual({ "PCT-81": "waiting_on_you", "PCT-82": "waiting_on_you", "PCT-83": "waiting_on_you", "PCT-84": "waiting_on_you" });
          const resolved = { resolvedAt: new Date(), resolvedByUserId: dana };
          await db.update(issueThreadInteractions).set({ ...resolved, status: "answered" }).where(eq(issueThreadInteractions.id, asked[0]!));
          await db.update(issueThreadInteractions).set({ ...resolved, status: "withdrawn" }).where(eq(issueThreadInteractions.id, asked[1]!));
          await db.insert(issueComments).values({ companyId, issueId: passedOver!, body: "Never mind, use the old one", authorType: "user", authorUserId: dana,
            createdAt: new Date(Date.now() + 1000) });
          await db.update(issueThreadInteractions).set({ ...resolved, status: "answered" }).where(eq(issueThreadInteractions.id, asked[3]!));
          const after = await groups();
          expect(Object.keys(after).sort()).toEqual(["PCT-81", "PCT-82", "PCT-83", "PCT-84"]);
          expect(after["PCT-84"]).toBe("resolved");
          expect(Object.values(after)).not.toContain("waiting_on_you");
          expect(quiet).toBeTruthy();
        });

        it("lists a subtask that asks, and leaves out questions for someone else", async () => {
          const parent = await makeTask("PCT-85", { createdByUserId: null });
          await db.insert(chatTaskHandoffs).values({ companyId, taskId: parent, conversationId: own, agentId: cliptoonId, sessionGeneration: 0 });
          const child = await makeTask("PCT-86", { createdByUserId: null, parentId: parent });
          await makeTask("PCT-87", { createdByUserId: null, parentId: parent });
          await ask(child);
          await ask(await makeTask("PCT-88"), { addresseeUserId: sam });
          const listedNow = await groups();
          expect(listedNow).toMatchObject({ "PCT-85": "waiting_on_you", "PCT-86": "waiting_on_you" });
          expect(listedNow).not.toHaveProperty("PCT-87");
          expect(listedNow).not.toHaveProperty("PCT-88");
          await db.insert(chatTaskFollows).values({ companyId, taskId: parent, conversationId: lanes.danaCliptoon!, agentId: cliptoonId });
          const inProject = (await listed(dana)).map((item) => item.identifier);
          expect(inProject).toContain("PCT-86");
          expect(inProject).not.toContain("PCT-87");
        });

        it("puts a task that waits for an answer on the first page, however old it is", async () => {
          const old = await makeTask("PCT-89", { projectId: roomId, updatedAt: at(0) });
          await ask(old, { createdAt: at(1), updatedAt: at(1) });
          const first = await handoffs(own, { limit: 1 });
          expect(first.items.map((item) => item.identifier)).toContain("PCT-89");
          const seen = new Set(first.items.map((item) => item.identifier));
          for (let cursor = first.nextCursor; cursor;) {
            const page = await handoffs(own, { limit: 1, cursor });
            for (const item of page.items) seen.add(item.identifier);
            cursor = page.nextCursor;
          }
          expect([...seen]).toEqual(expect.arrayContaining(Object.keys(await groups())));
          const project = (await request(as(dana)).get(`/api/projects/${roomId}/chat-tasks`).query({ limit: 1 }).expect(200)).body as ProjectChatTaskPage;
          expect(project.items.map((item) => item.identifier)).toContain("PCT-89");
        });
      });

      it("leaves the project name out for tasks of this project", async () => {
        await db.insert(issues).values({ companyId, projectId: roomId, identifier: "PCT-60", title: "Pick a header", status: "todo" });
        expect((await listed(dana)).find((task) => task.identifier === "PCT-60")).toMatchObject({ otherProjectName: null });
      });
    });

    it("leaves a private conversation out of the background of an agent without access to it", async () => {
      await say(lanes.danaCliptoon!, { user: dana }, "Keep the merger quiet", 6);
      await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, lanes.danaCliptoon!));
      expect((await readTimeline(dana)).entries.some((entry) => entry.body === "Keep the merger quiet")).toBe(true);
      expect((await readTimeline(sam)).entries.some((entry) => entry.body === "Keep the merger quiet")).toBe(false);
      expect(await loadProjectChatRoomContext(db, { companyId, issueId: lanes.danaMayer!, agentId: mayerId })).not.toContain("Keep the merger quiet");
      await db.update(issues).set({ visibility: "open" }).where(eq(issues.id, lanes.danaCliptoon!));
    });

    it("tells people which conversation waits for an answer or needs another try", async () => {
      await db.insert(issueThreadInteractions).values({
        companyId, issueId: lanes.danaCliptoon!, kind: "ask_user_questions", status: "pending", title: "Which colour?",
        payload: { version: 1, questions: [] }, createdByAgentId: cliptoonId, createdAt: at(6),
      });
      await db.insert(issueRecoveryActions).values({
        companyId, sourceIssueId: lanes.samMayer!, kind: "active_run_watchdog", status: "active", ownerType: "board",
        cause: "run_failed", fingerprint: "room-1", nextAction: "Try again",
      });
      const { lanes: seen, entries } = await readTimeline(sam);
      const byId = new Map(seen.map((lane) => [lane.issueId, lane]));
      expect(byId.get(lanes.danaCliptoon!)).toMatchObject({ pendingQuestions: 1, needsRetry: false });
      expect(byId.get(lanes.samMayer!)).toMatchObject({ pendingQuestions: 0, needsRetry: true });
      expect(entries.find((entry) => entry.kind === "question")).toMatchObject({
        body: "Which colour?", questionStatus: "pending", author: { name: "Cliptoon" }, recipient: { name: "Dana" },
      });
    });

    it("lets everyone read a conversation, but only its own person write to it or change it", async () => {
      const lane = `/api/issues/${lanes.danaMayer}`;
      await db.update(issues).set({ identifier: "PCT-9001" }).where(eq(issues.id, lanes.danaMayer!));
      await request(as(sam)).get(lane).expect(200);
      const attempts = [
        request(as(sam)).post(`${lane}/comments`).send({ body: "I take over" }),
        request(as(sam)).patch(lane).send({ title: "Mine now" }),
        request(as(sam)).patch(lane).send({ status: "cancelled" }),
        request(as(sam)).put(`${lane}/title`).send({ title: "Mine now" }),
        request(as(sam)).put(`${lane}/documents/plan`).send({ title: "Plan", format: "markdown", body: "Other plan" }),
        request(as(sam)).delete(lane),
        request(as(sam)).post(`${lane}/cancel`).send({ reason: "Mine now" }),
        request(as(sam)).post(`${lane}/assign`).send({ assigneeUserId: sam }),
        request(as(sam)).post(`${lane}/interactions/${randomUUID()}/respond`).send({ answers: [] }),
        request(as(sam)).patch("/api/ISSUES/pct-9001").send({ title: "Mine now" }),
        request(as(sam)).patch("/api/issues/PCT%2D9001").send({ title: "Mine now" }),
      ];
      expect((await Promise.all(attempts)).map((response) => response.status)).toEqual(attempts.map(() => 403));
      const [stored] = await db.select().from(issues).where(eq(issues.id, lanes.danaMayer!));
      expect(stored!.title).not.toBe("Mine now");
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId: mayerId, invocationSource: "assignment", status: "succeeded", contextSnapshot: { issueId: lanes.danaMayer },
      }).returning();
      for (const control of ["cancel", `runtime-requests/${randomUUID()}/resolve`]) {
        await request(as(sam)).post(`/api/heartbeat-runs/${run!.id}/${control}`).send({}).expect(403);
        await request(as(dana)).post(`/api/heartbeat-runs/${run!.id}/${control}`).send({}).expect(404);
      }
      await request(as(dana)).put(`${lane}/title`).send({ title: "Launch" }).expect(200);
      await request(as(sam)).post(`${lane}/read`).send({}).expect(200);
    });

    it("shows a private agent's conversation only to people and agents who have access to that agent", async () => {
      const lane = await openLane(dana, privateAgentId);
      await say(lane.id, { agent: privateAgentId }, "Budget is checked", 7);
      const sees = async (user: string) => {
        const { entries, lanes: visible } = await readTimeline(user);
        return [entries.some((entry) => entry.body === "Budget is checked"), visible.some((entry) => entry.issueId === lane.id)];
      };
      expect(await sees(dana)).toEqual([true, true]);
      expect(await sees(sam)).toEqual([false, false]);
      expect(await loadProjectChatRoomContext(db, { companyId, issueId: lanes.danaMayer!, agentId: mayerId })).not.toContain("Budget is checked");
      await request(as(sam)).post(`/api/projects/${roomId}/chats/${privateAgentId}`).send({}).expect(404);
    });

    it("refuses agents, people outside the company, and new messages after the project is archived", async () => {
      const agentApp = createApp({ type: "agent", agentId: mayerId, companyId, userId: undefined } as never);
      const outsider = createApp({ userId: "user-elsewhere", companyIds: [otherCompanyId] });
      for (const app of [agentApp, outsider]) {
        const read = await request(app).get(`/api/projects/${roomId}/chat-timeline`);
        const write = await request(app).post(`/api/projects/${roomId}/chat-messages`).send({ body: "Hello", clientRequestId: "x" });
        expect([403, 404]).toContain(read.status);
        expect([403, 404]).toContain(write.status);
      }
      await db.update(projects).set({ archivedAt: at(8) }).where(eq(projects.id, roomId));
      await request(as(dana)).post(`/api/projects/${roomId}/chat-messages`).send({ body: "Late", clientRequestId: "late" }).expect(409);
      expect((await readTimeline(dana)).entries.length).toBeGreaterThan(0);
    });
  });

  describe("query plan, TOAST avoidance, and Server-Timing", () => {
    function makeIncompressibleBlob(words: number): string {
      return Array.from({ length: words }, (_, index) =>
        ((index * 2654435761) >>> 0).toString(16).padStart(8, "0"),
      ).join("");
    }

    it("emits compact content-free Server-Timing, avoids TOAST detoasts and N-loop scans in loadTaskGroups, and preserves ordered index plans under force_generic_plan", async () => {
      const [perfProject] = await db
        .insert(projects)
        .values({ companyId, name: "Perf Chat Tasks Project", status: "in_progress" })
        .returning();
      const [externalProject] = await db
        .insert(projects)
        .values({ companyId, name: "External Linked Project", status: "in_progress" })
        .returning();

      const bigBlob = makeIncompressibleBlob(3000); // ~24KB incompressible JSONB -> TOASTed
      const baseMs = new Date("2026-12-30T00:00:00.000Z").getTime();

      // Seed 180 historical project tasks (mostly done/cancelled with TOASTed executionPolicy & executionState)
      // plus active variants (monitored, agent_review, stopped, retrying, cancelled-blocker, private-blocker).
      const parentIds: string[] = [];
      const bulkRows: Array<typeof issues.$inferInsert> = [];
      for (let i = 0; i < 180; i++) {
        const id = randomUUID();
        if (i >= 150) parentIds.push(id);
        const status =
          i < 130 ? "done" :
          i < 155 ? "cancelled" :
          i < 170 ? "todo" :
          "in_review";
        bulkRows.push({
          id,
          companyId,
          projectId: perfProject!.id,
          identifier: `PCT-P${i + 1}`,
          title: `Perf task ${i + 1}`,
          status,
          assigneeAgentId: agentId,
          executionPolicy: { payload: bigBlob, ...(i === 168 ? { monitor: { intervalSec: 60 } } : {}) },
          executionState: {
            payload: bigBlob,
            ...(i === 175
              ? { status: "pending", currentParticipant: { type: "agent", agentId } }
              : { status: "pending", currentParticipant: { type: "user", userId } }),
          },
          monitorNextCheckAt: i === 168 ? new Date(baseMs + 3_600_000) : null,
          createdAt: new Date(baseMs + i * 1_000),
          updatedAt: new Date(baseMs + i * 1_000),
        });
      }
      await db.insert(issues).values(bulkRows);

      // Seed 150 subtasks under the latest 30 tasks with TOASTed JSONB payloads.
      const subtaskRows: Array<typeof issues.$inferInsert> = [];
      for (let i = 0; i < 150; i++) {
        subtaskRows.push({
          id: randomUUID(),
          companyId,
          projectId: perfProject!.id,
          parentId: parentIds[i % parentIds.length]!,
          identifier: `PCT-PS${i + 1}`,
          title: `Perf subtask ${i + 1}`,
          status: i < 135 ? "done" : "todo",
          assigneeAgentId: agentId,
          executionPolicy: { payload: bigBlob },
          executionState: { payload: bigBlob },
          createdAt: new Date(baseMs + i * 500),
          updatedAt: new Date(baseMs + i * 500),
        });
      }
      await db.insert(issues).values(subtaskRows);

      // Link an external-project task via a project chat lane handoff.
      const [lane] = await db
        .insert(issues)
        .values({
          companyId,
          projectId: perfProject!.id,
          conversationProjectId: perfProject!.id,
          conversationAgentId: agentId,
          conversationUserId: userId,
          conversationState: "waiting",
          assigneeAgentId: agentId,
          title: "Chat lane",
          status: "in_review",
        })
        .returning();
      const [linkedExternalTask] = await db
        .insert(issues)
        .values({
          companyId,
          projectId: externalProject!.id,
          identifier: "PCT-EXT-1",
          title: "Cross-project handoff task",
          status: "in_progress",
          assigneeAgentId: agentId,
          executionPolicy: { payload: bigBlob },
          executionState: { payload: bigBlob },
          createdAt: new Date(baseMs + 500_000),
          updatedAt: new Date(baseMs + 500_000),
        })
        .returning();
      await db.insert(chatTaskHandoffs).values({
        companyId,
        taskId: linkedExternalTask!.id,
        conversationId: lane!.id,
        agentId,
        sessionGeneration: 0,
      });

      // Add stopped, retrying, and cancelled-blocker edges on specific top-30 tasks so parity is exercised.
      const stoppedId = parentIds[20]!;
      const retryingId = parentIds[21]!;
      const cancelledBlockedId = parentIds[22]!;
      const cancelledBlockerId = bulkRows[140]!.id!;
      await db.insert(issueRecoveryActions).values([
        {
          companyId,
          sourceIssueId: stoppedId,
          kind: "active_run_watchdog",
          status: "active",
          ownerType: "board",
          cause: "run_failed",
          fingerprint: "fp-stopped",
          nextAction: "Inspect",
        },
        {
          companyId,
          sourceIssueId: retryingId,
          kind: "active_run_watchdog",
          status: "active",
          ownerType: "agent",
          ownerAgentId: agentId,
          cause: "transient",
          fingerprint: "fp-retry",
          nextAction: "Retry",
        },
      ]);
      await db.insert(issueRelations).values({
        companyId,
        issueId: cancelledBlockerId,
        relatedIssueId: cancelledBlockedId,
        type: "blocks",
      });

      await db.execute(sql`ANALYZE`);

      // 1. Verify route response parity + compact content-free Server-Timing header.
      const app = createApp();
      const searchSecret = "Cross-project";
      const res = await request(app)
        .get(`/api/projects/${perfProject!.id}/chat-tasks`)
        .query({ companyId, limit: 30 })
        .expect(200);

      const serverTiming = String(res.headers["server-timing"] ?? "");
      expect(serverTiming).toContain("paperclip_project_chat_tasks;dur=");
      expect(serverTiming).toContain("pct_access;dur=");
      expect(serverTiming).toContain("pct_linked;dur=");
      expect(serverTiming).toContain("pct_issues;dur=");
      expect(serverTiming).toContain("pct_groups;dur=");
      expect(serverTiming).not.toContain(perfProject!.id);
      expect(serverTiming).not.toContain(companyId);
      expect(serverTiming).not.toContain(userId);

      const searchRes = await request(app)
        .get(`/api/projects/${perfProject!.id}/chat-tasks`)
        .query({ companyId, limit: 30, q: searchSecret })
        .expect(200);
      expect(String(searchRes.headers["server-timing"] ?? "")).not.toContain(searchSecret);
      expect((searchRes.body as ProjectChatTaskPage).items.map((item) => item.identifier)).toEqual(["PCT-EXT-1"]);

      const page = res.body as ProjectChatTaskPage;
      expect(page.items).toHaveLength(30);
      expect(page.items[0]).toMatchObject({
        identifier: "PCT-EXT-1",
        otherProjectName: "External Linked Project",
      });

      const byId = new Map(page.items.map((item) => [item.issueId, item]));
      expect(byId.get(bulkRows[168]!.id!)?.group).toBe("working");
      expect(byId.get(bulkRows[168]!.id!)?.groupReason).toBe("Checks again later");
      expect(byId.get(bulkRows[174]!.id!)?.group).toBe("waiting_on_you");
      expect(byId.get(bulkRows[174]!.id!)?.groupReason).toBe("Ready for your review");
      expect(byId.get(bulkRows[175]!.id!)?.group).toBe("working");
      expect(byId.get(bulkRows[175]!.id!)?.groupReason).toBe("In review by an agent");
      expect(byId.get(stoppedId)?.group).toBe("waiting_on_you");
      expect(byId.get(stoppedId)?.groupReason).toBe("Stopped and needs your help");
      expect(byId.get(retryingId)?.group).toBe("working");
      expect(byId.get(retryingId)?.groupReason).toBe("Retrying");
      expect(byId.get(cancelledBlockedId)?.group).toBe("waiting_on_you");
      expect(byId.get(cancelledBlockedId)?.groupReason).toContain("which was cancelled");

      // Verify loadTaskGroupFacts preserves full facts on monitored & agent-review tasks.
      const facts = await loadTaskGroupFacts(db, {
        companyId,
        viewerUserId: userId,
        taskIds: [bulkRows[168]!.id!, bulkRows[175]!.id!, stoppedId],
      });
      expect(facts.get(bulkRows[168]!.id!)?.nextCheckAt).toBe(new Date(baseMs + 3_600_000).toISOString());
      expect(facts.get(bulkRows[175]!.id!)?.agentReview).toBe(true);
      expect(facts.get(stoppedId)?.stopped).toBe(true);

      // 2. Verify loadTaskGroups buffer/plan hygiene under auto and force_generic_plan.
      const actor = {
        type: "board" as const,
        userId,
        companyIds: [companyId],
        source: "session" as const,
        isInstanceAdmin: false,
      };
      const readable = await issueReadSqlCondition(db, actor);
      const capturedGroups = await captureClientQueries(db, () =>
        loadTaskGroups(db, {
          companyId,
          taskIds: parentIds,
          viewerUserId: userId,
          readable,
        }),
      );
      expect(capturedGroups.queries).toHaveLength(1);
      const groupsPlan = await explainGenericPlanTree(db, capturedGroups.queries[0]!);
      const genericBlocks =
        Number(groupsPlan["Shared Hit Blocks"] ?? 0) + Number(groupsPlan["Shared Read Blocks"] ?? 0);
      // Pre-fix loadTaskGroups detoasted 24KB executionPolicy/executionState across all 180 rows + ran 180-loop
      // correlated scans (~4,600+ blocks). Post-fix stays under 950 blocks with zero high-loop relation scans.
      expect(genericBlocks).toBeLessThan(950);
      const rawNodes = flattenRawPlan(groupsPlan);
      const highLoopRelationScans = rawNodes.filter(
        (node) =>
          (node["Relation Name"] === "issue_relations" || node["Relation Name"] === "issue_recovery_actions") &&
          Number(node["Actual Loops"] ?? 0) > 10,
      );
      expect(highLoopRelationScans).toEqual([]);

      // 3. Verify GET /projects/:id/chat-tasks main issue page query uses issues_company_project_visible_updated_idx under force_generic_plan.
      const singleConnDb = createDb(temp.connectionString, { maxConnections: 1 });
      try {
        const singleApp = express();
        singleApp.use(express.json());
        singleApp.use((req, _res, next) => {
          req.actor = actor as Express.Request["actor"];
          next();
        });
        singleApp.use("/api", projectRoutes(singleConnDb, stubStorage));
        singleApp.use(errorHandler);

        const capturedRoute = await captureClientQueries(singleConnDb, () =>
          request(singleApp)
            .get(`/api/projects/${perfProject!.id}/chat-tasks`)
            .query({ companyId, limit: 15 })
            .expect(200),
        );
        const pageQuery = capturedRoute.queries.find((q) => q.query.includes("other_project_name"));
        expect(pageQuery).toBeDefined();
        const pagePlanTree = await explainGenericPlanTree(singleConnDb, pageQuery!);
        const allPageNodes = flattenRawPlan(pagePlanTree);
        const projectLimitBranch = allPageNodes.find((node) => {
          if (node["Node Type"] !== "Limit") return false;
          const branchNodes = flattenRawPlan(node);
          return (
            branchNodes.some((child) => child["Index Name"] === "issues_company_project_visible_updated_idx") &&
            !branchNodes.some(
              (child) => child["Node Type"] === "Append" || child["Node Type"] === "Merge Append",
            )
          );
        });
        expect(projectLimitBranch).toBeDefined();
        const projectArmNodes = flattenRawPlan(projectLimitBranch!);
        expect(
          projectArmNodes.some(
            (node) =>
              (node["Node Type"] === "Index Scan" || node["Node Type"] === "Index Only Scan") &&
              node["Index Name"] === "issues_company_project_visible_updated_idx",
          ),
        ).toBe(true);
        expect(projectArmNodes.filter((node) => node["Node Type"] === "Sort")).toEqual([]);
        expect(
          projectArmNodes.filter(
            (node) => node["Node Type"] === "Bitmap Heap Scan" || node["Node Type"] === "Bitmap Index Scan",
          ),
        ).toEqual([]);
        const indexNode = projectArmNodes.find(
          (node) => node["Index Name"] === "issues_company_project_visible_updated_idx",
        )!;
        expect(Number(indexNode["Actual Rows"] ?? 0)).toBeLessThanOrEqual(16);
        for (const sortNode of allPageNodes.filter((node) => node["Node Type"] === "Sort")) {
          expect(Number(sortNode["Actual Rows"] ?? 0)).toBeLessThanOrEqual(32);
        }
      } finally {
        await singleConnDb.$client.end({ timeout: 0 });
      }
    });
  });
});
