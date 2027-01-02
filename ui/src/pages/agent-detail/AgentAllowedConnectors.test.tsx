// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { resetAppBrandManifestCacheForTests } from "@/lib/app-brand-assets";
import { AgentAllowedConnectors } from "./AgentAllowedConnectors";
import { AgentConnectionInstructions } from "@/features/connections/ConnectionInstructions";

const mockToolsApi = vi.hoisted(() => ({
  getEffectiveProfilesForAgent: vi.fn(),
  getEffectiveProfileConnectionsForAgent: vi.fn(),
  listConnections: vi.fn(),
  listApplications: vi.fn(),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: mockToolsApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "ACME" },
    companies: [{ id: "company-1", issuePrefix: "ACME" }],
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("Agent Identity connections view widgets", () => {
  const roots: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = "";
    resetAppBrandManifestCacheForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("shares a single ?view=connections query across AgentAllowedConnectors and AgentConnectionInstructions without calling ?view=summary", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";
    const connectionId = "conn-github";
    const applicationId = "app-github";

    mockToolsApi.getEffectiveProfileConnectionsForAgent.mockResolvedValue({
      agentId,
      profileIds: ["profile-1"],
      allowedConnectionIds: [connectionId],
      installedConnections: [
        {
          id: connectionId,
          companyId,
          applicationId,
          name: "GitHub",
          status: "active",
          enabled: true,
          config: { sourceTemplateKey: "github" },
          agentInstructions: {
            enabled: true,
            text: "Use GitHub issues for tracking bugs.",
            template: null,
          },
        },
      ],
    });
    mockToolsApi.listConnections.mockResolvedValue({
      connections: [{ id: connectionId, applicationId, name: "GitHub" }],
    });
    mockToolsApi.listApplications.mockResolvedValue({
      applications: [{ id: applicationId, name: "GitHub", applicationKey: "github" }],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    // Pre-seed the summary cache key to prove the connections key never collides with it.
    queryClient.setQueryData(queryKeys.tools.effectiveProfilesForAgent(companyId, agentId), {
      agentId,
      profiles: [],
      entries: [],
      bindings: [],
      allowedTools: [],
      allowedToolNames: [],
      installedConnections: [],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agentId} />
            <AgentConnectionInstructions companyId={companyId} agentId={agentId} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockToolsApi.getEffectiveProfilesForAgent).not.toHaveBeenCalled();
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledWith(companyId, agentId, {
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(container.querySelector('li[title="GitHub"]')).not.toBeNull();
    expect(container.textContent).toContain("Use GitHub issues for tracking bugs.");
  });

  it("renders AgentConnectionInstructions from slim installedConnections summaries without transportConfig", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";

    mockToolsApi.getEffectiveProfileConnectionsForAgent.mockResolvedValue({
      agentId,
      profileIds: ["profile-1"],
      allowedConnectionIds: ["conn-honcho-ok", "conn-honcho-incomplete"],
      installedConnections: [
        {
          id: "conn-honcho-ok",
          name: "Honcho Ready",
          status: "active",
          enabled: true,
          config: {
            sourceTemplateKey: "honcho",
            connectionMethodKey: "mcp-api-key",
            methodConfig: { workspaceId: "ws-acme" },
          },
          agentInstructions: {
            enabled: true,
            text: "Use Honcho Ready for memory.",
          },
        },
        {
          id: "conn-honcho-incomplete",
          name: "Honcho Incomplete",
          status: "active",
          enabled: true,
          config: {
            sourceTemplateKey: "honcho",
            connectionMethodKey: "mcp-api-key",
          },
          agentInstructions: {
            enabled: true,
            text: "Should stay hidden until workspaceId is set.",
          },
        },
      ],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentConnectionInstructions companyId={companyId} agentId={agentId} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(container.textContent).toContain("Honcho Ready");
    expect(container.textContent).toContain("Use Honcho Ready for memory.");
    expect(container.textContent).toContain("Honcho Incomplete");
    expect(container.textContent).toContain("Complete this connection’s configuration before agents receive its instructions.");
    expect(container.textContent).not.toContain("Should stay hidden until workspaceId is set.");
  });

  it("renders real connector icons for app-gallery keys and deeplinks to the agent-filtered Apps tab", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            providers: [
              { slug: "plain", provider: "Plain", localAsset: "/brands/apps/plain.png" },
              {
                slug: "github",
                provider: "GitHub",
                localAsset: "/brands/apps/github.svg",
                darkAsset: "/brands/apps/github-dark.svg",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    mockToolsApi.getEffectiveProfileConnectionsForAgent.mockResolvedValue({
      agentId,
      profileIds: ["profile-1"],
      allowedConnectionIds: ["conn-plain", "conn-github", "conn-custom"],
      installedConnections: [],
    });
    mockToolsApi.listConnections.mockResolvedValue({
      connections: [
        {
          id: "conn-plain",
          applicationId: "app-plain",
          name: "Plain",
          config: { sourceTemplateKey: "plain" },
          transportConfig: {},
        },
        {
          id: "conn-github",
          applicationId: "app-github",
          name: "GitHub",
          config: { sourceTemplateKey: "github" },
          transportConfig: {},
        },
        {
          id: "conn-custom",
          applicationId: "app-custom",
          name: "Internal Tool",
          config: {},
          transportConfig: {},
        },
      ],
    });
    mockToolsApi.listApplications.mockResolvedValue({
      applications: [
        {
          id: "app-plain",
          name: "Plain",
          applicationKey: "app-gallery:plain:11111111-1111-4111-8111-111111111111",
          metadata: null,
        },
        {
          id: "app-github",
          name: "GitHub",
          applicationKey: "app-gallery:github:22222222-2222-4222-8222-222222222222",
          metadata: null,
        },
        {
          id: "app-custom",
          name: "Internal Tool",
          applicationKey: "app-gallery:link:33333333-3333-4333-8333-333333333333",
          metadata: null,
        },
      ],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agentId} agentUrlKey="plain-support" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const manageLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Manage connectors"]');
    expect(manageLink?.getAttribute("href")).toBe("/ACME/apps?source=installed&agent=plain-support");

    const plainItem = container.querySelector('li[title="Plain"]');
    expect(plainItem?.querySelector('img[src="/brands/apps/plain.png"]')).not.toBeNull();

    const githubItem = container.querySelector('li[title="GitHub"]');
    expect(githubItem?.querySelector('img[src="/brands/apps/github.svg"]')).not.toBeNull();
    expect(githubItem?.querySelector('img[src="/brands/apps/github-dark.svg"]')).not.toBeNull();

    const customItem = container.querySelector('li[title="Internal Tool"]');
    expect(customItem?.querySelector("img")).toBeNull();
    expect(customItem?.textContent?.trim()).toBe("I");
  });
});
