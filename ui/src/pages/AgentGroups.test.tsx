// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentGroup } from "@paperclipai/shared";
import { AgentGroups } from "./AgentGroups";

const listGroupsMock = vi.hoisted(() => vi.fn());
const assignConnectionMock = vi.hoisted(() => vi.fn());
const boardAccessMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/agentGroups", () => ({
  agentGroupsApi: {
    list: (companyId: string) => listGroupsMock(companyId),
    assignConnection: (groupId: string, connectionId: string) => assignConnectionMock(groupId, connectionId),
    unassignConnection: vi.fn(),
    remove: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    replaceMembers: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({ agentsApi: { list: () => listAgentsMock() } }));

vi.mock("@/api/tools", () => ({ toolsApi: { listConnections: async () => ({ connections: [] }) } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: () => boardAccessMock() } }));
vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const routineGroup: AgentGroup = {
  id: "group-1",
  companyId: "company-1",
  name: "Routine bots",
  description: "Work on routines",
  agentIds: ["agent-1", "agent-2"],
  connections: [
    {
      connectionId: "connection-1",
      connectionName: "GitHub bot",
      appKey: "github",
      identity: "dedicated",
      accountLogin: "release-bot",
      missingAgentIds: ["agent-2"],
      assignedAt: new Date("2026-12-01T00:00:00Z"),
    },
  ],
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

function ownerAccess() {
  return {
    source: "session",
    isInstanceAdmin: false,
    memberships: [{ companyId: "company-1", status: "active", membershipRole: "owner" }],
  };
}

async function flushReact() {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function buttonNamed(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
}

describe("AgentGroups page", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    boardAccessMock.mockResolvedValue(ownerAccess());
    listAgentsMock.mockResolvedValue([
      { id: "agent-1", name: "Review Bot", urlKey: "review-bot", status: "idle" },
      { id: "agent-2", name: "Triage Bot", urlKey: "triage-bot", status: "idle" },
    ]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderPage(renderCount = 1) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    for (let render = 0; render < renderCount; render += 1) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <AgentGroups />
          </QueryClientProvider>,
        );
      });
      await flushReact();
    }
  }

  it("shows each group's agents, connections and missing access", async () => {
    listGroupsMock.mockResolvedValue([routineGroup]);
    await renderPage();

    expect(container.textContent).toContain("Routine bots");
    expect(container.textContent).toContain("Review Bot");
    expect(container.textContent).toContain("Triage Bot");
    expect(container.textContent).toContain("GitHub bot");
    expect(container.textContent).toContain("Uses @release-bot");
    expect(container.textContent).toContain("1 agent does not have access yet");
    expect(buttonNamed(container, "New group")).toBeDefined();
  });

  it("applies the connection again for agents that lack access", async () => {
    listGroupsMock.mockResolvedValue([routineGroup]);
    assignConnectionMock.mockResolvedValue(routineGroup);
    await renderPage();

    await act(async () => buttonNamed(container, "Apply again")?.click());
    await flushReact();

    expect(assignConnectionMock).toHaveBeenCalledWith("group-1", "connection-1");
  });

  it("hides management actions from members who cannot manage groups", async () => {
    boardAccessMock.mockResolvedValue({ ...ownerAccess(), memberships: [{ companyId: "company-1", status: "active", membershipRole: "member" }] });
    listGroupsMock.mockResolvedValue([routineGroup]);
    await renderPage();

    expect(container.textContent).toContain("Routine bots");
    expect(buttonNamed(container, "Assign connection")).toBeUndefined();
    expect(buttonNamed(container, "Apply again")).toBeUndefined();
  });

  it("shows a retryable error instead of empty groups when the agents fail to load", async () => {
    listGroupsMock.mockResolvedValue([routineGroup]);
    listAgentsMock.mockRejectedValue(new Error("Agents are unavailable"));
    await renderPage();

    expect(container.textContent).not.toContain("Routine bots");
    expect(buttonNamed(container, "Retry")).toBeDefined();
  });

  it("shows the empty state when the company has no groups", async () => {
    listGroupsMock.mockResolvedValue([]);
    await renderPage();

    expect(container.textContent).toContain("No agent groups yet");
    expect(buttonNamed(container, "New group")).toBeDefined();
  });

  it("keeps agent lookups proportional to the visible members at company size", async () => {
    const agentCount = 400;
    const groupCount = 100;
    const membersPerGroup = 40;
    const renderCount = 5;
    const agentIdReads = { count: 0, limit: 5_000 };
    const agents = Array.from({ length: agentCount }, (_, index) => {
      const agentId = `agent-${index}`;
      return Object.defineProperty({ name: `Agent ${index}`, urlKey: agentId, status: "idle" }, "id", {
        enumerable: true,
        get() {
          agentIdReads.count += 1;
          if (agentIdReads.count > agentIdReads.limit) throw new Error("Agent groups page exceeded its agent lookup work limit");
          return agentId;
        },
      });
    });
    const groups = Array.from({ length: groupCount }, (_, groupIndex): AgentGroup => ({
      ...routineGroup,
      id: `group-${groupIndex}`,
      name: `Group ${groupIndex}`,
      agentIds: Array.from({ length: membersPerGroup }, (_, memberIndex) => `agent-${(groupIndex + memberIndex) % agentCount}`),
    }));
    listAgentsMock.mockResolvedValue(agents);
    listGroupsMock.mockResolvedValue(groups);

    await renderPage(renderCount);

    expect(container.textContent).toContain("Group 99");
    expect(container.textContent).toContain("+32 more");
    expect(agentIdReads.count).toBeGreaterThan(0);
  });
});
