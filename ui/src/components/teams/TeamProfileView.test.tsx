// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentOverviewTeamsRow,
  AgentPermissionsTeamsSection,
  TeamMembershipList,
  TeamProfileView,
  UserProfileTeamsRow,
  type TeamMembershipItem,
  type TeamProfileTask,
} from "./index";
import type { TeamDetail } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockUseTeamsEnabled = vi.fn(() => ({
  enabled: false,
  loaded: true,
  error: null,
  retry: () => {},
}));

const mockTeamsList = vi.fn();

vi.mock("@/hooks/useTeamsEnabled", () => ({
  useTeamsEnabled: () => mockUseTeamsEnabled(),
}));

vi.mock("@/api/teams", () => ({
  teamsApi: {
    list: (...args: unknown[]) => mockTeamsList(...args),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
    selectedCompanyId: "company-1",
  }),
}));

const baseTeam: TeamDetail = {
  id: "team-sales",
  companyId: "company-1",
  name: "Sales",
  slug: "sales",
  defaultVisibility: "team_private",
  isLowTrustPod: false,
  humanCount: 1,
  agentCount: 1,
  lowTrustAgentCount: 0,
  monthlyBudgetCents: 200000,
  spentMonthlyCents: 100000,
  archivedAt: null,
  createdAt: "2026-09-12T10:00:00.000Z",
  updatedAt: "2026-12-20T16:40:00.000Z",
  members: [
    {
      id: "m-1",
      teamId: "team-sales",
      principalType: "user",
      principalId: "user-elena",
      displayName: "Elena Rostova",
      email: "elena@acme.test",
      avatarInitials: "ER",
      role: "lead",
      trustLevel: "standard",
      singleTeamOnly: false,
      joinedAt: "2026-09-12T10:00:00.000Z",
    },
    {
      id: "m-2",
      teamId: "team-sales",
      principalType: "agent",
      principalId: "agent-deal-desk",
      displayName: "Deal Desk Copilot",
      role: "member",
      trustLevel: "standard",
      singleTeamOnly: false,
      joinedAt: "2026-09-20T13:00:00.000Z",
    },
  ],
  sharedResources: [
    {
      id: "r-1",
      kind: "connector",
      name: "HubSpot CRM",
      accessLevel: "edit",
    },
  ],
};

const baseTasks: TeamProfileTask[] = [
  {
    id: "t-1",
    identifier: "PAP-412",
    title: "Draft Q4 renewal pricing addendum",
    status: "in_progress",
    updatedLabel: "14m ago",
    assignee: { type: "agent", id: "agent-deal-desk", name: "Deal Desk Copilot" },
  },
];

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<MemoryRouter>{node}</MemoryRouter>);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("TeamProfileView", () => {
  it("renders operational summary, tasks, shared resources, and clickable roster members", () => {
    const onSelectMember = vi.fn();
    const onOpenSettings = vi.fn();

    const el = mount(
      <TeamProfileView
        team={baseTeam}
        description="Enterprise pipeline and renewals."
        tasks={baseTasks}
        onSelectMember={onSelectMember}
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(el.textContent).toContain("Sales");
    expect(el.textContent).toContain("Enterprise pipeline and renewals.");
    expect(el.textContent).toContain("PAP-412");
    expect(el.textContent).toContain("HubSpot CRM");
    expect(el.textContent).toContain("Elena Rostova");
    expect(el.textContent).toContain("Deal Desk Copilot");

    const settingsLink = Array.from(el.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Team settings"),
    );
    expect(settingsLink).toBeTruthy();
    act(() => {
      settingsLink!.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    const agentLink = Array.from(el.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Deal Desk Copilot"),
    );
    expect(agentLink).toBeTruthy();
    act(() => {
      agentLink!.click();
    });
    expect(onSelectMember).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: "agent-deal-desk" }),
    );
  });

  it("hides Team settings actions when viewer cannot manage settings", () => {
    const el = mount(
      <TeamProfileView team={baseTeam} tasks={[]} canManageSettings={false} />,
    );

    expect(el.textContent).not.toContain("Team settings");
    expect(el.textContent).not.toContain("Manage members");
  });

  it("uses principalId-based userProfilePath for human roster links", () => {
    const el = mount(<TeamProfileView team={baseTeam} tasks={[]} />);
    const humanLink = Array.from(el.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Elena Rostova"),
    );
    expect(humanLink?.getAttribute("href")).toContain("/u/user-elena");
  });
});

