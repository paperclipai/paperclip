// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../../context/ThemeContext";
import {
  TaskChatThreadView,
  resolvePluginEmbedRunByItemId,
} from "./TaskChatThreadView";
import { coalesceSettledTurns, type SettledTurnMergeMeta } from "./transcript-adapter";
import type { TaskChatItem, TaskChatTurnItem } from "./task-chat-model";

vi.mock("@/components/plugin-chat-embed/PluginChatTurnEmbeds", () => ({
  PluginChatTurnEmbeds: ({ runId }: { runId: string | null | undefined }) =>
    runId ? <div data-testid="mock-plugin-chat-embed" data-run-id={runId} /> : null,
}));

function makeTurn(overrides: Partial<TaskChatTurnItem> & { id: string }): TaskChatTurnItem {
  return {
    kind: "turn",
    items: [],
    settled: true,
    standaloneHeader: true,
    summary: { toolCount: 1, added: 0, removed: 0 },
    ...overrides,
  };
}

describe("resolvePluginEmbedRunByItemId", () => {
  it("assigns a standalone settled turn without a reply bubble to its sourceRunId", () => {
    const items: TaskChatItem[] = [
      makeTurn({ id: "run-yielded:turn", sourceRunId: "run-yielded" }),
    ];

    expect([...resolvePluginEmbedRunByItemId(items).entries()]).toEqual([
      ["run-yielded:turn", "run-yielded"],
    ]);
  });

  it("prefers the latest durable agent reply bubble over standalone turn segments for the same run", () => {
    const items: TaskChatItem[] = [
      makeTurn({ id: "run-1:turn:0", sourceRunId: "run-1" }),
      makeTurn({ id: "run-1:turn:1", sourceRunId: "run-1" }),
      { id: "msg-early", kind: "message", author: "agent", authorName: "Coder", text: "Working on it", sourceRunId: "run-1" },
      { id: "msg-final", kind: "message", author: "agent", authorName: "Coder", text: "Done", sourceRunId: "run-1" },
    ];

    expect([...resolvePluginEmbedRunByItemId(items).entries()]).toEqual([
      ["msg-final", "run-1"],
    ]);
  });

  it("assigns only the final segment when a steered settled run has no reply bubble", () => {
    const items: TaskChatItem[] = [
      makeTurn({ id: "run-steered:turn:0", sourceRunId: "run-steered" }),
      { id: "human-steer", kind: "message", author: "human", authorName: "Alex", text: "Also check mobile" },
      makeTurn({ id: "run-steered:turn:1", sourceRunId: "run-steered", continuedAfterSteering: true }),
    ];

    expect([...resolvePluginEmbedRunByItemId(items).entries()]).toEqual([
      ["run-steered:turn:1", "run-steered"],
    ]);
  });

  it("ignores fast_response acknowledgments and cross-task chatMessage relays", () => {
    const items: TaskChatItem[] = [
      {
        id: "msg-ack",
        kind: "message",
        author: "agent",
        authorName: "Coder",
        origin: "fast_response",
        text: "On it.",
        sourceRunId: "run-1",
      },
      {
        id: "msg-relay",
        kind: "message",
        author: "agent",
        authorName: "Coder",
        text: "Cross-task update",
        sourceRunId: "run-1",
        chatMessage: {
          sourceTaskId: "task-other",
          sourceTaskIdentifier: "ENG-1",
          sourceRunId: "run-1",
          contentHash: "abc",
        },
      },
      makeTurn({ id: "run-1:turn", sourceRunId: "run-1" }),
    ];

    expect([...resolvePluginEmbedRunByItemId(items).entries()]).toEqual([
      ["run-1:turn", "run-1"],
    ]);
  });

  it("skips runs owned by the active live/settling tail", () => {
    const items: TaskChatItem[] = [
      makeTurn({ id: "run-live:turn:0", sourceRunId: "run-live" }),
      makeTurn({ id: "run-settled:turn", sourceRunId: "run-settled" }),
    ];

    expect([...resolvePluginEmbedRunByItemId(items, "run-live").entries()]).toEqual([
      ["run-settled:turn", "run-settled"],
    ]);
  });

  it("falls back to attachedTurn.sourceRunId when an agent message omits sourceRunId", () => {
    const items: TaskChatItem[] = [
      {
        id: "msg-attached",
        kind: "message",
        author: "agent",
        authorName: "Coder",
        text: "Here it is",
        attachedTurn: makeTurn({ id: "run-attached:turn", sourceRunId: "run-attached" }),
      },
    ];

    expect([...resolvePluginEmbedRunByItemId(items).entries()]).toEqual([
      ["msg-attached", "run-attached"],
    ]);
  });

  it("preserves the latest sourceRunId when coalescing non-standalone settled turns", () => {
    const items: TaskChatItem[] = [
      makeTurn({ id: "turn-1", standaloneHeader: false, sourceRunId: "run-1" }),
      makeTurn({ id: "turn-2", standaloneHeader: false, sourceRunId: "run-2" }),
    ];
    const meta = new Map<string, SettledTurnMergeMeta>([
      ["turn-1", { agentKey: "agent-1", anchorCommentId: null, parts: [{ entries: [] }] }],
      ["turn-2", { agentKey: "agent-1", anchorCommentId: null, parts: [{ entries: [] }] }],
    ]);

    const merged = coalesceSettledTurns(items, meta);
    expect(merged).toHaveLength(1);
    expect((merged[0] as TaskChatTurnItem).sourceRunId).toBe("run-2");
  });

  it("resolves ownership in a single linear pass across a long mixed conversation", () => {
    const items: TaskChatItem[] = [];
    const totalRuns = 150;
    const activeTailRunId = `run-${totalRuns - 1}`;

    for (let i = 0; i < totalRuns; i += 1) {
      const runId = `run-${i}`;
      items.push({
        id: `human-${i}`,
        kind: "message",
        author: "human",
        authorName: "Alex",
        text: `Prompt ${i}`,
      });
      items.push({
        id: `ack-${i}`,
        kind: "message",
        author: "agent",
        authorName: "Coder",
        origin: "fast_response",
        text: "Checking now.",
        sourceRunId: runId,
      });
      items.push(
        makeTurn({
          id: `${runId}:turn:0`,
          sourceRunId: runId,
        }),
      );
      if (i % 3 === 0) {
        // Standalone multi-segment settled turn with no durable reply bubble.
        items.push(
          makeTurn({
            id: `${runId}:turn:1`,
            sourceRunId: runId,
            continuedAfterSteering: true,
          }),
        );
      } else if (i % 3 === 1) {
        // Settled run with both an earlier update and a final durable reply bubble.
        items.push({
          id: `msg-${i}-early`,
          kind: "message",
          author: "agent",
          authorName: "Coder",
          text: `Progress ${i}`,
          sourceRunId: runId,
        });
        items.push({
          id: `msg-${i}-final`,
          kind: "message",
          author: "agent",
          authorName: "Coder",
          text: `Final reply ${i}`,
          sourceRunId: runId,
        });
      } else {
        // Cross-task relay does not steal ownership from the standalone turn.
        items.push({
          id: `relay-${i}`,
          kind: "message",
          author: "agent",
          authorName: "Coder",
          text: `Relay ${i}`,
          sourceRunId: runId,
          chatMessage: {
            sourceTaskId: `other-${i}`,
            sourceTaskIdentifier: `ENG-${i}`,
            sourceRunId: runId,
            contentHash: `hash-${i}`,
          },
        });
      }
    }

    expect(items.length).toBeGreaterThanOrEqual(600);

    let elementReads = 0;
    let propertyReads = 0;
    const trackedItems = items.map((item) =>
      new Proxy(item, {
        get(target, prop, receiver) {
          propertyReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }),
    );
    const trackedList = new Proxy(trackedItems, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const owners = resolvePluginEmbedRunByItemId(trackedList, activeTailRunId);

    // Every settled run except activeTailRunId has exactly one owner.
    expect(owners.size).toBe(totalRuns - 1);
    expect([...owners.values()]).not.toContain(activeTailRunId);
    // Standalone steered turn owns the run via its final segment.
    expect(owners.get("run-0:turn:1")).toBe("run-0");
    expect(owners.has("run-0:turn:0")).toBe(false);
    // Durable reply bubble wins over earlier progress bubble and turn segment.
    expect(owners.get("msg-1-final")).toBe("run-1");
    expect(owners.has("msg-1-early")).toBe(false);
    expect(owners.has("run-1:turn:0")).toBe(false);
    // Cross-task relay leaves ownership on the standalone turn.
    expect(owners.get("run-2:turn:0")).toBe("run-2");
    expect(owners.has("relay-2")).toBe(false);

    // Deterministic single-pass work limits (guards against quadratic regressions).
    expect(elementReads).toBe(items.length);
    expect(propertyReads).toBeLessThanOrEqual(items.length * 7);
  });
});

describe("TaskChatThreadView plugin embeds on standalone settled turns", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function renderView(items: TaskChatItem[], activeTailRunId?: string | null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ThemeProvider>
          <TaskChatThreadView
            items={items}
            scroll={false}
            activeTailRunId={activeTailRunId}
          />
        </ThemeProvider>,
      );
    });
    return container;
  }

  it("mounts PluginChatTurnEmbeds below a standalone settled turn with finalResponse", async () => {
    const items: TaskChatItem[] = [
      makeTurn({
        id: "run-yielded:turn",
        sourceRunId: "run-yielded",
        agentName: "Coder",
        finalResponse: {
          id: "run-yielded:reply",
          kind: "message",
          author: "agent",
          authorName: "Coder",
          text: "Opened the browser view for you.",
          sourceRunId: "run-yielded",
        },
      }),
    ];

    const host = renderView(items);
    await vi.waitFor(() => {
      const embeds = host.querySelectorAll('[data-testid="mock-plugin-chat-embed"]');
      expect(embeds).toHaveLength(1);
      expect(embeds[0]?.getAttribute("data-run-id")).toBe("run-yielded");
    });
    expect(host.textContent).toContain("Opened the browser view for you.");
  });

  it("does not duplicate PluginChatTurnEmbeds when a settled turn is attached to an agent reply or owned by activeTailRunId", async () => {
    const items: TaskChatItem[] = [
      {
        id: "msg-1",
        kind: "message",
        author: "agent",
        authorName: "Coder",
        text: "First reply",
        sourceRunId: "run-1",
        attachedTurn: makeTurn({ id: "run-1:turn", sourceRunId: "run-1" }),
      },
      makeTurn({ id: "run-live:turn:0", sourceRunId: "run-live", agentName: "Coder" }),
    ];

    const host = renderView(items, "run-live");
    await vi.waitFor(() => {
      const embeds = host.querySelectorAll('[data-testid="mock-plugin-chat-embed"]');
      expect(embeds).toHaveLength(1);
      expect(embeds[0]?.getAttribute("data-run-id")).toBe("run-1");
    });
  });
});
