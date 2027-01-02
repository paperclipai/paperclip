// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { nativeRunEventsToTranscript } from "@/components/transcript/native-run-events";
import { TaskChatExpansionState } from "./expansion-state";
import {
  TaskChatSubagentCard,
  TaskChatSubagentTree,
  type TaskChatSubagent,
} from "./TaskChatSubagentCard";
import {
  buildTurnTimelineRows,
  paperclipRunnerTimelineItems,
  transcriptToTaskChatItems,
} from "./transcript-adapter";
import type { TaskChatSubagentGroupItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RUN_ID = "20000000-0000-4000-8000-000000000001";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderTree(element: React.ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ThemeProvider>
        <TaskChatExpansionState value={new Map<string, boolean>()}>{element}</TaskChatExpansionState>
      </ThemeProvider>,
    );
  });
  return container;
}

function prpEvent(
  seq: number,
  eventType: string,
  payload: Record<string, unknown>,
): HeartbeatRunEvent {
  return {
    id: seq,
    companyId: "20000000-0000-4000-8000-000000000002",
    runId: RUN_ID,
    agentId: "20000000-0000-4000-8000-000000000003",
    seq,
    eventType,
    stream: "system",
    level: "info",
    color: null,
    message: null,
    payload: {
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        sourceEventId: `evt-${seq}`,
        sourceSeq: seq,
        sourceInstanceId: "runner-1",
        sourceKind: "runner",
        runId: RUN_ID,
        normalizedSessionId: "sess-1",
        eventType,
        schemaVersion: 1,
        priority: 1,
        emittedAt: `2026-12-22T21:30:${String(seq).padStart(2, "0")}.000Z`,
        payload,
      },
    },
    createdAt: new Date("2026-12-22T21:30:00.000Z"),
  };
}

