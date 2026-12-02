import { beforeEach, describe, expect, it, vi } from "vitest";

const cloudEvents = vi.hoisted(() => [] as Array<{ event: string; properties: unknown; context: unknown }>);
const track = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => ({ track }),
  trackCloudPostHogEvent: (event: string, properties?: unknown, context?: unknown) => {
    cloudEvents.push({ event, properties, context });
  },
}));

import { emitChatStartedAfterCommit, emitTaskCreatedAfterCommit } from "../services/product-telemetry.ts";

const base = {
  companyId: "company-1",
  originKind: null as string | null,
  parentId: null,
  conversationAgentId: null as string | null,
  conversationUserId: null as string | null,
  createdByAgentId: null,
  createdByUserId: null as string | null,
  responsibleUserId: null,
};

describe("chat.started telemetry", () => {
  beforeEach(() => {
    cloudEvents.length = 0;
    track.mockClear();
  });

  it("emits chat.started with the chat surface and person for a new chat, and no task.created", () => {
    emitTaskCreatedAfterCommit({
      ...base, originKind: "onboarding_chat", conversationAgentId: "agent-1", conversationUserId: "user-1", createdByUserId: "user-1",
    });
    emitTaskCreatedAfterCommit({
      ...base, originKind: "manual", conversationAgentId: "agent-2", conversationUserId: "user-2", createdByUserId: "user-2",
    });

    expect(cloudEvents).toEqual([
      { event: "chat.started", properties: { surface: "onboarding_chat", agent_id: "agent-1" }, context: { userId: "user-1", companyId: "company-1" } },
      { event: "chat.started", properties: { surface: "agent_chat", agent_id: "agent-2" }, context: { userId: "user-2", companyId: "company-1" } },
    ]);
    expect(track).not.toHaveBeenCalled();
  });

  it("falls back to the creator, and never attributes to the local board", () => {
    emitChatStartedAfterCommit({ ...base, conversationAgentId: "agent-1", createdByUserId: "user-3" });
    emitChatStartedAfterCommit({ ...base, conversationAgentId: "agent-1", conversationUserId: "local-board" });

    expect(cloudEvents.map((entry) => entry.context)).toEqual([
      { userId: "user-3", companyId: "company-1" },
      { userId: null, companyId: "company-1" },
    ]);
  });

  it("emits nothing for an ordinary task", () => {
    emitTaskCreatedAfterCommit({ ...base, createdByUserId: "user-1" });
    emitChatStartedAfterCommit({ ...base, createdByUserId: "user-1" });

    expect(cloudEvents).toEqual([]);
    expect(track).toHaveBeenCalledTimes(1);
  });
});
