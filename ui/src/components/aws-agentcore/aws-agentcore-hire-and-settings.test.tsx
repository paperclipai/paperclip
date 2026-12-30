// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, InstanceExperimentalSettingsWithManaged } from "@paperclipai/shared";
import { HireFromAwsAgentCoreDialog } from "./HireFromAwsAgentCoreDialog";
import { AwsAgentCoreHiredAgentPanel } from "./AwsAgentCoreHiredAgentPanel";
import { AwsAgentCoreSkillsNotice } from "./AwsAgentCoreSkillsNotice";
import { CompanyByocStorageCard } from "@/components/CompanyByocStorageCard";
import { AgentBasicsDialog } from "@/components/new-agent/AgentBasicsDialog";
import { AgentSkillsTab } from "@/pages/agent-skills/AgentSkillsTab";
import { resolveAgentEnvironment } from "@/pages/Agents";
import { awsAgentCoreApi } from "@/api/aws-agentcore";
import { agentsApi } from "@/api/agents";
import { storageBackendsApi } from "@/api/storage-backends";
import * as companyContextModule from "@/context/CompanyContext";
import { ToastProvider } from "@/context/ToastContext";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "33333333-3333-4333-8333-333333333333";
const CONN_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";
const RUNTIME_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands_triage-abc123";

function makeAwsRuntimeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-aws-1",
    companyId: COMPANY_ID,
    name: "Strands Triage",
    urlKey: "strands-triage",
    role: "engineer",
    title: null,
    icon: null,
    status: "active",
    reportsTo: null,
    capabilities: "AWS Strands triage agent",
    adapterType: "paperclip_runner",
    adapterConfig: {
      provider: "aws_agentcore",
      agentCoreMode: "runtime",
      connectionId: CONN_ID,
      runtimeArn: RUNTIME_ARN,
      agentCoreAgentName: "strands_triage",
      agentCoreProtocol: "invocations",
      enablePaperclipMcp: true,
      agentCoreConsoleUrl:
        "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes/strands_triage-abc123",
      maxEstimatedSessionCostUsd: 5,
    },
    defaultEnvironmentId: null,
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

