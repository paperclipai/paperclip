// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CONNECTABLE_APP_DEFINITIONS } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppsConnect } from "./AppsConnect";

vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "board-user", settled: true, failed: false }), resolveAccountUserId: async () => "board-user" }));
vi.mock("@/api/connection-intents", () => ({ connectionIntentsApi: { setupOptions: vi.fn(), setPhase: vi.fn().mockResolvedValue({}) } }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));

const listGalleryMock = vi.hoisted(() => vi.fn());
const connectAppMock = vi.hoisted(() => vi.fn());
const mockParams = vi.hoisted(() => ({ appKey: undefined as string | undefined }));
const mockSearch = vi.hoisted(() => ({ query: "" }));

vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: {
  getExperimental: async () => ({ enableChatConnectors: false }),
  get: async () => ({ defaultEnvironmentId: "local-env" }),
  getGeneral: async () => ({}),
} }));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    syncAggregatorApps: vi.fn().mockResolvedValue({ apps: [], sync: { status: "idle" }, discovery: { availability: "available" } }),
    listGallery: (companyId: string) => listGalleryMock(companyId),
    listApplications: vi.fn().mockResolvedValue({ applications: [] }),
    listConnections: vi.fn().mockResolvedValue({ connections: [] }),
    listConnectionGrants: vi.fn().mockResolvedValue({ grants: [] }),
    getConnection: vi.fn(),
    getConnectionInstalls: vi.fn().mockResolvedValue({ installs: [{ targetType: "company", targetId: "company-1" }] }),
    connectApp: (companyId: string, input: unknown) => connectAppMock(companyId, input),
    getAwsSetup: vi.fn(),
    startOAuth: vi.fn(),
    finishApp: vi.fn().mockResolvedValue({}),
    putConnectionInstalls: vi.fn().mockResolvedValue({ connectionId: "conn-github", installs: [] }),
    getCloudConnectorEnrollment: vi.fn().mockResolvedValue({ configured: false, status: "not_configured", origins: [] }),
    startCloudConnectorEnrollment: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([
  { id: "agent-1", name: "Reviewer", status: "idle" },
  { id: "agent-2", name: "Builder", status: "idle" },
]) } }));
const assignConnectionMock = vi.hoisted(() => vi.fn());
vi.mock("@/api/agentGroups", () => ({
  agentGroupsApi: { list: vi.fn().mockResolvedValue([{ id: "group-1", name: "Release bots", agentIds: ["agent-1", "agent-2"] }]) },
  assignConnectionToGroups: (connectionId: string, groupIds: Iterable<string>) => assignConnectionMock(connectionId, [...groupIds]),
}));
const boardAccessMock = vi.hoisted(() => ({ role: "admin" as "admin" | "member" }));
vi.mock("@/api/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/access")>()),
  accessApi: { getCurrentBoardAccess: async () => ({ source: "session", isInstanceAdmin: false, memberships: [{ companyId: "company-1", status: "active", membershipRole: boardAccessMock.role }] }) },
}));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: vi.fn().mockResolvedValue([]), create: vi.fn() } }));
vi.mock("@/api/environments", () => ({ environmentsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/health", () => ({ healthApi: { get: vi.fn().mockResolvedValue({}) } }));
vi.mock("@/lib/browserNavigation", () => ({ navigateTopLevel: vi.fn() }));
vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => mockParams,
  useSearchParams: () => [new URLSearchParams(mockSearch.query), vi.fn()],
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip" } }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const GITHUB = CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === "github")!;
const GITHUB_MANAGED = {
  ...GITHUB,
  ownershipAvailability: { ...GITHUB.ownershipAvailability, platform_shared: true },
};
const GITHUB_COPILOT = CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === "github-copilot")!;
const GITHUB_CONNECTED = {
  connectionId: "conn-github",
  application: { id: "app-github", name: "GitHub" },
  connection: { id: "conn-github" },
  actions: { readOnly: [], canMakeChanges: [] },
  catalog: [],
  suggestedDefaults: {},
  auth: { kind: "oauth", startUrl: "https://github.com/login/oauth/authorize?state=opaque" },
};

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.trim() === text);
}

