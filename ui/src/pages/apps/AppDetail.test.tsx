// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionGrantsResponse, ToolConnection } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { accessApi } from "@/api/access";
import { AppDetail } from "./AppDetail";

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

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

const pushToastMock = vi.fn();
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: pushToastMock }),
}));

vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => ({
    reserve: vi.fn(),
    open: vi.fn().mockResolvedValue({ kind: "authorization", url: "https://api.spreadjam.com/oauth/authorize" }),
    cancel: vi.fn(),
    fallback: null,
    fallbackUrl: null,
    windowRef: { current: null },
  }),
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
} = {}) {
  vi.spyOn(toolsApi, "getConnection").mockResolvedValue(connection);
  vi.spyOn(toolsApi, "listApplications").mockResolvedValue({
    applications: [{ id: "app-1", companyId: "company-1", name: "SpreadJam", type: "mcp_remote", status: "draft" }],
  } as never);
  vi.spyOn(toolsApi, "getConnectionInstalls").mockResolvedValue({ connectionId: connection.id, installs: [] });
  vi.spyOn(toolsApi, "listGallery").mockResolvedValue({
    apps: [],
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
});
