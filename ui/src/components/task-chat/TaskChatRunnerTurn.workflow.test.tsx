// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatRunnerTurn } from "./TaskChatRunnerTurn";
import type { TaskChatItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
  useLocation: () => ({ pathname: "/issues/ISS-1", search: "", hash: "", state: null }),
}));
vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({ useCoordinatorPresentation: () => false }));

const items = [
  { id: "wf", kind: "protocol", surface: "provider_activity", family: "delegation", eventType: "delegation.updated", status: "running",
    title: "Workflow", summary: "", details: [], runId: "run", activityId: "toolu_wf",
    children: [{ id: "a", title: "Agent", summary: "critic", status: "running", workflowAgent: { phase: 1, startedAtMs: 1, durationMs: null, toolCalls: 1 } }],
    workflow: { name: "review-changes", startedAtMs: 1, phases: [{ index: 1, title: "Critique", total: 1, done: 0 }],
      counts: { total: 1, running: 1, completed: 0, failed: 0 }, totalTokens: 0 } },
  { id: "reply", kind: "message", author: "agent", channel: "final", interstitial: false, text: "The review is running in the background." },
] as unknown as TaskChatItem[];

describe("a workflow that outlives the reply that launched it", () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = (status: string) => act(async () => {
    root.render(<QueryClientProvider client={new QueryClient()}><ThemeProvider>
      <TaskChatRunnerTurn runId="run" status={status} startedAtMs={1} finishedAtMs={status === "running" ? null : 9} items={items} />
    </ThemeProvider></QueryClientProvider>);
  });
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  it("stays in view as running until the run ends, then folds as stopped", async () => {
    await render("running");
    expect(container.textContent).toContain("The review is running in the background.");
    expect(container.textContent).toContain("review-changes");
    expect(container.textContent).toContain("1 running");
    expect(container.querySelector("[data-work-disclosure]")).toBeNull();

    await render("succeeded");
    expect(container.textContent).not.toContain("review-changes");
    act(() => container.querySelector<HTMLButtonElement>("[data-work-disclosure] button")!.click());
    expect(container.textContent).toContain("review-changes");
    expect(container.textContent).not.toContain("1 running");
  });
});
