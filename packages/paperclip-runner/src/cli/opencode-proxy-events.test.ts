import { describe, expect, it, vi } from "vitest";

import {
  boundedOpenCodeTerminalError,
  openCodeProxyAssistantText,
  openCodeProxyCompactionNotification,
  openCodeProxyDelegationNotification,
  openCodeProxyItemNotification,
  openCodeProxyTerminalNotification,
  openCodeProxyToolNotification,
  shouldAnnounceOpenCodeProxyTurn,
  shouldForwardOpenCodeProxyItem,
} from "./opencode-proxy-events.js";
import { canonicalProviderEventsFromCodex } from "../provider-events.js";
import { createOpenCodeProxyOutput } from "./opencode-proxy-output.js";

describe("OpenCode runnerd proxy event boundary", () => {
  it("forwards canonical context.compacted events as thread/compacted notifications with distinct compaction IDs", () => {
    const first = openCodeProxyCompactionNotification({
      eventType: "context.compacted",
      threadId: "thread-1",
      turnId: "turn-1",
      payload: {
        schema: "paperclip.context.compacted.v1",
        compactionId: "msg-user-compact-1",
        reason: "provider",
        preTokens: null,
        postTokens: null,
        sameSession: true,
      },
    });
    const second = openCodeProxyCompactionNotification({
      eventType: "context.compacted",
      threadId: "thread-1",
      turnId: "turn-1",
      payload: {
        schema: "paperclip.context.compacted.v1",
        compactionId: "msg-user-compact-2",
        reason: "provider",
        preTokens: null,
        postTokens: null,
        sameSession: true,
      },
    });
    expect(first).toEqual({
      method: "thread/compacted",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "msg-user-compact-1",
        compactionId: "msg-user-compact-1",
      },
    });
    expect(canonicalProviderEventsFromCodex(first!.method, first!.params)).toMatchObject([
      {
        eventType: "context.compacted",
        itemId: "msg-user-compact-1",
        payload: { schema: "paperclip.context.compacted.v1", compactionId: "msg-user-compact-1" },
      },
    ]);
    expect(canonicalProviderEventsFromCodex(second!.method, second!.params)).toMatchObject([
      {
        eventType: "context.compacted",
        itemId: "msg-user-compact-2",
        payload: { schema: "paperclip.context.compacted.v1", compactionId: "msg-user-compact-2" },
      },
    ]);
    expect(
      openCodeProxyCompactionNotification({
        eventType: "context.compacted",
        threadId: "thread-1",
        payload: { schema: "paperclip.context.compacted.v1", compactionId: "c-1" },
      }),
    ).toBeNull();
  });

  it("drops only the duplicate session-scoped model item", () => {
    expect(shouldForwardOpenCodeProxyItem({ payload: { kind: "model" } })).toBe(false);
    expect(
      shouldForwardOpenCodeProxyItem({
        turnId: "turn-1",
        payload: { kind: "model" },
      }),
    ).toBe(true);
    expect(shouldForwardOpenCodeProxyItem({ payload: { kind: "agentMessage" } })).toBe(true);
  });

  it("keeps per-token deltas runnerd discards from queueing ahead of a tool call", () => {
    const framesBeforeToolCall = (tokens: number) => {
      vi.useFakeTimers();
      try {
        const written: Array<{ method?: string }> = [];
        const output = createOpenCodeProxyOutput(frame => written.push(frame as { method?: string }));
        const forward = (eventType: "item.started" | "item.delta" | "item.completed", itemId: string, payload: Record<string, unknown>) => {
          if (shouldForwardOpenCodeProxyItem({ eventType, turnId: "turn-1", payload }))
            output.send(openCodeProxyItemNotification({ eventType, threadId: "thread-1", turnId: "turn-1", itemId, payload }));
        };
        for (let index = 0; index < tokens; index += 1) {
          forward("item.delta", "reasoning-1", { kind: "reasoning", channel: "detail", providerPhase: "reasoning", text: `token ${index} `,
            item: { id: "reasoning-1", type: "reasoning", text: `token ${index} ` } });
          forward("item.delta", "tool-1", { kind: "tool", text: `line ${index}\n`, item: { id: "tool-1", type: "tool", state: { status: "running" } } });
        }
        forward("item.completed", "reasoning-1", { kind: "reasoning", text: "Reasoning summary.",
          item: { id: "reasoning-1", type: "reasoning", text: "Reasoning summary." } });
        output.send({ id: "opencode-1", method: "item/tool/call", params: { tool: "search_api" } });
        const position = written.findIndex(frame => frame.method === "item/tool/call");
        expect(position).toBeGreaterThanOrEqual(0);
        expect(written.some(frame => frame.method === "item/delta")).toBe(false);
        expect(written.at(position - 1)).toMatchObject({ method: "item/completed", params: { kind: "reasoning" } });
        return position;
      } finally {
        vi.useRealTimers();
      }
    };
    expect(framesBeforeToolCall(1_000)).toBe(framesBeforeToolCall(1));
  });

  it("still forwards streamed assistant text for runnerd's live reply", () => {
    const payload = { kind: "agentMessage", channel: "progress", text: "Checking the plugin.", item: { type: "agentMessage" } };
    expect(shouldForwardOpenCodeProxyItem({ eventType: "item.delta", turnId: "turn-1", payload })).toBe(true);
    expect(shouldForwardOpenCodeProxyItem({ eventType: "item.delta", turnId: "turn-1",
      payload: { kind: "text", text: "Legacy text part." } })).toBe(true);
    expect(shouldForwardOpenCodeProxyItem({ eventType: "item.delta", turnId: "turn-1",
      payload: { kind: "reasoning", text: "Private reasoning" } })).toBe(false);
    expect(shouldForwardOpenCodeProxyItem({ eventType: "item.completed", turnId: "turn-1",
      payload: { kind: "reasoning", text: "Private reasoning" } })).toBe(true);
  });

  it("announces one outer turn when SSE wins the response race", () => {
    const announced = new Set<string>();
    expect(shouldAnnounceOpenCodeProxyTurn(announced, "turn-1")).toBe(true);
    expect(shouldAnnounceOpenCodeProxyTurn(announced, "turn-1")).toBe(false);
    expect([...announced]).toEqual(["turn-1"]);
  });

  it("recognizes canonical progress messages without dropping legacy text events", () => {
    expect(
      openCodeProxyAssistantText({
        kind: "agentMessage",
        channel: "progress",
        providerPhase: "commentary",
        text: "Inspecting the workspace.",
      }),
    ).toBe("Inspecting the workspace.");
    expect(
      openCodeProxyAssistantText({
        kind: "text",
        text: "Legacy OpenCode text.",
      }),
    ).toBe("Legacy OpenCode text.");
    expect(
      openCodeProxyAssistantText({
        kind: "dynamicToolCall",
        text: "not assistant prose",
      }),
    ).toBeNull();

    expect(
      openCodeProxyItemNotification({
        eventType: "item.delta",
        threadId: "session-1",
        turnId: "turn-1",
        itemId: "message-1",
        payload: {
          kind: "agentMessage",
          channel: "progress",
          providerPhase: "commentary",
          text: "Inspecting the workspace.",
          item: {
            id: "message-1",
            type: "agentMessage",
            channel: "progress",
            phase: "commentary",
            text: "Inspecting the workspace.",
          },
        },
      }),
    ).toEqual({
      method: "item/agentMessage/delta",
      params: {
        threadId: "session-1",
        turnId: "turn-1",
        itemId: "message-1",
        kind: "agentMessage",
        channel: "progress",
        providerPhase: "commentary",
        text: "Inspecting the workspace.",
        delta: "Inspecting the workspace.",
        item: {
          id: "message-1",
          type: "agentMessage",
          channel: "progress",
          phase: "commentary",
          text: "Inspecting the workspace.",
        },
      },
    });
  });

  it("preserves actionable OpenCode failure details on the production facade frame", () => {
    expect(
      openCodeProxyTerminalNotification({
        eventType: "turn.failed",
        threadId: "session-1",
        turnId: "turn-1",
        payload: {
          status: "failed",
          error: {
            code: "provider_rate_limited",
            message: "The provider rejected this request.",
            retryAfterMs: 1_500,
          },
        },
      }),
    ).toEqual({
      method: "turn/failed",
      params: {
        threadId: "session-1",
        turnId: "turn-1",
        turn: {
          id: "turn-1",
          status: "failed",
          error: {
            code: "provider_rate_limited",
            message: "The provider rejected this request.",
            retryAfterMs: 1_500,
          },
        },
      },
    });
  });

  it("bounds oversized OpenCode failure details without losing their diagnosis", () => {
    const error = boundedOpenCodeTerminalError({
      code: "provider_failure",
      message: "actionable failure",
      debug: "x".repeat(70 * 1024),
    });
    expect(error).toEqual({
      code: "provider_failure",
      message: "actionable failure",
      omitted: true,
      reason: "payload_limit",
    });
    expect(Buffer.byteLength(JSON.stringify(error), "utf8")).toBeLessThan(
      64 * 1024,
    );
  });

  it("preserves parentItemId on child tool notifications and forwards OpenCode delegation lifecycle", () => {
    expect(
      openCodeProxyToolNotification({
        eventType: "tool.execution.completed",
        threadId: "ses_parent",
        turnId: "turn-1",
        payload: {
          schema: "paperclip.tool.execution.v1",
          executionId: "prt_child_read_1",
          transport: "builtin",
          name: "read",
          namespace: null,
          readOnly: true,
          status: "completed",
          durationMs: 12,
          exitCode: null,
          output: "secret=COBALT",
          parentItemId: "prt_task_1",
        },
      }),
    ).toEqual({
      method: "item/completed",
      params: {
        threadId: "ses_parent",
        turnId: "turn-1",
        itemId: "prt_child_read_1",
        item: {
          id: "prt_child_read_1",
          type: "builtinToolCall",
          tool: "read",
          server: null,
          readOnlyHint: true,
          status: "completed",
          durationMs: 12,
          exitCode: null,
          parentItemId: "prt_task_1",
          output: "secret=COBALT",
        },
      },
    });

    const basePayload = {
      schema: "paperclip.delegation.v1",
      delegationId: "prt_task_1",
      action: "spawn",
      status: "running",
      children: [
        {
          childId: "prt_task_1",
          role: "explore",
          model: "opencode/big-pickle",
          status: "running",
          summary: "Read alpha.txt",
          activitySummary: "Scanning alpha.txt",
          prompt: "Inspect alpha.txt",
          result: null,
        },
      ],
    };
    expect(
      openCodeProxyDelegationNotification({
        eventType: "delegation.started",
        threadId: "ses_parent",
        turnId: "turn-1",
        payload: basePayload,
      }),
    ).toEqual({
      method: "item/started",
      params: {
        threadId: "ses_parent",
        turnId: "turn-1",
        itemId: "prt_task_1",
        item: {
          id: "prt_task_1",
          type: "subAgentActivity",
          agentThreadId: "prt_task_1",
          displayOnly: true,
          kind: "running",
          agentPath: "explore",
          model: "opencode/big-pickle",
          summary: "Read alpha.txt",
          activitySummary: "Scanning alpha.txt",
          prompt: "Inspect alpha.txt",
        },
      },
    });
    expect(
      openCodeProxyDelegationNotification({
        eventType: "delegation.updated",
        threadId: "ses_parent",
        turnId: "turn-1",
        payload: basePayload,
      })?.method,
    ).toBe("item/updated");
    expect(
      openCodeProxyDelegationNotification({
        eventType: "delegation.completed",
        threadId: "ses_parent",
        turnId: "turn-1",
        payload: {
          ...basePayload,
          status: "completed",
          children: [{ ...basePayload.children[0], status: "completed", result: "Found COBALT" }],
        },
      }),
    ).toMatchObject({
      method: "item/completed",
      params: {
        item: {
          id: "prt_task_1",
          type: "subAgentActivity",
          agentThreadId: "prt_task_1",
          kind: "completed",
          result: "Found COBALT",
        },
      },
    });
  });
});