describe("TeamMembershipList", () => {
  const items: TeamMembershipItem[] = [
    { id: "t1", name: "Sales", slug: "sales", role: "lead", defaultVisibility: "team_private" },
    { id: "t2", name: "People Ops", slug: "people-ops", role: "member", defaultVisibility: "team_private" },
    { id: "t3", name: "Platform", slug: "platform", role: "member", defaultVisibility: "company_open" },
  ];

  it("renders team chips, supports overflow expand/collapse, and calls onSelectTeam", () => {
    const onSelectTeam = vi.fn();
    const el = mount(
      <TeamMembershipList teams={items} maxVisible={2} onSelectTeam={onSelectTeam} />,
    );

    expect(el.textContent).toContain("Sales");
    expect(el.textContent).toContain("People Ops");
    expect(el.textContent).not.toContain("Platform");
    expect(el.textContent).toContain("+1 more");

    const moreBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("+1 more"),
    );
    act(() => {
      moreBtn!.click();
    });
    expect(el.textContent).toContain("Platform");

    const salesLink = Array.from(el.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Sales"),
    );
    act(() => {
      salesLink!.click();
    });
    expect(onSelectTeam).toHaveBeenCalledWith(expect.objectContaining({ id: "t1" }));
  });

  it("renders low-trust single-team note when singleTeamOnly is true", () => {
    const el = mount(
      <TeamMembershipList teams={[items[0]!]} singleTeamOnly />,
    );
    expect(el.textContent).toContain("Low-trust agents can only belong to one team.");
  });
});

describe("PrincipalTeamMemberships feature flag gating", () => {
  it("renders nothing and makes no API calls when enableTeams flag is off", () => {
    mockUseTeamsEnabled.mockReturnValue({
      enabled: false,
      loaded: true,
      error: null,
      retry: () => {},
    });
    mockTeamsList.mockClear();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const el = mount(
      <QueryClientProvider client={queryClient}>
        <AgentOverviewTeamsRow companyId="company-1" agentId="agent-1" />
        <AgentPermissionsTeamsSection
          companyId="company-1"
          agentId="agent-1"
          agentName="Deal Desk Copilot"
        />
        <UserProfileTeamsRow companyId="company-1" userId="user-1" />
      </QueryClientProvider>,
    );

    expect(el.textContent).toBe("");
    expect(mockTeamsList).not.toHaveBeenCalled();
  });

  it("renders team memberships linking to /teams/:teamId when enableTeams flag is on", async () => {
    mockUseTeamsEnabled.mockReturnValue({
      enabled: true,
      loaded: true,
      error: null,
      retry: () => {},
    });
    mockTeamsList.mockResolvedValue({
      teams: [
        {
          id: "team-sales",
          companyId: "company-1",
          name: "Sales",
          slug: "sales",
          defaultVisibility: "team_private",
          isLowTrustPod: false,
          humanCount: 4,
          agentCount: 2,
          lowTrustAgentCount: 0,
          subjectRole: "lead",
          archivedAt: null,
          createdAt: "2026-09-12T10:00:00.000Z",
          updatedAt: "2026-12-20T16:40:00.000Z",
        },
      ],
      access: { canCreateTeam: true, canManageTeams: true },
      planEnforcement: { status: "active" },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const el = mount(
      <QueryClientProvider client={queryClient}>
        <AgentOverviewTeamsRow companyId="company-1" agentId="agent-1" />
        <AgentPermissionsTeamsSection
          companyId="company-1"
          agentId="agent-1"
          agentName="Deal Desk Copilot"
        />
        <UserProfileTeamsRow companyId="company-1" userId="user-1" />
      </QueryClientProvider>,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(el.textContent).toContain("Sales");
    expect(el.textContent).toContain("Teams & access scope");
    const teamLinks = Array.from(el.querySelectorAll("a")).filter((a) =>
      a.getAttribute("href")?.includes("/teams/team-sales"),
    );
    expect(teamLinks.length).toBeGreaterThanOrEqual(3);
  });
});
