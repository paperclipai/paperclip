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

    const customAppearance = { palette: "ocean", expression: "curious" } as any;
    activeRoot = createRoot(container);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HireFromAwsAgentCoreDialog
              open
              companyId={COMPANY_ID}
              setupAgentId="draft-setup-1"
              appearance={customAppearance}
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
        appearance: customAppearance,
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

    // Invalidating queryKeys.aiConnections.all(COMPANY_ID) refreshes the nested AWS AgentCore connections cache
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.aiConnections.all(COMPANY_ID),
      });
    });
    expect(awsAgentCoreApi.listConnections).toHaveBeenCalledTimes(2);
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

  it("CompanyByocStorageCard probes edited draft settings, resets drafts on company switch, hides on 403, and renders alert + Retry on 500", async () => {
    const OTHER_COMPANY_ID = "44444444-4444-4444-8444-444444444444";
    const FORBIDDEN_COMPANY_ID = "55555555-5555-4555-8555-555555555555";
    const ERROR_COMPANY_ID = "66666666-6666-4666-8666-666666666666";

    const getStatusSpy = vi
      .spyOn(storageBackendsApi, "getStatus")
      .mockImplementation(async (cid) => {
        if (cid === COMPANY_ID) {
          return {
            enabled: true,
            effectiveProvider: "s3",
            backend: {
              id: "backend-company-a",
              companyId: COMPANY_ID,
              provider: "s3",
              status: "active",
              fallbackReadDefault: true,
              config: {
                bucket: "saved-company-a-bucket",
                region: "us-east-1",
                endpoint: null,
                forcePathStyle: false,
                keyPrefix: "prefix-a",
              },
              configuredCredentials: {
                hasAccessKeyId: true,
                hasSecretAccessKey: true,
                hasSessionToken: false,
              },
              lastProbedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          };
        }
        if (cid === OTHER_COMPANY_ID) {
          return {
            enabled: true,
            effectiveProvider: "local_disk",
            backend: null,
          };
        }
        if (cid === FORBIDDEN_COMPANY_ID) {
          throw Object.assign(new Error("Forbidden"), { status: 403 });
        }
        throw Object.assign(new Error("Storage status failed"), { status: 500 });
      });

    const probeSpy = vi.spyOn(storageBackendsApi, "probe").mockResolvedValue({
      ok: true,
      provider: "s3",
      objectKey: "prefix-a/_probe.txt",
      probedAt: "2026-01-01T00:00:00.000Z",
      latencyMs: 42,
      verifiedSha256: "abcdef0123456789abcdef0123456789",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableByocStorage: true,
    } as Partial<InstanceExperimentalSettingsWithManaged>);

    const renderForCompany = async (cid: string) => {
      await act(async () => {
        activeRoot!.render(
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <CompanyByocStorageCard companyId={cid} />
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
    };

    activeRoot = createRoot(container);
    await renderForCompany(COMPANY_ID);

    await vi.waitFor(() => {
      const bucketInput = container.querySelector(
        'input[aria-label="S3 bucket"]',
      ) as HTMLInputElement | null;
      expect(bucketInput?.value).toBe("saved-company-a-bucket");
    });

    // Edit bucket draft and click "Test storage" -> must probe edited draft, NOT empty {}
    const bucketInput = container.querySelector(
      'input[aria-label="S3 bucket"]',
    ) as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeSetter?.call(bucketInput, "edited-draft-bucket");
      bucketInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(bucketInput.value).toBe("edited-draft-bucket");

    const testBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Test storage"),
    )!;
    await act(async () => {
      testBtn.click();
    });

    await vi.waitFor(() => {
      expect(probeSpy).toHaveBeenCalledWith(
        COMPANY_ID,
        expect.objectContaining({
          provider: "s3",
          config: expect.objectContaining({
            bucket: "edited-draft-bucket",
            region: "us-east-1",
            keyPrefix: "prefix-a",
          }),
        }),
      );
      expect(container.textContent).toContain("Verified read/write round-trip");
    });

    // Editing any tested field immediately clears stale "Verified read/write round-trip" status
    await act(async () => {
      nativeSetter?.call(bucketInput, "untested-changed-bucket");
      bucketInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).not.toContain("Verified read/write round-trip");
    await act(async () => {
      nativeSetter?.call(bucketInput, "edited-draft-bucket");
      bucketInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Verified read/write round-trip");

    // Entering only one S3 credential field disables Save/Test and warns instead of silently discarding
    const accessKeyInput = container.querySelector(
      'input[aria-label="S3 Access Key ID"]',
    ) as HTMLInputElement;
    await act(async () => {
      nativeSetter?.call(accessKeyInput, "AKIA_PARTIAL_ONLY");
      accessKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain(
      "Enter both Access Key ID and Secret Access Key",
    );
    const saveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save storage"),
    )!;
    expect(saveBtn.disabled).toBe(true);
    await act(async () => {
      nativeSetter?.call(accessKeyInput, "");
      accessKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Toggling path-style S3 addressing and saving a changed bucket requires explicit location-change confirmation
    const upsertSpy = vi
      .spyOn(storageBackendsApi, "upsert")
      .mockResolvedValue({
        enabled: true,
        effectiveProvider: "s3",
        backend: {
          id: "backend-company-a",
          companyId: COMPANY_ID,
          provider: "s3",
          status: "active",
          fallbackReadDefault: true,
          config: {
            bucket: "edited-draft-bucket",
            region: "us-east-1",
            endpoint: null,
            forcePathStyle: true,
            keyPrefix: "prefix-a",
          },
          configuredCredentials: {
            hasAccessKeyId: true,
            hasSecretAccessKey: true,
            hasSessionToken: false,
          },
          lastProbedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    const pathStyleToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'),
    )[0]!;
    await act(async () => {
      pathStyleToggle.click();
    });
    await act(async () => {
      saveBtn.click();
    });
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "Changing storage location does not move existing BYO files",
    );
    const confirmLocationBtn = Array.from(
      container.querySelectorAll("button"),
    ).find(
      (b) => b.textContent?.trim() === "Confirm storage location change",
    )!;
    await act(async () => {
      confirmLocationBtn.click();
    });
    await vi.waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith(
        COMPANY_ID,
        expect.objectContaining({
          provider: "s3",
          config: expect.objectContaining({
            bucket: "edited-draft-bucket",
            forcePathStyle: true,
          }),
        }),
      );
    });

    // Clicking "Reset to default storage" requires explicit warning confirmation before removing
    const removeSpy = vi
      .spyOn(storageBackendsApi, "remove")
      .mockResolvedValue({ deleted: true });
    const resetBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Reset to default storage",
    )!;
    await act(async () => {
      resetBtn.click();
    });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "Existing files in BYO storage are not migrated automatically",
    );
    const confirmResetBtn = Array.from(
      container.querySelectorAll("button"),
    ).find((b) => b.textContent?.trim() === "Confirm reset to default storage")!;
    await act(async () => {
      confirmResetBtn.click();
    });
    await vi.waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith(COMPANY_ID);
    });

    // Switch companyId to OTHER_COMPANY_ID (no saved backend) -> drafts and probe status reset!
    await renderForCompany(OTHER_COMPANY_ID);
    await vi.waitFor(() => {
      const switchedBucket = container.querySelector(
        'input[aria-label="S3 bucket"]',
      ) as HTMLInputElement | null;
      expect(switchedBucket?.value).toBe("");
    });
    expect(container.textContent).not.toContain("Verified read/write round-trip");

    // Switch to FORBIDDEN_COMPANY_ID (403) -> card hides completely
    await renderForCompany(FORBIDDEN_COMPANY_ID);
    await vi.waitFor(() => {
      expect(getStatusSpy).toHaveBeenCalledWith(
        FORBIDDEN_COMPANY_ID,
        expect.anything(),
      );
      expect(
        container.querySelector('[data-testid="company-byoc-storage-card"]'),
      ).toBeNull();
    });

    // Switch to ERROR_COMPANY_ID (500) -> card renders error alert + Retry button
    await renderForCompany(ERROR_COMPANY_ID);
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();
  });

  it("CompanyByocStorageCard preserves disabled status on unrelated saves, locks fields during save, and requires explicit Enable storage", async () => {
    vi.spyOn(storageBackendsApi, "getStatus").mockResolvedValue({
      enabled: true,
      effectiveProvider: "local_disk",
      backend: {
        id: "backend-disabled",
        companyId: COMPANY_ID,
        provider: "s3",
        status: "disabled",
        fallbackReadDefault: true,
        config: {
          bucket: "disabled-company-bucket",
          region: "us-east-1",
          endpoint: null,
          forcePathStyle: false,
          keyPrefix: "archive",
        },
        configuredCredentials: {
          hasAccessKeyId: true,
          hasSecretAccessKey: true,
          hasSessionToken: false,
        },
        lastProbedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    let resolveSave!: (value: any) => void;
    const upsertSpy = vi
      .spyOn(storageBackendsApi, "upsert")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSave = resolve;
          }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableByocStorage: true,
    } as Partial<InstanceExperimentalSettingsWithManaged>);

    activeRoot = createRoot(container);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanyByocStorageCard companyId={COMPANY_ID} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("AWS S3 disabled");
    });

    // Toggle fallbackReadDefault and click Save storage -> keeps status: "disabled" and locks fields while saving
    const switches = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'),
    );
    const fallbackToggle = switches[1]!;
    await act(async () => {
      fallbackToggle.click();
    });

    const saveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save storage"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(upsertSpy).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        provider: "s3",
        status: "disabled",
        fallbackReadDefault: false,
      }),
    );
    const bucketInput = container.querySelector(
      'input[aria-label="S3 bucket"]',
    ) as HTMLInputElement;
    expect(bucketInput.disabled).toBe(true);

    await act(async () => {
      resolveSave({
        enabled: true,
        effectiveProvider: "local_disk",
        backend: {
          id: "backend-disabled",
          companyId: COMPANY_ID,
          provider: "s3",
          status: "disabled",
          fallbackReadDefault: false,
          config: {
            bucket: "disabled-company-bucket",
            region: "us-east-1",
            endpoint: null,
            forcePathStyle: false,
            keyPrefix: "archive",
          },
          configuredCredentials: {
            hasAccessKeyId: true,
            hasSecretAccessKey: true,
            hasSessionToken: false,
          },
          lastProbedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    });

    await vi.waitFor(() => {
      expect(bucketInput.disabled).toBe(false);
    });

    // Explicit "Enable storage" action sends status: "active"
    upsertSpy.mockResolvedValueOnce({
      enabled: true,
      effectiveProvider: "s3",
      backend: {
        id: "backend-disabled",
        companyId: COMPANY_ID,
        provider: "s3",
        status: "active",
        fallbackReadDefault: false,
        config: {
          bucket: "disabled-company-bucket",
          region: "us-east-1",
          endpoint: null,
          forcePathStyle: false,
          keyPrefix: "archive",
        },
        configuredCredentials: {
          hasAccessKeyId: true,
          hasSecretAccessKey: true,
          hasSessionToken: false,
        },
        lastProbedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const enableBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Enable storage",
    )!;
    expect(enableBtn).toBeDefined();
    await act(async () => {
      enableBtn.click();
    });
    await vi.waitFor(() => {
      expect(upsertSpy).toHaveBeenLastCalledWith(
        COMPANY_ID,
        expect.objectContaining({
          provider: "s3",
          status: "active",
        }),
      );
    });
  });

  it("HireFromAwsAgentCoreDialog defaults protocol to a2a and omits invocations when runtime only advertises a2a", async () => {
    vi.spyOn(awsAgentCoreApi, "listConnections").mockResolvedValue({
      connections: [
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
          hasS3Storage: false,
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
          runtimeId: "a2a_only-abc123",
          name: "a2a_only",
          displayName: "A2A Only Runtime",
          description: "A2A v1.0 only agent.",
          status: "READY",
          activeVersion: "1",
          protocols: ["a2a"],
          consoleUrl:
            "https://us-east-1.console.aws.amazon.com/bedrock-agentcore/home?region=us-east-1#/runtimes/a2a_only-abc123",
          skills: [],
        },
      ],
    });
    vi.spyOn(agentsApi, "list").mockResolvedValue([]);
    const hireSpy = vi.spyOn(agentsApi, "hire").mockResolvedValue({
      agent: makeAwsRuntimeAgent(),
      approval: null,
    });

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
              onClose={() => {}}
              onHired={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("A2A Only Runtime");
    });

    const runtimeRadio = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    ).find((btn) => btn.textContent?.includes("A2A Only Runtime"))!;
    await act(async () => {
      runtimeRadio.click();
    });

    expect(document.body.textContent).toContain("A2A v1.0 (Agent-to-Agent)");

    const hireButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Hire agent",
    )!;
    await act(async () => {
      hireButton.click();
    });

    await vi.waitFor(() => {
      expect(hireSpy).toHaveBeenCalledWith(
        COMPANY_ID,
        expect.objectContaining({
          adapterConfig: expect.objectContaining({
            agentCoreProtocol: "a2a",
            enablePaperclipMcp: false,
          }),
        }),
      );
    });
  });
});
