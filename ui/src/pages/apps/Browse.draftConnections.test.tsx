// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type ToolApplication, type ToolConnection } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { chatEndpointsApi } from "@/api/chatEndpoints";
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
  useCloudInstance: () => ({ managed: false }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: false }) };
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

function slackApplication(status: "active" | "archived" = "active"): ToolApplication {
  return {
    id: "app-slack-1",
    companyId: "company-1",
    applicationKey: "app-gallery:slack",
    name: "Slack",
    type: "mcp_remote",
    status,
    metadata: { sourceTemplateKey: "slack" },
  } as unknown as ToolApplication;
}

function slackDraft(overrides: Partial<ToolConnection> = {}): ToolConnection {
  return {
    id: "conn-slack-draft",
    companyId: "company-1",
    applicationId: "app-slack-1",
    name: "Acme Slack",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "draft",
    enabled: false,
    firstSignInPending: true,
    connectionPurpose: "tool",
    credentialPolicy: "organization",
    config: { sourceTemplateKey: "slack" },
    transportConfig: { sourceTemplateKey: "slack" },
    ...overrides,
  } as unknown as ToolConnection;
}

let host: HTMLDivElement;
let root: Root;

async function renderBrowse(url: string) {
  window.history.replaceState({}, "", url);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <BreadcrumbProvider>
            <TooltipProvider>
              <BrowserRouter>
                <Routes>
                  <Route path="/:companyPrefix/apps" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/plugin/:pluginKey" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/connect" element={<div data-testid="connect-page" />} />
                </Routes>
              </BrowserRouter>
            </TooltipProvider>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(toolsApi.listGallery).mockResolvedValue({
    apps: [getConnectableAppDefinition("slack")!],
  } as never);
  vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [] } as never);
  vi.mocked(toolsApi.listConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({ provider: "composio", apps: [], discovery: { availability: "available", message: null }, sync: { status: "ready", coverage: "supported_catalog", checked: 0, total: 0, failed: 0, lastCompletedAt: new Date().toISOString(), error: null } } as never);
  vi.mocked(toolsApi.syncAggregatorApps).mockResolvedValue({ provider: "composio", apps: [], discovery: { availability: "available", message: null }, sync: { status: "ready", coverage: "supported_catalog", checked: 0, total: 0, failed: 0, lastCompletedAt: new Date().toISOString(), error: null } } as never);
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

describe("Browse draft connection visibility", () => {
  it("lists an abandoned first-sign-in OAuth draft as Setup incomplete with a resume action", async () => {
    vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [slackApplication()] } as never);
    vi.mocked(toolsApi.listConnections).mockResolvedValue({ connections: [slackDraft()] } as never);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      const tile = host.querySelector('[role="listitem"][data-app-slug="slack"]');
      expect(tile).not.toBeNull();
      expect(tile?.textContent).toContain("Needs attention");
    });
    const tile = host.querySelector('[role="listitem"][data-app-slug="slack"]');
    const openTile = Array.from(tile!.querySelectorAll("button")).find((button) =>
      button.getAttribute("title") === "Slack",
    );
    expect(openTile).toBeTruthy();
    await act(async () => {
      openTile!.click();
    });
    await vi.waitFor(() => {
      const accountRow = Array.from(host.querySelectorAll("button")).find((button) =>
        /Finish setup/i.test(button.textContent ?? ""),
      );
      expect(accountRow).toBeTruthy();
      expect(host.textContent).toContain("Setup incomplete");
      expect(host.textContent).toContain("Finish setup");
    });
    const finishSetup = Array.from(host.querySelectorAll("button")).find((button) =>
      /Finish setup/i.test(button.textContent ?? ""),
    );
    await act(async () => {
      finishSetup!.click();
    });
    await vi.waitFor(() => {
      expect(window.location.pathname + window.location.search).toContain("/apps/connect?source=slack&resume=conn-slack-draft");
    });
  });

  it("keeps archived connections out of the installed list", async () => {
    vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [slackApplication("archived")] } as never);
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [slackDraft({ status: "archived", firstSignInPending: false })],
    } as never);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('[role="listitem"][data-app-slug="slack"]')).not.toBeNull();
    });
    const tile = host.querySelector('[role="listitem"][data-app-slug="slack"]');
    expect(tile?.textContent).not.toContain("Setup incomplete");
    expect(tile?.textContent).not.toContain("Finish setup");
  });

  it("keeps active connections visible", async () => {
    vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [slackApplication()] } as never);
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [slackDraft({ id: "conn-slack-active", status: "active", enabled: true, firstSignInPending: false })],
    } as never);

    await renderBrowse("/APP/apps");

    await vi.waitFor(() => {
      const tile = host.querySelector('[role="listitem"][data-app-slug="slack"]');
      expect(tile?.textContent).toContain("Connected");
    });
  });
});