function radioContaining(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
    (button) => button.textContent?.includes(text),
  );
}

async function openAccessAdvanced() {
  const change = Array.from(document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Change" && button.getAttribute("aria-expanded") === "false",
  );
  if (!change) return;
  await act(async () => { change.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flushReact();
}

describe("AppsConnect — GitHub for agent groups", () => {
  let container: HTMLDivElement;
  let mountedRoot: Root | null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, "open").mockReturnValue({
      closed: false, location: { assign: vi.fn(), href: "about:blank" }, focus: vi.fn(), close: vi.fn(), sessionStorage: window.sessionStorage,
    } as unknown as Window);
    window.sessionStorage.clear();
    mockParams.appKey = "github";
    mockSearch.query = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    mountedRoot = null;
    connectAppMock.mockResolvedValue(GITHUB_CONNECTED);
    listGalleryMock.mockResolvedValue({ apps: [GITHUB_MANAGED] });
  });

  afterEach(async () => {
    if (mountedRoot) await act(async () => mountedRoot?.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  async function render() {
    const root = createRoot(container);
    mountedRoot = root;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider><AppsConnect /></TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
  }

  async function click(element: Element | null | undefined) {
    expect(element).toBeTruthy();
    await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flushReact();
  }

  async function chooseReleaseBotsGroup() {
    const groupsOption = radioContaining("Agent groups");
    if (groupsOption) await click(groupsOption);
    const groupRow = Array.from(document.body.querySelectorAll("label")).find((label) => label.textContent?.includes("Release bots"));
    await click(groupRow?.querySelector("button[role='checkbox']"));
  }

  it.each(["admin", "member"] as const)("connects GitHub as a personal account for an agent group (%s)", async (role) => {
    boardAccessMock.role = role;
    await render();
    await openAccessAdvanced();
    await chooseReleaseBotsGroup();
    await click(buttonByText("Continue to GitHub"));

    expect(connectAppMock).toHaveBeenLastCalledWith("company-1", expect.objectContaining({
      galleryKey: "github", connectionMethodKey: "managed", grantKind: "user",
    }));
    expect(assignConnectionMock).toHaveBeenCalledWith("conn-github", ["group-1"]);
  });

  it("keeps a member from connecting GitHub before choosing an agent group", async () => {
    boardAccessMock.role = "member";
    await render();
    await openAccessAdvanced();

    const continueButton = buttonByText("Continue to GitHub");
    expect(continueButton?.disabled).toBe(true);
    await click(continueButton);
    expect(connectAppMock).not.toHaveBeenCalled();

    await chooseReleaseBotsGroup();
    expect(buttonByText("Continue to GitHub")?.disabled).toBe(false);
  });

  it("keeps the agent choices of a Copilot AI connection for a member", async () => {
    boardAccessMock.role = "member";
    mockParams.appKey = "github-copilot";
    listGalleryMock.mockResolvedValue({ apps: [GITHUB_COPILOT] });
    await render();
    await openAccessAdvanced();

    expect(radioContaining("Only agents I choose")).toBeTruthy();
    expect(radioContaining("Any agent")).toBeTruthy();
    expect(radioContaining("Agent groups")).toBeUndefined();
  });

  it("connects as a personal account when an organization choice is restored after Cloud enrollment", async () => {
    boardAccessMock.role = "admin";
    window.sessionStorage.setItem("paperclip.connector-enrollment-access:github", JSON.stringify({
      companyId: "company-1", grantKind: "organization", installChoice: "groups", agentIds: [], groupIds: ["group-1"],
    }));
    mockSearch.query = "cloud_connector=enrolled";
    await render();

    expect(document.body.textContent).toContain("Connects as you");
    expect(document.body.textContent).not.toContain("Connects for everyone in your organization");
    await click(buttonByText("Continue to GitHub"));

    expect(connectAppMock).toHaveBeenLastCalledWith("company-1", expect.objectContaining({
      galleryKey: "github", connectionMethodKey: "managed", grantKind: "user",
    }));
    expect(assignConnectionMock).toHaveBeenCalledWith("conn-github", ["group-1"]);
  });
});
