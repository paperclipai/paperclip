import { captureRunSpans } from "../helpers/capture-run-spans.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { linearControlCommand } from "../../services/chat-channels/inbound/surfaces.js";
import { hasActivePhotonConversationWork } from "../../services/chat-channels/imessage-photon/runtime-callbacks.js";
import { stopActiveConversationWork } from "../../services/chat-channels/inbound/stop.js";
import { telegramInboundControls } from "../../services/chat-channels/telegram/commands.js";
import { formatPhotonPlainText } from "../../services/photon/adapter.js";
import { buildPaperclipTaskMarkdown } from "../../services/heartbeat/task-markdown.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../helpers/embedded-postgres.js";

function makeSequentialSelectDb(results: Array<Array<{ id: string }>>) {
  let index = 0;
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => results[index++] ?? [],
          }),
        }),
      }),
    }),
  } as unknown as Db;
}

describe("iMessage Photon /stop command, cold-start typing, and plain-text formatting", () => {
  it("parses /stop in linearControlCommand and telegramInboundControls without triggering unknown guidance", () => {
    expect(linearControlCommand("/stop")).toBe("stop");
    expect(linearControlCommand("  /STOP@Codie  ")).toBe("stop");
    expect(linearControlCommand("/status")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand("/stop now")).toBeNull();

    expect(telegramInboundControls("/stop", "direct_message")).toEqual({
      controlCommand: "stop",
      guidanceCommand: null,
      isForumTopic: false,
      bypassesControlChronology: true,
    });
  });

  it("keeps Photon typing active during cold-start wakeups and preparing/issued inbound_wakeup actions", async () => {
    const baseInput = {
      companyId: "co-1",
      endpointId: "ep-1",
      assignedAgentId: "agent-1",
      externalThreadId: "imessage-photon:line:d:chat",
    };

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[{ id: "run-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [{ id: "wake-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [], [{ id: "action-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [], []]),
        baseInput,
      ),
    ).toBe(false);
  });

  it("formats Markdown into clean Apple Messages plain text and injects iMessage plain-text agent guidance", () => {
    const sample = [
      "You have **219 open GitHub PRs**, with 121 in `paperclipai/paperclip`.",
      "",
      "- **Checks:** 123 passing, 52 failing.",
      "- **Recent blockers:** [ngrok #24762](https://github.com/paperclipai/paperclip/pull/24762) has failing checks.",
      "",
      "[View all your open PRs](https://github.com/pulls)",
    ].join("\n");

    const plain = formatPhotonPlainText(sample);
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("`");
    expect(plain).not.toContain("](");
    expect(plain).toContain("You have 219 open GitHub PRs, with 121 in paperclipai/paperclip.");
    expect(plain).toContain("• Checks: 123 passing, 52 failing.");
    expect(plain).toContain("ngrok #24762 (https://github.com/paperclipai/paperclip/pull/24762)");
    expect(plain).toContain("View all your open PRs (https://github.com/pulls)");
    expect(formatPhotonPlainText("snake_case_name and https://example.com/a_b_c")).toBe(
      "snake_case_name and https://example.com/a_b_c",
    );
    expect(formatPhotonPlainText("Call `__init__` and `*args` safely.")).toBe(
      "Call __init__ and *args safely.",
    );

    const taskMd = buildPaperclipTaskMarkdown({
      issue: {
        id: "iss-1",
        identifier: "PAP-1",
        title: "Check PRs",
      },
      externalChatProvider: "imessage-photon",
    });
    expect(taskMd).toContain("iMessage formatting:");
    expect(taskMd).toContain("does not render Markdown");
  });
});

const pgSupport = await getEmbeddedPostgresTestSupport();
const pgSuite = pgSupport.supported ? describe : describe.skip;

pgSuite("stopActiveConversationWork message ordering and privacy (Postgres)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("photon-stop-order-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function seedConversation(visibility: "company" | "private") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const appId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const conversationId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Stop Order Co",
      issuePrefix: `S${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stop order fixture",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-owner",
      ...(visibility === "private" ? { privacyMode: "private" } : {}),
    });
    await db.insert(toolApplications).values({
      id: appId,
      companyId,
      name: "iMessage Photon",
      type: "rest_api",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId: appId,
      name: "Photon Dev",
      uid: `photon-${connectionId.slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
    });
    const [endpoint] = await db
      .insert(chatEndpoints)
      .values({
        id: endpointId,
        companyId,
        connectionId,
        assignedAgentId: agentId,
        provider: "imessage-photon",
        publicId: `pub-${endpointId.slice(0, 8)}`,
        status: "active",
      })
      .returning();
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      issueId,
      externalConversationId: "chat-1",
      externalThreadId: "imessage-photon:line:d:chat-1",
      externalLabel: "Test DM",
      isDirectMessage: true,
      state: "active",
    });

    return { companyId, agentId, issueId, endpoint: endpoint!, conversationId };
  }

  it.each([true, false])("cancels earlier message work created after /stop while preserving later messages (hook %s)", async hook => {
    const f = await seedConversation("company");
    const tBefore = new Date("2026-12-12T20:00:00Z");
    const tStop = new Date("2026-12-12T20:00:10Z");
    const tDelayedEarlier = new Date("2026-12-12T20:00:12Z");
    const tAfter = new Date("2026-12-12T20:00:20Z");

    const deliveryBeforeId = randomUUID();
    const deliveryAfterId = randomUUID();
    const commentBeforeId = randomUUID();
    const commentAfterId = randomUUID();
    const commentTaskPageAfterId = randomUUID();

    await db.insert(chatDeliveries).values([
      {
        id: deliveryBeforeId,
        companyId: f.companyId,
        endpointId: f.endpoint.id,
        conversationId: f.conversationId,
        providerEventId: `ev-before-${deliveryBeforeId}`,
        deduplicationKey: `dedup-before-${deliveryBeforeId}`,
        eventKind: "direct_message",
        normalizedEvent: {},
        state: "processed",
        createdAt: tBefore,
      },
      {
        id: deliveryAfterId,
        companyId: f.companyId,
        endpointId: f.endpoint.id,
        conversationId: f.conversationId,
        providerEventId: `ev-after-${deliveryAfterId}`,
        deduplicationKey: `dedup-after-${deliveryAfterId}`,
        eventKind: "direct_message",
        normalizedEvent: {},
        state: "processed",
        createdAt: tAfter,
      },
    ]);

    const actionBeforeId = randomUUID();
    const actionAfterId = randomUUID();
    await db.insert(chatActions).values([
      {
        id: actionBeforeId,
        companyId: f.companyId,
        endpointId: f.endpoint.id,
        conversationId: f.conversationId,
        kind: "inbound_wakeup",
        providerActionId: `wake-${actionBeforeId}`,
        status: "issued",
        payload: { deliveryId: deliveryBeforeId, commentId: commentBeforeId },
        createdAt: tDelayedEarlier,
      },
      {
        id: actionAfterId,
        companyId: f.companyId,
        endpointId: f.endpoint.id,
        conversationId: f.conversationId,
        kind: "inbound_wakeup",
        providerActionId: `wake-${actionAfterId}`,
        status: "issued",
        payload: { deliveryId: deliveryAfterId, commentId: commentAfterId },
        createdAt: tAfter,
      },
    ]);

    const wakeupBeforeId = randomUUID();
    const wakeupAfterId = randomUUID();
    const wakeupTaskPageAfterId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: wakeupBeforeId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "assignment",
        triggerDetail: "chat",
        status: "deferred_issue_execution",
        payload: { issueId: f.issueId, commentId: commentBeforeId },
        createdAt: tDelayedEarlier,
      },
      {
        id: wakeupAfterId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "assignment",
        triggerDetail: "chat",
        status: "queued",
        payload: { issueId: f.issueId, commentId: commentAfterId },
        createdAt: tAfter,
      },
      {
        id: wakeupTaskPageAfterId,
        companyId: f.companyId,
        agentId: f.agentId,
        source: "comment",
        triggerDetail: "ui",
        status: "queued",
        payload: { issueId: f.issueId, commentId: commentTaskPageAfterId },
        createdAt: tAfter,
      },
    ]);

    const runBeforeId = randomUUID();
    const runAfterId = randomUUID();
    const runTaskPageAfterId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: runBeforeId,
        companyId: f.companyId,
        agentId: f.agentId,
        status: "running",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: commentBeforeId },
        createdAt: tDelayedEarlier,
      },
      {
        id: runAfterId,
        companyId: f.companyId,
        agentId: f.agentId,
        status: "queued",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: commentAfterId },
        createdAt: tAfter,
      },
      {
        id: runTaskPageAfterId,
        companyId: f.companyId,
        agentId: f.agentId,
        status: "queued",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: commentTaskPageAfterId },
        createdAt: tAfter,
      },
    ]);

    const cancelRun = vi.fn(async (runId: string) => {
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled" })
        .where(eq(heartbeatRuns.id, runId));
    });

    const spans = captureRunSpans();
    const result = await stopActiveConversationWork(db, {
      endpoint: f.endpoint,
      conversationId: f.conversationId,
      issueId: f.issueId,
      principalId: "pr-owner",
      beforeTimestamp: tStop,
      reason: "Stopped from iMessage",
      lockCurrentPrincipalAuthorization: async () => ({
        allowed: true,
        userId: "user-owner",
      }),
      heartbeat: hook ? { cancelRun } : undefined,
    });

    expect(result).toEqual({
      authorized: true,
      stoppedRuns: 1,
      cancelledWakeups: 1,
      cancelledInboundActions: 1,
    });
    expect(spans().filter(span => span.name === "Process task run")).toHaveLength(hook ? 0 : 1);
    expect(cancelRun).toHaveBeenCalledTimes(hook ? 1 : 0);
    if (hook) expect(cancelRun).toHaveBeenCalledWith(runBeforeId, "Stopped from iMessage", {
      errorCode: "cancelled",
    });

    const [aBefore] = await db.select().from(chatActions).where(eq(chatActions.id, actionBeforeId));
    const [aAfter] = await db.select().from(chatActions).where(eq(chatActions.id, actionAfterId));
    expect(aBefore?.status).toBe("expired");
    expect(aAfter?.status).toBe("issued");

    const [wBefore] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupBeforeId));
    const [wAfter] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupAfterId));
    const [wTaskPageAfter] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupTaskPageAfterId));
    expect(wBefore?.status).toBe("cancelled");
    expect(wAfter?.status).toBe("queued");
    expect(wTaskPageAfter?.status).toBe("queued");

    const [rBefore] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runBeforeId));
    const [rAfter] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runAfterId));
    const [rTaskPageAfter] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runTaskPageAfterId));
    expect(rBefore?.status).toBe("cancelled");
    expect(rAfter?.status).toBe("queued");
    expect(rTaskPageAfter?.status).toBe("queued");
  });

  it("denies unlinked guests without cancelling active runs", async () => {
    const f = await seedConversation("company");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "running",
      contextSnapshot: { issueId: f.issueId },
    });
    const cancelRun = vi.fn();

    const result = await stopActiveConversationWork(db, {
      endpoint: f.endpoint,
      conversationId: f.conversationId,
      issueId: f.issueId,
      principalId: "pr-guest",
      lockCurrentPrincipalAuthorization: async () => ({
        allowed: true,
        userId: null,
      }),
      heartbeat: { cancelRun },
    });

    expect(result).toEqual({
      authorized: false,
      stoppedRuns: 0,
      cancelledWakeups: 0,
      cancelledInboundActions: 0,
    });
    expect(cancelRun).not.toHaveBeenCalled();
  });
});
