// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySecret } from "@paperclipai/shared";

const mocks = vi.hoisted(() => ({
  teamsEnabled: false,
  secretsList: vi.fn(),
  secretsCreate: vi.fn(),
  secretsUpdate: vi.fn(),
  secretsAccess: vi.fn(),
  addAccessMember: vi.fn(),
  secretsUsage: vi.fn(),
  secretsAccessEvents: vi.fn(),
  listUserSecretDefinitions: vi.fn(),
  listMyUserSecrets: vi.fn(),
  providers: vi.fn(),
  providerHealth: vi.fn(),
  providerConfigs: vi.fn(),
  listProposals: vi.fn(),
  agentsList: vi.fn(),
  agentsGet: vi.fn(),
  agentsUpdate: vi.fn(),
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
  teamsList: vi.fn(),
  setBreadcrumbs: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@/hooks/useTeamsEnabled", () => ({
  useTeamsEnabled: () => ({
    enabled: mocks.teamsEnabled,
    loaded: true,
    error: null,
    retry: vi.fn(),
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: mocks.setBreadcrumbs,
  }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({
    pushToast: mocks.pushToast,
  }),
  useOptionalToastActions: () => ({
    pushToast: mocks.pushToast,
  }),
  useToast: () => ({
    pushToast: mocks.pushToast,
  }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: () => {},
}));

vi.mock("../hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("../api/secrets", () => ({
  secretsApi: {
    list: mocks.secretsList,
    create: mocks.secretsCreate,
    update: mocks.secretsUpdate,
    access: mocks.secretsAccess,
    addAccessMember: mocks.addAccessMember,
    usage: mocks.secretsUsage,
    accessEvents: mocks.secretsAccessEvents,
    listUserSecretDefinitions: mocks.listUserSecretDefinitions,
    listMyUserSecrets: mocks.listMyUserSecrets,
    providers: mocks.providers,
    providerHealth: mocks.providerHealth,
    providerConfigs: mocks.providerConfigs,
    listProposals: mocks.listProposals,
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: mocks.agentsList,
    get: mocks.agentsGet,
    update: mocks.agentsUpdate,
  },
}));

vi.mock("../api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: mocks.getCurrentBoardAccess,
    listUserDirectory: mocks.listUserDirectory,
  },
}));

vi.mock("@/api/teams", () => ({
  teamsApi: {
    list: mocks.teamsList,
  },
}));

import { Secrets } from "./Secrets";
import { SecretPicker } from "@/components/environment-variables-editor/SecretPicker";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const baseSecret: CompanySecret = {
  id: "secret-open-1",
  companyId: "company-1",
  scope: "company",
  visibility: "open",
  ownerUserId: null,
  userSecretDefinitionId: null,
  key: "github_token",
  name: "GITHUB_TOKEN",
  provider: "local_encrypted",
  managedMode: "paperclip_managed",
  status: "active",
  externalRef: null,
  providerConfigId: null,
  latestVersion: 1,
  description: null,
  providerMetadata: null,
  lastRotatedAt: null,
  lastResolvedAt: null,
  createdByAgentId: null,
  createdByUserId: "user-1",
  deletedAt: null,
  createdAt: new Date("2026-06-01T00:00:00Z"),
  updatedAt: new Date("2026-06-01T00:00:00Z"),
};

