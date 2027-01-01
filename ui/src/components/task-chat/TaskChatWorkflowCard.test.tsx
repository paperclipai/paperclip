// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskChatWorkflowCard } from "./TaskChatWorkflowCard";
import type { TaskChatWorkflowAgent, TaskChatWorkflowItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, phase: number | null, extra: Partial<TaskChatWorkflowAgent> = {}): TaskChatWorkflowAgent => ({
  id, label: id, phase, status: "completed", startedAtMs: 0, durationMs: 63_000, totalTokens: 12_300, toolCalls: 4, ...extra,
});
const workflow = (extra: Partial<TaskChatWorkflowItem> = {}): TaskChatWorkflowItem => ({
  id: "wf", kind: "workflow", name: "review-changes", status: "running", startedAtMs: Date.now() - 5_000, finishedAtMs: null,
  phases: [{ index: 1, title: "Build", total: 1, done: 1 }, { index: 2, title: "Critique", total: 0, done: 0 }],
  counts: { total: 1, running: 0, completed: 1, failed: 0 }, totalTokens: 12_300, agents: [agent("build-a", 1)], ...extra,
});

describe("TaskChatWorkflowCard", () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = (item: TaskChatWorkflowItem) => act(() => root.render(<TaskChatWorkflowCard workflow={item} />));
  const agents = () => [...container.querySelectorAll("[data-testid=task-chat-workflow-agent]")].map((row) => row.textContent);
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  it("opens while running and fills a later phase in as its agents start", () => {
    render(workflow());
    expect(agents()).toEqual(["Donebuild-a12.3k tokens · 1m 3s"]);
    render(workflow({
      phases: [{ index: 1, title: "Build", total: 1, done: 1 }, { index: 2, title: "Critique", total: 2, done: 0 }],
      counts: { total: 3, running: 1, completed: 1, failed: 0 },
      agents: [agent("build-a", 1), agent("critic", 2, { status: "running", activity: "Read: src/app.ts" }), agent("critic-b", 2, { status: "queued", durationMs: null, totalTokens: undefined })],
    }));
    expect(container.textContent).toContain("1 running · 1 done");
    expect(agents()[1]).toContain("Read: src/app.ts");
    expect(agents()[2]).toBe("Waiting to startcritic-b");
  });

  it("starts folded once finished, and opens to the failed agent's reason", () => {
    render(workflow({ status: "completed", finishedAtMs: Date.now(), counts: { total: 2, running: 0, completed: 1, failed: 1 },
      phases: [{ index: 1, title: "Build", total: 1, done: 1 }, { index: 2, title: "Critique", total: 1, done: 1 }],
      agents: [agent("build-a", 1), agent("critic", 2, { status: "failed", activity: "Agent stopped" })] }));
    expect(container.textContent).toContain("Ran 2 agents · 1 failed");
    expect(agents()).toEqual([]);
    act(() => container.querySelector("button")!.click());
    expect(agents()).toHaveLength(1);
    expect(agents()[0]).toContain("Agent stopped");
  });

  it("says how many agents were left out and keeps agents without a phase", () => {
    render(workflow({ phases: [{ index: 1, title: "Build", total: 90, done: 88 }], counts: { total: 91, running: 0, completed: 91, failed: 0 },
      agents: [agent("build-a", 1), agent("loose", null)] }));
    expect(container.textContent).toContain("89 more not shown");
    expect(agents()).toHaveLength(2);
  });
});
