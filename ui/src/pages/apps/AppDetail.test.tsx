// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITHUB_REPOSITORY_ADVISORY_ACTION, getConnectableAppDefinition, type Agent, type ConnectionGrantsResponse, type ToolCatalogEntry, type ToolConnection } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { accessApi } from "@/api/access";
import { AppDetail } from "./AppDetail";
import { AppNotConnected } from "./AppNotConnected";
import { DangerZone } from "./app-detail/AdvancedPanel";

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    Link: actual.Link,
    Navigate: actual.Navigate,
    useNavigate: actual.useNavigate,
    useParams: actual.useParams,
    useSearchParams: actual.useSearchParams,
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

const setBreadcrumbsMock = vi.fn();
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

const pushToastMock = vi.fn();
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: pushToastMock }),
}));

const authReserveMock = vi.fn();
const authOpenMock = vi.fn().mockResolvedValue({ kind: "authorization", url: "https://api.spreadjam.com/oauth/authorize" });
const authCancelMock = vi.fn();
const authWindowMock = {
  reserve: authReserveMock,
  open: authOpenMock,
  cancel: authCancelMock,
  fallback: null,
  fallbackUrl: null,
  windowRef: { current: null },
};
vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => authWindowMock,
}));

vi.mock("@/features/connections/GoogleWorkspaceServices", () => ({
  useGoogleWorkspaceServiceGate: () => ({
    dialog: null,
    run: (_connection: unknown, next: () => void) => next(),
  }),
}));

