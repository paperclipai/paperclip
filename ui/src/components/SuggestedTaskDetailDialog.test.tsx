// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import type { CompanyUserProfile } from "@/lib/company-members";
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
    expect(dialog?.classList.contains("ph-mask")).toBe(true);
    expect(dialog?.classList.contains("ph-sensitive")).toBe(true);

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

    const includeCheckbox = dialog!.querySelector<HTMLButtonElement>('button[role="checkbox"]');
    expect(includeCheckbox).not.toBeNull();
    await act(async () => {
      includeCheckbox!.click();
    });
    expect(host.textContent).toContain("3 of 4 selected");
  });

  it("shows agent assignee avatar and name on suggested task card rows and in the detail modal", async () => {
    coordinatorMode = true;
    const host = render(
      <TaskChatCompactInteractionCard
        interaction={richSuggestedTasksInteraction}
        agentMap={agentMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const rowAssignees = Array.from(
      host.querySelectorAll('[data-testid="suggested-task-row-assignee"]'),
    );
    expect(rowAssignees.length).toBeGreaterThanOrEqual(2);
    expect(rowAssignees[0]?.textContent).toContain("Codex Engineer");
    expect(rowAssignees[0]?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(rowAssignees.some((el) => el.textContent?.includes("QA Verifier"))).toBe(true);

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    expect(rowButton).toBeTruthy();

    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const detailAssignee = dialog?.querySelector('[data-testid="suggested-task-detail-assignee"]');
    expect(detailAssignee).not.toBeNull();
    expect(detailAssignee?.textContent).toContain("Codex Engineer");
    expect(detailAssignee?.textContent).not.toContain("Responsible:");
    expect(detailAssignee?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    const childAssignees = Array.from(
      dialog?.querySelectorAll('[data-testid="suggested-task-detail-child-assignee"]') ?? [],
    );
    expect(childAssignees.length).toBeGreaterThanOrEqual(1);
    expect(childAssignees[0]?.textContent).toContain("QA Verifier");
    expect(childAssignees[0]?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  });

  it("shows human user assignee avatar and name on the card and detail modal, and omits unassigned rows cleanly", async () => {
    coordinatorMode = true;
    const userLabelMap = new Map<string, string>([
      ["user-alice", "Alice Rivera"],
      ["user-1", "Dotta"],
    ]);
    const userProfileMap = new Map<string, CompanyUserProfile>([
      ["user-alice", { label: "Alice Rivera", image: "/api/assets/alice-avatar/content" }],
      ["user-1", { label: "Dotta", image: null }],
    ]);
    const mixedAssigneeInteraction: SuggestTasksInteraction = {
      ...pendingSuggestedTasksInteraction,
      payload: {
        version: 1,
        tasks: [
          {
            clientKey: "human-task",
            title: "Approve subdomain blocklist copy",
            assigneeUserId: "user-alice",
            description: "Review copy before rollout.",
          },
          {
            clientKey: "self-task",
            title: "Confirm DNS cutover window",
            assigneeUserId: "user-1",
          },
          {
            clientKey: "unassigned-task",
            title: "Backfill reserved subdomain tests",
          },
        ],
      },
    };

    const host = render(
      <TaskChatCompactInteractionCard
        interaction={mixedAssigneeInteraction}
        agentMap={agentMap}
        currentUserId="user-1"
        userLabelMap={userLabelMap}
        userProfileMap={userProfileMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const rowAssignees = Array.from(
      host.querySelectorAll('[data-testid="suggested-task-row-assignee"]'),
    );
    expect(rowAssignees).toHaveLength(2);
    expect(rowAssignees[0]?.textContent).toContain("Alice Rivera");
    expect(rowAssignees[0]?.querySelector('[data-slot="avatar"]')).not.toBeNull();
    expect(rowAssignees[1]?.textContent).toContain("You");
    expect(rowAssignees[1]?.querySelector('[data-slot="avatar"]')).not.toBeNull();

    const humanRowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Approve subdomain blocklist copy"),
    );
    expect(humanRowButton).toBeTruthy();

    await act(async () => {
      humanRowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    const detailAssignee = dialog?.querySelector('[data-testid="suggested-task-detail-assignee"]');
    expect(detailAssignee).not.toBeNull();
    expect(detailAssignee?.textContent).toContain("Alice Rivera");
    expect(detailAssignee?.querySelector('[data-slot="avatar"]')).not.toBeNull();
  });

  it("shows assignee avatar and name on Needs You compact and classic IssueThreadInteractionCard variants", () => {
    const compactHost = render(
      <IssueThreadInteractionCard
        interaction={richSuggestedTasksInteraction}
        presentationVariant="coordinator-decision"
        agentMap={agentMap}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const compactAssignees = Array.from(
      compactHost.querySelectorAll('[data-testid="suggested-task-row-assignee"]'),
    );
    expect(compactAssignees.length).toBeGreaterThanOrEqual(2);
    expect(compactAssignees[0]?.textContent).toContain("Codex Engineer");
    expect(compactAssignees[0]?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    const classicHost = render(
      <IssueThreadInteractionCard
        interaction={rejectedSuggestedTasksInteraction}
        agentMap={agentMap}
      />,
    );

    const classicAssignees = Array.from(
      classicHost.querySelectorAll('[data-testid="suggested-task-row-assignee"]'),
    );
    expect(classicAssignees.length).toBeGreaterThanOrEqual(2);
    expect(classicAssignees[0]?.textContent).toContain("Codex Engineer");
    expect(classicAssignees[0]?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  });

  it("shows a fallback agent label and avatar when agentMap has not loaded the assigneeAgentId yet", async () => {
    const host = render(
      <IssueThreadInteractionCard
        interaction={richSuggestedTasksInteraction}
        agentMap={new Map()}
      />,
    );

    const rowAssignees = Array.from(
      host.querySelectorAll('[data-testid="suggested-task-row-assignee"]'),
    );
    expect(rowAssignees.length).toBeGreaterThanOrEqual(2);
    expect(rowAssignees[0]?.textContent).toContain("Unknown agent");
    expect(rowAssignees[0]?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    const rowButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Prototype issue-thread interaction cards"),
    );
    expect(rowButton).toBeTruthy();

    await act(async () => {
      rowButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    const detailAssignee = dialog?.querySelector('[data-testid="suggested-task-detail-assignee"]');
    expect(detailAssignee).not.toBeNull();
    expect(detailAssignee?.textContent).toContain("Unknown agent");
    expect(detailAssignee?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
  });
});
