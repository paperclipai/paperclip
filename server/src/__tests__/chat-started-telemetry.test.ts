import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueComments, issues, issueThreadInteractions } from "@paperclipai/db";

const cloudEvents = vi.hoisted(() => [] as Array<{ event: string; properties: unknown; context: unknown }>);

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => null,
  trackCloudPostHogEvent: (event: string, properties?: unknown, context?: unknown) => {
    cloudEvents.push({ event, properties, context });
  },
}));

import { prepareChatStartedOnFirstPersonTurn } from "../services/product-telemetry.ts";

type Rows = { issue: unknown[]; comments: unknown[]; answers: unknown[] };

/** Minimal stand-in for the select chains the helper runs. */
function fakeTx(rows: Rows) {
  const byTable = new Map<unknown, unknown[]>([
    [issues, rows.issue],
    [issueComments, rows.comments],
    [issueThreadInteractions, rows.answers],
  ]);
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const result = Promise.resolve(byTable.get(table) ?? []);
          return Object.assign(result, { limit: () => result });
        },
      }),
    }),
  } as never;
}

const chat = {
  companyId: "company-1",
  originKind: "onboarding_chat",
  conversationAgentId: "agent-1",
  conversationUserId: "user-1",
};

describe("chat.started telemetry", () => {
  beforeEach(() => {
    cloudEvents.length = 0;
  });

  it("emits once the chat owner's first turn is written", async () => {
    const emit = await prepareChatStartedOnFirstPersonTurn(
      fakeTx({ issue: [chat], comments: [], answers: [] }), "chat-1", { userId: "user-1" });
    expect(cloudEvents).toEqual([]);
    emit?.();
    expect(cloudEvents).toEqual([
      { event: "chat.started", properties: { surface: "onboarding_chat", agent_id: "agent-1" }, context: { userId: "user-1", companyId: "company-1" } },
    ]);
  });

  it("uses the agent_chat surface outside onboarding", async () => {
    const emit = await prepareChatStartedOnFirstPersonTurn(
      fakeTx({ issue: [{ ...chat, originKind: "manual" }], comments: [], answers: [] }), "chat-1", { userId: "user-1" });
    emit?.();
    expect(cloudEvents.map((entry) => entry.properties)).toEqual([{ surface: "agent_chat", agent_id: "agent-1" }]);
  });

  it.each([
    ["an earlier message", { issue: [chat], comments: [{ id: "c" }], answers: [] }, { userId: "user-1" }],
    ["an earlier answer", { issue: [chat], comments: [], answers: [{ id: "i" }] }, { userId: "user-1" }],
    ["another person", { issue: [chat], comments: [], answers: [] }, { userId: "user-2" }],
    ["an agent", { issue: [chat], comments: [], answers: [] }, { userId: "user-1", agentId: "agent-1" }],
    ["a run", { issue: [chat], comments: [], answers: [] }, { userId: "user-1", runId: "run-1" }],
    ["the system", { issue: [chat], comments: [], answers: [] }, { userId: "user-1", systemId: "onboarding" }],
    ["a task", { issue: [{ ...chat, conversationAgentId: null }], comments: [], answers: [] }, { userId: "user-1" }],
    ["the local board", { issue: [{ ...chat, conversationUserId: "local-board" }], comments: [], answers: [] }, { userId: "local-board" }],
  ])("emits nothing after %s", async (_label, rows, actor) => {
    const emit = await prepareChatStartedOnFirstPersonTurn(fakeTx(rows as Rows), "chat-1", actor);
    expect(emit).toBeNull();
  });
});