function makeCustomMcpConnection(overrides: Partial<ToolConnection> = {}): ToolConnection {
  const now = new Date("2026-12-04T20:00:00.000Z");
  return {
    id: "conn-spreadjam-1",
    uid: "app-gallery:link:app-1/spreadjam",
    companyId: "company-1",
    applicationId: "app-1",
    name: "SpreadJam",
    transport: "mcp_remote",
    authKind: "oauth",
    ownership: "customer",
    credentialSource: "paperclip_vault",
    credentialPolicy: "shared",
    connectionPurpose: "tool",
    status: "draft",
    enabled: false,
    firstSignInPending: true,
    healthStatus: "error",
    healthMessage: "This app needs you to sign in.",
    lastError: "This app needs you to sign in.",
    healthCheckedAt: now,
    lastHealthAt: now,
    lastCatalogRefreshAt: null,
    config: {
      url: "https://api.spreadjam.com/mcp",
      unverifiedServer: true,
      oauth: {
        provider: "api_spreadjam_com",
        issuer: "https://api.spreadjam.com",
        authorizationUrl: "https://api.spreadjam.com/oauth/authorize",
        tokenUrl: "https://api.spreadjam.com/oauth/token",
      },
    },
    transportConfig: {
      url: "https://api.spreadjam.com/mcp",
      unverifiedServer: true,
    },
    credentialRefs: [],
    credentialSecretRefs: [],
    installs: [],
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as ToolConnection;
}

function makeGrantsResponse(overrides: Partial<ConnectionGrantsResponse> = {}): ConnectionGrantsResponse {
  return {
    connection: { id: "conn-spreadjam-1", uid: "app-gallery:link:app-1/spreadjam" },
    grants: [
      {
        id: "grant-org-1",
        companyId: "company-1",
        connectionId: "conn-spreadjam-1",
        kind: "organization",
        subjectUserId: null,
        subjectAgentId: null,
        providerTenant: { oauth: {} },
        credentialSecretRefs: [],
        externalCredential: null,
        status: "active",
        isDefault: true,
        createdByAgentId: null,
        createdByUserId: null,
        revokedAt: null,
        revokedByAgentId: null,
        revokedByUserId: null,
        lastUsedAt: null,
        createdAt: new Date("2026-12-04T20:00:00.000Z"),
        updatedAt: new Date("2026-12-04T20:00:00.000Z"),
        members: [],
        delegations: [],
        capabilities: { canRevoke: true, canEditAudience: true },
      },
    ],
    capabilities: {
      canConfigure: true,
      canCreateOrganizationGrant: true,
      canSetCompanyInstall: true,
      canConnectAsCurrentUser: true,
      canManageAgentInstalls: true,
      canViewOtherPersonalIdentities: true,
      editableAgentIds: [],
    },
    currentUserId: "user-1",
    members: [{ userId: "user-1", name: "Dotta", email: "dotta@example.com" }],
    dedicatedAgentIds: [],
    canShareDedicatedIdentity: false,
    ...overrides,
  } as ConnectionGrantsResponse;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderAppDetail(initialEntry: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/apps/app/:applicationId/:tab" element={<AppNotConnected />} />
            <Route path="/apps/:connectionId/:tab" element={<AppDetail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  return container;
}

function setupDefaultMocks(connection: ToolConnection, options: {
  catalogError?: Error;
  grants?: ConnectionGrantsResponse;
  galleryApps?: ReturnType<typeof getConnectableAppDefinition>[];
} = {}) {
  vi.spyOn(toolsApi, "getConnection").mockResolvedValue(connection);
  vi.spyOn(toolsApi, "listApplications").mockResolvedValue({
    applications: [{ id: "app-1", companyId: "company-1", name: "SpreadJam", type: "mcp_remote", status: "draft" }],
  } as never);
  vi.spyOn(toolsApi, "getConnectionInstalls").mockResolvedValue({ connectionId: connection.id, installs: [] });
  vi.spyOn(toolsApi, "listGallery").mockResolvedValue({
    apps: (options.galleryApps ?? []).filter(Boolean),
    capabilities: { canCreateOrganizationGrant: true, organizationGrantReason: null, canSetCompanyInstall: true, companyInstallReason: null },
    credentialSources: { vercelConnect: { available: false, enabled: false, authentication: null, manageUrl: "", reason: null } },
  } as never);
  if (options.catalogError) {
    vi.spyOn(toolsApi, "listCatalog").mockRejectedValue(options.catalogError);
  } else {
    vi.spyOn(toolsApi, "listCatalog").mockResolvedValue({ catalog: [] });
  }
  vi.spyOn(toolsApi, "listConnectionProfileConfiguration").mockResolvedValue({ profiles: [] } as never);
  vi.spyOn(toolsApi, "listPolicies").mockResolvedValue({ policies: [] });
  vi.spyOn(toolsApi, "getConnectionReviewCounts").mockResolvedValue({
    pendingActionRequestCount: 0,
    quarantinedCatalogEntryCount: 0,
  } as never);
  vi.spyOn(toolsApi, "listConnectionGrants").mockResolvedValue(options.grants ?? makeGrantsResponse());
  vi.spyOn(agentsApi, "list").mockResolvedValue([]);
  vi.spyOn(accessApi, "listUserDirectory").mockResolvedValue({
    users: [{ principalId: "user-1", user: { id: "user-1", name: "Dotta", email: "dotta@example.com", image: null } }],
  } as never);
}

describe("AppDetail custom MCP draft setup and error recovery", () => {
  beforeEach(() => {
    pushToastMock.mockReset();
    setBreadcrumbsMock.mockReset();
  });

  it.each([
    ["PostHog", "posthog", "/apps/plugin/gallery%3Aposthog"],
    ["SpreadJam", null, "/apps/plugin/application%3Aapp-1"],
  ])("links a disconnected %s application to its plugin page", async (name, slug, href) => {
    setupDefaultMocks(makeCustomMcpConnection());
    vi.spyOn(toolsApi, "listConnections").mockResolvedValue({ connections: [] } as never);
    vi.mocked(toolsApi.listApplications).mockResolvedValue({
      applications: [{ id: "app-1", companyId: "company-1", name, type: "mcp_remote", status: "active" }],
    } as never);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: slug ? [getConnectableAppDefinition(slug)!] : [],
    } as never);

    await renderAppDetail("/apps/app/app-1/permissions");

    expect(setBreadcrumbsMock).toHaveBeenLastCalledWith([
      { label: "Plugins", href: "/apps" },
      { label: name, href },
      { label: "Permissions" },
    ]);
  });

  it("links connected PostHog permissions to the PostHog plugin", async () => {
    const connection = makeCustomMcpConnection({ name: "PostHog", status: "active", firstSignInPending: false });
    setupDefaultMocks(connection);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [getConnectableAppDefinition("posthog")!],
    } as never);

    await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(setBreadcrumbsMock).toHaveBeenLastCalledWith([
      { label: "Plugins", href: "/apps" },
      { label: "PostHog", href: "/apps/plugin/gallery%3Aposthog" },
      { label: "Dotta’s PostHog" },
    ]);
  });

  it("identifies an archived custom app when it has no plugin page", async () => {
    setupDefaultMocks(makeCustomMcpConnection());
    vi.spyOn(toolsApi, "listConnections").mockResolvedValue({ connections: [] } as never);
    vi.mocked(toolsApi.listApplications).mockResolvedValue({
      applications: [{
        id: "app-1", companyId: "company-1", name: "SpreadJam", type: "mcp_remote", status: "archived",
      }],
    } as never);

    await renderAppDetail("/apps/app/app-1/review");

    expect(setBreadcrumbsMock).toHaveBeenLastCalledWith([
      { label: "Plugins", href: "/apps" },
      { label: "SpreadJam Review" },
    ]);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    container = null;
    root = null;
    vi.restoreAllMocks();
  });

  it("bounds the GitHub advisory agent picker and keeps an existing grant selectable in a large roster", async () => {
    const { storybookAgents } = await vi.importActual<typeof import("../../../storybook/fixtures/paperclipData")>("../../../storybook/fixtures/paperclipData");
    const agentCount = 600;
    const agents: Agent[] = Array.from({ length: agentCount }, (_, index) => ({
      ...storybookAgents[0]!,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      companyId: "company-1",
      name: index === agentCount - 1 ? "Plain Support" : index < 4 ? `Restricted agent ${index}` : `Agent ${index}`,
      urlKey: `agent-${index}`,
      status: index === 1 ? "terminated" : index === 2 ? "pending_approval" : "idle",
      permissions: { canCreateAgents: false, trustPreset: index === 3 || index === agentCount - 1 ? "low_trust_review" : "standard" },
    }));
    let editableIdReads = 0;
    const editableIdReadLimit = agentCount * 12;
    const editableAgentIds = new Proxy(agents.slice(1).map(({ id }) => id), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key) && ++editableIdReads > editableIdReadLimit) {
          throw new Error("The advisory picker exceeded the editable agent lookup budget");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const plainSupport = agents.at(-1)!;
    const config = { sourceTemplateKey: "github", connectionMethodKey: "github-app", url: "https://api.githubcopilot.com/mcp/" };
    const connection = makeCustomMcpConnection({
      id: "github-connection", name: "GitHub", status: "active", enabled: true, firstSignInPending: false,
      healthStatus: "ok", healthMessage: null, config,
    });
    const entry: ToolCatalogEntry = {
      id: "github-advisory", companyId: connection.companyId, applicationId: connection.applicationId, connectionId: connection.id,
      entryKind: "tool", toolName: GITHUB_REPOSITORY_ADVISORY_ACTION, title: "List repository security advisories",
      description: null, inputSchema: null, outputSchema: null, annotations: null, riskLevel: "read", isReadOnly: true,
      isWrite: false, isDestructive: false, status: "active", addedAt: connection.createdAt, version: null, schemaHash: null,
      firstSeenAt: connection.createdAt, lastSeenAt: connection.updatedAt, reviewedAt: connection.updatedAt,
      reviewedByAgentId: null, reviewedByUserId: "user-1", createdAt: connection.createdAt, updatedAt: connection.updatedAt,
    };
    const grants = makeGrantsResponse();
    setupDefaultMocks(connection, { grants: { ...grants, capabilities: { ...grants.capabilities, editableAgentIds } } });
    vi.mocked(agentsApi.list).mockResolvedValue(agents);
    vi.mocked(toolsApi.listCatalog).mockResolvedValue({ catalog: [entry] });
    const install = {
      companyId: connection.companyId, connectionId: connection.id,
      createdByAgentId: null, createdByUserId: "user-1", createdAt: connection.createdAt,
    };
    vi.mocked(toolsApi.getConnectionInstalls).mockResolvedValue({
      connectionId: connection.id,
      installs: [
        { ...install, id: "install-company", targetType: "company", targetId: connection.companyId },
        { ...install, id: "install-plain", targetType: "agent", targetId: plainSupport.id },
      ],
    });
    vi.spyOn(toolsApi, "listActionRequests").mockResolvedValue({ actionRequests: [] });
    const grant = { mode: "allowed" as const, agentId: plainSupport.id, repository: "paperclipai/paperclip" };
    vi.spyOn(toolsApi, "getGitHubAdvisoryAccess").mockResolvedValue({ grant });
    const save = vi.spyOn(toolsApi, "saveGitHubAdvisoryAccess").mockImplementation(async (_connectionId, _entryId, updated) => ({ grant: updated }));

    const el = await renderAppDetail(`/apps/${connection.id}/review`);
    const configure = [...el.querySelectorAll("button")].find((button) => button.textContent === "Configure access");
    expect(configure).toBeDefined();
    await act(() => configure!.click());
    const dialog = document.body.querySelector<HTMLDivElement>('[role="dialog"]')!;
    const options = () => [...dialog.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Agent"] [role="radio"]')];
    expect(options()).toHaveLength(13);
    expect(options()[0]?.getAttribute("aria-label")).toBe("Plain Support");
    expect(options()[0]?.getAttribute("aria-checked")).toBe("true");
    expect(options()[0]?.textContent).toContain("Low Trust");
    const saveButton = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Save access")!;
    expect(saveButton.disabled).toBe(false);
    const readsAtOpen = editableIdReads;
    expect(readsAtOpen).toBeGreaterThanOrEqual(editableAgentIds.length);
    expect(readsAtOpen).toBeLessThanOrEqual(editableIdReadLimit);

    await act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Next agents"]')!.click());
    expect(options()).toHaveLength(13);
    expect(options().map((option) => option.getAttribute("aria-label"))).toContain("Agent 16");

    const search = dialog.querySelector<HTMLInputElement>('input[aria-label="Search agents"]')!;
    const searchFor = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await searchFor("Restricted agent");
    expect(options()).toHaveLength(0);
    expect(dialog.textContent).toContain("No agents match.");
    await searchFor("AGENT 450");
    expect(options()).toHaveLength(1);
    expect(options()[0]?.getAttribute("aria-label")).toBe("Agent 450");
    expect(editableIdReads).toBe(readsAtOpen);
    await act(() => options()[0]!.click());
    await act(() => saveButton.click());
    await flush();
    expect(save).toHaveBeenCalledWith(connection.id, entry.id, { ...grant, agentId: agents[450]!.id });
  });

  it("renders Setup incomplete with Sign in, Change sign-in method, and Remove for a shared custom MCP OAuth draft", async () => {
    const connection = makeCustomMcpConnection();
    setupDefaultMocks(connection);
    const startOAuthSpy = vi.spyOn(toolsApi, "startOAuth").mockResolvedValue({
      connectionId: connection.id,
      provider: "api_spreadjam_com",
      authorizationUrl: "https://api.spreadjam.com/oauth/authorize",
      expiresAt: null,
    });

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(el.textContent).toContain("Setup incomplete");
    expect(el.textContent).not.toContain("Paused");
    expect(el.textContent).not.toContain("Couldn't load tools for this app");
    expect(el.textContent).toContain("api.spreadjam.com");

    const signInButton = Array.from(el.querySelectorAll("button")).find((button) =>
      /Sign in/i.test(button.textContent ?? ""),
    );
    expect(signInButton).toBeTruthy();

    await act(async () => {
      signInButton!.click();
    });
    await flush();
    expect(startOAuthSpy).toHaveBeenCalledWith(connection.id, undefined);

    const changeAuthLink = Array.from(el.querySelectorAll("a")).find((link) =>
      /Change sign-in method/i.test(link.textContent ?? ""),
    );
    expect(changeAuthLink).toBeTruthy();
    expect(changeAuthLink?.getAttribute("href")).toContain(`/apps/byo?resume=${connection.id}`);
    expect(changeAuthLink?.getAttribute("href")).toContain("editAuth=1");

    const removeButton = Array.from(el.querySelectorAll("button")).find((button) =>
      /Remove/i.test(button.textContent ?? ""),
    );
    expect(removeButton).toBeTruthy();
  });

  it("starts personal OAuth when signing in to a personal custom MCP OAuth draft", async () => {
    const connection = makeCustomMcpConnection({ credentialPolicy: "per_user" });
    setupDefaultMocks(connection, { grants: makeGrantsResponse({ grants: [] }) });
    const startPersonalSpy = vi.spyOn(toolsApi, "startPersonalAuthorization").mockResolvedValue({
      url: "https://api.spreadjam.com/oauth/authorize",
    } as never);

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    const signInButton = Array.from(el.querySelectorAll("button")).find((button) =>
      /Sign in/i.test(button.textContent ?? ""),
    );
    expect(signInButton).toBeTruthy();
    await act(async () => {
      signInButton!.click();
    });
    await flush();
    expect(startPersonalSpy).toHaveBeenCalledWith(
      "company-1",
      connection.id,
      expect.objectContaining({ subjectUserId: "user-1" }),
    );
  });

  it("shows an actionable recovery message when redirected back with oauth=failed query params", async () => {
    const connection = makeCustomMcpConnection();
    setupDefaultMocks(connection);

    const el = await renderAppDetail(
      `/apps/${connection.id}/permissions?oauth=failed&code=oauth_token_exchange_failed&provider_error=invalid_redirect_uri`,
    );

    expect(el.textContent).toContain("callback URL");
    const changeAuthLink = Array.from(el.querySelectorAll("a")).find((link) =>
      /Change sign-in method/i.test(link.textContent ?? ""),
    );
    expect(changeAuthLink).toBeTruthy();
  });

  it("keeps recovery controls visible when catalog loading fails with an expired-credential error", async () => {
    const connection = makeCustomMcpConnection({
      status: "active",
      enabled: false,
      firstSignInPending: false,
      healthStatus: "failed",
      healthMessage: "OAuth credentials have expired and need to be reconnected.",
    });
    const catalogError = new ApiError(
      "OAuth credentials have expired and need to be reconnected.",
      422,
      { code: "oauth_refresh_missing" },
    );
    setupDefaultMocks(connection, { catalogError });

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(el.textContent).toContain("Reconnect required");
    expect(el.textContent).not.toContain("Couldn't load tools for this app");
    const reconnectButtons = Array.from(el.querySelectorAll("button")).filter((button) =>
      /Reconnect/i.test(button.textContent ?? ""),
    );
    expect(reconnectButtons.length).toBeGreaterThan(0);
    const changeAuthLinks = Array.from(el.querySelectorAll("a")).filter((link) =>
      /Change sign-in method/i.test(link.textContent ?? ""),
    );
    expect(changeAuthLinks.length).toBeGreaterThan(0);
  });

  it("renders connection details and danger zone controls for an active custom remote MCP connection", async () => {
    const connection = makeCustomMcpConnection({
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "ok",
      healthMessage: "Tool catalog refreshed.",
    });
    setupDefaultMocks(connection);

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(el.textContent).toContain("Connected");
    expect(el.textContent).toContain("Connection details");
    expect(el.textContent).toContain("Danger zone");
    const changeAuthLink = Array.from(el.querySelectorAll("a")).find((link) =>
      /Change sign-in method/i.test(link.textContent ?? ""),
    );
    expect(changeAuthLink).toBeTruthy();
    expect(changeAuthLink?.getAttribute("href")).toContain(`/apps/byo?reconnect=${connection.id}`);
  });

  it("requires choosing an agent before starting OAuth on a first-time per_agent draft", async () => {
    const connection = makeCustomMcpConnection({
      credentialPolicy: "per_agent",
    });
    setupDefaultMocks(connection);
    vi.spyOn(agentsApi, "list").mockResolvedValue([
      {
        id: "agent-1",
        name: "Growth Agent",
        title: "SEO",
        icon: null,
      } as unknown as Awaited<ReturnType<typeof agentsApi.list>>[number],
    ]);
    const startOAuthSpy = vi.spyOn(toolsApi, "startOAuth").mockResolvedValue({
      connectionId: connection.id,
      provider: "api_spreadjam_com",
      authorizationUrl: "https://api.spreadjam.com/oauth/authorize",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(el.textContent).toContain("Agent for this connection");
    const signInButton = Array.from(el.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Sign in to SpreadJam"),
    ) as HTMLButtonElement | undefined;
    expect(signInButton).toBeTruthy();
    expect(signInButton?.disabled).toBe(true);
    expect(startOAuthSpy).not.toHaveBeenCalled();

    // Open the AgentSelect popover and choose Growth Agent.
    const pickerTrigger = el.querySelector<HTMLButtonElement>("#draft-dedicated-agent");
    expect(pickerTrigger).toBeTruthy();
    await act(async () => {
      pickerTrigger!.click();
    });
    const agentOption = Array.from(document.body.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Growth Agent"),
    );
    expect(agentOption).toBeTruthy();
    await act(async () => {
      agentOption!.click();
    });

    expect(signInButton?.disabled).toBe(false);
    await act(async () => {
      signInButton!.click();
    });

    expect(startOAuthSpy).toHaveBeenCalledWith(connection.id, { asAgentId: "agent-1" });
  });

  it("does not prematurely cancel consent when adding a personal identity to an already-active connection", async () => {
    authCancelMock.mockClear();
    const connection = makeCustomMcpConnection({
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "ok",
      credentialPolicy: "per_user",
    });
    setupDefaultMocks(connection, {
      grants: makeGrantsResponse({ grants: [] }),
    });
    vi.spyOn(toolsApi, "startPersonalAuthorization").mockResolvedValue({
      url: "https://api.spreadjam.com/oauth/authorize",
    });
    const listGrantsSpy = vi.spyOn(toolsApi, "listConnectionGrants")
      .mockResolvedValueOnce(makeGrantsResponse({ grants: [] }))
      .mockResolvedValueOnce(makeGrantsResponse({ grants: [] }))
      .mockResolvedValue(
        makeGrantsResponse({
          grants: [
            {
              id: "grant-user-1",
              companyId: "company-1",
              connectionId: connection.id,
              kind: "user",
              status: "active",
              subjectUserId: "user-1",
              subjectAgentId: null,
              isDefault: false,
              providerTenant: null,
              updatedAt: new Date("2026-12-04T20:05:00.000Z"),
              createdAt: new Date("2026-12-04T20:05:00.000Z"),
            } as unknown as ConnectionGrantsResponse["grants"][number],
          ],
        }),
      );

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);
    const connectAsMe = Array.from(el.querySelectorAll("button")).find((button) =>
      /Connect (your account|as me)/i.test(button.textContent ?? ""),
    );
    expect(connectAsMe).toBeTruthy();

    vi.useFakeTimers();
    try {
      await act(async () => {
        connectAsMe!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      // After first poll tick (grant still missing), consent MUST stay open.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
      });
      expect(authCancelMock).not.toHaveBeenCalled();
      expect(el.textContent).toContain("Waiting for sign-in to finish");

      // Once the user's new active grant appears on a later poll, sign-in completes cleanly.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
      });
      expect(listGrantsSpy).toHaveBeenCalled();
      expect(authCancelMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting when a callback failure arrives over BroadcastChannel or when cancelled", async () => {
    const channels: Array<{ name: string; onmessage: ((event: MessageEvent) => void) | null; postMessage: (data: unknown) => void; close: () => void }> = [];
    class MockBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch !== this && ch.name === this.name) {
            ch.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        const idx = channels.indexOf(this);
        if (idx >= 0) channels.splice(idx, 1);
      }
    }
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
    try {
      authCancelMock.mockClear();
      const connection = makeCustomMcpConnection();
      setupDefaultMocks(connection);
      vi.spyOn(toolsApi, "startOAuth").mockResolvedValue({
        connectionId: connection.id,
        provider: "api_spreadjam_com",
        authorizationUrl: "https://api.spreadjam.com/oauth/authorize",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });

      const el = await renderAppDetail(`/apps/${connection.id}/permissions`);
      const signInButton = Array.from(el.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Sign in to SpreadJam"),
      );
      expect(signInButton).toBeTruthy();

      await act(async () => {
        signInButton!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(el.textContent).toContain("Waiting for sign-in to finish");

      // Simulate the callback tab announcing a denied OAuth return.
      await act(async () => {
        const sender = new MockBroadcastChannel("paperclip.app-oauth-outcome");
        sender.postMessage({
          connectionId: connection.id,
          outcome: "denied",
          code: null,
          providerError: "access_denied",
        });
        sender.close();
      });

      expect(el.textContent).not.toContain("Waiting for sign-in to finish");
      expect(authCancelMock).toHaveBeenCalledTimes(1);
      expect(el.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Identities, Permissions, and Danger zone accessible when a previously authorized connection returns to draft for reauthorization", async () => {
    const connection = makeCustomMcpConnection({
      status: "draft",
      enabled: false,
      firstSignInPending: false,
      healthStatus: "error",
      healthMessage: "Access to this app ended. Reconnect to continue.",
    });
    setupDefaultMocks(connection);

    const el = await renderAppDetail(`/apps/${connection.id}/permissions`);

    expect(el.textContent).toContain("Needs attention");
    expect(el.textContent).toContain("Reconnect required");
    expect(el.textContent).not.toContain("Finish connecting SpreadJam");
    expect(el.textContent).toContain("Danger zone");
  });

  it("keeps saved Buffer mcp-oauth connections reconnectable while marking retired managed Buffer connections unsupported", async () => {
    const bufferEntry = getConnectableAppDefinition("buffer");
    expect(bufferEntry).toBeTruthy();

    const savedLocalOAuth = makeCustomMcpConnection({
      id: "conn-buffer-oauth",
      name: "Buffer",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "failed",
      healthMessage: "OAuth credentials have expired and need to be reconnected.",
      config: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "mcp-oauth",
        url: "https://mcp.buffer.com/mcp",
      },
      transportConfig: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "mcp-oauth",
        url: "https://mcp.buffer.com/mcp",
      },
    });
    setupDefaultMocks(savedLocalOAuth, { galleryApps: [bufferEntry] });

    const oauthEl = await renderAppDetail(`/apps/${savedLocalOAuth.id}/permissions`);
    expect(oauthEl.textContent).toContain("Reconnect required");
    expect(oauthEl.textContent).not.toContain("Connection no longer supported");
    const oauthCardReconnectButtons = Array.from(oauthEl.querySelectorAll("button")).filter((button) =>
      /Reconnect/i.test(button.textContent ?? ""),
    );
    expect(oauthCardReconnectButtons.length).toBeGreaterThan(0);

    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DangerZone
          appName="Buffer"
          connection={savedLocalOAuth}
          galleryEntry={bufferEntry}
          removing={false}
          onRemove={() => undefined}
          onReconnectIdentity={() => undefined}
        />,
      );
    });
    const dangerZoneButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Danger zone"),
    );
    expect(dangerZoneButton).toBeTruthy();
    await act(async () => {
      dangerZoneButton!.click();
    });
    const oauthSettingsReconnectButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
      /^Reconnect$/i.test((button.textContent ?? "").trim()),
    );
    expect(oauthSettingsReconnectButtons).toHaveLength(1);

    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    vi.clearAllMocks();

    const savedManaged = makeCustomMcpConnection({
      id: "conn-buffer-managed",
      name: "Buffer",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "failed",
      healthMessage: "OAuth credentials have expired and need to be reconnected.",
      config: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "managed",
        url: "https://mcp.buffer.com/mcp",
      },
      transportConfig: {
        sourceTemplateKey: "buffer",
        connectionMethodKey: "managed",
        url: "https://mcp.buffer.com/mcp",
      },
    });
    setupDefaultMocks(savedManaged, { galleryApps: [bufferEntry] });

    const managedEl = await renderAppDetail(`/apps/${savedManaged.id}/permissions`);
    expect(managedEl.textContent).toContain("Connection no longer supported");
    const addSupportedLink = Array.from(managedEl.querySelectorAll("a")).find((link) =>
      /Add supported connection/i.test(link.textContent ?? ""),
    );
    expect(addSupportedLink?.getAttribute("href")).toBe("/apps/connect?source=buffer");

    await act(async () => {
      root?.unmount();
    });
    managedEl.remove();
    root = null;
    container = null;

    const managedDangerContainer = document.createElement("div");
    document.body.appendChild(managedDangerContainer);
    container = managedDangerContainer;
    root = createRoot(managedDangerContainer);
    await act(async () => {
      root!.render(
        <DangerZone
          appName="Buffer"
          connection={savedManaged}
          galleryEntry={bufferEntry}
          removing={false}
          onRemove={() => undefined}
          onReconnectIdentity={() => undefined}
        />,
      );
    });
    const managedDangerZoneButton = Array.from(managedDangerContainer.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Danger zone"),
    );
    expect(managedDangerZoneButton).toBeTruthy();
    await act(async () => {
      managedDangerZoneButton!.click();
    });
    const managedSettingsReconnectButtons = Array.from(managedDangerContainer.querySelectorAll("button")).filter((button) =>
      /^Reconnect$/i.test((button.textContent ?? "").trim()),
    );
    expect(managedSettingsReconnectButtons).toHaveLength(0);
  });

  it("renders a Configure on GitHub header link on dedicated GitHub App bot pages across tabs and omits it for non-GitHub-App connections", async () => {
    const githubEntry = getConnectableAppDefinition("github")!;
    const botWithMetadata = makeCustomMcpConnection({
      id: "conn-gh-bot-1",
      name: "Paperclip Support Bot",
      authKind: "api_key",
      credentialPolicy: "per_agent",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "ok",
      healthMessage: "Remote MCP server responded to tools/list.",
      lastError: null,
      config: {
        sourceTemplateKey: "github",
        connectionMethodKey: "github-app",
        methodConfig: { appId: "6343789", installationId: "196060544" },
        githubApp: {
          appSlug: "paperclip-support-bot",
          appOwnerLogin: "paperclipai",
          appOwnerType: "organization",
          appSettingsUrl: "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
          installationId: "196060544",
          installationAccountLogin: "paperclipai",
          installationAccountType: "organization",
          installationSettingsUrl: "https://github.com/organizations/paperclipai/settings/installations/196060544",
        },
      },
      transportConfig: { sourceTemplateKey: "github" },
    });
    setupDefaultMocks(botWithMetadata, { galleryApps: [githubEntry] });

    const permissionsEl = await renderAppDetail(`/apps/${botWithMetadata.id}/permissions`);
    const headerLink = Array.from(permissionsEl.querySelectorAll("header a")).find((link) =>
      /Configure on GitHub/i.test(link.textContent ?? ""),
    );
    expect(headerLink?.getAttribute("href")).toBe(
      "https://github.com/organizations/paperclipai/settings/installations/196060544",
    );
    expect(headerLink?.getAttribute("target")).toBe("_blank");
    expect(headerLink?.getAttribute("rel")).toBe("noopener noreferrer");

    await act(async () => {
      root?.unmount();
    });
    permissionsEl.remove();
    root = null;
    container = null;

    // Also renders on sibling Review tab sharing AppDetailHeader
    const reviewEl = await renderAppDetail(`/apps/${botWithMetadata.id}/review`);
    const reviewHeaderLink = Array.from(reviewEl.querySelectorAll("header a")).find((link) =>
      /Configure on GitHub/i.test(link.textContent ?? ""),
    );
    expect(reviewHeaderLink?.getAttribute("href")).toBe(
      "https://github.com/organizations/paperclipai/settings/installations/196060544",
    );

    await act(async () => {
      root?.unmount();
    });
    reviewEl.remove();
    root = null;
    container = null;

    // Fallback when only methodConfig.installationId is stored (no cached githubApp metadata)
    const botFallback = makeCustomMcpConnection({
      id: "conn-gh-bot-2",
      name: "Paperclip Support Bot",
      authKind: "api_key",
      credentialPolicy: "per_agent",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "ok",
      lastError: null,
      config: {
        sourceTemplateKey: "github",
        connectionMethodKey: "github-app",
        methodConfig: { appId: "6343789", installationId: "196060544" },
      },
      transportConfig: { sourceTemplateKey: "github" },
    });
    setupDefaultMocks(botFallback, { galleryApps: [githubEntry] });

    const fallbackEl = await renderAppDetail(`/apps/${botFallback.id}/permissions`);
    const fallbackLink = Array.from(fallbackEl.querySelectorAll("header a")).find((link) =>
      /Configure on GitHub/i.test(link.textContent ?? ""),
    );
    expect(fallbackLink?.getAttribute("href")).toBe(
      "https://github.com/settings/installations/196060544",
    );

    await act(async () => {
      root?.unmount();
    });
    fallbackEl.remove();
    root = null;
    container = null;

    // Omitted for non-GitHub-App connections (e.g. managed GitHub OAuth)
    const managedGitHub = makeCustomMcpConnection({
      id: "conn-gh-managed-1",
      name: "GitHub",
      authKind: "oauth",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      healthStatus: "ok",
      lastError: null,
      config: {
        sourceTemplateKey: "github",
        connectionMethodKey: "managed",
      },
      transportConfig: { sourceTemplateKey: "github" },
    });
    setupDefaultMocks(managedGitHub, { galleryApps: [githubEntry] });

    const managedEl = await renderAppDetail(`/apps/${managedGitHub.id}/permissions`);
    const omittedLink = Array.from(managedEl.querySelectorAll("header a")).find((link) =>
      /Configure on GitHub/i.test(link.textContent ?? ""),
    );
    expect(omittedLink).toBeUndefined();
  });
});
