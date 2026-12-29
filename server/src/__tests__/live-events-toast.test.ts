import { createServer } from "node:http";
import { clearMembershipReadCacheForDb } from "../services/membership-read-cache.js";
import { once } from "node:events";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { activityToastIdentity } from "../realtime/activity-toast-identity.js";
import { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { publishLiveEvent } from "../services/live-events.js";
import { taskToastEligible } from "../realtime/task-toast-eligibility.js";
import { idleWorkSnapshot } from "../services/task-admission.js";

vi.mock("../realtime/task-toast-eligibility.js", () => ({ taskToastEligible: vi.fn(async () => false) }));

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({ decide: async ({ resource }: { resource: { issueId: string } }) => ({ allowed: resource.issueId !== "hidden" }) }),
}));
vi.mock("../services/heartbeat-run-privacy.js", () => ({
  getHeartbeatRunReadDecisions: async (_db: unknown, _access: unknown, _actor: unknown, runs: { issueId?: string }[]) =>
    runs.map(run => run.issueId !== "hidden"),
}));
function database(onPredicate: (kind: "where" | "join", condition: SQL) => void = () => {}, conversationAgentId: string | null = null, conversationProjectId: string | null = null) {
  return { select: (fields: Record<string, unknown> = {}) => {
    let table = "";
    const query = {
      from: (value: Parameters<typeof getTableName>[0]) => { table = getTableName(value); return query; },
      innerJoin: (_table: unknown, condition: SQL) => { onPredicate("join", condition); return query; },
      where: (condition: SQL) => { onPredicate("where", condition); return query; },
      orderBy: () => query,
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(table === "instance_settings"
        ? [{ id: "settings", general: { censorUsernameInLogs: false }, experimental: {} }] : []).then(resolve),
      limit: async () => {
        if (table === "issues") return [{ id: "task", identifier: "PAP-1234", title: "Fix task notifications", conversationAgentId, conversationProjectId }];
        if (table === "company_memberships") return fields.name ? [{ name: "Alex Example", image: "/alex.png" }] : [{ id: "membership" }];
        if (table === "issue_comments") return fields.id ? [{ id: "verified-comment" }] : [{ body: "Ready for review" }];
        if (table === "agents") return [{ name: "Coder", appearance: { schemaVersion: 1, characterVersion: "cap-v1", paletteId: "bubblegum-sky" } }];
        return [];
      },
    };
    return query;
  } };
}
describe("authenticated activity notifications", () => {
  it("retains live delivery idle work until the identifier read settles after the last socket closes", async () => {
    const baseline = idleWorkSnapshot().active;
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const db = database(), select = db.select;
    db.select = (fields = {}) => {
      const query = select(fields);
      if (fields.identifier) {
        const limit = query.limit;
        query.limit = async () => { entered(); await pending; return limit(); };
      }
      return query;
    };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, db as never, { deploymentMode: "local_trusted" });
    const closed = new Promise<void>(resolve => wss.on("connection", socket => socket.on("close", resolve)));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
      // System activity has no actor lookup: this gate is the new identifier SQL.
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "system",
      } });
      await started;
      socket.terminate();
      await closed;
      expect(wss.clients.size).toBe(0);
      expect(idleWorkSnapshot().active).toBe(baseline + 1);
      release();
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
    } finally {
      release();
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
    }
  });

  it.each(["local_trusted", "authenticated"] as const)("keeps authorized notifications when optional identifier reads fail (%s)", async deploymentMode => {
    const db = database();
    const select = db.select;
    const identifierRead = vi.fn();
    db.select = (fields = {}) => {
      if (fields.identifier) {
        identifierRead();
        if (identifierRead.mock.calls.length <= 3) throw new Error("Identifier lookup unavailable");
      }
      return select(fields);
    };
    const server = createServer();
    setupLiveEventsWebSocketServer(server, db as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      const delivered = new Promise<void>(resolve => socket.on("message", data => {
        const event = JSON.parse(data.toString());
        messages.push(event);
        if (event.payload.entityId === "after-failure") resolve();
      }));
      const activity = (entityId: string, actorType: string) => publishLiveEvent({
        companyId: "company", type: "activity.logged", payload: {
          action: "issue.updated", entityType: "issue", entityId, actorType,
          actorId: actorType === "user" ? "viewer" : actorType === "agent" ? "agent" : null,
          issueIdentifier: "SPOOF-1", details: { secret: "private task details" },
        },
      });
      if (deploymentMode === "authenticated") activity("hidden", "system");
      for (const actorType of ["system", "agent", "user"]) {
        activity("visible", actorType);
      }
      activity("after-failure", "system");
      await delivered;
      expect(messages).toHaveLength(4);
      expect(identifierRead).toHaveBeenCalledTimes(4);
      for (const [index, actorType] of ["system", "agent", "user"].entries()) {
        const event = messages[index];
        expect(event.payload).toMatchObject({ entityId: "visible", actorType, issueIdentifier: null });
        if (actorType === "agent") expect(event.payload.actorName).toBe("Coder");
        if (actorType === "user") expect(event.payload.actorName).toBe("Alex Example");
        if (deploymentMode === "authenticated") expect(event.payload).not.toHaveProperty("details");
        // Routine updates are not task identity changes.
        expect(event.payload.taskIdentityChanged).toBe(false);
      }
      expect(messages[3].payload.issueIdentifier).toBe("PAP-1234");
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(["authenticated", "local_trusted"] as const)("delivers useful task content through the real socket (%s)", async deploymentMode => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", data => messages.push(JSON.parse(data.toString())));
      const activity = (entityId: string, action: string, details: Record<string, unknown>) => publishLiveEvent({
        companyId: "company", type: "activity.logged", payload: {
          action, entityType: "issue", entityId, actorType: "system", issueTitle: "Spoofed title", details,
          notificationDetails: { bodySnippet: "Spoofed preview" },
        },
      });
      const changes = { status: { from: "in_progress", to: "done" }, description: { from: "private old", to: "private new" } };
      if (deploymentMode === "authenticated") activity("hidden", "issue.comment_added", { bodySnippet: "Hidden comment" });
      let delivery = once(socket, "message");
      activity("visible", "issue.updated", { source: "comment", changes, secret: "private token" });
      await delivery;
      delivery = once(socket, "message");
      activity("visible", "issue.comment_added", { commentId: "comment-1", bodySnippet: "Ready for review", changes, secret: "private token" });
      await delivery;
      expect(messages).toHaveLength(2);
      expect(messages[0].payload).toMatchObject({ issueTitle: "Fix task notifications", notificationDetails: {
        source: "comment", status: "done", statusFrom: "in_progress", descriptionChanged: true,
      } });
      expect(messages[1].payload).toMatchObject({ issueTitle: "Fix task notifications", notificationDetails: {
        commentId: "comment-1", bodySnippet: "Ready for review", status: "done", statusFrom: "in_progress", descriptionChanged: true,
      } });
      if (deploymentMode === "authenticated") {
        expect(messages[1].payload).not.toHaveProperty("details");
        expect(JSON.stringify(messages)).not.toMatch(/private token|private old|private new|Spoofed|Hidden comment/);
      }
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(["authenticated", "local_trusted"] as const)("withholds retired case activity events on %s sockets", async deploymentMode => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", data => messages.push(JSON.parse(data.toString())));
      publishLiveEvent({
        companyId: "company",
        type: "activity.logged",
        payload: {
          action: "case.updated",
          entityType: "case",
          entityId: "visible-case",
          issueId: "visible",
          details: { phase: "verification" },
        },
      });
      const next = once(socket, "message");
      publishLiveEvent({
        companyId: "company",
        type: "activity.logged",
        payload: {
          action: "issue.updated",
          entityType: "issue",
          entityId: "visible",
          actorType: "system",
        },
      });
      await next;
      expect(messages).toHaveLength(1);
      expect(messages[0].payload).toMatchObject({ action: "issue.updated", entityType: "issue", entityId: "visible" });
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("delivers an agent setup progress update to the page with only the checklist id", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode: "authenticated",
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const message = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "agent_setup_progress.updated", payload: { progressId: "progress-1", token: "never-sent" } });
      const [data] = await message;
      const event = JSON.parse(data.toString());
      expect(event).toMatchObject({ type: "agent_setup_progress.updated", payload: { progressId: "progress-1" } });
      expect(event.payload).toEqual({ progressId: "progress-1" });
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("delivers personal Recents receipts only to the owner's connections, without details", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const alice = new WebSocket(url, { headers: { "x-test-viewer": "alice" } });
    const bob = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    try {
      await Promise.all([once(alice, "open"), once(bob, "open")]);
      const bobMessages: unknown[] = [];
      bob.on("message", (data) => bobMessages.push(JSON.parse(data.toString())));
      const aliceMessage = once(alice, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "recent_tasks.recorded", entityType: "company", entityId: "company",
        actorType: "user", actorId: "alice", details: { userId: "alice" },
      } });
      const [data] = await aliceMessage;
      expect(JSON.parse(data.toString()).payload).toEqual({ action: "recent_tasks.recorded", entityType: "company", entityId: "company" });
      // A later event for Bob proves the earlier one was withheld, not just slow.
      const bobMessage = once(bob, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "recent_tasks.removed", entityType: "company", entityId: "company",
        actorType: "user", actorId: "bob", details: { userId: "bob", clientMutationId: "mut-bob-01" },
      } });
      await bobMessage;
      expect(bobMessages).toHaveLength(1);
      expect(bobMessages[0]).toMatchObject({ payload: { action: "recent_tasks.removed", clientMutationId: "mut-bob-01" } });
    } finally {
      alice.terminate(); bob.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("stops delivering chat share events to a person whose membership ended while connected", async () => {
    const db = database();
    const select = db.select;
    let removed = false;
    db.select = (fields = {}) => {
      const query = select(fields);
      const limit = query.limit;
      let table = "";
      const from = query.from;
      query.from = (value) => { table = getTableName(value); return from(value); };
      // After removal the membership read finds nothing, as for a removed or suspended member.
      query.limit = async () => (removed && table === "company_memberships" && !fields.name ? [] : limit());
      return query;
    };
    const server = createServer();
    setupLiveEventsWebSocketServer(server, db as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const recipient = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    try {
      await once(recipient, "open");
      const received: Array<{ payload: Record<string, unknown> }> = [];
      recipient.on("message", (data) => received.push(JSON.parse(data.toString())));
      const share = (entityId: string) => publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "chat_share.read", entityType: "chat_share", entityId,
        actorType: "user", actorId: "alice", details: { recipientUserIds: ["alice", "bob"] },
      } });
      share("share-1");
      await vi.waitFor(() => expect(received).toHaveLength(1));

      // Removing a member clears the cached membership, as the service does.
      removed = true;
      clearMembershipReadCacheForDb(db);
      share("share-2");
      // A conversation event follows the same rule.
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "direct_chat.read", entityType: "direct_chat", entityId: "alice",
        actorType: "user", actorId: "alice", details: { recipientUserIds: ["alice", "bob"] },
      } });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(received.map((message) => message.payload.entityId)).toEqual(["share-1"]);
    } finally {
      recipient.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("delivers a chat share only to its sender and recipients, without details", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const sender = new WebSocket(url, { headers: { "x-test-viewer": "alice" } });
    const recipient = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    const bystander = new WebSocket(url, { headers: { "x-test-viewer": "carol" } });
    try {
      await Promise.all([once(sender, "open"), once(recipient, "open"), once(bystander, "open")]);
      const bystanderMessages: Array<{ payload: Record<string, unknown> }> = [];
      bystander.on("message", (data) => bystanderMessages.push(JSON.parse(data.toString())));
      const senderMessage = once(sender, "message");
      const recipientMessage = once(recipient, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "chat_share.created", entityType: "chat_share", entityId: "share-1", issueId: "task",
        actorType: "user", actorId: "alice",
        details: { issueId: "task", itemCount: 2, recipientUserIds: ["bob"] },
      } });
      const expected = { action: "chat_share.created", entityType: "chat_share", entityId: "share-1", actorType: "user", actorId: "alice" };
      expect(JSON.parse((await senderMessage)[0].toString()).payload).toEqual(expected);
      expect(JSON.parse((await recipientMessage)[0].toString()).payload).toEqual(expected);
      // A later event for the bystander proves the share was withheld, not just slow.
      const bystanderMessage = once(bystander, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "chat_share.created", entityType: "chat_share", entityId: "share-2", issueId: "task",
        actorType: "user", actorId: "alice", details: { recipientUserIds: ["carol"] },
      } });
      await bystanderMessage;
      expect(bystanderMessages).toHaveLength(1);
      expect(bystanderMessages[0]!.payload).toEqual({
        action: "chat_share.created", entityType: "chat_share", entityId: "share-2", actorType: "user", actorId: "alice",
      });

      // A message between two people names its author and carries no text or details.
      const messageForBob = once(recipient, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "direct_chat.message_created", entityType: "direct_chat", entityId: "chat-1",
        actorType: "user", actorId: "alice", details: { messageId: "m1", recipientUserIds: ["bob"] },
      } });
      expect(JSON.parse((await messageForBob)[0].toString()).payload).toEqual({
        action: "direct_chat.message_created", entityType: "direct_chat", entityId: "chat-1", actorType: "user", actorId: "alice",
      });
      expect(bystanderMessages).toHaveLength(1);
    } finally {
      sender.terminate(); recipient.terminate(); bystander.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the persisted local-board user identity for local task eligibility", async () => {
    vi.mocked(taskToastEligible).mockImplementation(async (_db, _event, userId) => userId === "local-board");
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode: "local_trusted" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const delivery = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "agent", actorId: "agent",
      } });
      const [data] = await delivery;
      expect(JSON.parse(data.toString()).toastEligible).toBe(true);
      expect(JSON.parse(data.toString()).payload.issueIdentifier).toBe("PAP-1234");
      expect(taskToastEligible).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "local-board");
    } finally {
      socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.mocked(taskToastEligible).mockReset().mockResolvedValue(false);
    }
  });

  it("projects eligibility per viewer and keeps authorized updates on lookup failure", async () => {
    vi.mocked(taskToastEligible).mockImplementation(async (_db, event, userId) => {
      if (event.payload.entityId === "lookup-failure") throw new Error("Relevance unavailable");
      return userId === "alice";
    });
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const alice = new WebSocket(url, { headers: { "x-test-viewer": "alice" } });
    const bob = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    try {
      await Promise.all([once(alice, "open"), once(bob, "open")]);
      for (const entityId of ["visible", "lookup-failure"]) {
        const deliveries = Promise.all([once(alice, "message"), once(bob, "message")]);
        const original = publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
          action: "issue.comment_added", entityType: "issue", entityId, actorType: "agent", actorId: "agent",
        } });
        const [a, b] = (await deliveries).map(([data]) => JSON.parse(data.toString()));
        expect(a.toastEligible).toBe(entityId === "visible");
        expect(b.toastEligible).toBe(false);
        expect(a.payload.entityId).toBe(entityId);
        expect(b.payload.entityId).toBe(entityId);
        expect(a.payload.issueIdentifier).toBe("PAP-1234");
        expect(b.payload.issueIdentifier).toBe("PAP-1234");
        expect(original).not.toHaveProperty("toastEligible");
      }
    } finally {
      alice.terminate(); bob.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.mocked(taskToastEligible).mockReset().mockResolvedValue(false);
    }
  });

  it.each(["authenticated", "local_trusted"] as const)("keeps task and actor identity for %s without exposing hidden tasks or copying private details", async (deploymentMode) => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const activity = (entityId: string, actorType = "user") => publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.created", entityType: "issue", entityId, actorType, actorId: actorType === "user" ? "viewer" : "agent",
        issueIdentifier: "SPOOF-1", issueTitle: "Untrusted title",
        details: { bodySnippet: "private comment", secret: "not for the socket" },
      } });
      if (deploymentMode === "authenticated") activity("hidden");
      const first = once(socket, "message");
      activity("visible");
      await first;
      expect(messages).toHaveLength(1);
      expect(messages[0].payload).toMatchObject({ action: "issue.created", entityType: "issue", entityId: "visible", issueIdentifier: "PAP-1234", issueTitle: "Fix task notifications", notificationDetails: {}, actorType: "user", actorId: "viewer", actorName: "Alex Example", actorImage: "/alex.png" });
      if (deploymentMode === "authenticated") expect(messages[0].payload).not.toHaveProperty("details");
      const second = once(socket, "message");
      activity("visible", "agent");
      await second;
      expect(messages[1].payload).toMatchObject({ issueIdentifier: "PAP-1234", actorName: "Coder", actorType: "agent", actorId: "agent", actorAppearance: { paletteId: "bubblegum-sky" } });
      if (deploymentMode === "authenticated") expect(messages[1].payload).not.toHaveProperty("details");
      expect(messages[0].payload.taskIdentityChanged).toBe(true);
      const third = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "user", actorId: "viewer",
        details: { title: "Secret new title", hiddenAt: null },
      } });
      await third;
      expect(messages[2].payload.taskIdentityChanged).toBe(true);
      expect(messages[2].payload.notificationDetails).toEqual({});
      if (deploymentMode === "authenticated") expect(JSON.stringify(messages[2].payload)).not.toContain("Secret new title");
    } finally {
      socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


describe("activity profile query boundaries", () => {
  it.each([
    ["chat agent", "system", "conversation", { status: "in_review", conversationState: "waiting", conversationSessionGeneration: 2 }, true],
    ["chat agent", "user", "viewer", { status: "todo", source: "comment", reopened: true, reopenedFrom: "done" }, true],
    [null, "user", "viewer", { status: "done" }, false],
    ["chat agent", "user", "viewer", { status: "todo", projectId: "another project" }, false],
    ["chat agent", "user", "viewer", { status: "todo", _previous: { hiddenAt: null } }, false],
  ] as const)("classifies display updates only for a chat with a known edit (%j, %s, %s, %j)", async (agent, actorType, actorId, details, expected) => {
    const result = await activityToastIdentity(database(undefined, agent) as never, "company-A", {
      entityType: "issue", entityId: "task-A", action: "issue.updated", actorType, actorId, details,
    });
    expect("chatTaskPanelsUnchanged" in result && result.chatTaskPanelsUnchanged === true).toBe(expected);
  });

  it("passes only the native committer's top-level panel hint without a database read", async () => {
    const db = { select: vi.fn() };
    const event = { action: "issue.status_decision_recorded", entityType: "issue", entityId: "chat-1",
      actorType: "system", actorId: "native-status-committer", details: { runId: "private", chatTaskPanelsUnchanged: true } };
    const actor = { actorType: event.actorType, actorId: event.actorId };
    expect(await activityToastIdentity(db as never, "company", event)).toEqual(actor);
    expect(await activityToastIdentity(db as never, "company", { ...event, chatTaskPanelsUnchanged: true }))
      .toEqual({ ...actor, chatTaskPanelsUnchanged: true });
    expect(await activityToastIdentity(db as never, "company", { ...event, actorType: "user", chatTaskPanelsUnchanged: true }))
      .toEqual({ ...actor, actorType: "user" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("only sends the steered comment ID from the authorized issue and company", async () => {
    const where = vi.fn();
    const db = database((_kind, condition) => where(new PgDialect().sqlToQuery(condition)));
    const commentId = "55b2f474-2895-4638-ad18-f838cc63a1e6";
    const result = await activityToastIdentity(db as never, "company-A", {
      action: "issue.queued_comment_steered", entityType: "issue", entityId: "task-A",
      details: { commentId, targetRunId: "private", bodySnippet: "private" },
    });
    expect(result).toEqual({ actorType: null, actorId: null, commentInputId: "verified-comment" });
    expect(where).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params: ["company-A", "task-A", commentId] }));
  });

  it("reads the task identifier within its company even when there is no actor", async () => {
    const predicates: { sql: string; params: unknown[] }[] = [];
    const db = database((_kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ sql, params });
    });
    expect(await activityToastIdentity(db as never, "company-A", {
      action: "issue.updated", entityType: "issue", entityId: "task-A", actorType: "system",
    })).toMatchObject({ issueIdentifier: "PAP-1234" });
    expect(predicates[0]).toEqual({ sql: '("issues"."company_id" = $1 and "issues"."id" = $2)', params: ["company-A", "task-A"] });
    // Titles are secret-checked on write, so a title-only toast reads no run history.
    expect(predicates).toHaveLength(2);
    expect(predicates[1]).toEqual({ sql: '"instance_settings"."singleton_key" = $1', params: ["default"] });
  });

  it("requires the exact company, human actor, and active membership before reading a person profile", async () => {
    const predicates: { kind: string; sql: string; params: unknown[] }[] = [];
    const db = database((kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ kind, sql, params });
    });
    await activityToastIdentity(db as never, "company-A", {
      action: "issue.created", actorType: "user", actorId: "person-A",
    });
    expect(predicates).toEqual([
      { kind: "join", sql: '"user"."id" = "company_memberships"."principal_id"', params: [] },
      { kind: "where", sql: '("company_memberships"."company_id" = $1 and "company_memberships"."principal_type" = $2 and "company_memberships"."principal_id" = $3 and "company_memberships"."status" = $4)',
        params: ["company-A", "user", "person-A", "active"] },
    ]);
  });

  it("requires both the exact company and agent ID before reading an agent profile", async () => {
    const predicates: { kind: string; sql: string; params: unknown[] }[] = [];
    const db = database((kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ kind, sql, params });
    });
    await activityToastIdentity(db as never, "company-A", {
      action: "issue.created", actorType: "agent", actorId: "agent-A",
    });
    expect(predicates).toEqual([
      { kind: "where", sql: '("agents"."company_id" = $1 and "agents"."id" = $2)',
        params: ["company-A", "agent-A"] },
    ]);
  });

  it("attributes fast-response comment toasts to the comment's agent with origin metadata", async () => {
    const base = database();
    const select = base.select;
    base.select = (fields = {}) => {
      const query = select(fields);
      if (fields.body && fields.origin) {
        query.limit = async () => [{
          body: "On it, checking the logs now.",
          authorAgentId: "agent-A",
          origin: "fast_response",
        }];
      }
      return query;
    };
    const result = await activityToastIdentity(base as never, "company-A", {
      action: "issue.comment_added",
      entityType: "issue",
      entityId: "task-A",
      actorType: "system",
      actorId: "paperclip-fast-response",
      details: { commentId: "comment-fr", origin: "fast_response" },
    });
    expect(result).toMatchObject({
      actorType: "agent",
      actorId: "agent-A",
      actorName: "Coder",
      actorAppearance: { schemaVersion: 1, characterVersion: "cap-v1", paletteId: "bubblegum-sky" },
      notificationDetails: {
        commentId: "comment-fr",
        bodySnippet: "On it, checking the logs now.",
        origin: "fast_response",
      },
    });
  });

  it("ignores spoofed details.origin when the stored comment is a regular comment", async () => {
    const base = database();
    const select = base.select;
    base.select = (fields = {}) => {
      const query = select(fields);
      if (fields.body && fields.origin) {
        query.limit = async () => [{
          body: "Normal comment.",
          authorAgentId: null,
          origin: "comment",
        }];
      }
      return query;
    };
    const result = await activityToastIdentity(base as never, "company-A", {
      action: "issue.comment_added",
      entityType: "issue",
      entityId: "task-A",
      actorType: "system",
      actorId: "paperclip-fast-response",
      details: { commentId: "comment-1", origin: "fast_response" },
    });
    expect(result).toMatchObject({
      actorType: "system",
      actorId: "paperclip-fast-response",
    });
    expect(result).not.toHaveProperty("actorName");
    expect((result as { notificationDetails?: Record<string, unknown> }).notificationDetails).not.toHaveProperty("origin");
  });

  it("keeps system attribution while projecting fast_response origin for a stored fast-response comment with no agent", async () => {
    const base = database();
    const select = base.select;
    base.select = (fields = {}) => {
      const query = select(fields);
      if (fields.body && fields.origin) {
        query.limit = async () => [{
          body: "Concierge acknowledgement.",
          authorAgentId: null,
          origin: "fast_response",
        }];
      }
      return query;
    };
    const result = await activityToastIdentity(base as never, "company-A", {
      action: "issue.comment_added",
      entityType: "issue",
      entityId: "task-A",
      actorType: "system",
      actorId: "paperclip-fast-response",
      details: { commentId: "comment-concierge", origin: "fast_response" },
    });
    expect(result).toMatchObject({
      actorType: "system",
      actorId: "paperclip-fast-response",
      notificationDetails: {
        commentId: "comment-concierge",
        bodySnippet: "Concierge acknowledgement.",
        origin: "fast_response",
      },
    });
    expect(result).not.toHaveProperty("actorName");
  });

  it("preserves fast-response delivery and fallback identity when the optional agent profile lookup rejects", async () => {
    const base = database();
    const select = base.select;
    base.select = (fields = {}) => {
      const query = select(fields);
      if (fields.body && fields.origin) {
        query.limit = async () => [{
          body: "On it, checking now.",
          authorAgentId: "agent-A",
          origin: "fast_response",
        }];
      }
      if (fields.appearance) {
        query.limit = async () => {
          throw new Error("agents lookup timeout");
        };
      }
      return query;
    };
    const result = await activityToastIdentity(base as never, "company-A", {
      action: "issue.comment_added",
      entityType: "issue",
      entityId: "task-A",
      actorType: "system",
      actorId: "paperclip-fast-response",
      details: { commentId: "comment-fr", origin: "fast_response" },
    });
    expect(result).toMatchObject({
      actorType: "agent",
      actorId: "agent-A",
      issueIdentifier: "PAP-1234",
      notificationDetails: {
        commentId: "comment-fr",
        bodySnippet: "On it, checking now.",
        origin: "fast_response",
      },
    });
    expect(result).not.toHaveProperty("actorName");
    expect(result).not.toHaveProperty("actorAppearance");
  });

  it("falls back to system attribution without partial agent identity when comment redaction fails", async () => {
    const base = database();
    const select = base.select;
    base.select = (fields = {}) => {
      const query = select(fields);
      if (fields.body && fields.origin) {
        query.limit = async () => [{
          body: "On it, checking now.",
          authorAgentId: "agent-A",
          origin: "fast_response",
        }];
      }
      const origFrom = query.from;
      query.from = (value: Parameters<typeof getTableName>[0]) => {
        const table = getTableName(value);
        const chained = origFrom(value);
        if (table === "instance_settings") {
          chained.then = (_resolve: (rows: unknown[]) => unknown, reject?: (err: unknown) => unknown) =>
            Promise.reject(new Error("settings lookup failed")).then(_resolve, reject);
        }
        return chained;
      };
      return query;
    };
    const result = await activityToastIdentity(base as never, "company-A", {
      action: "issue.comment_added",
      entityType: "issue",
      entityId: "task-A",
      actorType: "system",
      actorId: "paperclip-fast-response",
      details: { commentId: "comment-fr", origin: "fast_response" },
    });
    expect(result).toMatchObject({
      actorType: "system",
      actorId: "paperclip-fast-response",
      issueIdentifier: "PAP-1234",
      issueTitle: null,
    });
    expect(result).not.toHaveProperty("actorName");
    expect((result as { notificationDetails?: Record<string, unknown> }).notificationDetails).not.toHaveProperty("origin");
  });
});

it("names the project of a shared chat, so that viewers can find a conversation they do not know yet", async () => {
  const identify = (action: string, details: Record<string, unknown>, project: string | null) =>
    activityToastIdentity(database(undefined, "agent", project) as never, "company", { action, details, entityType: "issue", entityId: "task", actorType: "system" });
  expect(await identify("issue.conversation_opened", { agentId: "agent", conversationProjectId: "project" }, null))
    .toEqual({ actorType: "system", actorId: null, conversationProjectId: "project" });
  expect(await identify("issue.comment_added", {}, "project")).toMatchObject({ conversationProjectId: "project" });
  expect(await identify("issue.comment_added", {}, null)).not.toHaveProperty("conversationProjectId");
});