describe("TaskChatSubagentCard and TaskChatSubagentTree", () => {
  it("renders running, waiting, completed, failed, and cancelled states with model metadata and nested tools", () => {
    const now = Date.now();
    const subagents: TaskChatSubagent[] = [
      {
        id: "sub-running",
        agentType: "logic-writer",
        description: "Write convert.js",
        model: "gemini-4-neon-high",
        status: "running",
        progressSummary: "Running node --check convert.js",
        startedAtMs: now - 15_000,
        finishedAtMs: null,
        prompt: "Write unit conversion functions in convert.js.",
        activity: [
          {
            id: "tool-1",
            kind: "tool",
            name: "write_file",
            rawName: "write_file",
            target: "convert.js",
            status: "completed",
          },
        ],
      },
      {
        id: "sub-waiting",
        agentType: "html-writer",
        description: "Write index.html",
        model: "gemini-3.8-flash-high",
        status: "waiting",
        progressSummary: "Standing by on board",
        startedAtMs: now - 20_000,
        finishedAtMs: null,
        activity: [],
      },
      {
        id: "sub-done",
        agentType: "css-writer",
        description: "Write style.css",
        model: "gemini-4-neon-medium",
        status: "completed",
        startedAtMs: now - 30_000,
        finishedAtMs: now - 10_000,
        activity: [],
        result: "Created `style.css` with semantic tokens.",
      },
      {
        id: "sub-failed",
        agentType: "verifier",
        description: "Verify build output",
        status: "failed",
        startedAtMs: now - 25_000,
        finishedAtMs: now - 5_000,
        activity: [],
      },
      {
        id: "sub-cancelled",
        agentType: "monitor",
        description: "Watch for stalls",
        status: "cancelled",
        startedAtMs: now - 25_000,
        finishedAtMs: now - 2_000,
        activity: [],
      },
    ];

    const host = renderTree(<TaskChatSubagentTree subagents={subagents} />);
    const tree = host.querySelector("[data-testid='task-chat-subagent-tree']");
    expect(tree).not.toBeNull();
    expect(tree!.textContent).toContain("Running 5 subagents · 1 waiting · 1 done · 1 failed");

    const cards = [...host.querySelectorAll("[data-testid='task-chat-subagent-card']")];
    expect(cards).toHaveLength(5);

    expect(cards[0]!.querySelector("[data-subagent-status='running']")).not.toBeNull();
    expect(cards[0]!.querySelector("[data-testid='task-chat-subagent-progress']")?.className).toContain("shimmer-text");
    expect(cards[0]!.querySelector("[data-testid='task-chat-subagent-meta']")?.textContent).toContain("gemini-4-neon-high");
    expect(cards[0]!.querySelector("[data-testid='task-chat-subagent-meta']")?.textContent).toContain("1 tool");

    expect(cards[1]!.querySelector("[data-subagent-status='waiting']")).not.toBeNull();
    const waitingProgress = cards[1]!.querySelector("[data-testid='task-chat-subagent-progress']");
    expect(waitingProgress?.textContent).toBe("Standing by on board");
    expect(waitingProgress?.className).not.toContain("shimmer-text");

    expect(cards[2]!.querySelector("[data-subagent-status='completed']")).not.toBeNull();
    expect(cards[3]!.querySelector("[data-subagent-status='failed']")).not.toBeNull();
    expect(cards[3]!.textContent).toContain("Failed");
    expect(cards[4]!.querySelector("[data-subagent-status='cancelled']")).not.toBeNull();
    expect(cards[4]!.textContent).toContain("Stopped");

    const expandButton = cards[0]!.querySelector("button")!;
    act(() => {
      expandButton.click();
    });
    expect(cards[0]!.getAttribute("data-expanded")).toBe("true");
    expect(cards[0]!.querySelector("[data-testid='task-chat-subagent-body']")?.textContent).toContain("convert.js");

    const doneButton = cards[2]!.querySelector("button")!;
    act(() => {
      doneButton.click();
    });
    expect(cards[2]!.querySelector("[data-testid='task-chat-subagent-result']")?.textContent).toContain("style.css");
  });

  it("projects Antigravity waiting delegations and nested child tools end-to-end from run events", () => {
    const events: HeartbeatRunEvent[] = [
      prpEvent(1, "delegation.started", {
        schema: "paperclip.delegation.v1",
        delegationId: "call_swarm_1",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "call_swarm_1",
            role: "logic-writer",
            model: "gemini-4-neon-high",
            status: "running",
            summary: "Implement convert.js",
            activitySummary: "Write convert.js",
            prompt: "Build convert.js",
            result: null,
          },
        ],
      }),
      prpEvent(2, "tool.execution.completed", {
        schema: "paperclip.tool.execution.v1",
        executionId: "call_swarm_1:step_1",
        transport: "builtin",
        operation: "edit",
        name: "write_file",
        target: "convert.js",
        status: "completed",
        output: "ok",
        outputBytes: 2,
        outputTruncated: false,
        outputDigest: null,
        parentItemId: "call_swarm_1",
      }),
      prpEvent(3, "delegation.updated", {
        schema: "paperclip.delegation.v1",
        delegationId: "call_swarm_1",
        action: "spawn",
        status: "waiting",
        children: [
          {
            childId: "call_swarm_1",
            role: "logic-writer",
            model: "gemini-4-neon-high",
            status: "waiting",
            summary: "Implement convert.js",
            activitySummary: "Standing by on board",
            prompt: "Build convert.js",
            result: null,
          },
        ],
      }),
    ];

    const items = transcriptToTaskChatItems(nativeRunEventsToTranscript(events), {
      runId: RUN_ID,
      running: true,
    });
    const timeline = buildTurnTimelineRows(paperclipRunnerTimelineItems(items), true);
    const group = timeline.find(
      (row): row is TaskChatSubagentGroupItem => row.kind === "subagent_group",
    );
    expect(group).toBeDefined();
    expect(group!.subagents).toHaveLength(1);
    expect(group!.subagents[0]).toMatchObject({
      agentType: "logic-writer",
      model: "gemini-4-neon-high",
      status: "waiting",
      progressSummary: "Standing by on board",
    });
    expect(group!.subagents[0]!.activity).toHaveLength(1);
    expect(timeline.filter((row) => row.kind === "activity_phase")).toHaveLength(0);

    const host = renderTree(
      <TaskChatSubagentCard subagent={group!.subagents[0]!} defaultExpanded />,
    );
    expect(host.querySelector("[data-subagent-status='waiting']")).not.toBeNull();
    expect(host.querySelector("[data-testid='task-chat-subagent-body']")?.textContent).toContain("convert.js");
  });

  it("renders a large swarm collection linearly within deterministic read bounds", () => {
    const subagentCount = 200;
    const maxElementReads = subagentCount * 3;
    const maxStatusReads = subagentCount * 8;
    let elementReads = 0;
    let statusReads = 0;

    const trackedItems: TaskChatSubagent[] = Array.from({ length: subagentCount }, (_, index) => {
      const item: TaskChatSubagent = {
        id: `sub-${index}`,
        agentType: `worker-${index + 1}`,
        description: `Process shard ${index + 1}`,
        model: "gemini-3.8-flash",
        status: index < 150 ? "completed" : index < 180 ? "waiting" : "running",
        progressSummary: index >= 150 ? `Working on shard ${index + 1}` : undefined,
        activity: [],
      };
      return new Proxy(item, {
        get(target, prop, receiver) {
          if (prop === "status") {
            statusReads += 1;
            if (statusReads > maxStatusReads) {
              throw new Error(`Exceeded linear status read budget (${statusReads} > ${maxStatusReads})`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const trackedSubagents = new Proxy(trackedItems, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
          if (elementReads > maxElementReads) {
            throw new Error(`Exceeded linear element read budget (${elementReads} > ${maxElementReads})`);
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const host = renderTree(<TaskChatSubagentTree subagents={trackedSubagents} />);
    const tree = host.querySelector("[data-testid='task-chat-subagent-tree']");
    expect(tree).not.toBeNull();
    expect(tree!.textContent).toContain("Running 200 subagents · 30 waiting · 150 done");
    expect(host.querySelectorAll("[data-testid='task-chat-subagent-card']")).toHaveLength(subagentCount);
    expect(elementReads).toBeGreaterThan(0);
    expect(elementReads).toBeLessThanOrEqual(maxElementReads);
    expect(statusReads).toBeGreaterThan(0);
    expect(statusReads).toBeLessThanOrEqual(maxStatusReads);
  });
});
