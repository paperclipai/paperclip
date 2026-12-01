import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  heartbeatRuns,
  issueComments,
  issues,
  issueThreadInteractions,
  projects,
} from "@paperclipai/db";
import {
  createIssueSchema,
  deriveDefaultIssueScope,
  updateIssueSchema,
} from "@paperclipai/shared";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describe("deriveDefaultIssueScope & validators", () => {
  it("derives default scope from conversation, explicit scope, channel, board handoff, and creator", () => {
    expect(
      deriveDefaultIssueScope({
        createdByUserId: "user-1",
        originKind: "manual",
      }),
    ).toBe("board");

    expect(
      deriveDefaultIssueScope({
        conversationAgentId: "agent-1",
        scope: "board",
        createdByUserId: "user-1",
      }),
    ).toBe("chat");

    expect(
      deriveDefaultIssueScope({
        scope: "channel",
        createdByAgentId: "agent-1",
      }),
    ).toBe("channel");

    expect(
      deriveDefaultIssueScope({
        channelId: "channel-1",
        createdByUserId: "user-1",
      }),
    ).toBe("channel");

    expect(
      deriveDefaultIssueScope({
        isExplicitBoardHandoff: true,
        createdByAgentId: "agent-1",
      }),
    ).toBe("board");

    expect(
      deriveDefaultIssueScope({
        createdByAgentId: "agent-1",
        originKind: "manual",
      }),
    ).toBe("agent");

    expect(
      deriveDefaultIssueScope({
        createdByUserId: "user-1",
        originKind: "routine_execution",
      }),
    ).toBe("agent");
  });

  it("validates optional scope on createIssueSchema and updateIssueSchema", () => {
    expect(
      createIssueSchema.parse({ title: "Board task", scope: "board" }).scope,
    ).toBe("board");
    expect(
      createIssueSchema.parse({ title: "Channel post", scope: "channel" }).scope,
    ).toBe("channel");
    expect(
      createIssueSchema.safeParse({ title: "Bad scope", scope: "unknown" }).success,
    ).toBe(false);

    expect(updateIssueSchema.parse({ scope: "board" }).scope).toBe("board");
    expect(updateIssueSchema.safeParse({ scope: "invalid" }).success).toBe(false);
  });
});

