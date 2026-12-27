// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { HireFromFoundryDialog } from "./HireFromFoundryDialog";
import { FoundryHiredAgentPanel } from "./FoundryHiredAgentPanel";
import { FoundrySkillsNotice } from "./FoundrySkillsNotice";
import { AgentSkillsTab } from "@/pages/agent-skills/AgentSkillsTab";
import { microsoftFoundryApi } from "@/api/microsoft-foundry";
import { agentsApi } from "@/api/agents";
import * as companyContextModule from "@/context/CompanyContext";
import { ToastProvider } from "@/context/ToastContext";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentBasicsDialog } from "@/components/new-agent/AgentBasicsDialog";
import { AgentConfigForm } from "@/components/AgentConfigForm";
import { NewAgent } from "@/pages/NewAgent";
import {
  OnboardingCloudProviderSetup,
  OnboardingGatewaySetup,
} from "@/components/onboarding/OnboardingGatewaySetup";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeFoundryAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-foundry-1",
    companyId: "company-1",
    name: "Triage Specialist",
    urlKey: "triage-specialist",
    role: "engineer",
    title: null,
    icon: null,
    status: "active",
    reportsTo: null,
    capabilities: "Triages incoming incidents",
    adapterType: "paperclip_runner",
    adapterConfig: {
      provider: "azure_foundry",
      connectionId: "11111111-1111-4111-8111-111111111111",
      foundryAgentName: "triage-bot",
      foundryAgentVersion: "4",
      foundryProtocol: "responses",
      enablePaperclipMcp: true,
      foundryPortalUrl: "https://ai.azure.com/foundryProject/demo-proj/agents/triage-bot",
      maxEstimatedSessionCostUsd: 5,
      companyContextInstructions: "Always cite issue IDs.",
    },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  } as Agent;
}