describe("Secrets UI access permissions & SecretPicker masking", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    mocks.teamsEnabled = false;
    mocks.secretsList.mockResolvedValue([
      baseSecret,
      {
        ...baseSecret,
        id: "secret-private-use",
        key: "x_api_token",
        name: "X_API_TOKEN",
        visibility: "private",
        privacyOwnerUserId: "user-2",
        canManage: false,
        viewerAccessLevel: "use",
        isOrphaned: false,
        accessSummary: {
          visibility: "private",
          userCount: 2,
          agentCount: 1,
          teamCount: 1,
          ownerTeamName: "Growth",
        },
      },
    ]);
    mocks.secretsCreate.mockImplementation(async (_companyId, input) => ({
      ...baseSecret,
      id: "secret-created",
      name: input.name,
      key: "x_api_token",
      visibility: input.visibility ?? "open",
    }));
    mocks.secretsAccess.mockResolvedValue({
      secretId: "secret-private-use",
      companyId: "company-1",
      visibility: "private",
      privacyOwnerUserId: "user-2",
      ownerTeamId: null,
      canManage: false,
      isOrphaned: false,
      members: [
        {
          id: "owner:user:user-2",
          companyId: "company-1",
          secretId: "secret-private-use",
          subjectType: "user",
          subjectId: "user-2",
          accessLevel: "manage",
          createdByUserId: "user-2",
          createdAt: new Date("2026-06-01T00:00:00Z"),
          displayName: "Alice",
          isOwner: true,
        },
      ],
      teamBindings: [],
    });
    mocks.secretsUsage.mockResolvedValue({ secretId: "secret-private-use", bindings: [] });
    mocks.secretsAccessEvents.mockResolvedValue([]);
    mocks.listUserSecretDefinitions.mockResolvedValue([]);
    mocks.listMyUserSecrets.mockResolvedValue([]);
    mocks.providers.mockResolvedValue([
      {
        id: "local_encrypted",
        label: "Paperclip",
        requiresExternalRef: false,
        supportsManagedValues: true,
        supportsExternalReferences: false,
        configured: true,
      },
    ]);
    mocks.providerHealth.mockResolvedValue({ providers: [] });
    mocks.providerConfigs.mockResolvedValue([]);
    mocks.listProposals.mockResolvedValue([]);
    mocks.agentsList.mockResolvedValue([
      {
        id: "agent-1",
        companyId: "company-1",
        name: "Mayer",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
      },
    ]);
    mocks.getCurrentBoardAccess.mockResolvedValue({
      userId: "user-1",
      user: { id: "user-1", name: "Dotta", email: "dotta@example.com", image: null },
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "admin" }],
      source: "session",
      keyId: null,
    });
    mocks.listUserDirectory.mockResolvedValue({
      users: [
        {
          principalId: "user-1",
          status: "active",
          user: { id: "user-1", name: "Dotta", email: "dotta@example.com", image: null },
        },
        {
          principalId: "user-2",
          status: "active",
          user: { id: "user-2", name: "Alice", email: "alice@example.com", image: null },
        },
      ],
    });
    mocks.teamsList.mockResolvedValue({
      teams: [
        {
          id: "team-growth",
          companyId: "company-1",
          name: "Growth",
          slug: "growth",
          defaultVisibility: "team_private",
          isLowTrustPod: false,
          humanCount: 2,
          agentCount: 1,
          lowTrustAgentCount: 0,
          currentActorRole: "lead",
          archivedAt: null,
          createdAt: "2026-06-01T00:00:00Z",
          updatedAt: "2026-06-01T00:00:00Z",
        },
      ],
      access: { canCreateTeam: true, canManageTeams: true },
      planEnforcement: { status: "active" },
    });
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("renders Open to company and Restricted summary badges, defaults New secret to Restricted without requiring enableTeams, and enables Teams when flag is on", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Open to company");
    expect(container.textContent).toContain("Restricted · Growth · 2 people · 1 agent");

    // Open New secret modal (with enableTeams = false)
    const newSecretBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("New secret"),
    );
    expect(newSecretBtn).toBeDefined();
    await act(async () => {
      newSecretBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).toContain("Who can access it");
    expect(dialogText).toContain("Restricted");
    expect(dialogText).toContain("Owner · Can manage");
    // With enableTeams = false, copy says "people or agents", not "teams"
    expect(dialogText).toContain("Add a person or agent");

    await act(async () => {
      root.unmount();
    });

    // Re-render with enableTeams = true
    mocks.teamsEnabled = true;
    const container2 = document.createElement("div");
    document.body.appendChild(container2);
    const root2 = createRoot(container2);
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root2.render(
        <MemoryRouter>
          <QueryClientProvider client={qc2}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const newSecretBtn2 = Array.from(container2.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("New secret"),
    );
    await act(async () => {
      newSecretBtn2!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.body.textContent).toContain("Add a person, agent, or team");

    await act(async () => {
      root2.unmount();
    });
    container2.remove();
  });

  it("hides Replace value and Delete secret actions on a restricted secret where the viewer only has 'use' access", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/secrets?secret=secret-private-use"]}>
          <QueryClientProvider client={queryClient}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const sheet = document.querySelector("[data-testid='secret-details']");
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain("View access");
    expect(sheet?.textContent).not.toContain("Replace value");

    await act(async () => {
      root.unmount();
    });
  });

  it("masks non-visible restricted secret bindings in SecretPicker without leaking raw secret IDs", async () => {
    const root = createRoot(container);
    const hiddenId = "f34668d1-5d7a-49ee-9f3f-44b478f71c60";

    await act(async () => {
      root.render(
        <SecretPicker
          secretId={hiddenId}
          secrets={[baseSecret]}
          onSelect={vi.fn()}
          disablePortal
        />,
      );
    });

    expect(container.textContent).toContain("Restricted or unavailable secret");
    expect(container.textContent).not.toContain(hiddenId.slice(0, 8));

    await act(async () => {
      root.unmount();
    });
  });

  it("exposes cleanup-only actions for orphaned restricted secrets when canCleanupOrphan is true and tolerates 403 on user-secret definitions for non-admins", async () => {
    const orphanedSecret: CompanySecret = {
      ...baseSecret,
      id: "secret-orphaned-1",
      scope: "restricted",
      visibility: "private",
      key: "departed_user_token",
      name: "DEPARTED_USER_TOKEN",
      canManage: false,
      canCleanupOrphan: true,
      viewerAccessLevel: null,
      isOrphaned: true,
    };
    mocks.secretsList.mockImplementation(async (_companyId: string, opts?: { includeOrphaned?: boolean }) =>
      opts?.includeOrphaned ? [baseSecret, orphanedSecret] : [baseSecret],
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/secrets?secret=secret-orphaned-1"]}>
          <QueryClientProvider client={queryClient}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Enable "Show orphaned restricted secrets" through companySecretsQueryOptions / More secret actions
    const moreBtn = container.querySelector("button[aria-label='More secret actions']") as HTMLButtonElement | null;
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      moreBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const showOrphanedItem = Array.from(document.querySelectorAll("[role='menuitem']")).find((el) =>
      el.textContent?.includes("Show orphaned restricted secrets"),
    ) as HTMLElement | undefined;
    expect(showOrphanedItem).toBeDefined();
    await act(async () => {
      showOrphanedItem!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.secretsList).toHaveBeenCalledWith("company-1", { includeOrphaned: true });
    expect(container.textContent).toContain("DEPARTED_USER_TOKEN");
    expect(container.textContent).toContain("Restricted · Orphaned");

    const sheet = document.querySelector("[data-testid='secret-details']");
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain("No active manager remains on this restricted secret");
    expect(sheet?.textContent).not.toContain("Replace value");
    expect(sheet?.textContent).not.toContain("Share");
    // Cleanup-only admin must not trigger 404 fetches on /access, /usage, or /access-events
    expect(mocks.secretsAccess).not.toHaveBeenCalledWith("secret-orphaned-1", expect.anything());
    expect(mocks.secretsUsage).not.toHaveBeenCalledWith("secret-orphaned-1");

    const sheetMoreBtn = sheet!.querySelector(
      "button[aria-label='More actions for DEPARTED_USER_TOKEN']",
    ) as HTMLButtonElement | null;
    expect(sheetMoreBtn).not.toBeNull();
    await act(async () => {
      sheetMoreBtn!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      sheetMoreBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const menuText = document.body.textContent ?? "";
    expect(menuText).toContain("Disable");
    expect(menuText).toContain("Archive");
    expect(menuText).toContain("Delete secret");

    await act(async () => {
      root.unmount();
    });

    // Verify non-admin operator receiving 403 on userDefinitionsQuery still renders Secrets without error
    mocks.listUserSecretDefinitions.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    const container2 = document.createElement("div");
    document.body.appendChild(container2);
    const root2 = createRoot(container2);
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root2.render(
        <MemoryRouter>
          <QueryClientProvider client={qc2}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container2.textContent).toContain("GITHUB_TOKEN");
    expect(container2.textContent).not.toContain("Couldn't load secrets");

    await act(async () => {
      root2.unmount();
    });
    container2.remove();
  });

  it("restricts and adds the first selected entity via POST /secrets/:id/access on an open secret and shows View access to non-restrictor operators", async () => {
    mocks.secretsAccess.mockImplementation(async (secretId: string) => ({
      secretId,
      companyId: "company-1",
      visibility: "open",
      privacyOwnerUserId: null,
      ownerTeamId: null,
      canManage: secretId === "secret-open-1",
      isOrphaned: false,
      members: [],
      teamBindings: [],
    }));
    mocks.secretsList.mockResolvedValue([
      {
        ...baseSecret,
        id: "secret-open-1",
        name: "CREATOR_OPEN_TOKEN",
        visibility: "open",
        canManage: true,
        canManageAccess: true,
      },
      {
        ...baseSecret,
        id: "secret-open-noncreator",
        name: "OTHER_OPERATOR_OPEN_TOKEN",
        visibility: "open",
        canManage: true,
        canManageAccess: false,
      },
    ]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);

    // 1. Open CREATOR_OPEN_TOKEN detail sheet -> click Share -> select Alice -> must call addAccessMember (POST /secrets/:id/access), NOT update({ visibility: "private" })
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/secrets?secret=secret-open-1"]}>
          <QueryClientProvider client={queryClient}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const sheet = document.querySelector("[data-testid='secret-details']");
    expect(sheet).not.toBeNull();
    const shareBtn = Array.from(sheet!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Share",
    );
    expect(shareBtn).toBeDefined();

    await act(async () => {
      shareBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const addComboTrigger = document.querySelector(
      "button[aria-label*='Add a person']",
    ) as HTMLButtonElement | null;
    expect(addComboTrigger).not.toBeNull();
    await act(async () => {
      addComboTrigger!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const aliceOption = Array.from(document.querySelectorAll("[role='option'], button")).find(
      (el) => el.textContent?.includes("Alice"),
    ) as HTMLElement | undefined;
    expect(aliceOption).toBeDefined();
    await act(async () => {
      aliceOption!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const addConfirmBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Add",
    ) as HTMLButtonElement | undefined;
    expect(addConfirmBtn).toBeDefined();
    await act(async () => {
      addConfirmBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.addAccessMember).toHaveBeenCalledWith("secret-open-1", {
      subjectType: "user",
      subjectId: "user-2",
      accessLevel: "use",
    });
    expect(mocks.secretsUpdate).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });

    // 2. Non-creator/non-admin operator on OTHER_OPERATOR_OPEN_TOKEN (canManage: true, canManageAccess: false) sees "View access" instead of editable "Share"
    const container2 = document.createElement("div");
    document.body.appendChild(container2);
    const root2 = createRoot(container2);
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root2.render(
        <MemoryRouter initialEntries={["/secrets?secret=secret-open-noncreator"]}>
          <QueryClientProvider client={qc2}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const sheet2 = document.querySelector("[data-testid='secret-details']");
    expect(sheet2).not.toBeNull();
    expect(sheet2?.textContent).toContain("View access");
    const editableShareBtn = Array.from(sheet2!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Share",
    );
    expect(editableShareBtn).toBeUndefined();

    await act(async () => {
      root2.unmount();
    });
    container2.remove();
  });
});
