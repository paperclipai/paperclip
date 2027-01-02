// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_STORE_DEFINITIONS, appearanceForPalette, getConnectableAppDefinition, type ToolConnection } from "@paperclipai/shared";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { agentsApi } from "@/api/agents";
import { toolsApi } from "@/api/tools";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./Browse";
import { chatPluginDefinition } from "./chat/chat-plugin";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const fixtures = vi.hoisted(() => ({
  connections: [] as ToolConnection[],
  chatEndpoints: [] as ChatEndpoint[],
  chatEnabled: false,
  microsoftTeamsBotEnabled: false,
  fullGallery: false,
  tailscaleConnections: { canManage: false, data: [] },
  connectorEnabled: (app?: { experimentalFeatureKey?: string } | null) =>
    !app?.experimentalFeatureKey ||
    (app.experimentalFeatureKey === "enableMicrosoftTeamsBot"
      ? fixtures.microsoftTeamsBotEnabled
      : true),
  nativeConnectorYieldOverrides: undefined as Record<string, "native" | "yield"> | undefined,
}));

vi.mock("./chat/chat-plugin", { spy: true });

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({
    status: "ok",
    connectorPolicy: {
      yieldCustomerOAuthToAggregators: true,
      yieldOverrides: fixtures.nativeConnectorYieldOverrides,
    },
  }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return {
    ...actual,
    useChatConnectorsEnabled: () => ({
      enabled: fixtures.chatEnabled,
      microsoftTeamsBotEnabled: fixtures.microsoftTeamsBotEnabled,
    }),
  };
});

vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({
    enabled: fixtures.connectorEnabled,
  }),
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
      apps: fixtures.fullGallery
        ? APP_STORE_DEFINITIONS
        : [getConnectableAppDefinition("slack")!, getConnectableAppDefinition("slackbot")!],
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
  fixtures.microsoftTeamsBotEnabled = false;
  fixtures.fullGallery = false;
  fixtures.nativeConnectorYieldOverrides = undefined;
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
                  <Route path="/:companyPrefix/apps/byo" element={<ConnectDestination />} />
                  <Route path="/:companyPrefix/apps/app/:applicationId/:tab" element={<ConnectDestination />} />
                  <Route path="/:companyPrefix/apps/chat/connect" element={<ConnectDestination />} />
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
    type ListedAgent = Awaited<ReturnType<typeof agentsApi.list>>[number];
    let resolveAgents!: (agents: ListedAgent[]) => void;
    vi.mocked(agentsApi.list).mockReturnValueOnce(new Promise((resolve) => { resolveAgents = resolve; }));
    let lookups = 0;
    const { chatPluginDefinition: original } = await vi.importActual<typeof import("./chat/chat-plugin")>("./chat/chat-plugin");
    vi.mocked(chatPluginDefinition).mockImplementation((provider) => {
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
    await act(async () => {
      resolveAgents([{
        id: "agent-2",
        appearance: appearanceForPalette("deep-tide"),
      } as ListedAgent]);
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[aria-label="Connector agent 2 avatar"] img')?.getAttribute("src")).toContain("/deep-tide/");
    });
    expect(lookups).toBe(activeCount);
  });

  it("keeps a saved chat endpoint accessible when its provider has no catalog entry", async () => {
    fixtures.chatEnabled = true;
    fixtures.chatEndpoints = [{
      id: "endpoint-1",
      companyId: "company-1",
      provider: "new-provider" as ChatEndpoint["provider"],
      assignedAgentId: "agent-1",
      assignedAgentName: "Saved agent",
      allowUnlinkedPeople: false,
      status: "active",
      setup: { step: "complete" },
    }];

    await renderBrowseAt("/PAP/apps/plugin/gallery%3Anew-provider");

    await vi.waitFor(() => expect(findButton("Saved agent · Chat", host)).toBeDefined());
  });

  it.each([
    ["gallery%3Aagentmail", "AgentMail"],
    ["gallery%3Agithub-code-review-bot", "GitHub Code Review Bot"],
    ["native-chat%3Aagentmail", "AgentMail"],
  ])("opens %s when the connector is supplied by the native catalog", async (key, name) => {
    const href = `/PAP/apps/plugin/${key}`;
    await renderBrowseAt(href);

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain(name);
      expect(host.querySelector("header")?.textContent).toContain("Connector ·");
    });
    expect(window.location.pathname).toBe(href);
  });

  it("keeps native Slack and Slackbot on Cloud without yielding to Composio or showing an in-connector menu", async () => {
    fixtures.chatEnabled = true;
    await renderBrowseAt("/PAP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('input[type="search"][aria-label="Search plugins"]')).not.toBeNull();
    });
    const search = host.querySelector<HTMLInputElement>('input[type="search"][aria-label="Search plugins"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(search, "slack");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const slugs = [...host.querySelectorAll('[role="listitem"][data-app-slug]')].map((el) =>
        el.getAttribute("data-app-slug"),
      );
      expect(slugs).toEqual(["slack", "slackbot"]);
    });
    const list = host.querySelector('[role="list"][aria-label="Connector list"]')!;
    expect(list.textContent).not.toContain("Composio");
    expect(list.textContent).not.toContain("Arcade");

    await act(async () => {
      findButton("Connect Slack", host)!.click();
    });
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=slack",
    );
  });

  it("honors deployment-configured nativeConnectorYieldOverrides on Cloud", async () => {
    fixtures.nativeConnectorYieldOverrides = { slack: "yield" };
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Aslack");

    await vi.waitFor(() => {
      expect(findButton("Connect Slack", host)).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack", host)!.click();
    });

    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=arcade&targetToolkit=slack",
    );
  });

  it("connects native Slackbot directly to chat setup and groups saved Slack chat endpoints under Slackbot", async () => {
    fixtures.chatEnabled = true;
    fixtures.chatEndpoints = [{
      id: "endpoint-slack-1",
      companyId: "company-1",
      provider: "slack",
      assignedAgentId: "agent-1",
      assignedAgentName: "Maya",
      allowUnlinkedPeople: false,
      status: "active",
      setup: { step: "complete" },
    }];
    await renderBrowseAt("/PAP/apps/plugin/gallery%3Aslackbot");

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain("Slackbot");
      expect(findButton("Maya · Chat", host)).toBeDefined();
      expect(findButton("Add connection Slackbot", host)).toBeDefined();
    });

    await act(async () => {
      findButton("Add connection Slackbot", host)!.click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/chat/connect?provider=slack&purpose=chat",
    );
  });

  it("shows only native Slack on Cloud when chat connectors are disabled without Composio Slack or Slackbot", async () => {
    fixtures.chatEnabled = false;
    await renderBrowseAt("/PAP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('input[type="search"][aria-label="Search plugins"]')).not.toBeNull();
    });
    const search = host.querySelector<HTMLInputElement>('input[type="search"][aria-label="Search plugins"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(search, "slack");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const slugs = [...host.querySelectorAll('[role="listitem"][data-app-slug]')].map((el) =>
        el.getAttribute("data-app-slug"),
      );
      expect(slugs).toEqual(["slack"]);
    });
    const list = host.querySelector('[role="list"][aria-label="Connector list"]')!;
    expect(list.textContent).not.toContain("Composio");
    expect(list.textContent).not.toContain("Slackbot");
  });

  it("opens native Slack directly from its gallery link on Cloud", async () => {
    await renderBrowseAt("/PAP/apps/plugin/gallery%3Aslack");

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain("Slack");
      expect(findButton("Connect Slack", host)).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Slack", host)!.click();
    });
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=slack",
    );
  });

  it("navigates to Composio setup when clicking Composio from Plugins -> Salesforce -> Connect with no saved Composio gateway", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Asalesforce");

    await vi.waitFor(() => {
      expect(findButton("Connect Salesforce")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Salesforce")!.click();
    });

    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Connect Salesforce");
      expect(findButton(/Composio/, dialog!)).toBeDefined();
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => {
      findButton(/Composio/, dialog)!.click();
    });

    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=salesforce",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=salesforce",
    );
  });

  it("navigates to new Composio account setup instead of bouncing back to /apps when opened via ?source=composio", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=salesforce");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Salesforce through Composio",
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
      "/PAP/apps/connect?source=composio&targetToolkit=salesforce&new=1",
    );
    expect(host.querySelector('[data-testid="connect-destination"]')?.textContent).toBe(
      "/PAP/apps/connect?source=composio&targetToolkit=salesforce&new=1",
    );
  });

  it("strips ?source=composio back to /apps when the dialog is dismissed without navigating", async () => {
    fixtures.connections = [activeComposioConnection()];
    await renderBrowseAt("/PAP/apps?source=composio&targetToolkit=salesforce");

    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "Connect Salesforce through Composio",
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

  it("stays on the Salesforce plugin page when the connect dialog is cancelled", async () => {
    await renderBrowseAt("/PAP/apps/plugin/aggregator%3Asalesforce");

    await vi.waitFor(() => {
      expect(findButton("Connect Salesforce")).toBeDefined();
    });

    await act(async () => {
      findButton("Connect Salesforce")!.click();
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
      "/PAP/apps/plugin/aggregator%3Asalesforce",
    );
  });

  it("keeps aggregator Microsoft Teams visible without exposing Microsoft Teams Bot when enableMicrosoftTeamsBot is disabled on Cloud", async () => {
    fixtures.fullGallery = true;
    fixtures.chatEnabled = true;
    fixtures.microsoftTeamsBotEnabled = false;
    await renderBrowseAt("/PAP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('input[type="search"][aria-label="Search plugins"]')).not.toBeNull();
    });
    const search = host.querySelector<HTMLInputElement>('input[type="search"][aria-label="Search plugins"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(search, "microsoft teams");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const slugs = [...host.querySelectorAll('[role="listitem"][data-app-slug]')].map((el) =>
        el.getAttribute("data-app-slug"),
      );
      expect(slugs).toContain("microsoft-teams");
      expect(slugs).not.toContain("microsoft-teams-bot");
    });
  });

  it("exposes Microsoft Teams Bot alongside aggregator Microsoft Teams when enableMicrosoftTeamsBot is enabled", async () => {
    fixtures.fullGallery = true;
    fixtures.chatEnabled = false;
    fixtures.microsoftTeamsBotEnabled = true;
    await renderBrowseAt("/PAP/apps");

    await vi.waitFor(() => {
      expect(host.querySelector('input[type="search"][aria-label="Search plugins"]')).not.toBeNull();
    });
    const search = host.querySelector<HTMLInputElement>('input[type="search"][aria-label="Search plugins"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(search, "microsoft teams");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const slugs = [...host.querySelectorAll('[role="listitem"][data-app-slug]')].map((el) =>
        el.getAttribute("data-app-slug"),
      );
      expect(slugs).toContain("microsoft-teams-bot");
      expect(slugs).toContain("microsoft-teams");
    });
  });

  it("connects Microsoft Teams Bot directly to chat setup and groups saved microsoft-teams chat endpoints under Microsoft Teams Bot", async () => {
    fixtures.fullGallery = true;
    fixtures.chatEnabled = false;
    fixtures.microsoftTeamsBotEnabled = true;
    fixtures.chatEndpoints = [{
      id: "endpoint-teams-1",
      companyId: "company-1",
      provider: "microsoft-teams",
      assignedAgentId: "agent-1",
      assignedAgentName: "Maya",
      allowUnlinkedPeople: false,
      status: "active",
      setup: { step: "complete" },
    }];

    await renderBrowseAt("/PAP/apps/plugin/gallery%3Amicrosoft-teams-bot");

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain("Microsoft Teams Bot");
      expect(findButton("Maya · Chat", host)).toBeDefined();
      expect(findButton("Add connection Microsoft Teams Bot", host)).toBeDefined();
    });

    await act(async () => {
      findButton("Add connection Microsoft Teams Bot", host)!.click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      "/PAP/apps/chat/connect?provider=microsoft-teams&purpose=chat",
    );
  });

  it("opens legacy gallery:microsoft-teams plugin URLs as Microsoft Teams Bot when enableMicrosoftTeamsBot is enabled", async () => {
    fixtures.fullGallery = true;
    fixtures.chatEnabled = false;
    fixtures.microsoftTeamsBotEnabled = true;

    await renderBrowseAt("/PAP/apps/plugin/gallery%3Amicrosoft-teams");

    await vi.waitFor(() => {
      expect(host.querySelector("header")?.textContent).toContain("Microsoft Teams Bot");
      expect(findButton("Connect Microsoft Teams Bot", host)).toBeDefined();
    });
  });

  it.each([
    ["a custom MCP server", { url: "https://mcp.acme.test/mcp" }, "mcp_remote",
      "/PAP/apps/byo?applicationId=app-acme-1&name=Acme+MCP&link=https%3A%2F%2Fmcp.acme.test%2Fmcp"],
    ["a local command", {}, "local_stdio", "/PAP/apps/app/app-acme-1/permissions"],
    ["a provider without a gallery entry", { url: "https://mcp.clickup.test/mcp", sourceTemplateKey: "clickup" }, "mcp_remote",
      "/PAP/apps/app/app-acme-1/permissions"],
  ])("opens the right page when adding an account to %s", async (_label, config, transport, destination) => {
    fixtures.connections = [{
      ...activeComposioConnection(),
      id: "conn-acme-1",
      applicationId: "app-acme-1",
      name: "Acme MCP",
      transport,
      config,
      transportConfig: {},
    } as unknown as ToolConnection];
    vi.mocked(toolsApi.listApplications).mockResolvedValue({
      applications: [{
        id: "app-acme-1",
        companyId: "company-1",
        applicationKey: "app-gallery:link:app-acme-1",
        name: "Acme MCP",
        status: "active",
        metadata: { source: "link" },
      }],
    } as never);

    await renderBrowseAt("/PAP/apps/plugin/application%3Aapp-acme-1");
    await vi.waitFor(() => expect(findButton("Add account")).toBeDefined());
    await act(async () => findButton("Add account")!.click());

    expect(document.querySelector("[data-testid='connect-destination']")?.textContent).toBe(destination);
  });
});
