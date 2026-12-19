// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";

const mocks = vi.hoisted(() => ({
  listGallery: vi.fn(),
  listApplications: vi.fn(),
  listConnections: vi.fn(),
  listProfiles: vi.fn(),
  listUserDirectory: vi.fn(),
  getCloudConnectorEnrollment: vi.fn(),
  listActionRequests: vi.fn(),
  archiveConnection: vi.fn(),
  listGateways: vi.fn(),
  listPolicies: vi.fn(),
  listActivity: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  setBreadcrumbs: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: (...args: unknown[]) => mocks.listGallery(...args),
    listApplications: (...args: unknown[]) => mocks.listApplications(...args),
    listConnections: (...args: unknown[]) => mocks.listConnections(...args),
    listProfiles: (...args: unknown[]) => mocks.listProfiles(...args),
    getCloudConnectorEnrollment: (...args: unknown[]) => mocks.getCloudConnectorEnrollment(...args),
    listActionRequests: (...args: unknown[]) => mocks.listActionRequests(...args),
    archiveConnection: (...args: unknown[]) => mocks.archiveConnection(...args),
    listGateways: (...args: unknown[]) => mocks.listGateways(...args),
    listPolicies: (...args: unknown[]) => mocks.listPolicies(...args),
    listActivity: (...args: unknown[]) => mocks.listActivity(...args),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: (...args: unknown[]) => mocks.listUserDirectory(...args) },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: (...args: unknown[]) => mocks.listAgents(...args) },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { list: (...args: unknown[]) => mocks.listProjects(...args) },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
    companies: [{ id: "company-1", name: "Acme", issuePrefix: "ACM" }],
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: mocks.pushToast }),
}));

import { Connections } from "./Connections";
import { GatewaysTab } from "../tools/GatewaysTab";
import { AuditTab } from "../tools/AuditTab";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function triggerWindowFocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await flushReact();
}

describe("Connections, GatewaysTab, and AuditTab focus and revisit cache hygiene", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;
  let currentNow = 1_700_000_000_000;

  beforeEach(() => {
    currentNow = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    container = document.createElement("div");
    document.body.appendChild(container);
    focusManager.setFocused(true);
    mocks.listGallery.mockResolvedValue({ apps: [] });
    mocks.listApplications.mockResolvedValue({
      applications: [{ id: "app-1", companyId: "company-1", name: "GitHub", applicationKey: "github", status: "active" }],
    });
    mocks.listConnections.mockResolvedValue({
      connections: [{ id: "conn-1", companyId: "company-1", applicationId: "app-1", name: "GitHub", status: "active", enabled: true }],
    });
    mocks.listProfiles.mockResolvedValue({ profiles: [] });
    mocks.listUserDirectory.mockResolvedValue({ users: [] });
    mocks.getCloudConnectorEnrollment.mockResolvedValue({ status: "enrolled" });
    mocks.listActionRequests.mockResolvedValue({ actionRequests: [] });
    mocks.listGateways.mockResolvedValue({ gateways: [] });
    mocks.listPolicies.mockResolvedValue({ policies: [] });
    mocks.listActivity.mockResolvedValue({ events: [], nextCursor: null });
    mocks.listAgents.mockResolvedValue([{ id: "agent-1", name: "Builder" }]);
    mocks.listProjects.mockResolvedValue([{ id: "proj-1", name: "Core", archivedAt: null }]);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function mountWith(queryClient: QueryClient, element: ReactElement) {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>{element}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();
  }

  async function remountWith(queryClient: QueryClient, element: ReactElement) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    await mountWith(queryClient, element);
  }

  it("stops focus and revisit refetch storms on Connections while preserving invalidation", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const expectConnectionsCounts = (count: number) => {
      expect(mocks.listGallery).toHaveBeenCalledTimes(count);
      expect(mocks.listApplications).toHaveBeenCalledTimes(count);
      expect(mocks.listConnections).toHaveBeenCalledTimes(count);
      expect(mocks.listProfiles).toHaveBeenCalledTimes(count);
      expect(mocks.listUserDirectory).toHaveBeenCalledTimes(count);
    };
    await mountWith(queryClient, <Connections />);
    expectConnectionsCounts(1);

    await remountWith(queryClient, <Connections />);
    expectConnectionsCounts(1);

    currentNow += 120_000;
    await triggerWindowFocus();
    expectConnectionsCounts(1);

    await remountWith(queryClient, <Connections />);
    expectConnectionsCounts(2);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections("company-1") });
    });
    await flushReact();
    expect(mocks.listConnections).toHaveBeenCalledTimes(3);
  });

  it("stops focus and revisit refetch storms on GatewaysTab and shares companyAgentsQuery", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const expectGatewaysCounts = (count: number) => {
      expect(mocks.listGateways).toHaveBeenCalledTimes(count);
      expect(mocks.listProfiles).toHaveBeenCalledTimes(count);
      expect(mocks.listAgents).toHaveBeenCalledTimes(count);
      expect(mocks.listProjects).toHaveBeenCalledTimes(count);
    };
    await mountWith(queryClient, <GatewaysTab companyId="company-1" />);
    expectGatewaysCounts(1);
    expect(mocks.listAgents.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await remountWith(queryClient, <GatewaysTab companyId="company-1" />);
    expectGatewaysCounts(1);

    currentNow += 120_000;
    await triggerWindowFocus();
    expectGatewaysCounts(1);

    await remountWith(queryClient, <GatewaysTab companyId="company-1" />);
    expectGatewaysCounts(2);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.tools.gateways("company-1") });
    });
    await flushReact();
    expect(mocks.listGateways).toHaveBeenCalledTimes(3);
  });

  it("stops focus refetch storms on AuditTab while keeping audit events fresh on revisit", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const expectAuditCounts = (meta: number, activity: number) => {
      expect(mocks.listApplications).toHaveBeenCalledTimes(meta);
      expect(mocks.listAgents).toHaveBeenCalledTimes(meta);
      expect(mocks.listPolicies).toHaveBeenCalledTimes(meta);
      expect(mocks.listActivity).toHaveBeenCalledTimes(activity);
    };
    await mountWith(queryClient, <AuditTab companyId="company-1" />);
    expectAuditCounts(1, 1);
    expect(mocks.listAgents.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await remountWith(queryClient, <AuditTab companyId="company-1" />);
    expectAuditCounts(1, 2);

    currentNow += 120_000;
    await triggerWindowFocus();
    expectAuditCounts(1, 2);

    await remountWith(queryClient, <AuditTab companyId="company-1" />);
    expectAuditCounts(2, 3);
  });
});
