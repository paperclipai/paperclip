// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
  listAgents: vi.fn(),
  listTeams: vi.fn(),
  listAccessMembers: vi.fn(),
  addAccessMember: vi.fn(),
  removeAccessMember: vi.fn(),
  teamsEnabled: false,
}));

vi.mock("@/api/auth", () => ({
  authApi: { getSession: apiMocks.getSession },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: apiMocks.getCurrentBoardAccess,
    listUserDirectory: apiMocks.listUserDirectory,
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: apiMocks.listAgents },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    listAccessMembers: apiMocks.listAccessMembers,
    addAccessMember: apiMocks.addAccessMember,
    removeAccessMember: apiMocks.removeAccessMember,
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
  useOptionalCompany: () => ({ companies: [] }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/api/teams", () => ({
  teamsApi: { list: apiMocks.listTeams },
}));

vi.mock("@/hooks/useTeamsEnabled", () => ({
  useTeamsEnabled: () => ({ enabled: apiMocks.teamsEnabled }),
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false }),
}));

import { ProjectProperties } from "./ProjectProperties";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/context/ThemeContext";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "paperclip",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Paperclip",
    description: "Control plane",
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: null,
    env: null,
    visibility: "open",
    decisionOwnerUserId: null,
    decisionOwnerAgentId: null,
    executionWorkspacePolicy: null,
    workspaceProvider: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/proj",
      effectiveLocalFolder: "/tmp/proj",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    updatedAt: new Date("2025-01-02T00:00:00.000Z"),
    ...overrides,
  } as unknown as Project;
}

