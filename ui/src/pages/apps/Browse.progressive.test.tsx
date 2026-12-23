// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type ToolApplication, type ToolConnection } from "@paperclipai/shared";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { toolsApi } from "@/api/tools";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { queryKeys } from "@/lib/queryKeys";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./Browse";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "APP" },
  }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: true }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: true }) };
});

vi.mock("@/hooks/useMemoryConnectorsEnabled", () => ({
  useMemoryConnectorsEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ enabled: () => true }),
}));

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true }),
}));

vi.mock("./AssistantConnection", () => ({
  AssistantConnectionTile: () => null,
  useAssistantConnections: () => ({ loaded: true, rows: [] }),
}));

vi.mock("@/hooks/useTailscaleConnections", () => ({
  useTailscaleConnections: () => ({ canManage: false, data: [] }),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn(),
    listApplications: vi.fn(),
    listConnections: vi.fn(),
    listAggregatorApps: vi.fn(),
    syncAggregatorApps: vi.fn(),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { list: vi.fn() },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: vi.fn(async () => ({ users: [] })) },
}));

vi.mock("@/api/mcpSkills", () => ({
  mcpSkillsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    catalogList: vi.fn(async () => []),
    list: vi.fn(async () => []),
    installCatalog: vi.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function activeArcadeGateway(): ToolConnection {
  return {
    id: "conn-arcade-1",
    companyId: "company-1",
    applicationId: "app-arcade-1",
    name: "Work Arcade",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "arcade" },
  } as unknown as ToolConnection;
}

function activeComposioGateway(): ToolConnection {
  return {
    id: "conn-composio-1",
    companyId: "company-1",
    applicationId: "app-composio-1",
    name: "Work Composio",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "composio" },
  } as unknown as ToolConnection;
}

function activeSlackConnection(): ToolConnection {
  return {
    id: "conn-slack-1",
    companyId: "company-1",
    applicationId: "app-slack-1",
    name: "Acme Slack",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "slack" },
  } as unknown as ToolConnection;
}

function slackApplication(): ToolApplication {
  return {
    id: "app-slack-1",
    companyId: "company-1",
    applicationKey: "slack",
    name: "Slack",
    type: "mcp_remote",
    status: "active",
    metadata: { sourceTemplateKey: "slack" },
  } as unknown as ToolApplication;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(toolsApi.listGallery).mockResolvedValue({
    apps: [getConnectableAppDefinition("slack")!, getConnectableAppDefinition("github")!],
  } as never);
  vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [] } as never);
  vi.mocked(toolsApi.listConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
    provider: "composio",
    apps: [],
    discovery: { availability: "available", message: null },
    sync: {
      status: "ready",
      coverage: "supported_catalog",
      checked: 10,
      total: 10,
      failed: 0,
      lastCompletedAt: new Date().toISOString(),
      error: null,
    },
  } as AggregatorAppsResponse);
  vi.mocked(toolsApi.syncAggregatorApps).mockResolvedValue({
    provider: "composio",
    apps: [],
    discovery: { availability: "available", message: null },
    sync: {
      status: "ready",
      coverage: "supported_catalog",
      checked: 10,
      total: 10,
      failed: 0,
      lastCompletedAt: new Date().toISOString(),
      error: null,
    },
  } as AggregatorAppsResponse);
  vi.mocked(chatEndpointsApi.list).mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  vi.resetAllMocks();
});

async function renderBrowse(url: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  window.history.replaceState({}, "", url);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BreadcrumbProvider>
            <TooltipProvider>
              <BrowserRouter>
                <Routes>
                  <Route path="/:companyPrefix/apps" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/plugin/:pluginKey" element={<Browse />} />
                </Routes>
              </BrowserRouter>
            </TooltipProvider>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
  return client;
}

