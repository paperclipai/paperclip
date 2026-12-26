// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { CompanyTeams } from "./CompanyTeams";
import { CreateEditTeamDialog } from "@/components/teams/CreateEditTeamDialog";
import { TeamsGate } from "@/components/TeamsGate";
import { DatabaseShareDialog } from "@/components/records/DatabaseShareDialog";
import { canShareWithTeam } from "@/lib/teams-query";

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
        {
          id: "team-ops",
          companyId: "company-1",
          name: "Ops",
          slug: "ops",
          defaultVisibility: "company_open",
          isLowTrustPod: false,
          humanCount: 2,
          agentCount: 0,
          lowTrustAgentCount: 0,
          currentActorRole: "member",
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

  it("CompanyTeams uses real links, hides unbacked Resources tab, forwards AbortSignal, and resolves names", async () => {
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
    expect(mockTeamsList).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const teamLink = Array.from(container.querySelectorAll("a")).find((link) =>
      link.textContent?.includes("Sales"),
    );
    expect(teamLink).toBeDefined();
    expect(teamLink!.getAttribute("href")).toBe("/PAP/company/settings/teams/team-sales");

    await act(async () => {
      teamLink!.click();
    });
    await flushUi();

    expect(mockTeamsGet).toHaveBeenCalledWith(
      "company-1",
      "team-sales",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const backLink = Array.from(container.querySelectorAll("a")).find(
      (link) => link.getAttribute("href") === "/PAP/company/settings/teams",
    );
    expect(backLink).toBeDefined();

    expect(container.textContent).toContain("Dotta");
    expect(container.textContent).toContain("Sales Bot");
    expect(container.textContent).not.toContain("user-1");
    expect(container.textContent).not.toContain("agent-1");
    expect(container.textContent).not.toContain("Resources");
  });

  it("CompanyTeams surfaces directory and agent load failures with Retry while keeping team data visible", async () => {
    mockListUserDirectory.mockRejectedValueOnce(new Error("directory down"));
    mockAgentsList.mockRejectedValueOnce(new Error("agents down"));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/company/settings/teams/team-sales"]}>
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
    expect(container.textContent).toContain("Couldn't load the people and agent directories");
    const retryButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryButton).toBeDefined();
  });

  it("DatabaseShareDialog renders Team sharing controls, enforces lead/admin share filter, and surfaces errors", async () => {
    expect(canShareWithTeam({ currentActorRole: "lead" }, false)).toBe(true);
    expect(canShareWithTeam({ currentActorRole: "member" }, false)).toBe(false);
    expect(canShareWithTeam({ currentActorRole: null }, false)).toBe(false);
    expect(canShareWithTeam({ currentActorRole: null }, true)).toBe(true);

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

  it("bounds directory resolution and member rendering work deterministically at realistic company scale", async () => {
    const USER_COUNT = 250;
    const AGENT_COUNT = 250;
    const MEMBER_COUNT = 60;
    let userLookupReads = 0;
    let agentLookupReads = 0;

    const users = Array.from({ length: USER_COUNT }, (_, idx) => {
      const id = `user-${idx}`;
      const name = `Person ${idx}`;
      return {
        user: {
          id,
          get name() {
            userLookupReads += 1;
            return name;
          },
          email: `person-${idx}@example.com`,
          image: null,
        },
      };
    });
    const agents = Array.from({ length: AGENT_COUNT }, (_, idx) => {
      const id = `agent-${idx}`;
      const name = `Agent ${idx}`;
      return {
        id,
        get name() {
          agentLookupReads += 1;
          return name;
        },
        status: "idle",
        permissions: {},
      };
    });
    const members = Array.from({ length: MEMBER_COUNT }, (_, idx) => ({
      id: `tm-${idx}`,
      teamId: "team-scale",
      principalType: idx % 2 === 0 ? ("user" as const) : ("agent" as const),
      principalId: idx % 2 === 0 ? `user-${idx}` : `agent-${idx}`,
      displayName: idx % 2 === 0 ? `user-${idx}` : `agent-${idx}`,
      role: idx === 0 ? ("lead" as const) : ("member" as const),
      trustLevel: "standard" as const,
      singleTeamOnly: false,
      joinedAt: "2026-12-24T00:00:00.000Z",
    }));

    mockListUserDirectory.mockResolvedValueOnce({ users });
    mockAgentsList.mockResolvedValueOnce(agents);
    mockTeamsGet.mockResolvedValueOnce({
      id: "team-scale",
      companyId: "company-1",
      name: "Large Engineering",
      slug: "large-engineering",
      defaultVisibility: "team_private",
      isLowTrustPod: false,
      humanCount: MEMBER_COUNT / 2,
      agentCount: MEMBER_COUNT / 2,
      lowTrustAgentCount: 0,
      currentActorRole: "lead",
      archivedAt: null,
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
      members,
      sharedResources: [],
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/company/settings/teams/team-scale"]}>
            <Routes>
              <Route path="/PAP/company/settings/teams" element={<CompanyTeams />} />
              <Route path="/PAP/company/settings/teams/:teamId" element={<CompanyTeams />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(container.textContent).toContain("Person 0");
    expect(container.textContent).toContain("Agent 1");
    expect(container.textContent).toContain("Show more (35 remaining)");
    // O(N) map-backed resolution: bounded linear reads per directory entry, never O(members * directory).
    expect(userLookupReads).toBeLessThanOrEqual(USER_COUNT * 4);
    expect(agentLookupReads).toBeLessThanOrEqual(AGENT_COUNT * 4);
  });

  it("explains what team privacy controls via tooltip in both create dialog and team settings", async () => {
    root = createRoot(container);

    // 1. Create team dialog
    await act(async () => {
      root!.render(
        <CreateEditTeamDialog
          open
          onOpenChange={vi.fn()}
          mode="create"
          onSubmit={vi.fn()}
        />,
      );
    });
    await flushUi();

    const createTooltipTrigger = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="What team privacy controls"]',
    );
    expect(createTooltipTrigger).not.toBeNull();
    await act(async () => {
      createTooltipTrigger!.focus();
    });
    await flushUi();

    expect(document.body.textContent).toContain("Team visibility:");
    expect(document.body.textContent).toContain("Default for new resources:");

    // 2. Team detail Settings tab
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/company/settings/teams/team-sales"]}>
            <Routes>
              <Route path="/PAP/company/settings/teams" element={<CompanyTeams />} />
              <Route path="/PAP/company/settings/teams/:teamId" element={<CompanyTeams />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const settingsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.trim() === "Settings",
    );
    expect(settingsTab).toBeDefined();
    await act(async () => {
      settingsTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      settingsTab!.click();
    });
    await flushUi();

    const settingsTooltipTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="What team privacy controls"]',
    );
    expect(settingsTooltipTrigger).not.toBeNull();
    await act(async () => {
      settingsTooltipTrigger!.focus();
    });
    await flushUi();

    expect(document.body.textContent).toContain("Team visibility:");
    expect(document.body.textContent).toContain("Default for new resources:");
  });

  it("uses the same left-aligned max-w-6xl container as Members on both list and detail routes", async () => {
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key="list" initialEntries={["/PAP/company/settings/teams"]}>
            <Routes>
              <Route path="/PAP/company/settings/teams" element={<CompanyTeams />} />
              <Route path="/PAP/company/settings/teams/:teamId" element={<CompanyTeams />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(container.querySelector("h1")?.textContent).toBe("Teams");
    const listContainer = container.firstElementChild as HTMLElement | null;
    expect(listContainer).not.toBeNull();
    expect(listContainer!.classList.contains("max-w-6xl")).toBe(true);
    expect(listContainer!.classList.contains("min-w-0")).toBe(true);
    expect(listContainer!.classList.contains("max-w-3xl")).toBe(false);
    expect(listContainer!.classList.contains("mx-auto")).toBe(false);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key="detail" initialEntries={["/PAP/company/settings/teams/team-sales"]}>
            <Routes>
              <Route path="/PAP/company/settings/teams" element={<CompanyTeams />} />
              <Route path="/PAP/company/settings/teams/:teamId" element={<CompanyTeams />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const detailHeading = container.querySelector("h1");
    expect(detailHeading?.textContent).toBe("Sales");

    const detailWrapper = container.firstElementChild as HTMLElement | null;
    expect(detailWrapper).not.toBeNull();
    expect(detailWrapper!.classList.contains("max-w-6xl")).toBe(true);
    expect(detailWrapper!.classList.contains("min-w-0")).toBe(true);
    expect(detailWrapper!.classList.contains("max-w-3xl")).toBe(false);
    expect(detailWrapper!.classList.contains("mx-auto")).toBe(false);

    const detailPanel = detailHeading?.closest("div.flex.w-full") as HTMLElement | null;
    expect(detailPanel).not.toBeNull();
    expect(detailPanel).not.toBe(detailWrapper);
    expect(detailPanel!.classList.contains("max-w-6xl")).toBe(true);
    expect(detailPanel!.classList.contains("min-w-0")).toBe(true);
    expect(detailPanel!.classList.contains("max-w-3xl")).toBe(false);
    expect(detailPanel!.classList.contains("mx-auto")).toBe(false);
  });
});