describe("AWS Bedrock & AgentCore UI — Hire flow, Step 1 cleanliness, roster placement, and BYO storage card", () => {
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

  it("discovers AgentCore Runtimes, prefers enabled connections without raw UUID prefixes, renders zero MCP toggles, and hires with always-on Paperclip MCP", async () => {
    const STALE_CONN_ID = "deadbeef-1111-4111-8111-111111111111";
    vi.spyOn(awsAgentCoreApi, "listConnections").mockResolvedValue({
      connections: [
        {
          id: STALE_CONN_ID,
          grantId: "99999999-9999-4999-8999-999999999999",
          companyId: COMPANY_ID,
          name: "Company AWS Prod",
          ownership: "shared",
          status: "needs_attention",
          enabled: false,
          region: "us-east-1",
          accountId: "123456789012",
          openAiBaseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
          consoleUrl:
            "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes",
          authMode: "iam_role_oidc",
          roleArn: "arn:aws:iam::123456789012:role/paperclip-aws-stale",
          hasS3Storage: false,
          hasByoEks: false,
          hasEfs: false,
          models: [],
        },
        {
          id: CONN_ID,
          grantId: GRANT_ID,
          companyId: COMPANY_ID,
          name: "Company AWS Prod",
          ownership: "shared",
          status: "connected",
          enabled: true,
          region: "us-east-1",
          accountId: "123456789012",
          openAiBaseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
          consoleUrl:
            "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes",
          authMode: "iam_role_oidc",
          roleArn: "arn:aws:iam::123456789012:role/paperclip-aws-agentcore",
          hasS3Storage: true,
          hasByoEks: false,
          hasEfs: false,
          models: [],
        },
      ],
    });
    vi.spyOn(awsAgentCoreApi, "listRuntimes").mockResolvedValue({
      connectionId: CONN_ID,
      region: "us-east-1",
      consoleUrl:
        "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes",
      runtimes: [
        {
          runtimeArn: RUNTIME_ARN,
          runtimeId: "strands_triage-abc123",
          name: "strands_triage",
          displayName: "Strands Triage Runtime",
          description: "Native Strands agent on AgentCore V2.",
          status: "READY",
          activeVersion: "1",
          protocols: ["invocations", "a2a"],
          consoleUrl:
            "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes/strands_triage-abc123",
          skills: ["triage"],
        },
      ],
    });
    vi.spyOn(agentsApi, "list").mockResolvedValue([]);
    const hireSpy = vi.spyOn(agentsApi, "hire").mockResolvedValue({
      agent: makeAwsRuntimeAgent(),
      approval: null,
    });
    const onHired = vi.fn();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    activeRoot = createRoot(container);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HireFromAwsAgentCoreDialog
              open
              companyId={COMPANY_ID}
              setupAgentId="draft-setup-1"
              onClose={() => {}}
              onHired={onHired}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Strands Triage Runtime");
    });

    // Auto-selected enabled CONN_ID over STALE_CONN_ID and never rendered raw UUID fragments
    expect(awsAgentCoreApi.listRuntimes).toHaveBeenCalledWith(
      COMPANY_ID,
      CONN_ID,
      expect.anything(),
    );
    expect(document.body.textContent).not.toContain("deadbe");
    expect(document.body.textContent).not.toContain("111111");

    // Zero Paperclip MCP toggle controls rendered anywhere in the Hire dialog
    expect(document.body.textContent).not.toContain("Paperclip MCP Tools");
    expect(document.body.querySelector('[role="switch"]')).toBeNull();

    const runtimeRadio = Array.from(
      document.body.querySelectorAll('button[role="radio"]'),
    ).find((btn) => btn.textContent?.includes("Strands Triage Runtime")) as
      | HTMLButtonElement
      | undefined;
    expect(runtimeRadio).toBeDefined();
    await act(async () => {
      runtimeRadio!.click();
    });

    const hireButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hire agent",
    );
    expect(hireButton).toBeDefined();
    await act(async () => {
      hireButton!.click();
    });

    await vi.waitFor(() => {
      expect(hireSpy).toHaveBeenCalledTimes(1);
    });

    expect(hireSpy).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        setupAgentId: "draft-setup-1",
        name: "Strands Triage Runtime",
        adapterType: "paperclip_runner",
        adapterConfig: expect.objectContaining({
          provider: "aws_agentcore",
          agentCoreMode: "runtime",
          connectionId: CONN_ID,
          runtimeArn: RUNTIME_ARN,
          agentCoreAgentName: "strands_triage",
          agentCoreProtocol: "invocations",
          enablePaperclipMcp: true,
        }),
      }),
    );
    expect(onHired).toHaveBeenCalledTimes(1);
  });

  it("keeps Step 1 of AgentBasicsDialog free of vendor links and displays AWS AgentCore in roster Environment", async () => {
    vi.spyOn(companyContextModule, "useCompany").mockReturnValue({
      selectedCompanyId: COMPANY_ID,
      selectedCompany: { id: COMPANY_ID, name: "Acme", issuePrefix: "ACM" },
      companies: [],
      loading: false,
      setSelectedCompanyId: vi.fn(),
    } as any);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableAwsAgentcore: true,
      enableAzureFoundry: true,
    } as Partial<InstanceExperimentalSettingsWithManaged>);

    activeRoot = createRoot(container);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <ToastProvider>
                <BreadcrumbProvider>
                  <AgentBasicsDialog
                    open
                    onClose={() => {}}
                    onHireAwsAgentCore={() => {}}
                  />
                </BreadcrumbProvider>
              </ToastProvider>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(document.body.textContent).toContain("Meet your next agent");
    expect(document.body.textContent).not.toContain("Hire from AWS AgentCore");
    expect(document.body.textContent).not.toContain("Hire from Microsoft Foundry");

    // Verify Agents roster displays AWS AgentCore (Provider-hosted) instead of inheriting default environment
    const envDesc = resolveAgentEnvironment(
      makeAwsRuntimeAgent(),
      new Map([
        [
          "sandbox-default",
          {
            id: "sandbox-default",
            name: "Paperclip Sandbox",
            driver: "plugin",
            config: {},
          } as any,
        ],
      ]),
      "sandbox-default",
      "resolved",
    );
    expect(envDesc).toEqual({
      label: "AWS AgentCore",
      detail: "Provider-hosted",
      title: "AWS AgentCore - Provider-hosted",
    });
  });

  it("renders AwsAgentCoreHiredAgentPanel, AwsAgentCoreSkillsNotice on AgentSkillsTab, and gates CompanyByocStorageCard by enableByocStorage", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableByocStorage: false,
    } as Partial<InstanceExperimentalSettingsWithManaged>);

    activeRoot = createRoot(container);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <BreadcrumbProvider>
                <div>
                  <AwsAgentCoreHiredAgentPanel
                    agentCoreAgentName="strands_triage"
                    runtimeArn={RUNTIME_ARN}
                    agentCoreQualifier="DEFAULT"
                    agentCoreProtocol="invocations"
                    maxEstimatedSessionCostUsd={5}
                    companyContextInstructions=""
                    agentCoreConsoleUrl={null}
                    onChangeProtocol={() => {}}
                    onChangeMaxSessionCostUsd={() => {}}
                    onChangeCompanyContextInstructions={() => {}}
                  />
                  <AwsAgentCoreSkillsNotice
                    agentCoreAgentName="strands_triage"
                    runtimeArn={RUNTIME_ARN}
                  />
                  <AgentSkillsTab
                    agent={makeAwsRuntimeAgent()}
                    companyId={COMPANY_ID}
                  />
                  <CompanyByocStorageCard companyId={COMPANY_ID} />
                </div>
              </BreadcrumbProvider>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="aws-agentcore-hired-agent-panel"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="aws-agentcore-skills-notice"]')
        .length,
    ).toBe(2);
    expect(container.textContent).not.toContain("Paperclip MCP Tools");
    // BYOC storage card is hidden when enableByocStorage is false
    expect(
      container.querySelector('[data-testid="company-byoc-storage-card"]'),
    ).toBeNull();

    // Turn enableByocStorage on -> card renders!
    vi.spyOn(storageBackendsApi, "getStatus").mockResolvedValue({
      enabled: true,
      effectiveProvider: "local_disk",
      backend: null,
    });
    await act(async () => {
      queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
        enableByocStorage: true,
      } as Partial<InstanceExperimentalSettingsWithManaged>);
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="company-byoc-storage-card"]'),
      ).not.toBeNull();
    });
  });
});