describe("Microsoft Foundry Layer 2 UI — Hire flow and honest settings surface", () => {
  let container: HTMLDivElement;
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot?.unmount();
      });
      activeRoot = null;
    }
    vi.restoreAllMocks();
    container.remove();
  });

  it("discovers Foundry agents, auto-fills name, and hires in 2 clicks via HireFromFoundryDialog", async () => {
    vi.spyOn(microsoftFoundryApi, "listConnections").mockResolvedValue({
      connections: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          grantId: "22222222-2222-4222-8222-222222222222",
          companyId: "33333333-3333-4333-8333-333333333333",
          name: "Contoso Foundry Prod",
          ownership: "shared",
          projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
          openAiBaseUrl: "https://contoso.services.ai.azure.com/openai/v1",
          projectName: "demo-proj",
          accountName: "contoso",
          authMode: "entra_service_principal",
          portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
          status: "connected",
          enabled: true,
          hasAcr: false,
          hasBlobStorage: false,
          hasByoAks: false,
          models: [],
        },
      ],
    });
    vi.spyOn(microsoftFoundryApi, "listAgents").mockResolvedValue({
      connectionId: "11111111-1111-4111-8111-111111111111",
      projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
      portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
      connection: {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Contoso Foundry Prod",
        projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
        projectName: "demo-proj",
        accountName: "contoso",
        authMode: "entra_service_principal",
        portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
        status: "connected",
        enabled: true,
      },
      agents: [
        {
          name: "triage-bot",
          displayName: "Incident Triage Bot",
          description: "LangGraph container that classifies P1 incidents.",
          kind: "hosted",
          activeVersion: "4",
          protocols: ["responses", "a2a"],
          portalUrl: "https://ai.azure.com/foundryProject/demo-proj/agents/triage-bot",
          skills: ["incident-triage"],
        },
      ],
    });
    vi.spyOn(agentsApi, "list").mockResolvedValue([]);
    const hireSpy = vi.spyOn(agentsApi, "hire").mockResolvedValue({
      agent: makeFoundryAgent({ name: "Incident Triage Bot" }),
      approval: null,
    });
    const onHired = vi.fn();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HireFromFoundryDialog
              open
              companyId="company-1"
              onClose={vi.fn()}
              onHired={onHired}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Wait for both connectionsQuery and dependent agentsDiscoveryQuery to settle
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      if ((document.body.textContent ?? "").includes("Incident Triage Bot")) break;
    }

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).toContain("Hire from Microsoft Foundry");
    expect(dialogText).toContain("Incident Triage Bot");
    expect(dialogText).toContain("v4");

    // Click 1: select the discovered Foundry agent
    const agentRadio = document.body.querySelector<HTMLButtonElement>('[role="radio"]');
    expect(agentRadio).not.toBeNull();
    await act(async () => {
      agentRadio!.click();
    });

    const nameInput = document.body.querySelector<HTMLInputElement>("#foundry-hire-name");
    expect(nameInput?.value).toBe("Incident Triage Bot");
    expect(
      document.body.querySelector('[aria-label="Enable Paperclip MCP Tools"]'),
    ).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("Enable Paperclip MCP Tools");

    // Click 2: hire agent
    const hireButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hire agent",
    );
    expect(hireButton).toBeDefined();
    expect(hireButton!.disabled).toBe(false);

    await act(async () => {
      hireButton!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(hireSpy).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Incident Triage Bot",
        adapterType: "paperclip_runner",
        adapterConfig: expect.objectContaining({
          provider: "azure_foundry",
          connectionId: "11111111-1111-4111-8111-111111111111",
          foundryAgentName: "triage-bot",
          foundryAgentVersion: "4",
          foundryProtocol: "responses",
          enablePaperclipMcp: true,
        }),
      }),
    );
    expect(onHired).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it("sends enablePaperclipMcp=false when hiring an A2A-only Foundry agent without rendering an MCP toggle", async () => {
    vi.spyOn(microsoftFoundryApi, "listConnections").mockResolvedValue({
      connections: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          grantId: "22222222-2222-4222-8222-222222222222",
          companyId: "33333333-3333-4333-8333-333333333333",
          name: "Contoso Foundry Prod",
          ownership: "shared",
          projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
          openAiBaseUrl: "https://contoso.services.ai.azure.com/openai/v1",
          projectName: "demo-proj",
          accountName: "contoso",
          authMode: "entra_service_principal",
          portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
          status: "connected",
          enabled: true,
          hasAcr: false,
          hasBlobStorage: false,
          hasByoAks: false,
          models: [],
        },
      ],
    });
    vi.spyOn(microsoftFoundryApi, "listAgents").mockResolvedValue({
      connectionId: "11111111-1111-4111-8111-111111111111",
      projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
      portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
      connection: {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Contoso Foundry Prod",
        projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/demo-proj",
        projectName: "demo-proj",
        accountName: "contoso",
        authMode: "entra_service_principal",
        portalUrl: "https://ai.azure.com/foundryProject/demo-proj",
        status: "connected",
        enabled: true,
      },
      agents: [
        {
          name: "a2a-only-bot",
          displayName: "A2A Coordinator Bot",
          description: "Speaks A2A v1.0 JSON-RPC.",
          kind: "hosted",
          activeVersion: "2",
          protocols: ["a2a"],
          portalUrl: "https://ai.azure.com/foundryProject/demo-proj/agents/a2a-only-bot",
          skills: [],
        },
      ],
    });
    vi.spyOn(agentsApi, "list").mockResolvedValue([]);
    const hireSpy = vi.spyOn(agentsApi, "hire").mockResolvedValue({
      agent: makeFoundryAgent({ name: "A2A Coordinator Bot" }),
      approval: null,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HireFromFoundryDialog
              open
              companyId="company-1"
              onClose={vi.fn()}
              onHired={vi.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 10; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      if ((document.body.textContent ?? "").includes("A2A Coordinator Bot")) break;
    }

    const agentRadio = document.body.querySelector<HTMLButtonElement>('[role="radio"]');
    expect(agentRadio).not.toBeNull();
    await act(async () => {
      agentRadio!.click();
    });

    expect(
      document.body.querySelector('[aria-label="Enable Paperclip MCP Tools"]'),
    ).toBeNull();

    const hireButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hire agent",
    );
    expect(hireButton).toBeDefined();
    await act(async () => {
      hireButton!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(hireSpy).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          provider: "azure_foundry",
          foundryAgentName: "a2a-only-bot",
          foundryProtocol: "a2a",
          enablePaperclipMcp: false,
        }),
      }),
    );

    await act(async () => {
      root.unmount();
    });
  });

  it("renders FoundryHiredAgentPanel with Foundry badge, portal link, protocol selector, and no MCP toggle", async () => {
    const onProtocol = vi.fn();
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <FoundryHiredAgentPanel
          foundryAgentName="triage-bot"
          foundryAgentVersion="4"
          foundryProtocol="responses"
          maxEstimatedSessionCostUsd={5}
          companyContextInstructions="Always cite issue IDs."
          foundryPortalUrl="https://ai.azure.com/foundryProject/demo-proj/agents/triage-bot"
          onChangeProtocol={onProtocol}
          onChangeMaxSessionCostUsd={vi.fn()}
          onChangeCompanyContextInstructions={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Microsoft Foundry Hosted Agent");
    expect(container.textContent).toContain("triage-bot");
    expect(container.textContent).toContain("v4");
    expect(container.textContent).toContain(
      "Paperclip manages org role, tasks, budgets, company context, and Paperclip MCP tools.",
    );
    expect(container.querySelector('[aria-label="Paperclip MCP Tools"]')).toBeNull();
    expect(container.textContent).not.toContain("Paperclip MCP Tools");
    const portalLink = container.querySelector<HTMLAnchorElement>('a[target="_blank"]');
    expect(portalLink?.href).toBe("https://ai.azure.com/foundryProject/demo-proj/agents/triage-bot");
    expect(portalLink?.textContent).toContain("Open in Microsoft Foundry");

    await act(async () => {
      root.unmount();
    });
  });

  it("hides the inert Paperclip Skills assignment picker on AgentSkillsTab for hired Foundry agents", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentSkillsTab agent={makeFoundryAgent()} companyId="company-1" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="foundry-skills-notice"]')).not.toBeNull();
    expect(container.textContent).toContain("Skills are managed inside Microsoft Foundry");
    expect(container.textContent).toContain("Open in Microsoft Foundry");
    expect(container.textContent).toContain(
      "Paperclip MCP tools are included automatically when using the OpenAI Responses protocol",
    );
    expect(container.querySelector('input[placeholder="Search skills"]')).toBeNull();
    expect(container.textContent).not.toContain("Pinned (always-on)");

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentSkillsTab
              agent={makeFoundryAgent({
                adapterConfig: {
                  ...makeFoundryAgent().adapterConfig,
                  foundryProtocol: "a2a",
                },
              })}
              companyId="company-1"
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain(
      "Paperclip MCP tools require the OpenAI Responses protocol and are not available on A2A v1.0 runs.",
    );

    await act(async () => {
      root.unmount();
    });
  });

  it("renders FoundrySkillsNotice portal link cleanly", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <FoundrySkillsNotice
          foundryAgentName="custom-copilot-agent"
          foundryPortalUrl="https://ai.azure.com/foundryProject/p1/agents/custom-copilot-agent"
        />,
      );
    });
    expect(container.textContent).toContain("custom-copilot-agent");
    expect(container.textContent).toContain(
      "Paperclip MCP tools are included automatically when using the OpenAI Responses protocol",
    );
    expect(container.textContent).not.toContain("enable Paperclip MCP Tools under Runtime");
    expect(container.querySelector("a")?.href).toBe(
      "https://ai.azure.com/foundryProject/p1/agents/custom-copilot-agent",
    );
    await act(async () => {
      root.unmount();
    });
  });

  it("sanitizes unsafe javascript: or untrusted foundryPortalUrl values to trusted https://ai.azure.com links", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <div>
          <FoundryHiredAgentPanel
            foundryAgentName="triage-bot"
            foundryAgentVersion="1"
            foundryProtocol="responses"
            maxEstimatedSessionCostUsd={5}
            companyContextInstructions=""
            foundryPortalUrl="javascript:alert(1)"
            projectEndpoint="https://contoso.services.ai.azure.com/api/projects/p1"
            onChangeProtocol={vi.fn()}
            onChangeMaxSessionCostUsd={vi.fn()}
            onChangeCompanyContextInstructions={vi.fn()}
          />
          <FoundrySkillsNotice
            foundryAgentName="triage-bot"
            foundryPortalUrl="https://evil.dev.azure.com/phish"
          />
        </div>,
      );
    });
    const links = Array.from(container.querySelectorAll("a")).map((a) => a.href);
    expect(links).toEqual([
      "https://ai.azure.com/foundryProject/p1/agents/triage-bot",
      "https://ai.azure.com/",
    ]);
    await act(async () => {
      root.unmount();
    });
  });

  it("renders A2A protocol badge on FoundryHiredAgentPanel without exposing any MCP toggle", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <FoundryHiredAgentPanel
          foundryAgentName="a2a-bot"
          foundryAgentVersion="2"
          foundryProtocol="a2a"
          maxEstimatedSessionCostUsd={5}
          companyContextInstructions=""
          foundryPortalUrl="https://ai.azure.com/foundryProject/p1/agents/a2a-bot"
          onChangeProtocol={vi.fn()}
          onChangeMaxSessionCostUsd={vi.fn()}
          onChangeCompanyContextInstructions={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("a2a");
    expect(container.textContent).toContain(
      "Paperclip MCP tools require the OpenAI Responses protocol and are not available on A2A v1.0 runs.",
    );
    expect(
      container.querySelector('[aria-label="Paperclip MCP Tools"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain("Paperclip MCP Tools");
    await act(async () => {
      root.unmount();
    });
  });

  it("exposes a visible Hire from Microsoft Foundry button on step 1 of AgentBasicsDialog when enableAzureFoundry is true", async () => {
    vi.spyOn(companyContextModule, "useCompany").mockReturnValue({
      companies: [],
      selectedCompanyId: "company-1",
      selectedCompany: null,
      selectionSource: "manual",
      loading: false,
      error: null,
      setSelectedCompanyId: vi.fn(),
      reloadCompanies: vi.fn(),
      createCompany: vi.fn(),
    } as never);
    vi.spyOn(instanceSettingsApi, "getExperimental").mockResolvedValue({
      enableAzureFoundry: true,
    } as never);
    const onHireFoundry = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    activeRoot = root;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <AgentBasicsDialog
                open
                onClose={vi.fn()}
                onHireFoundry={onHireFoundry}
              />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const foundryBtn = await vi.waitFor(() => {
      const btn = Array.from(document.body.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Hire from Microsoft Foundry",
      );
      expect(btn).toBeDefined();
      return btn!;
    });
    await act(async () => {
      foundryBtn.click();
    });
    expect(onHireFoundry).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
      activeRoot = null;
    });
  });

  it("hides inert Model dropdown in AgentConfigForm and shows FoundryHiredAgentPanel for hired Foundry agents", async () => {
    vi.spyOn(companyContextModule, "useCompany").mockReturnValue({
      companies: [],
      selectedCompanyId: "company-1",
      selectedCompany: null,
      selectionSource: "manual",
      loading: false,
      error: null,
      setSelectedCompanyId: vi.fn(),
      reloadCompanies: vi.fn(),
      createCompany: vi.fn(),
    } as never);
    vi.spyOn(agentsApi, "list").mockResolvedValue([]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <TooltipProvider>
                <AgentConfigForm
                  mode="edit"
                  agent={makeFoundryAgent()}
                  onSave={vi.fn()}
                />
              </TooltipProvider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const panel = container.querySelector('[data-testid="foundry-hired-agent-panel"]');
    expect(panel).not.toBeNull();
    expect(container.textContent).toContain("Microsoft Foundry Hosted Agent");
    expect(container.textContent).toContain("Open in Microsoft Foundry");
    // Inert Paperclip Model picker and Harness dropdown must NOT render for hired Foundry agents
    expect(container.textContent).not.toContain("Detect model");
    expect(container.querySelector('[data-testid="model-dropdown"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("renders NewAgent across ?setupAgentId pending-to-loaded transition without hook-order crash and opens Choose an adapter", async () => {
    vi.spyOn(companyContextModule, "useCompany").mockReturnValue({
      companies: [],
      selectedCompanyId: "company-1",
      selectedCompany: null,
      selectionSource: "manual",
      loading: false,
      error: null,
      setSelectedCompanyId: vi.fn(),
      reloadCompanies: vi.fn(),
      createCompany: vi.fn(),
    } as never);

    type LoadedAgentDetail = Awaited<ReturnType<typeof agentsApi.get>>;
    let resolveSetupAgent!: (agent: LoadedAgentDetail) => void;
    vi.spyOn(agentsApi, "get").mockImplementation(
      () =>
        new Promise<LoadedAgentDetail>((resolve) => {
          resolveSetupAgent = resolve;
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/agents/new?setupAgentId=agent-setup-1"]}>
            <BreadcrumbProvider>
              <TooltipProvider>
                <NewAgent />
              </TooltipProvider>
            </BreadcrumbProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("Loading agent setup");

    await act(async () => {
      resolveSetupAgent({
        ...makeFoundryAgent({
          id: "agent-setup-1",
          name: "CEO",
          status: "paused",
          pauseReason: "setup",
          adapterType: "process",
          adapterConfig: {},
          metadata: { setupAdapterPending: true },
        }),
        chainOfCommand: [],
      } as unknown as LoadedAgentDetail);
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(document.body.textContent).toContain("Choose an adapter");

    await act(async () => {
      root.unmount();
    });
  });

  it("hides Onboarding and New Agent Foundry entry points when enableAzureFoundry is false and reveals them when true", async () => {
    vi.spyOn(companyContextModule, "useCompany").mockReturnValue({
      companies: [],
      selectedCompanyId: "company-1",
      selectedCompany: null,
      selectionSource: "manual",
      loading: false,
      error: null,
      setSelectedCompanyId: vi.fn(),
      reloadCompanies: vi.fn(),
      createCompany: vi.fn(),
    } as never);
    const getExpSpy = vi
      .spyOn(instanceSettingsApi, "getExperimental")
      .mockResolvedValue({ enableAzureFoundry: false } as never);

    const disabledClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    activeRoot = root;

    await act(async () => {
      root.render(
        <QueryClientProvider client={disabledClient}>
          <MemoryRouter initialEntries={["/agents/new?adapterType=azure_foundry"]}>
            <BreadcrumbProvider>
              <TooltipProvider>
                <div>
                  <OnboardingGatewaySetup
                    companyId="company-1"
                    adapterType="codex_local"
                    onComplete={vi.fn()}
                  />
                  <OnboardingCloudProviderSetup
                    companyId="company-1"
                    onComplete={vi.fn()}
                  />
                  <NewAgent />
                </div>
              </TooltipProvider>
            </BreadcrumbProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(getExpSpy).toHaveBeenCalled();
      expect(document.body.textContent).toContain("Meet your next agent");
    });
    expect(document.body.textContent).not.toContain("Use Microsoft Foundry");
    expect(document.body.textContent).toContain(
      "Use Bedrock or another model gateway",
    );
    expect(document.body.textContent).not.toContain(
      "Hire from Microsoft Foundry",
    );

    getExpSpy.mockResolvedValue({ enableAzureFoundry: true } as never);
    await act(async () => {
      disabledClient.setQueryData(queryKeys.instance.experimentalSettings, {
        enableAzureFoundry: true,
      });
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Use Microsoft Foundry");
      expect(document.body.textContent).toContain(
        "Use Microsoft Foundry, Bedrock, or another model gateway",
      );
      expect(document.body.textContent).toContain(
        "Hire from Microsoft Foundry",
      );
    });

    await act(async () => {
      root.unmount();
      activeRoot = null;
    });
  });
});
