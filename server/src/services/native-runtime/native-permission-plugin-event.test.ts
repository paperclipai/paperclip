import type { Db } from "@paperclipai/db";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { setPluginEventBus } from "../activity-log.js";
import type { PluginEventBus } from "../plugin-event-bus.js";
import { createLocalNativeQuestionBridge } from "./local-native-question-bridge.js";
import { publishNativePermissionRequested } from "./native-permission-plugin-event.js";

const binding = {
  companyId: "company-1", issueId: "issue-1", runId: "run-1", agentId: "agent-1",
  normalizedSessionId: "session-1", runnerSourceInstanceId: "runner-1",
};

function requestEvent(request: Record<string, unknown>): PrpEvent {
  return {
    schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceEventId: "request-1",
    sourceSeq: 1, sourceKind: "runner", sourceInstanceId: "runner-1", runId: "run-1",
    normalizedSessionId: "session-1", turnId: "turn-1", itemId: "permission-1",
    eventType: "runtime_request.created", priority: 0, emittedAt: "2026-12-01T12:00:00Z",
    payload: { request: {
      schema: "paperclip.runtime_request.v2", requestKind: "permission_approval", type: "permission",
      requestId: "permission-1", turnId: "turn-1", itemId: "permission-1", status: "pending",
      prompt: "OpenCode requests permission for bash.",
      choices: [{ key: "accept", label: "Allow once" }, { key: "decline", label: "Deny" }],
      origin: { adapter: "opencode-server", provider: "opencode", method: "permission.asked" },
      ...request,
    } },
  };
}

const emitted: PluginEvent[] = [];

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("native permission plugin event", () => {
  beforeAll(() => {
    setPluginEventBus({
      emit: async (event: PluginEvent) => {
        emitted.push(event);
        return { errors: [] };
      },
      forPlugin: () => {
        throw new Error("not used in this test");
      },
      clearPlugin: () => {},
      subscriptionCount: () => 0,
    } satisfies PluginEventBus);
  });

  beforeEach(() => {
    emitted.length = 0;
  });

  afterAll(() => {
    setPluginEventBus(null as unknown as PluginEventBus);
  });

  it("publishes a pending permission request with a bounded prompt", async () => {
    publishNativePermissionRequested({ binding, event: requestEvent({ prompt: "x".repeat(5000) }) });
    await flush();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      eventType: "agent.run.permission_requested",
      actorType: "agent",
      actorId: "agent-1",
      entityType: "heartbeat_run",
      entityId: "run-1",
      companyId: "company-1",
      payload: {
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: "issue-1",
        requestId: "permission-1",
        requestKind: "permission_approval",
        provider: "opencode",
      },
    });
    expect((emitted[0]!.payload as { prompt: string }).prompt).toHaveLength(1000);
  });

  it.each([
    ["command approvals", { requestKind: "command_approval", type: "item/commandExecution/requestApproval" }, "opencode"],
    ["adapter-only origins", { origin: { adapter: "acpx-runtime-sidecar" } }, "acpx-runtime-sidecar"],
  ])("publishes %s", async (_label, request, provider) => {
    publishNativePermissionRequested({ binding, event: requestEvent(request) });
    await flush();
    expect(emitted.map((event) => (event.payload as { provider: string }).provider)).toEqual([provider]);
  });

  it.each([
    ["input questions", { requestKind: "runtime", type: "input" }],
    ["settled requests", { status: "resolved" }],
    ["malformed request ids", { requestId: "../forged" }],
  ])("ignores %s", async (_label, request) => {
    publishNativePermissionRequested({ binding, event: requestEvent(request) });
    await flush();
    expect(emitted).toEqual([]);
  });

  it("ignores events from another run", async () => {
    publishNativePermissionRequested({ binding, event: { ...requestEvent({}), runId: "run-2" } });
    await flush();
    expect(emitted).toEqual([]);
  });

  it("publishes local permission requests once, on commit, and not on replay", async () => {
    const select = vi.fn();
    const bridge = createLocalNativeQuestionBridge({
      db: { select } as unknown as Db,
      binding,
      resolve: vi.fn(),
    });
    const event = requestEvent({});
    await bridge.observe(event, { committed: true });
    await bridge.observe(event);
    await flush();
    expect(emitted.map((entry) => entry.eventType)).toEqual(["agent.run.permission_requested"]);
    expect(select).not.toHaveBeenCalled();
  });
});
