// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { IssueThreadInteractionCard } from "./IssueThreadInteractionCard";
import { TaskChatCompactInteractionCard } from "./task-chat/TaskChatCompactInteractionCard";
import { ThemeProvider } from "../context/ThemeContext";
import { TooltipProvider } from "./ui/tooltip";
import {
  pendingSuggestedTasksInteraction,
  rejectedSuggestedTasksInteraction,
} from "../fixtures/issueThreadInteractionFixtures";
import type { SuggestTasksInteraction } from "../lib/issue-thread-interactions";

let coordinatorMode = false;

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({
    enabled: coordinatorMode,
    userId: "user-1",
  }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function act(callback: () => void | Promise<void>) {
  await reactAct(async () => {
    await callback();
  });
}

function render(node: ReactNode) {
  if (root) {
    root.unmount();
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  reactAct(() => {
    root!.render(
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>{node}</TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
  });
  return container;
}

afterEach(() => {
  coordinatorMode = false;
  if (root) {
    reactAct(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = "";
});

const richSuggestedTasksInteraction: SuggestTasksInteraction = {
  ...pendingSuggestedTasksInteraction,
  payload: {
    ...pendingSuggestedTasksInteraction.payload,
    tasks: [
      {
        ...pendingSuggestedTasksInteraction.payload.tasks[0],
        description:
          "Investigate the intermittent signoff policy failure across parallel runs.\n\n- Capture failing seed\n- Fix race condition",
        initialPlan: "1. Reproduce locally\n2. Add deterministic lock test",
      },
      ...pendingSuggestedTasksInteraction.payload.tasks.slice(1),
    ],
  },
};

const agentMap = new Map<string, Agent>([
  ["agent-codex", { id: "agent-codex", name: "Codex Engineer" } as Agent],
  ["agent-qa", { id: "agent-qa", name: "QA Verifier" } as Agent],
]);

describe("Suggested task row detail modal", () => {
  it("opens a modal with full task text when clicking a suggested row in coordinator task chat without toggling selection", async () => {
    coordinatorMode = true;
    const onAcceptInteraction = vi.fn();
    const host = render(
      <TaskChatCompactInteractionCard
        interaction={richSuggestedTasksInteraction}
        agentMap={agentMap}
        onAcceptInteraction={onAcceptInteraction}
        onRejectInteraction={vi.fn()}
      />,
    );

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    expect(rowButton).toBeTruthy();

    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Prototype issue-thread interaction cards");
    expect(dialog?.textContent).toContain(
      "Investigate the intermittent signoff policy failure across parallel runs.",
    );
    expect(dialog?.textContent).toContain("Capture failing seed");
    expect(dialog?.textContent).toContain("Initial plan");
    expect(dialog?.textContent).toContain("Add deterministic lock test");
    expect(dialog?.textContent).toContain("Codex Engineer");
    expect(dialog?.textContent).toContain("ui-research");

    // Selection count should remain unchanged (all 4 selected)
    expect(host.textContent).toContain("4 of 4 selected");
  });

  it("toggles selection via the checkbox without opening the modal", async () => {
    coordinatorMode = false;
    const host = render(
      <TaskChatCompactInteractionCard
        interaction={richSuggestedTasksInteraction}
        agentMap={agentMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const checkbox = host.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="Include Add Storybook coverage for acceptance and rejection states"]',
    );
    expect(checkbox).not.toBeNull();

    await act(async () => {
      checkbox!.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain("3 of 4 selected");
  });

  it("opens a modal with full task text from the Needs You compact decision view", async () => {
    const host = render(
      <IssueThreadInteractionCard
        interaction={richSuggestedTasksInteraction}
        presentationVariant="coordinator-decision"
        agentMap={agentMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    expect(rowButton).toBeTruthy();

    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(
      "Investigate the intermittent signoff policy failure across parallel runs.",
    );
    expect(dialog?.textContent).toContain("Add deterministic lock test");
  });

  it("opens a modal when clicking a suggested row in the classic issue thread card, even when rejected", async () => {
    const host = render(
      <IssueThreadInteractionCard
        interaction={rejectedSuggestedTasksInteraction}
        agentMap={agentMap}
      />,
    );

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    expect(rowButton).toBeTruthy();

    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(
      "Build render-only cards that sit in the issue feed and show suggested tasks before anything is persisted.",
    );
  });

  it("lets you toggle task selection and inspect child tasks from inside the modal", async () => {
    coordinatorMode = true;
    const host = render(
      <TaskChatCompactInteractionCard
        interaction={richSuggestedTasksInteraction}
        agentMap={agentMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Child tasks (2)");

    // Click a child task inside the modal to inspect it
    const childButton = Array.from(dialog!.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Add Storybook coverage for acceptance and rejection states"),
    );
    expect(childButton).toBeTruthy();
    await act(async () => {
      childButton!.click();
    });

    expect(dialog?.textContent).toContain("Child task of Prototype issue-thread interaction cards");
    expect(dialog?.textContent).toContain(
      "Cover pending, accepted, rejected, and collapsed-child previews in a fixture-backed story.",
    );
    expect(dialog?.textContent).toContain("QA Verifier");

    // Toggle "Include this task" checkbox inside the modal
    const includeCheckbox = dialog!.querySelector<HTMLButtonElement>('button[role="checkbox"]');
    expect(includeCheckbox).not.toBeNull();
    await act(async () => {
      includeCheckbox!.click();
    });
    expect(host.textContent).toContain("3 of 4 selected");
  });
});
