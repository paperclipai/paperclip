// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionGrantsResponse, ToolConnection } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { accessApi } from "@/api/access";
import { AppDetailSidebar } from "@/components/AppConnectionSidebar";
import { AppDetail } from "./AppDetail";

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    Link: actual.Link,
    NavLink: actual.NavLink,
    Navigate: actual.Navigate,
    useNavigate: actual.useNavigate,
    useParams: actual.useParams,
    useSearchParams: actual.useSearchParams,
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => ({
    reserve: vi.fn(),
    open: vi.fn(),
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

function makeConnection(): ToolConnection {
  const now = new Date("2026-04-10T12:00:00.000Z");
  return {
    id: "conn-1",
    uid: "app-gallery:linear",
    companyId: "company-1",
    applicationId: "app-1",
    name: "Linear",
    transport: "mcp_remote",
    authKind: "oauth",
    ownership: "customer",
    credentialSource: "paperclip_vault",
    credentialPolicy: "organization",
    connectionPurpose: "tool",
    status: "active",
    enabled: true,
    firstSignInPending: false,
    healthStatus: "ok",
    healthMessage: null,
    lastError: null,
    healthCheckedAt: now,
    lastHealthAt: now,
    lastCatalogRefreshAt: now,
    config: { url: "https://mcp.linear.app/mcp" },
    transportConfig: { url: "https://mcp.linear.app/mcp" },
    credentialRefs: [],
    credentialSecretRefs: [],
    installs: [],
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
  } as unknown as ToolConnection;
}

function makeGrants(): ConnectionGrantsResponse {
  return {
    connection: { id: "conn-1", uid: "app-gallery:linear" },
    grants: [],
    capabilities: {
      canConfigure: true,
      canConnectAsCurrentUser: true,
      canConnectOrganization: true,
      canDisconnectOrganization: true,
      canManageAudience: true,
      canViewOtherPersonalIdentities: true,
    },
    currentUserId: "user-1",
    members: [],
    dedicatedAgentIds: [],
    canShareDedicatedIdentity: false,
  } as unknown as ConnectionGrantsResponse;
}

describe("AppDetail and AppConnectionSidebar query deduplication and cache hygiene", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it("deduplicates connectionReviewCounts, gallery, applications, and connection to 1x across sidebar + page and skips window-focus refetches", async () => {
    const connection = makeConnection();
    const getConnectionSpy = vi.spyOn(toolsApi, "getConnection").mockResolvedValue(connection);
    const listApplicationsSpy = vi.spyOn(toolsApi, "listApplications").mockResolvedValue({ applications: [] });
    const listGallerySpy = vi.spyOn(toolsApi, "listGallery").mockResolvedValue({ apps: [] } as never);
    const getReviewCountsSpy = vi.spyOn(toolsApi, "getConnectionReviewCounts").mockResolvedValue({
      pendingActionRequestCount: 2,
      quarantinedCatalogEntryCount: 0,
    });
    const listCatalogSpy = vi.spyOn(toolsApi, "listCatalog").mockResolvedValue({ catalog: [] });
    const getInstallsSpy = vi.spyOn(toolsApi, "getConnectionInstalls").mockResolvedValue({
      connectionId: connection.id,
      installs: [],
    });
    const listProfilesSpy = vi.spyOn(toolsApi, "listConnectionProfileConfiguration").mockResolvedValue({
      profiles: [],
      defaultProfileId: null,
    } as never);
    const listPoliciesSpy = vi.spyOn(toolsApi, "listPolicies").mockResolvedValue({ policies: [] } as never);
    const listGrantsSpy = vi.spyOn(toolsApi, "listConnectionGrants").mockResolvedValue(makeGrants());
    const listAgentsSpy = vi.spyOn(agentsApi, "list").mockResolvedValue([] as never);
    const listUsersSpy = vi.spyOn(accessApi, "listUserDirectory").mockResolvedValue({ users: [] } as never);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });

    root = createRoot(container);

    // Mount sidebar first (as Layout does), let it resolve review-counts & shared queries.
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/apps/${connection.id}/permissions`]}>
            <AppDetailSidebar kind="connection" connectionId={connection.id} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getReviewCountsSpy).toHaveBeenCalledTimes(1);
    expect(listGallerySpy).toHaveBeenCalledTimes(1);
    expect(listApplicationsSpy).toHaveBeenCalledTimes(1);
    expect(getConnectionSpy).toHaveBeenCalledTimes(1);

    // Now mount AppDetail alongside AppDetailSidebar (simulating route lazy-chunk mount).
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/apps/${connection.id}/permissions`]}>
            <AppDetailSidebar kind="connection" connectionId={connection.id} />
            <Routes>
              <Route path="/apps/:connectionId/:tab" element={<AppDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Shared queries must NOT fire a second time when AppDetail / StandardAppDetail / ConnectionTabs mount!
    expect(getReviewCountsSpy).toHaveBeenCalledTimes(1);
    expect(listGallerySpy).toHaveBeenCalledTimes(1);
    expect(listApplicationsSpy).toHaveBeenCalledTimes(1);
    expect(getConnectionSpy).toHaveBeenCalledTimes(1);

    // Detail queries should have fired once.
    expect(listCatalogSpy).toHaveBeenCalledTimes(1);
    expect(getInstallsSpy).toHaveBeenCalledTimes(1);
    expect(listProfilesSpy).toHaveBeenCalledTimes(1);
    expect(listPoliciesSpy).toHaveBeenCalledTimes(1);
    expect(listGrantsSpy).toHaveBeenCalledTimes(1);
    expect(listAgentsSpy).toHaveBeenCalledTimes(1);
    expect(listUsersSpy).toHaveBeenCalledTimes(1);

    // Mark every fetched query stale (>30s old) before toggling window focus, so
    // any query missing refetchOnWindowFocus: false would immediately refetch.
    const staleTimestamp = Date.now() - 60_000;
    const fetchedQueries = queryClient
      .getQueryCache()
      .getAll()
      .filter((query) => query.state.status === "success");
    expect(fetchedQueries.length).toBeGreaterThanOrEqual(11);
    for (const query of fetchedQueries) {
      query.setState({ ...query.state, dataUpdatedAt: staleTimestamp });
      expect(query.isStale()).toBe(true);
    }

    // Window focus must NOT refetch any of these stale queries.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getReviewCountsSpy).toHaveBeenCalledTimes(1);
    expect(listGallerySpy).toHaveBeenCalledTimes(1);
    expect(listApplicationsSpy).toHaveBeenCalledTimes(1);
    expect(getConnectionSpy).toHaveBeenCalledTimes(1);
    expect(listCatalogSpy).toHaveBeenCalledTimes(1);
    expect(getInstallsSpy).toHaveBeenCalledTimes(1);
    expect(listProfilesSpy).toHaveBeenCalledTimes(1);
    expect(listPoliciesSpy).toHaveBeenCalledTimes(1);
    expect(listGrantsSpy).toHaveBeenCalledTimes(1);
    expect(listAgentsSpy).toHaveBeenCalledTimes(1);
    expect(listUsersSpy).toHaveBeenCalledTimes(1);
  });
});