describe("Browse progressive render and aggregator poll stability", () => {
  it("renders the connector catalog as soon as galleryQuery resolves while account queries are still pending, then hydrates connected state", async () => {
    const applicationsDeferred = deferred<{ applications: ToolApplication[] }>();
    const connectionsDeferred = deferred<{ connections: ToolConnection[] }>();
    const chatEndpointsDeferred = deferred<ChatEndpoint[]>();

    vi.mocked(toolsApi.listApplications).mockReturnValueOnce(applicationsDeferred.promise as never);
    vi.mocked(toolsApi.listConnections).mockReturnValueOnce(connectionsDeferred.promise as never);
    vi.mocked(chatEndpointsApi.list).mockReturnValueOnce(chatEndpointsDeferred.promise);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('[aria-label="Loading connectors"]')).toBeNull();
      expect(host.querySelector('[role="listitem"][data-app-slug="slack"]')).not.toBeNull();
      expect(host.querySelector('[role="listitem"][data-app-slug="github"]')).not.toBeNull();
    });

    await act(async () => {
      applicationsDeferred.resolve({ applications: [slackApplication()] });
      connectionsDeferred.resolve({ connections: [activeSlackConnection()] });
      chatEndpointsDeferred.resolve([]);
    });

    await vi.waitFor(() => {
      const slackTile = host.querySelector('[role="listitem"][data-app-slug="slack"]');
      expect(slackTile?.textContent).toContain("Connected");
    });
  });

  it("keeps skeletons on the installed filter while account queries are still loading", async () => {
    const connectionsDeferred = deferred<{ connections: ToolConnection[] }>();
    vi.mocked(toolsApi.listConnections).mockReturnValueOnce(connectionsDeferred.promise as never);

    await renderBrowse("/APP/apps?source=installed");

    await vi.waitFor(() => {
      expect(host.querySelector('[aria-label="Loading connectors"]')).not.toBeNull();
    });

    await act(async () => {
      connectionsDeferred.resolve({ connections: [] });
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[aria-label="Loading connectors"]')).toBeNull();
    });
  });

  it("reuses cached browse queries on remount within staleTime without refetching", async () => {
    const client = await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('[role="listitem"][data-app-slug="slack"]')).not.toBeNull();
    });
    expect(toolsApi.listGallery).toHaveBeenCalledTimes(1);
    expect(toolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(toolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(chatEndpointsApi.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    await renderBrowse("/APP/apps", client);

    expect(host.querySelector('[aria-label="Loading connectors"]')).toBeNull();
    expect(host.querySelector('[role="listitem"][data-app-slug="slack"]')).not.toBeNull();
    expect(toolsApi.listGallery).toHaveBeenCalledTimes(1);
    expect(toolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(toolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(chatEndpointsApi.list).toHaveBeenCalledTimes(1);
  });

  it("does not trigger an immediate aggregator sync or abort storm on read-only mount when cached sync is fresh", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);

    const abortedSignals: boolean[] = [];
    vi.mocked(toolsApi.listAggregatorApps).mockImplementation(async (_id, options) => {
      options?.signal?.addEventListener("abort", () => {
        abortedSignals.push(true);
      });
      return {
        provider: "composio",
        apps: [],
        discovery: { availability: "available", message: null },
        sync: {
          status: "ready",
          coverage: "supported_catalog",
          checked: 10,
          total: 10,
          failed: 0,
          lastCompletedAt: new Date().toISOString(),
          error: null,
        },
      } as AggregatorAppsResponse;
    });

    const client = await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    // Allow any microtasks/effects to settle
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
    expect(abortedSignals).toHaveLength(0);

    // Remounting within staleTime must not re-sync or re-fetch fresh aggregator data
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    await renderBrowse("/APP/apps", client);
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
  });

  it("does not trigger background aggregator sync on mount when cached lastCompletedAt is within the 5-minute warm freshness window", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        error: null,
      },
    } as AggregatorAppsResponse);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
  });

  it("triggers an immediate aggregator sync when lastCompletedAt is null (first-ever sync)", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 0,
        total: 10,
        failed: 0,
        lastCompletedAt: null,
        error: null,
      },
    } as AggregatorAppsResponse);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });
  });

  it("triggers a single background aggregator sync when lastCompletedAt is stale", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        error: null,
      },
    } as AggregatorAppsResponse);

    const client = await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });

    // Remounting within staleTime does not re-fire syncAggregatorApps
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    await renderBrowse("/APP/apps", client);
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
  });

  it("skips syncAggregatorApps when returning to Browse with an older sync cache entry but fresh accounts data", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const accountsKey = queryKeys.tools.aggregatorApps("conn-composio-1", "user-1");
    const staleSyncTime = Date.now() - 5 * 60_000;
    const freshTime = Date.now() - 2_000;
    const freshResponse: AggregatorAppsResponse = {
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(freshTime).toISOString(),
        error: null,
      },
    };
    // Simulate a pre-existing stale sync cache entry while another page already refreshed accounts
    client.setQueryData([...accountsKey, "sync"], freshResponse, { updatedAt: staleSyncTime });
    client.setQueryData(accountsKey, freshResponse, { updatedAt: freshTime });

    await renderBrowse("/APP/apps", client);
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
  });

  it("does not suppress syncAggregatorApps when server lastCompletedAt is ahead of the client clock", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        error: null,
      },
    } as AggregatorAppsResponse);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });
  });

  it("defers aggregator Connect actions until connectionsQuery resolves so saved Arcade gateways are not skipped", async () => {
    const connectionsDeferred = deferred<{ connections: ToolConnection[] }>();
    vi.mocked(toolsApi.listConnections).mockReturnValueOnce(connectionsDeferred.promise as never);

    await renderBrowse("/APP/apps/plugin/aggregator%3Asalesforce");

    await vi.waitFor(() => {
      const connectButton = [...host.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === "Connect Salesforce" || button.textContent?.trim() === "Connect",
      );
      expect(connectButton).toBeDefined();
      expect(connectButton?.disabled).toBe(true);
    });

    await act(async () => {
      connectionsDeferred.resolve({ connections: [activeArcadeGateway()] });
    });

    await vi.waitFor(() => {
      const connectButton = [...host.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === "Connect Salesforce" || button.textContent?.trim() === "Connect",
      );
      expect(connectButton?.disabled).toBe(false);
    });

    const connectButton = [...host.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Connect Salesforce" || button.textContent?.trim() === "Connect",
    )!;
    await act(async () => {
      connectButton.click();
    });

    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Connect Salesforce");
    });
    expect(window.location.pathname).toBe("/APP/apps/plugin/aggregator%3Asalesforce");
  });

  it("keeps aggregator Connect disabled when connectionsQuery fails without data", async () => {
    vi.mocked(toolsApi.listConnections).mockRejectedValueOnce(new Error("connection list unavailable"));

    await renderBrowse("/APP/apps/plugin/aggregator%3Asalesforce");

    await vi.waitFor(() => {
      const connectButton = [...host.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === "Connect Salesforce" || button.textContent?.trim() === "Connect",
      );
      expect(connectButton).toBeDefined();
      expect(connectButton?.disabled).toBe(true);
    });
  });

  it("skips irrelevant aggregator/apps queries on plugin detail pages not served by those gateways", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway(), activeArcadeGateway()],
    } as never);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [
        getConnectableAppDefinition("anthropic"),
        getConnectableAppDefinition("speko"),
        getConnectableAppDefinition("slack"),
        getConnectableAppDefinition("composio"),
      ].filter(Boolean),
    } as never);

    await renderBrowse("/APP/apps/plugin/gallery%3Aanthropic");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(toolsApi.listAggregatorApps).not.toHaveBeenCalled();
    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);

    await renderBrowse("/APP/apps/plugin/gallery%3Aspeko");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(toolsApi.listAggregatorApps).not.toHaveBeenCalled();
    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();

    // Slack is offered by Arcade, not Composio — only the Arcade gateway is queried.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "arcade",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        error: null,
      },
    } as AggregatorAppsResponse);

    await renderBrowse("/APP/apps/plugin/gallery%3Aslack");
    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    expect(toolsApi.listAggregatorApps).toHaveBeenCalledWith("conn-arcade-1", expect.anything());
  });

  it("loads aggregator-backed accounts on native plugin detail pages like gallery:github with an empty query cache", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [getConnectableAppDefinition("github")].filter(Boolean),
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [
        {
          provider: "composio",
          connectionId: "conn-composio-1",
          connectionName: "Work Composio",
          toolkit: "github",
          appSlug: "github",
          appName: "GitHub",
          accounts: [
            {
              id: "acct-gh-1",
              alias: "octocat-work",
              status: "active",
              externalId: "ext-gh-1",
              isDefault: true,
              connectedAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
          freshness: "fresh",
        },
      ],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        error: null,
      },
    } as unknown as AggregatorAppsResponse);

    await renderBrowse("/APP/apps/plugin/gallery%3Agithub");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("octocat-work");
    });
  });

  it("still loads aggregator/apps on aggregator gateway and aggregator-backed app detail pages without refetching on window focus", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway(), activeArcadeGateway()],
    } as never);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [getConnectableAppDefinition("composio")].filter(Boolean),
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        error: null,
      },
    } as AggregatorAppsResponse);

    // Viewing gallery:composio only queries the Composio gateway (not Arcade).
    await renderBrowse("/APP/apps/plugin/gallery%3Acomposio");
    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    expect(toolsApi.listAggregatorApps).toHaveBeenCalledWith("conn-composio-1", expect.anything());

    // Window focus must not refire listAggregatorApps while staleTime has not elapsed
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    vi.mocked(toolsApi.listAggregatorApps).mockClear();

    await renderBrowse("/APP/apps/plugin/aggregator%3Asalesforce");
    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(2);
    });
  });

  it("loads connection-bound discovered Arcade apps on direct page load with an empty cache without querying unrelated gateways", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway(), activeArcadeGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "arcade",
      apps: [
        {
          provider: "arcade",
          connectionId: "conn-arcade-1",
          connectionName: "Work Arcade",
          toolkit: "internal_crm",
          appSlug: "arcade:conn-arcade-1:internal_crm",
          appName: "Internal CRM",
          accounts: [
            {
              id: "acct-crm-1",
              alias: "crm-prod",
              status: "active",
              externalId: "ext-crm-1",
              isDefault: true,
              connectedAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
          freshness: "fresh",
        },
      ],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 1,
        total: 1,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        error: null,
      },
    } as unknown as AggregatorAppsResponse);

    await renderBrowse("/APP/apps/plugin/aggregator%3Aarcade%3Aconn-arcade-1%3Ainternal_crm");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("Internal CRM");
      expect(host.textContent).toContain("crm-prod");
    });
    expect(toolsApi.listAggregatorApps).toHaveBeenCalledWith("conn-arcade-1", expect.anything());
  });

  it("does not auto-POST aggregator/apps/sync on native gallery plugin detail pages like gallery:github even when cached sync is stale", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [getConnectableAppDefinition("github"), getConnectableAppDefinition("composio")].filter(Boolean),
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [
        {
          provider: "composio",
          connectionId: "conn-composio-1",
          connectionName: "Work Composio",
          toolkit: "github",
          appSlug: "github",
          appName: "GitHub",
          accounts: [
            {
              id: "acct-gh-1",
              alias: "octocat-work",
              status: "active",
              externalId: "ext-gh-1",
              isDefault: true,
              connectedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            },
          ],
          freshness: "stale",
        },
      ],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        error: null,
      },
    } as unknown as AggregatorAppsResponse);

    await renderBrowse("/APP/apps/plugin/gallery%3Agithub");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain("octocat-work");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();

    // Gateway detail pages (gallery:composio) still auto-sync when stale.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    vi.mocked(toolsApi.listAggregatorApps).mockClear();
    vi.mocked(toolsApi.syncAggregatorApps).mockClear();

    await renderBrowse("/APP/apps/plugin/gallery%3Acomposio");
    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });
    expect(toolsApi.syncAggregatorApps).toHaveBeenCalledWith("conn-composio-1");

    // Aggregator app detail pages (aggregator:salesforce) still auto-sync when stale.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    vi.mocked(toolsApi.listAggregatorApps).mockClear();
    vi.mocked(toolsApi.syncAggregatorApps).mockClear();

    await renderBrowse("/APP/apps/plugin/aggregator%3Asalesforce");
    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });
    expect(toolsApi.syncAggregatorApps).toHaveBeenCalledWith("conn-composio-1");
  });

  it("seeds cache from syncing response and backs off polling instead of firing rapid back-to-back GET requests", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(toolsApi.listConnections).mockResolvedValue({
        connections: [activeComposioGateway()],
      } as never);
      const staleResponse: AggregatorAppsResponse = {
        provider: "composio",
        apps: [],
        discovery: { availability: "available", message: null },
        sync: {
          status: "ready",
          coverage: "supported_catalog",
          checked: 0,
          total: 10,
          failed: 0,
          lastCompletedAt: null,
          error: null,
        },
      };
      const syncingResponse: AggregatorAppsResponse = {
        ...staleResponse,
        sync: { ...staleResponse.sync, status: "syncing" },
      };
      vi.mocked(toolsApi.listAggregatorApps)
        .mockResolvedValueOnce(staleResponse)
        .mockResolvedValue(syncingResponse);
      vi.mocked(toolsApi.syncAggregatorApps).mockResolvedValue(syncingResponse);

      await renderBrowse("/APP/apps");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200);
      });
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not auto-POST aggregator/apps/sync on passive /apps visits when cached apps are already populated", async () => {
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [activeComposioGateway()],
    } as never);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
      provider: "composio",
      apps: [
        {
          provider: "composio",
          connectionId: "conn-composio-1",
          connectionName: "Work Composio",
          toolkit: "github",
          appSlug: "github",
          appName: "GitHub",
          accounts: [
            {
              id: "acct-gh-1",
              alias: "octocat-work",
              status: "ACTIVE",
              externalId: "ext-gh-1",
              isDefault: true,
              connectedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            },
          ],
          freshness: "stale",
        },
      ],
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 10,
        total: 10,
        failed: 0,
        lastCompletedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        error: null,
      },
    } as unknown as AggregatorAppsResponse);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
  });
});
