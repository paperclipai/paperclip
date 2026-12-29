import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
  issueThreadInteractions,
  projects,
} from "@paperclipai/db";
import type { ProjectChatTaskPage } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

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
    app.use("/api", projectRoutes(db, stubStorage));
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

    // 1. Open blocker task (running) -> group: "working"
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

    // 2. Task blocked on PCT-1 -> server loadTaskGroups must group under "working" (not "waiting_on_you")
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

    // 3. Task with a pending question -> server loadTaskGroups must group under "waiting_on_you"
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
      prompt: "Which copy variant should we ship?",
      payload: {
        version: 1,
        questions: [{ id: "q1", prompt: "Variant?", selectionMode: "single", options: [{ id: "a", label: "A" }] }],
      },
      createdByAgentId: agentId,
    });

    // 4. Older completed task -> group: "resolved", also tests pagination + search
    await db.insert(issues).values({
      companyId,
      projectId,
      identifier: "PCT-4",
      title: "Legacy migration 100%_complete",
      status: "done",
      assigneeAgentId: agentId,
      updatedAt: new Date(baseTime + 2_000),
    });

    // 5. Oldest unstarted task -> group: "not_started"
    await db.insert(issues).values({
      companyId,
      projectId,
      identifier: "PCT-5",
      title: "Backlog archive cleanup",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: new Date(baseTime + 1_000),
    });

    // 6. Hidden task and conversation issue must be excluded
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

  it("paginates older project tasks with cursor without duplicates or gaps and searches across all pages", async () => {
    const app = createApp();
    const page1 = await request(app)
      .get(`/api/projects/${projectId}/chat-tasks`)
      .query({ companyId, limit: 2 })
      .expect(200);
    const body1 = page1.body as ProjectChatTaskPage;
    expect(body1.items.map((item) => item.identifier)).toEqual(["PCT-1", "PCT-2"]);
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

    // Server-side search finds an older task outside page 1 and escapes LIKE wildcards.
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
});