describe("ProjectProperties general configuration", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    apiMocks.teamsEnabled = false;
    apiMocks.getSession.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    apiMocks.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true, memberships: [] });
    apiMocks.listUserDirectory.mockResolvedValue({ users: [{ user: { id: "user-2", name: "Sam Rivera", email: "sam@example.com", image: null } }] });
    apiMocks.listAgents.mockResolvedValue([]);
    apiMocks.listTeams.mockResolvedValue({ teams: [] });
    apiMocks.listAccessMembers.mockResolvedValue([
      {
        id: "m-1",
        companyId: "company-1",
        projectId: "project-1",
        subjectType: "user",
        subjectId: "user-1",
        subjectDisplayName: "Avery Chen",
        subjectAvatarUrl: null,
        createdAt: new Date("2025-01-01T00:00:00.000Z"),
      },
    ]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderGeneral(project: Project, onFieldUpdate = vi.fn(), onArchive = vi.fn()) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <ProjectProperties
                project={project}
                section="general"
                onFieldUpdate={onFieldUpdate}
                onArchive={onArchive}
              />
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("omits decision owner, extra helper copy, and created/updated dates while rendering inline access controls", async () => {
    await renderGeneral(makeProject({ visibility: "open" }));

    expect(container.querySelector('[data-testid="project-decision-owner"]')).toBeNull();
    expect(container.textContent).not.toContain("Decision owner");
    expect(container.textContent).not.toContain("Created");
    expect(container.textContent).not.toContain("Updated");
    expect(container.textContent).not.toContain("Hide this project from the sidebar");
    expect(container.textContent).not.toContain("Everyone in the company can discover this project");

    expect(container.querySelector('[data-testid="project-access-members"]')).not.toBeNull();
    expect(container.textContent).toContain("Everyone in the company");
    expect(container.textContent).toContain("Avery Chen");
  });

  it("renders a clickable unlocked icon button for open projects that prompts before making the project private", async () => {
    const onFieldUpdate = vi.fn();
    await renderGeneral(makeProject({ visibility: "open" }), onFieldUpdate);

    const toggle = container.querySelector('[data-testid="project-privacy-toggle"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe("Make project private");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      toggle.click();
    });

    expect(onFieldUpdate).not.toHaveBeenCalled();
    const dialog = document.body.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("Make this project private?");
    expect(dialog!.textContent).toContain("stay private");

    const cancelBtn = [...dialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Keep open",
    ) as HTMLButtonElement;
    expect(cancelBtn).toBeDefined();

    await act(async () => {
      cancelBtn.click();
    });

    expect(onFieldUpdate).not.toHaveBeenCalled();

    await act(async () => {
      toggle.click();
    });

    const reopenedDialog = document.body.querySelector('[role="alertdialog"]');
    expect(reopenedDialog).not.toBeNull();
    const confirmBtn = [...reopenedDialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Make private",
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn.click();
    });

    expect(onFieldUpdate).toHaveBeenCalledWith("visibility", { visibility: "private" });
  });

  it("dismisses a pending privacy confirmation when navigating to a different project", async () => {
    const onFieldUpdateB = vi.fn();
    await renderGeneral(makeProject({ id: "project-b", name: "Project B", visibility: "open" }), onFieldUpdateB);

    const toggle = container.querySelector('[data-testid="project-privacy-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

    const onFieldUpdateA = vi.fn();
    await renderGeneral(makeProject({ id: "project-a", name: "Project A", visibility: "open" }), onFieldUpdateA);

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onFieldUpdateA).not.toHaveBeenCalled();
    expect(onFieldUpdateB).not.toHaveBeenCalled();
  });

  it("renders a clickable locked icon button for private projects that prompts before opening to company", async () => {
    const onFieldUpdate = vi.fn();
    await renderGeneral(makeProject({ visibility: "private" }), onFieldUpdate);

    expect(container.textContent).not.toContain("Everyone in the company");
    expect(container.textContent).toContain("Avery Chen");

    const toggle = container.querySelector('[data-testid="project-privacy-toggle"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe("Open project to company");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      toggle.click();
    });

    expect(onFieldUpdate).not.toHaveBeenCalled();
    const dialog = document.body.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirmBtn = [...dialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Open to company",
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn.click();
    });

    expect(onFieldUpdate).toHaveBeenCalledWith("visibility", { visibility: "open" });
  });

  it("handles large people, agent, team, and member rosters without rebuilding directory indexes on unchanged rerenders", async () => {
    apiMocks.teamsEnabled = true;
    let userIdReads = 0;
    let nonMemberAgentIdReads = 0;

    const users = Array.from({ length: 250 }, (_, index) => {
      const id = `user-${index}`;
      const userObj = {
        get id() {
          userIdReads += 1;
          return id;
        },
        name: `Person ${index}`,
        email: `person${index}@example.com`,
        image: null,
      };
      return { user: userObj };
    });

    const agents = Array.from({ length: 250 }, (_, index) => {
      const id = `agent-${index}`;
      return {
        get id() {
          if (index >= 150) {
            nonMemberAgentIdReads += 1;
          }
          return id;
        },
        name: `Agent ${index}`,
        permissions: {},
        appearance: null,
      };
    });

    const teams = Array.from({ length: 100 }, (_, index) => ({
      id: `team-${index}`,
      name: `Team ${index}`,
      visibility: "open",
      standardTrustAgentCount: 0,
    }));

    const members = Array.from({ length: 150 }, (_, index) => ({
      id: `member-${index}`,
      companyId: "company-1",
      projectId: "project-1",
      subjectType: index % 3 === 0 ? "user" : index % 3 === 1 ? "agent" : "team",
      subjectId: index % 3 === 0 ? `user-${index}` : index % 3 === 1 ? `agent-${index}` : `team-${index % 100}`,
      subjectDisplayName: index % 3 === 0 ? `Person ${index}` : index % 3 === 1 ? `Agent ${index}` : `Team ${index % 100}`,
      subjectAvatarUrl: null,
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    }));

    apiMocks.listUserDirectory.mockResolvedValue({ users });
    apiMocks.listAgents.mockResolvedValue(agents);
    apiMocks.listTeams.mockResolvedValue({ teams });
    apiMocks.listAccessMembers.mockResolvedValue(members);

    const project = makeProject({ visibility: "private" });
    await renderGeneral(project);

    expect(container.textContent).toContain("Person 0");
    expect(container.textContent).toContain("Agent 1");
    expect(container.textContent).toContain("Team 2");

    const userReadsAfterMount = userIdReads;
    const nonMemberAgentReadsAfterMount = nonMemberAgentIdReads;
    expect(userReadsAfterMount).toBeGreaterThan(0);
    expect(nonMemberAgentReadsAfterMount).toBeGreaterThan(0);

    await renderGeneral(project);

    expect(userIdReads).toBe(userReadsAfterMount);
    expect(nonMemberAgentIdReads).toBe(nonMemberAgentReadsAfterMount);
  });

  it("does not save the project name while typing and only saves when explicitly submitted", async () => {
    const onFieldUpdate = vi.fn();
    await renderGeneral(makeProject({ name: "Paperclip" }), onFieldUpdate);

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Project name"]');
    expect(input).not.toBeNull();
    expect(input!.value).toBe("Paperclip");

    const saveButton = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Save",
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();
    expect(saveButton!.disabled).toBe(true);

    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const partial of ["P", "Pl", "Pla", "Platform", "Platform Core"]) {
      await act(async () => {
        setInputValue.call(input!, partial);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    // Typing fast must not trigger live saves or slug changes.
    expect(onFieldUpdate).not.toHaveBeenCalled();
    expect(input!.value).toBe("Platform Core");
    expect(saveButton!.disabled).toBe(false);

    // Blurring without clicking Save does not auto-save.
    await act(async () => {
      input!.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
    });
    expect(onFieldUpdate).not.toHaveBeenCalled();

    // Clicking Save commits the renamed project once.
    await act(async () => {
      saveButton!.click();
    });
    expect(onFieldUpdate).toHaveBeenCalledTimes(1);
    expect(onFieldUpdate).toHaveBeenCalledWith("name", { name: "Platform Core" });
  });

  it("disables Save for blank or unchanged project names, trims on submit, and resets on Escape", async () => {
    const onFieldUpdate = vi.fn();
    await renderGeneral(makeProject({ name: "Paperclip" }), onFieldUpdate);

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    const saveButton = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Save",
    ) as HTMLButtonElement;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    // Whitespace-only name cannot be saved.
    await act(async () => {
      setInputValue.call(input, "   ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(saveButton.disabled).toBe(true);
    expect(onFieldUpdate).not.toHaveBeenCalled();

    // Escape reverts the draft back to the saved project name.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input.value).toBe("Paperclip");
    expect(saveButton.disabled).toBe(true);

    // Trims surrounding whitespace when saving.
    await act(async () => {
      setInputValue.call(input, "  Renamed Project  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(saveButton.disabled).toBe(false);
    await act(async () => {
      saveButton.click();
    });
    expect(onFieldUpdate).toHaveBeenCalledTimes(1);
    expect(onFieldUpdate).toHaveBeenCalledWith("name", { name: "Renamed Project" });
  });
});
