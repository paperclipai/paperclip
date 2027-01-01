// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolMcpGatewayWithTokens, ToolProfileWithDetails } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { GatewaysList } from "./GatewaysList";
import { GatewayDetail } from "./GatewayDetail";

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

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));

function makeGateway(status: "active" | "disabled" = "active"): ToolMcpGatewayWithTokens {
  return {
    id: "gw-1",
    companyId: "company-1",
    name: "Engineering MCP",
    displaySlug: "engineering-mcp",
    description: "Shared engineering gateway",
    profileId: "prof-1",
    status,
    endpointPath: "/mcp/gateways/engineering-mcp",
    contextScopeType: "project",
    contextScopeProjectId: "proj-1",
    contextScopeAgentId: null,
    defaultProfileMode: "gateway_only",
    tokens: [],
    createdAt: "2026-04-10T12:00:00.000Z",
    updatedAt: "2026-04-10T12:00:00.000Z",
  } as unknown as ToolMcpGatewayWithTokens;
}

function makeProfile(): ToolProfileWithDetails {
  return {
    id: "prof-1",
    companyId: "company-1",
    name: "Default Access",
    status: "active",
    rules: [],
    connectionIds: [],
    summary: {
      accessMode: "allowlist",
      allowedToolCount: 3,
      totalToolCount: 10,
      excludedToolCount: 0,
    },
  } as unknown as ToolProfileWithDetails;
}

function spyApis() {
  return {
    listGateways: vi.spyOn(toolsApi, "listGateways").mockResolvedValue({ gateways: [makeGateway()] } as never),
    listProfiles: vi.spyOn(toolsApi, "listProfiles").mockResolvedValue({ profiles: [makeProfile()] } as never),
    listConnections: vi.spyOn(toolsApi, "listConnections").mockResolvedValue({ connections: [] } as never),
    listApplications: vi.spyOn(toolsApi, "listApplications").mockResolvedValue({ applications: [] } as never),
    listAgents: vi.spyOn(agentsApi, "list").mockResolvedValue([{ id: "agent-1", name: "Ada" }] as never),
    listProjects: vi
      .spyOn(projectsApi, "list")
      .mockResolvedValue([{ id: "proj-1", name: "Core", archivedAt: null }] as never),
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe("GatewaysList and GatewayDetail query caching and focus hygiene", () => {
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
    vi.restoreAllMocks();
  });

  function renderRoute(queryClient: QueryClient, initialEntry: string) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/apps/gateways" element={<GatewaysList />} />
            <Route path="/apps/gateways/:gatewayId/:tab" element={<GatewayDetail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  it("handles warm revisit, stale focus suppression, expired revisit refetch, and mutation invalidation", async () => {
    const baseNow = Date.now();
    let now = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const spies = spyApis();
    const updateGatewaySpy = vi
      .spyOn(toolsApi, "updateGateway")
      .mockResolvedValue(makeGateway("disabled") as never);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    root = createRoot(container);
    await act(async () => {
      root!.render(renderRoute(queryClient, "/apps/gateways"));
    });
    await flush();
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(1);

    const row = container.querySelector("tbody tr") as HTMLTableRowElement | null;
    expect(row).not.toBeNull();
    await act(async () => {
      row!.click();
    });
    await flush();
    expect(container.textContent).toContain("Engineering MCP");
    expect(container.textContent).toContain("Client snippets");
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(renderRoute(queryClient, "/apps/gateways"));
    });
    await flush();
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(1);

    now = baseNow + 180_000;
    const cachedQueries = queryClient.getQueryCache().getAll();
    expect(cachedQueries.length).toBe(6);
    for (const query of cachedQueries) expect(query.isStaleByTime(120_000)).toBe(true);

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flush();
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(renderRoute(queryClient, "/apps/gateways/gw-1/overview"));
    });
    await flush();
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(2);

    now = baseNow + 360_000;
    for (const query of queryClient.getQueryCache().getAll()) {
      expect(query.isStaleByTime(120_000)).toBe(true);
    }
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flush();
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(2);

    const toggleButton = container.querySelector('[aria-label="Toggle gateway"]') as HTMLButtonElement | null;
    expect(toggleButton).not.toBeNull();
    await act(async () => {
      toggleButton!.click();
    });
    await flush();

    expect(updateGatewaySpy).toHaveBeenCalledTimes(1);
    expect(spies.listGateways).toHaveBeenCalledTimes(3);
    expect(spies.listProfiles).toHaveBeenCalledTimes(2);
    expect(spies.listConnections).toHaveBeenCalledTimes(2);
    expect(spies.listApplications).toHaveBeenCalledTimes(2);
    expect(spies.listAgents).toHaveBeenCalledTimes(2);
    expect(spies.listProjects).toHaveBeenCalledTimes(2);
  });
});
