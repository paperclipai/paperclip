// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { CompanyTeams } from "./CompanyTeams";
import { TeamsGate } from "@/components/TeamsGate";
import { DatabaseShareDialog } from "@/components/records/DatabaseShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockSetBreadcrumbs = vi.fn();
const mockPushToast = vi.fn();
const mockGetExperimental = vi.fn();
const mockTeamsList = vi.fn();
const mockTeamsGet = vi.fn();
const mockTeamsCreate = vi.fn();
const mockTeamsAddMember = vi.fn();
const mockListUserDirectory = vi.fn();
const mockAgentsList = vi.fn();
const mockCurrentBoardAccess = vi.fn();
const mockRecordsGetPermissions = vi.fn();
const mockRecordsPutPermissions = vi.fn();

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
    selectedCompanyId: "company-1",
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mockPushToast }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: () => mockGetExperimental(),
  },
}));

vi.mock("@/api/teams", () => ({
  teamsApi: {
    list: (...args: unknown[]) => mockTeamsList(...args),
    get: (...args: unknown[]) => mockTeamsGet(...args),
    create: (...args: unknown[]) => mockTeamsCreate(...args),
    update: vi.fn(),
    archive: vi.fn(),
    addMember: (...args: unknown[]) => mockTeamsAddMember(...args),
    updateMember: vi.fn(),
    removeMember: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: (...args: unknown[]) => mockListUserDirectory(...args),
    getCurrentBoardAccess: () => mockCurrentBoardAccess(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
  },
}));

vi.mock("@/api/records", () => ({
  recordsApi: {
    getPermissions: (...args: unknown[]) => mockRecordsGetPermissions(...args),
    putPermissions: (...args: unknown[]) => mockRecordsPutPermissions(...args),
  },
}));

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("Live Teams UI integration", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockGetExperimental.mockResolvedValue({ enableTeams: true });
    mockCurrentBoardAccess.mockResolvedValue({
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "owner" }],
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
          humanCount: 1,
          agentCount: 2,
          lowTrustAgentCount: 0,
          currentActorRole: "lead",
          archivedAt: null,
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      ],
      access: { canCreateTeam: true, canManageTeams: true },
      planEnforcement: { status: "active" },
    });
    mockTeamsGet.mockResolvedValue({
      id: "team-sales",
      companyId: "company-1",
      name: "Sales",
      slug: "sales",
      defaultVisibility: "team_private",
      isLowTrustPod: false,
      humanCount: 1,
      agentCount: 1,
      lowTrustAgentCount: 0,
      currentActorRole: "lead",
      archivedAt: null,
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
      members: [
        {
          id: "tm-1",
          teamId: "team-sales",
          principalType: "user",
          principalId: "user-1",
          displayName: "user-1",
          role: "lead",
          trustLevel: "standard",
          singleTeamOnly: false,
          joinedAt: "2026-12-24T00:00:00.000Z",
        },
        {
          id: "tm-2",
          teamId: "team-sales",
          principalType: "agent",
          principalId: "agent-1",
          displayName: "agent-1",
          role: "member",
          trustLevel: "standard",
          singleTeamOnly: false,
          joinedAt: "2026-12-24T00:00:00.000Z",
        },
      ],
      sharedResources: [],
    });
    mockListUserDirectory.mockResolvedValue({
      users: [{ user: { id: "user-1", name: "Dotta", email: "dotta@paperclip.ing", image: null } }],
    });
    mockAgentsList.mockResolvedValue([
      {
        id: "agent-1",
        name: "Sales Bot",
        status: "idle",
        permissions: {},
      },
    ]);
    mockRecordsGetPermissions.mockResolvedValue({
      accessMode: "restricted",
      permissions: [
        {
          id: "perm-team-1",
          databaseId: "db-1",
          principalType: "team",
          principalId: "team-sales",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: false,
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      ],
      effectivePermissions: { manage_schema: true },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container.remove();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("TeamsGate redirects to /company/settings when enableTeams is false and allows access when true", async () => {
    mockGetExperimental.mockResolvedValueOnce({ enableTeams: false });
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key="off" initialEntries={["/PAP/company/settings/teams"]}>
            <Routes>
              <Route path="/PAP/company/settings" element={<div>General Settings</div>} />
              <Route element={<TeamsGate />}>
                <Route path="/PAP/company/settings/teams" element={<div>Teams Page</div>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain("General Settings");
    expect(container.textContent).not.toContain("Teams Page");

    queryClient.clear();
    mockGetExperimental.mockResolvedValueOnce({ enableTeams: true });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key="on" initialEntries={["/PAP/company/settings/teams"]}>
            <Routes>
              <Route path="/PAP/company/settings" element={<div>General Settings</div>} />
              <Route element={<TeamsGate />}>
                <Route path="/PAP/company/settings/teams" element={<div>Teams Page</div>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain("Teams Page");
  });

  it("CompanyTeams lists teams with counts and resolves real user and agent names in team detail", async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/company/settings/teams"]}>
            <Routes>
              <Route path="/PAP/company/settings/teams" element={<CompanyTeams />} />
              <Route path="/PAP/company/settings/teams/:teamId" element={<CompanyTeams />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain("Sales");
    expect(container.textContent).toContain("1 person · 2 agents");

    const teamButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Sales"),
    );
    expect(teamButton).toBeDefined();
    await act(async () => {
      teamButton!.click();
    });
    await flushUi();

    expect(container.textContent).toContain("Dotta");
    expect(container.textContent).toContain("Sales Bot");
    expect(container.textContent).not.toContain("user-1");
    expect(container.textContent).not.toContain("agent-1");
  });

  it("DatabaseShareDialog renders Team sharing controls and Team rows when enableTeams is enabled", async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <DatabaseShareDialog
            companyId="company-1"
            database={{
              id: "db-1",
              path: "sales/deals",
              name: "Deals",
              accessMode: "restricted",
              createdByUserId: "user-1",
              effectivePermissions: {
                read: true,
                create: true,
                update: true,
                delete: true,
                manage_schema: true,
              },
            }}
            open
            onOpenChange={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(document.body.textContent).toContain("Only invited people, agents, and teams");
    expect(document.body.textContent).toContain("Add a person, agent, or team");
    expect(document.body.textContent).toContain("Sales");
    expect(document.body.textContent).toContain("Team");
  });
});
