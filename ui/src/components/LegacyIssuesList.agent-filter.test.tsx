// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { IssuesList as LegacyIssuesList } from "./LegacyIssuesList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      {...props}
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

const agents: Agent[] = [
  {
    id: "agent-1",
    companyId: "company-1",
    name: "Antigravity",
    urlKey: "antigravity",
    role: "engineer",
    status: "active",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
  } as Agent,
];

const issues: Issue[] = [
  {
    id: "issue-1",
    companyId: "company-1",
    identifier: "PAP-1",
    issueNumber: 1,
    title: "Agent task",
    status: "todo",
    priority: "medium",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    createdByUserId: "user-1",
    createdByAgentId: null,
    labels: [],
    labelIds: [],
    createdAt: new Date("2026-04-15T00:00:00.000Z"),
    updatedAt: new Date("2026-04-15T00:00:00.000Z"),
    workMode: "standard",
  } as unknown as Issue,
];

describe("LegacyIssuesList agent filter integration", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("shows active participantAgentId filter, clears it, and reports assignee filter changes", async () => {
    const onParticipantAgentIdChange = vi.fn();
    const onAssigneesChange = vi.fn();
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/PAP/issues?participantAgentId=agent-1"]}>
            <LegacyIssuesList
              issues={issues}
              isLoading={false}
              agents={agents}
              viewStateKey="paperclip:test-legacy-agent-filter"
              participantAgentId="agent-1"
              onParticipantAgentIdChange={onParticipantAgentIdChange}
              onAssigneesChange={onAssigneesChange}
              onUpdateIssue={vi.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const filterButton = container.querySelector<HTMLButtonElement>('button[title="Filters: 1"]');
    expect(filterButton).toBeTruthy();

    const participantRow = container.querySelector<HTMLElement>('[data-filter-options="participant-agent"]');
    expect(participantRow?.textContent).toContain("Antigravity");

    const clearButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Clear",
    );
    expect(clearButton).toBeTruthy();
    await act(async () => {
      clearButton!.click();
    });
    expect(onParticipantAgentIdChange).toHaveBeenCalledWith(null);

    const responsibleCheckboxes = container.querySelectorAll<HTMLInputElement>(
      '[data-filter-options="responsible"] input[type="checkbox"]',
    );
    const agentCheckbox = responsibleCheckboxes[responsibleCheckboxes.length - 1];
    expect(agentCheckbox).toBeTruthy();
    await act(async () => {
      agentCheckbox!.click();
    });
    expect(onAssigneesChange).toHaveBeenCalledWith(["agent-1"]);
  });
});