describeEmbeddedPostgres("issues.scope visibility and lifecycle", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-scope-", {
    resetEach: async (db) => {
      await db.delete(activityLog);
      await db.delete(issueThreadInteractions);
      await db.delete(issueComments);
      await db.delete(heartbeatRuns);
      await db.delete(issues);
      await db.delete(projects);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
      await db.delete(authUsers);
    },
  });

  it("assigns scopes automatically, protects 1:1 chats, and defaults chat-to-project handoffs to board", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Issue Scope Chat");
    await ctx.db
      .insert(authUsers)
      .values({ id: userId, name: "Board User", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() })
      .onConflictDoNothing();
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Coordinator", role: "engineer", adapterType: "process" })
      .returning();
    const [project] = await ctx.db
      .insert(projects)
      .values({ companyId, name: "Web App" })
      .returning();

    const svc = issueService(ctx.db);
    const chat = await svc.create(companyId, {
      title: "Chat with Coordinator",
      conversationAgentId: agent!.id,
      conversationUserId: userId,
      assigneeAgentId: agent!.id,
      conversationState: "waiting",
      status: "in_review",
      createdByUserId: userId,
    });
    expect(chat.scope).toBe("chat");

    await expect(
      svc.create(companyId, {
        title: "Invalid conversation scope",
        conversationAgentId: agent!.id,
        conversationUserId: `other-${randomUUID()}`,
        assigneeAgentId: agent!.id,
        conversationState: "waiting",
        status: "in_review",
        scope: "board",
      }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      svc.update(chat.id, { scope: "board" }),
    ).rejects.toMatchObject({ status: 422 });
    expect((await svc.getById(chat.id))?.scope).toBe("chat");

    // Conversation stays excluded from default list, Mine, and unreadInboxIssueIds,
    // while still discoverable via explicit `q` search, `scope=chat`, or `issueIds`.
    expect((await svc.list(companyId)).map((row) => row.id)).not.toContain(chat.id);
    expect(await svc.count(companyId)).toBe(0);
    expect(
      (await svc.list(companyId, { touchedByUserId: userId })).map((row) => row.id),
    ).not.toContain(chat.id);
    expect(
      await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`),
    ).not.toContain(chat.id);
    expect(
      (await svc.list(companyId, { q: "Chat with Coordinator" })).map((row) => row.id),
    ).toContain(chat.id);
    expect(
      (await svc.list(companyId, { scope: "chat" })).map((row) => row.id),
    ).toContain(chat.id);
    expect(
      (await svc.list(companyId, { issueIds: [chat.id] })).map((row) => row.id),
    ).toContain(chat.id);

    // Chat-to-project handoff via suggest_tasks gets scope = 'board'.
    const interaction = await issueThreadInteractionService(ctx.db).create(
      chat,
      {
        kind: "suggest_tasks",
        payload: {
          version: 1,
          tasks: [
            {
              clientKey: "handoff-1",
              title: "Ship scope foundation",
              projectId: project!.id,
              assigneeAgentId: agent!.id,
            },
          ],
        },
      },
      { agentId: agent!.id },
    );
    const accepted = await issueThreadInteractionService(ctx.db).acceptSuggestedTasks(
      chat,
      interaction.id,
      {},
      { userId, suggestedTaskEffectsAuthorized: true },
    );
    const suggestedTaskId = accepted.createdIssues[0]!.id;
    const suggestedTask = await svc.getById(suggestedTaskId);
    expect(suggestedTask?.scope).toBe("board");

    // Chat-to-project handoff via native create_task from a conversation run gets scope = 'board'.
    const [chatRun] = await ctx.db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: chat.id,
        responsibleUserId: userId,
        contextSnapshot: {
          issueId: chat.id,
          conversationMode: true,
          conversationSessionGeneration: chat.conversationSessionGeneration,
        },
      })
      .returning();
    await ctx.db
      .update(issues)
      .set({ executionRunId: chatRun!.id })
      .where(eq(issues.id, chat.id));
    const authority = new PaperclipRunnerToolAuthority(ctx.db, {
      companyId,
      agentId: agent!.id,
      issueId: chat.id,
      runId: chatRun!.id,
    });
    const nativeHandoff = (await authority.execute({
      tool: "create_task",
      callId: randomUUID(),
      arguments: {
        idempotencyKey: "native-chat-handoff",
        title: "Native chat handoff task",
        projectId: project!.id,
      },
    })) as { task: { id: string } };
    const nativeTask = await svc.getById(nativeHandoff.task.id);
    expect(nativeTask?.scope).toBe("board");

    // Both handoffs appear in default list even with includeAgentCreatedTasks: false.
    const app = routeApp(ctx.db, actor, issueRoutes);
    const boardRes = await request(app)
      .get(`/api/companies/${companyId}/issues?includeAgentCreatedTasks=false`)
      .expect(200);
    expect(boardRes.body.map((row: { id: string }) => row.id).sort()).toEqual(
      [suggestedTaskId, nativeHandoff.task.id].sort(),
    );
    expect(boardRes.body.every((row: { scope: string }) => row.scope === "board")).toBe(true);
  });

  it("isolates channel issues from default lists and Mine, filters by scope, and promotes via update", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Issue Scope Channel");
    const svc = issueService(ctx.db);

    const boardTask = await svc.create(companyId, {
      title: "Board task",
      status: "todo",
      createdByUserId: userId,
    });
    const channelPost = await svc.create(companyId, {
      title: "Deploy v1.2.3",
      status: "backlog",
      scope: "channel",
      createdByUserId: userId,
    });
    const agentTask = await svc.create(companyId, {
      title: "Routine audit",
      status: "todo",
      originKind: "routine_execution",
      responsibleUserId: userId,
    });

    expect(boardTask.scope).toBe("board");
    expect(channelPost.scope).toBe("channel");
    expect(agentTask.scope).toBe("agent");

    // Default list includes board + agent, excludes channel.
    const defaultList = await svc.list(companyId);
    expect(defaultList.map((row) => row.id).sort()).toEqual(
      [boardTask.id, agentTask.id].sort(),
    );
    expect(await svc.count(companyId)).toBe(2);

    // Mine / unreadInboxIssueIds exclude channel even when created by userId.
    expect(
      (await svc.list(companyId, { touchedByUserId: userId })).map((row) => row.id),
    ).toEqual([boardTask.id]);
    expect(
      await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`),
    ).not.toContain(channelPost.id);

    // Explicit scope='channel' or issueIds returns the channel issue.
    expect(
      (await svc.list(companyId, { scope: "channel" })).map((row) => row.id),
    ).toEqual([channelPost.id]);
    expect(
      (await svc.list(companyId, { issueIds: [channelPost.id] })).map((row) => row.id),
    ).toEqual([channelPost.id]);
    expect(
      (await svc.list(companyId, { scope: "board,channel" })).map((row) => row.id).sort(),
    ).toEqual([boardTask.id, channelPost.id].sort());

    const app = routeApp(ctx.db, actor, issueRoutes);
    const channelRes = await request(app)
      .get(`/api/companies/${companyId}/issues?scope=channel`)
      .expect(200);
    expect(channelRes.body.map((row: { id: string }) => row.id)).toEqual([channelPost.id]);
    expect(channelRes.body[0].scope).toBe("channel");

    const multiRes = await request(app)
      .get(`/api/companies/${companyId}/issues?scope=board,agent&view=compact`)
      .expect(200);
    expect(multiRes.body.map((row: { id: string }) => row.id).sort()).toEqual(
      [boardTask.id, agentTask.id].sort(),
    );
    expect(multiRes.body.map((row: { scope: string }) => row.scope).sort()).toEqual([
      "agent",
      "board",
    ]);

    await request(app)
      .get(`/api/companies/${companyId}/issues?scope=bogus`)
      .expect(400);

    // Promote channel item to board via PATCH /issues/:id.
    const promoted = await request(app)
      .patch(`/api/issues/${channelPost.id}`)
      .send({ scope: "board", status: "todo" })
      .expect(200);
    expect(promoted.body.scope).toBe("board");
    expect(promoted.body.status).toBe("todo");

    expect(
      (await svc.list(companyId, { includeAgentCreatedTasks: false })).map((row) => row.id).sort(),
    ).toEqual([boardTask.id, channelPost.id].sort());

    // Explicit scope wins even when includeAgentCreatedTasks=false.
    const explicitAgentRes = await request(app)
      .get(`/api/companies/${companyId}/issues?scope=agent&includeAgentCreatedTasks=false`)
      .expect(200);
    expect(explicitAgentRes.body.map((row: { id: string }) => row.id)).toEqual([agentTask.id]);

    // Non-conversation issues cannot take scope 'chat' on create or update.
    await expect(
      svc.create(companyId, {
        title: "Bogus non-chat",
        status: "todo",
        scope: "chat",
        createdByUserId: userId,
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      svc.update(boardTask.id, { scope: "chat" }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("forbids agent actors from forging scope='board' on POST, child POST, decomposition POST, or PATCH", async () => {
    const { companyId, userId, actor: boardActor } = await seedCompanyWithBoardAccess(ctx.db, "Issue Scope Agent Authz");
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Caller", role: "engineer", adapterType: "process" })
      .returning();
    const svc = issueService(ctx.db);
    const agentTask = await svc.create(companyId, {
      title: "Agent task",
      status: "todo",
      createdByAgentId: agent!.id,
      assigneeAgentId: agent!.id,
    });
    const agentActor = {
      type: "agent",
      companyId,
      agentId: agent!.id,
      runId: undefined,
      source: "agent_jwt",
      onBehalfOfUserId: null,
      onBehalfOfMemberships: [],
    } as unknown as Parameters<typeof routeApp>[1];
    const agentApp = routeApp(ctx.db, agentActor, issueRoutes);
    const boardApp = routeApp(ctx.db, boardActor, issueRoutes);

    await request(agentApp)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Spoofed board task", status: "todo", scope: "board" })
      .expect(403);

    await request(agentApp)
      .post(`/api/issues/${agentTask.id}/children`)
      .send({ title: "Spoofed board child", status: "todo", scope: "board" })
      .expect(403);

    await request(agentApp)
      .post(`/api/issues/${agentTask.id}/accepted-plan-decompositions`)
      .send({
        acceptedPlanRevisionId: randomUUID(),
        children: [{ title: "Spoofed plan child", status: "todo", scope: "board" }],
      })
      .expect(403);

    await request(agentApp)
      .patch(`/api/issues/${agentTask.id}`)
      .send({ scope: "board" })
      .expect(403);
    expect((await svc.getById(agentTask.id))?.scope).toBe("agent");

    // Direct service creation by an agent without handoff provenance also rejects scope='board'.
    await expect(
      svc.create(companyId, {
        title: "Direct service spoof",
        status: "todo",
        scope: "board",
        createdByAgentId: agent!.id,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // A normal agent-created issue or child defaults to 'agent' cleanly.
    const createdByAgent = await request(agentApp)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Ordinary agent task", status: "todo" })
      .expect(201);
    expect(createdByAgent.body.scope).toBe("agent");

    const boardChild = await request(boardApp)
      .post(`/api/issues/${agentTask.id}/children`)
      .send({ title: "Board child", status: "todo", scope: "board" })
      .expect(201);
    expect(boardChild.body.scope).toBe("board");
    expect(userId).toBeTruthy();
  });

  it("handles includeAgentCreatedTasks=false with creationVisibilityUserId and includeAgentCreatedTasks=true", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Issue Scope Agent");
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Worker", role: "engineer", adapterType: "process" })
      .returning();
    const svc = issueService(ctx.db);

    const boardTask = await svc.create(companyId, {
      title: "Human task",
      status: "todo",
      createdByUserId: userId,
    });
    const agentTask = await svc.create(companyId, {
      title: "Agent subtask",
      status: "todo",
      createdByAgentId: agent!.id,
    });
    const touchedAgentTask = await svc.create(companyId, {
      title: "Touched agent task",
      status: "todo",
      createdByAgentId: agent!.id,
    });
    await svc.addComment(touchedAgentTask.id, "Human follow-up", { userId });

    const channelTask = await svc.create(companyId, {
      title: "Touched channel post",
      status: "backlog",
      scope: "channel",
      createdByUserId: userId,
    });
    await svc.addComment(channelTask.id, "Channel reply", { userId });

    expect(
      (await svc.list(companyId, { includeAgentCreatedTasks: false })).map((row) => row.id),
    ).toEqual([boardTask.id]);

    // With creationVisibilityUserId, user-touched agent tasks are included,
    // while untouched agent tasks and channel tasks stay excluded.
    expect(
      (
        await svc.list(companyId, {
          includeAgentCreatedTasks: false,
          creationVisibilityUserId: userId,
        })
      )
        .map((row) => row.id)
        .sort(),
    ).toEqual([boardTask.id, touchedAgentTask.id].sort());

    // includeAgentCreatedTasks: true includes both board and agent, still excludes channel.
    expect(
      (await svc.list(companyId, { includeAgentCreatedTasks: true }))
        .map((row) => row.id)
        .sort(),
    ).toEqual([boardTask.id, agentTask.id, touchedAgentTask.id].sort());
  });

  it("derives scope='agent' for creatorless imported tasks so includeAgentCreatedTasks=false excludes them", async () => {
    const { companyId } = await seedCompanyWithBoardAccess(ctx.db, "Imported scope");
    const svc = issueService(ctx.db);
    const importedId = randomUUID();

    await svc.importIssues(companyId, [
      {
        id: importedId,
        ref: "imported-task",
        projectId: null,
        projectWorkspaceId: null,
        title: "Imported historical task",
        description: null,
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        billingCode: null,
        assigneeAdapterOverrides: null,
        executionWorkspaceSettings: null,
        labelIds: [],
        monitorNotes: null,
        monitorScheduledBy: null,
      },
    ]);

    const imported = await svc.getById(importedId);
    expect(imported?.scope).toBe("agent");
    expect(await svc.list(companyId, { includeAgentCreatedTasks: false })).toEqual([]);
    expect((await svc.list(companyId, { scope: "agent" })).map((row) => row.id)).toEqual([
      importedId,
    ]);
  });
});
