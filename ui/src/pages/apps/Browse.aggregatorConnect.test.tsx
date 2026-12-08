// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_STORE_DEFINITIONS, getConnectableAppDefinition, type ToolConnection } from "@paperclipai/shared";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./Browse";
import { chatPluginSlug } from "./chat/chat-plugin";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const fixtures = vi.hoisted(() => ({
  connections: [] as ToolConnection[],
  chatEndpoints: [] as ChatEndpoint[],
  chatEnabled: false,
  fullGallery: false,
  tailscaleConnections: { canManage: false, data: [] },
}));

vi.mock("./chat/chat-plugin", { spy: true });

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: true }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: fixtures.chatEnabled }) };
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
  useTailscaleConnections: () => fixtures.tailscaleConnections,
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn(async () => ({
      apps: fixtures.fullGallery ? APP_STORE_DEFINITIONS : [getConnectableAppDefinition("slack")!],
    })),
    listApplications: vi.fn(async () => ({ applications: [] })),
    listConnections: vi.fn(async () => ({ connections: fixtures.connections })),
    listAggregatorApps: vi.fn(async () => ({
      apps: [],
      discovery: { availability: "unavailable" },
      sync: { status: "idle" },
    })),
    syncAggregatorApps: vi.fn(async () => ({
      apps: [],
      discovery: { availability: "unavailable" },
      sync: { status: "idle" },
    })),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { list: vi.fn(async () => fixtures.chatEndpoints) },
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

function ConnectDestination() {
  const location = useLocation();
  return <div data-testid="connect-destination">{`${location.pathname}${location.search}`}</div>;
}

function activeComposioConnection(): ToolConnection {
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

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixtures.connections = [];
  fixtures.chatEndpoints = [];
  fixtures.chatEnabled = false;
  fixtures.fullGallery = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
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

async function renderBrowseAt(url: string) {
  window.history.replaceState({}, "", url);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
                  <Route path="/:companyPrefix/apps/connect" element={<ConnectDestination />} />
                </Routes>
              </BrowserRouter>
            </TooltipProvider>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
}

function findButton(label: string | RegExp, container: ParentNode = document): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => {
    const text = button.textContent?.trim() ?? "";
    const aria = button.getAttribute("aria-label") ?? "";
    return typeof label === "string"
      ? text === label || aria === label
      : label.test(text) || label.test(aria);
  });
}

describe("Browse aggregator connect dialog navigation", () => {
  it("groups saved chat endpoints under the correct plugin with one lookup per endpoint", async () => {
    fixtures.chatEnabled = true;
    fixtures.fullGallery = true;
    fixtures.chatEndpoints = Array.from({ length: 240 }, (_, index): ChatEndpoint => ({
      id: `endpoint-${index}`,
      companyId: "company-1",
      provider: index % 2 === 0 ? "github" : "slack",
      assignedAgentId: `agent-${index}`,
      assignedAgentName: `Connector agent ${index}`,
      allowUnlinkedPeople: false,
      status: index === 0 ? "archived" : "active",
      setup: { step: "complete" },
    }));

    const activeCount = fixtures.chatEndpoints.length - 1;
    let lookups = 0;
    const { chatPluginSlug: original } = await vi.importActual<typeof import("./chat/chat-plugin")>("./chat/chat-plugin");
    vi.mocked(chatPluginSlug).mockImplementation((provider) => {
      if (++lookups > activeCount) throw new Error("Chat plugin grouping repeated a lookup");
      return original(provider);
    });

    await renderBrowseAt("/PAP/apps/plugin/gallery%3Agithub-code-review-bot");

    await vi.waitFor(() => {
      const accountButtons = [...host.querySelectorAll("button")].filter(
        (button) => button.textContent?.endsWith(" · Code review bot"),
      );
      expect(accountButtons).toHaveLength(119);
      expect(accountButtons[0]?.textContent).toBe("Connector agent 2 · Code review bot");
      expect(findButton("Connector agent 1 · Chat", host)).toBeUndefined();
    });
    expect(lookups).toBe(activeCount);
  });

  it.each([
    ["agentmail", "AgentMail"],
    ["github-code-review-bot", "GitHub Code Review Bot"],
  ])("opens the %s gallery link when the connector is supplied by the native catalog", async (slug, name) => {
    await renderBrowseAt(`/PAP/apps/plugin/gallery%3A${slug}`);

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain(name);
      expect(host.querySelector("header")?.textContent).toContain("Connector ·");
    });
    expect(window.location.pathname).toBe(`/PAP/apps/plugin/gallery%3A${slug}`);
  });

  it("navigates to Composio setup when clicking Composio from Plugins -> Slack -> Connect with no saved Composio gateway", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Aslack");

    await vi.waitFor(() => {
      expect(findButton("Connect Slack")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack")!.click();
    });

    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Connect Slack");
      expect(findButton(/Composio/, dialog!)).toBeDefined();
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => {
      findButton(/Composio/, dialog)!.click();
    });

    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack",
    );
  });

  it("navigates to new Composio account setup instead of bouncing back to /apps when opened via ?source=composio", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=slack");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Slack through Composio",
      );
    });

    const select = document.querySelector("#composio-app-account") as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = "__new__";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(findButton("Connect new account")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect new account")!.click();
    });

    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack&new=1",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=slack&new=1",
    );
  });

  it("strips ?source=composio back to /apps when the dialog is dismissed without navigating", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=slack");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Slack through Composio",
      );
    });

    await act(async () => {
      findButton("Back")!.click();
    });
    await vi.waitFor(() => {
      expect(findButton("Cancel")).toBeDefined();
    });
    await act(async () => {
      findButton("Cancel")!.click();
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe("/PAP/apps");
  });

  it("stays on the Slack plugin page when the connect dialog is cancelled", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Aslack");

    await vi.waitFor(() => {
      expect(findButton("Connect Slack")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack")!.click();
    });
    await vi.waitFor(() => {
      expect(findButton("Cancel")).toBeDefined();
    });
    await act(async () => {
      findButton("Cancel")!.click();
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/plugin/aggregator%3Aslack",
    );
  });
});
