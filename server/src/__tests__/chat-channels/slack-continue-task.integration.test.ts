import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { issueService } from "../../services/issues.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("chat channels: slack continue_task", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { seedCompany, configuredSlackEndpoint, deliverMessage, readIssueCommentsByIssueId, readIssuesByCompanyId } = h;

  async function trackerTask(options: { requireAtMention?: boolean } = {}) {
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await seedCompany();
    const configured = await configuredSlackEndpoint(fixture, { allowUnlinkedPeople: false, ...options });
    const { endpoint } = configured;
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UASKER" }).returning();
    await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date() });
    for (const channel of ["CASK", "COTHER"])
      await db.insert(chatEndpointResources).values({ companyId: fixture.companyId, endpointId: endpoint.id, type: "channel", providerResourceId: channel, label: `#${channel.toLowerCase()}`, enabled: true, availability: "available" });
    const [issue] = await db.insert(issues).values({ companyId: fixture.companyId, title: "Pick the button color", status: "in_progress", assigneeAgentId: fixture.assignedAgentId, responsibleUserId: "owner-user" }).returning();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", responsibleUserId: "owner-user", contextSnapshot: { issueId: issue.id, source: "routine" } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: issue.id, responsibleUserId: "owner-user", cause: "routine" });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: issue.id, endpointId: endpoint.id };
    return { ...configured, fixture, issue, binding };
  }

  function stubSlack(post: (args: Record<string, string>) => Response | Promise<Response>, extra: Record<string, (args: Record<string, string>) => Response> = {}) {
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split("/").at(-1)!;
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      if (method === "users.info") return Response.json({ ok: true, user: { id: "UASKER", team_id: "T-PAPERCLIP" } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: args.channel?.startsWith("C") ? { id: args.channel, is_member: true } : { id: args.channel, is_im: true, user: "UASKER" } });
      if (method === "conversations.open") return Response.json({ ok: true, channel: { id: "DASKER" } });
      if (method === "conversations.members") return Response.json({ ok: true, members: ["UASKER"] });
      if (method === "chat.postMessage") return post(args);
      if (extra[method]) return extra[method](args);
      throw new Error(`Unexpected Slack operation ${method}`);
    });
    vi.stubGlobal("fetch", upstream);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    return upstream;
  }

  async function actionFor(endpointId: string, issueId: string, idempotencyKey: string) {
    const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpointId), eq(chatActions.providerActionId, `slack-tool:${issueId}:${idempotencyKey}`)));
    return action!;
  }

  async function conversationsFor(endpointId: string) {
    return db.select().from(chatConversations).where(eq(chatConversations.endpointId, endpointId));
  }

  it("binds an asking thread to a tracker task, continues the task from a reply, and keeps one thread per task", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    const { resolveSlackTaskAuthority } = await import("../../services/connectors/slack-authority.js");
    const { callbacks, endpoint, service, wakeup, fixture, issue, binding } = await trackerTask({ requireAtMention: true });
    let nextTs = 9100;
    const upstream = stubSlack(args => Response.json({ ok: true, channel: args.channel, ts: `${nextTs++}.1` }));

    const plain = { channel: "CASK", text: "FYI: started on the button work.", idempotencyKey: randomUUID() };
    await expect(executeConnectorTool(db, binding, "slack_post_message", plain)).resolves.toMatchObject({ status: "completed" });
    expect((await actionFor(endpoint.id, issue.id, plain.idempotencyKey)).result).not.toHaveProperty("thread");
    expect(await conversationsFor(endpoint.id)).toHaveLength(0);

    const ask = { channel: "CASK", text: "Which button should change color?", continue_task: true, idempotencyKey: randomUUID() };
    await expect(executeConnectorTool(db, binding, "slack_post_message", ask)).resolves.toMatchObject({ status: "completed" });
    const posted = upstream.mock.calls.filter(call => String(call[0]).endsWith("/chat.postMessage")).at(-1)!;
    expect(String(posted[1]?.body)).not.toContain("continue_task");
    expect((await actionFor(endpoint.id, issue.id, ask.idempotencyKey)).result).toMatchObject({ thread: { state: "bound", threadTs: "9101.1" } });
    const [bound] = await conversationsFor(endpoint.id);
    expect(bound).toMatchObject({ issueId: issue.id, externalConversationId: "slack:CASK", externalThreadId: "slack:CASK:9101.1", externalLabel: "#cask", isDirectMessage: false, state: "active" });
    await expect(resolveSlackTaskAuthority(db, binding)).resolves.toMatchObject({ conversation: { id: bound.id } });

    await executeConnectorTool(db, binding, "slack_post_message", ask);
    expect(upstream.mock.calls.filter(call => String(call[0]).endsWith("/chat.postMessage"))).toHaveLength(2);
    await expect(executeConnectorTool(db, binding, "slack_post_message", { ...ask, continue_task: false })).rejects.toThrow("different Slack operation");

    const sameThread = { channel: "CASK", thread_ts: "9101.1", text: "Adding one detail.", continue_task: true, idempotencyKey: randomUUID() };
    await executeConnectorTool(db, binding, "slack_post_message", sameThread);
    expect((await actionFor(endpoint.id, issue.id, sameThread.idempotencyKey)).result).toMatchObject({ thread: { state: "bound", threadTs: "9101.1" } });
    const second = { channel: "COTHER", text: "A second question elsewhere.", continue_task: true, idempotencyKey: randomUUID() };
    await executeConnectorTool(db, binding, "slack_post_message", second);
    expect((await actionFor(endpoint.id, issue.id, second.idempotencyKey)).result).toMatchObject({ thread: { state: "not_bound", reason: "task_has_other_thread" } });
    expect(await conversationsFor(endpoint.id)).toHaveLength(1);
    await expect(resolveSlackTaskAuthority(db, binding)).resolves.toMatchObject({ conversation: { id: bound.id } });

    const configured = await service.get(endpoint.id);
    const thread = makeThread({ channelId: "slack:CASK", id: "slack:CASK:9101.1", name: "cask" });
    wakeup.mockClear();
    await deliverMessage({
      callbacks, endpointId: endpoint.id, thread: thread.thread,
      message: makeMessage({ id: "9200.1", text: `<@${configured.botExternalId}> The Save button`, mentioned: true, userId: "UASKER" }),
      trigger: "mention",
    });
    expect(wakeup).toHaveBeenCalledTimes(1);
    await deliverMessage({
      callbacks, endpointId: endpoint.id, thread: thread.thread,
      message: makeMessage({ id: "9200.2", text: "and make it green", userId: "UASKER" }),
      trigger: "subscribed_message",
    });
    expect(wakeup).toHaveBeenCalledTimes(2);
    const bodies = (await readIssueCommentsByIssueId(issue.id)).map(comment => comment.body);
    expect(bodies).toContainEqual(expect.stringContaining("The Save button"));
    expect(bodies).toContainEqual(expect.stringContaining("and make it green"));
    expect(await readIssuesByCompanyId(fixture.companyId)).toHaveLength(1);
  });

  it("lets a teammate without a linked Slack account comment on a bound task and does not mirror the comment", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    const { endpoint, issue, binding } = await trackerTask();
    await db.update(chatEndpoints).set({ publicationMode: "automatic" }).where(eq(chatEndpoints.id, endpoint.id));
    stubSlack(args => Response.json({ ok: true, channel: args.channel, ts: "9500.1" }));
    const ask = { channel: "CASK", text: "Which color?", continue_task: true, idempotencyKey: randomUUID() };
    await executeConnectorTool(db, binding, "slack_post_message", ask);
    expect(await conversationsFor(endpoint.id)).toHaveLength(1);

    const comment = await issueService(db).addComment(issue.id, "Taking a look in Paperclip", { userId: "teammate-user" }, { authorType: "user", mirrorToSlack: true });
    expect(comment.body).toBe("Taking a look in Paperclip");
    const mirrored = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "slack_board_message")));
    expect(mirrored).toHaveLength(0);
  });

  it("leaves a thread owned by another task with its owner and does not bind direct messages", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    const { endpoint, fixture, issue, binding } = await trackerTask();
    stubSlack(args => Response.json({ ok: true, channel: args.channel, ts: "9300.5" }));
    const [owner] = await db.insert(issues).values({ companyId: fixture.companyId, title: "Started in Slack", status: "in_progress", assigneeAgentId: fixture.assignedAgentId, responsibleUserId: "owner-user" }).returning();
    await db.insert(chatConversations).values({ companyId: fixture.companyId, endpointId: endpoint.id, issueId: owner.id, externalConversationId: "slack:CASK", externalThreadId: "slack:CASK:9300.1", externalLabel: "#cask", state: "active" });

    const owned = { channel: "CASK", thread_ts: "9300.1", text: "Is this still open?", continue_task: true, idempotencyKey: randomUUID() };
    await executeConnectorTool(db, binding, "slack_post_message", owned);
    expect((await actionFor(endpoint.id, issue.id, owned.idempotencyKey)).result).toMatchObject({ thread: { state: "not_bound", reason: "thread_owned_by_another_task" } });
    const rows = await conversationsFor(endpoint.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issueId: owner.id });

    await executeConnectorTool(db, binding, "slack_open_dm", { idempotencyKey: randomUUID() });
    const direct = { channel: "DASKER", text: "Quick question for you.", continue_task: true, idempotencyKey: randomUUID() };
    await executeConnectorTool(db, binding, "slack_post_message", direct);
    expect((await actionFor(endpoint.id, issue.id, direct.idempotencyKey)).result).toMatchObject({ thread: { state: "not_bound", reason: "direct_message" } });
    expect(await conversationsFor(endpoint.id)).toHaveLength(1);
  });

  it("binds the thread when an uncertain post is settled by delivery reconciliation", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    const { executeSlackTool } = await import("../../services/connectors/slack.js");
    const { resolveSlackTaskAuthority } = await import("../../services/connectors/slack-authority.js");
    const { endpoint, issue, binding } = await trackerTask();
    const botId = (await resolveSlackTaskAuthority(db, binding)).endpoint.botExternalId;
    const ask = { channel: "CASK", text: "Did this arrive?", continue_task: true, idempotencyKey: randomUUID() };
    const upstream = stubSlack(() => { throw new Error("connection reset after send"); }, {
      "conversations.history": () => Response.json({ ok: true, messages: [{ ts: "9400.1", client_msg_id: ask.idempotencyKey, user: botId }] }),
    });

    await expect(executeConnectorTool(db, binding, "slack_post_message", ask)).rejects.toMatchObject({ details: { state: "uncertain" } });
    expect(await conversationsFor(endpoint.id)).toHaveLength(0);
    const action = await actionFor(endpoint.id, issue.id, ask.idempotencyKey);
    await expect(executeSlackTool(db, binding, "slack_delivery", { actionId: action.id }, upstream as typeof fetch)).resolves.toMatchObject({
      state: "delivered",
      receipt: { reconciled: true, thread: { state: "bound", threadTs: "9400.1" } },
    });
    expect(await conversationsFor(endpoint.id)).toEqual([expect.objectContaining({ issueId: issue.id, externalThreadId: "slack:CASK:9400.1" })]);
    await expect(executeSlackTool(db, binding, "slack_delivery", { actionId: action.id }, upstream as typeof fetch)).resolves.toMatchObject({ receipt: { thread: { state: "bound" } } });
    expect(await conversationsFor(endpoint.id)).toHaveLength(1);
  });
});
