// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type Agent, type ToolApplication, type ToolConnection } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { agentsApi } from "@/api/agents";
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

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({
    status: "ok",
    connectorPolicy: { yieldCustomerOAuthToAggregators: false },
  }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: true }) };
});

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
    getEffectiveProfileConnectionsForAgent: vi.fn(),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { list: vi.fn() },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn() },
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

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-plain",
    companyId: "company-1",
    name: "Plain Support",
    urlKey: "plain-support",
    role: "general",
    status: "idle",
    appearance: null,
    ...overrides,
  } as unknown as Agent;
}

function makeConnection(id: string, applicationId: string, name: string, sourceTemplateKey: string): ToolConnection {
  return {
    id,
    companyId: "company-1",
    applicationId,
    name,
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey },
    transportConfig: {},
  } as unknown as ToolConnection;
}

function makeApplication(id: string, name: string, key: string): ToolApplication {
  return {
    id,
    companyId: "company-1",
    applicationKey: `app-gallery:${key}:11111111-1111-4111-8111-111111111111`,
    name,
    type: "mcp_remote",
    status: "active",
    metadata: { sourceTemplateKey: key },
  } as unknown as ToolApplication;
}

let host: HTMLDivElement;
let root: Root;

async function flushReact() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderBrowse(path: string) {
  window.history.pushState({}, "", path);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <BreadcrumbProvider>
            <ToastProvider>
              <BrowserRouter>
                <Routes>
                  <Route path="/:companyPrefix/apps" element={<Browse />} />
                  <Route path="/apps" element={<Browse />} />
                </Routes>
              </BrowserRouter>
            </ToastProvider>
          </BreadcrumbProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await flushReact();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(toolsApi.listGallery).mockResolvedValue({
    apps: [getConnectableAppDefinition("plain")!, getConnectableAppDefinition("github")!],
  } as never);
  vi.mocked(toolsApi.listApplications).mockResolvedValue({
    applications: [
      makeApplication("app-plain", "Plain", "plain"),
      makeApplication("app-github", "GitHub", "github"),
    ],
  } as never);
  vi.mocked(toolsApi.listConnections).mockResolvedValue({
    connections: [
      makeConnection("conn-plain", "app-plain", "Plain Support", "plain"),
      makeConnection("conn-github", "app-github", "Org GitHub", "github"),
    ],
  } as never);
  vi.mocked(chatEndpointsApi.list).mockResolvedValue([]);
  vi.mocked(agentsApi.list).mockResolvedValue([makeAgent()]);
  vi.mocked(toolsApi.getEffectiveProfileConnectionsForAgent).mockResolvedValue({
    agentId: "agent-plain",
    profileIds: ["profile-1"],
    allowedConnectionIds: ["conn-plain"],
    installedConnections: [],
  } as never);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  window.history.pushState({}, "", "/");
  vi.clearAllMocks();
});

describe("Browse agent-filtered Apps tab", () => {
  it("shows and selects 'Installed on <Avatar> <Agent Name>' and filters apps to that agent", async () => {
    await renderBrowse("/APP/apps?source=installed&agent=plain-support");

    const filterGroup = host.querySelector('[aria-label="App filters"]');
    expect(filterGroup).not.toBeNull();

    const tabs = Array.from(filterGroup!.querySelectorAll<HTMLButtonElement>("button.canonical-tab"));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "All",
      "Composio",
      "Arcade",
      "Installed",
      "Installed on Plain Support",
    ]);

    const agentTab = tabs[4]!;
    expect(agentTab.getAttribute("data-state")).toBe("on");
    expect(agentTab.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    const connectorList = host.querySelector('[role="list"][aria-label="Connector list"]');
    expect(connectorList?.textContent).toContain("Plain");
    expect(connectorList?.textContent).not.toContain("GitHub");
  });

  it("clears the agent filter and query param when switching to Installed or All", async () => {
    await renderBrowse("/APP/apps?source=installed&agent=plain-support");

    const installedTab = Array.from(host.querySelectorAll<HTMLButtonElement>("button.canonical-tab"))
      .find((tab) => tab.textContent?.trim() === "Installed")!;
    expect(installedTab).toBeDefined();

    await act(async () => {
      installedTab.click();
    });
    await flushReact();

    expect(window.location.search).toBe("?source=installed");
    const connectorList = host.querySelector('[role="list"][aria-label="Connector list"]');
    expect(connectorList?.textContent).toContain("Plain");
    expect(connectorList?.textContent).toContain("GitHub");

    const tabLabelsAfter = Array.from(host.querySelectorAll<HTMLButtonElement>("button.canonical-tab"))
      .map((tab) => tab.textContent?.trim());
    expect(tabLabelsAfter).toEqual(["All", "Composio", "Arcade", "Installed"]);
  });

  it("falls back gracefully to Installed when the agent query param is unknown", async () => {
    await renderBrowse("/APP/apps?source=installed&agent=nonexistent-agent");

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>("button.canonical-tab"));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["All", "Composio", "Arcade", "Installed"]);

    const installedTab = tabs.find((tab) => tab.textContent?.trim() === "Installed")!;
    expect(installedTab.getAttribute("data-state")).toBe("on");

    const connectorList = host.querySelector('[role="list"][aria-label="Connector list"]');
    expect(connectorList?.textContent).toContain("Plain");
    expect(connectorList?.textContent).toContain("GitHub");
  });

  it("shows an agent-specific empty state when the agent has no allowed connectors", async () => {
    vi.mocked(toolsApi.getEffectiveProfileConnectionsForAgent).mockResolvedValue({
      agentId: "agent-plain",
      profileIds: [],
      allowedConnectionIds: [],
      installedConnections: [],
    } as never);

    await renderBrowse("/APP/apps?source=installed&agent=plain-support");

    expect(host.textContent).toContain("No connectors are installed on Plain Support yet.");
    expect(host.textContent).not.toContain("No connectors match");
  });
});
