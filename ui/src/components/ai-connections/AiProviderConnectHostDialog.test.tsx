// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionBinding } from "@paperclipai/shared";
import {
  AI_PROVIDER_CONNECT_EVENT,
  AiProviderConnectHostDialog,
  type ConnectAiProviderEventDetail,
} from "./AiProviderConnectHostDialog";

const mockAdaptersList = vi.fn();
const mockAiConnectionsList = vi.fn();
const mockAgentsList = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAgentsResetSession = vi.fn();
const mockAgentsAdapterModels = vi.fn();
const mockIssuesListAll = vi.fn();
const mockIssuesRetryTask = vi.fn();

let mockIsCloud = false;
const mockIsCloudHarnessAllowed = vi.fn(() => true);
const mockIsCloudRunnerProviderAllowed = vi.fn(() => true);

vi.mock("@/api/adapters", () => ({
  adaptersApi: {
    list: (...args: unknown[]) => mockAdaptersList(...args),
  },
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => mockAiConnectionsList(...args),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    update: (...args: unknown[]) => mockAgentsUpdate(...args),
    resetSession: (...args: unknown[]) => mockAgentsResetSession(...args),
    adapterModels: (...args: unknown[]) => mockAgentsAdapterModels(...args),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAll: (...args: unknown[]) => mockIssuesListAll(...args),
    retryTask: (...args: unknown[]) => mockIssuesRetryTask(...args),
  },
}));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => (mockIsCloud ? { status: "ok", features: { managedRuntime: true } } : null),
}));

vi.mock("@/hooks/useHarnessPolicy", () => ({
  useHarnessPolicy: () => ({
    isCloudHarnessAllowed: mockIsCloudHarnessAllowed,
    isCloudRunnerProviderAllowed: mockIsCloudRunnerProviderAllowed,
  }),
}));

let capturedCredentialProps: {
  companyId?: string;
  provider?: string;
  environmentId?: string;
  loginAgentId?: string;
  agentIds?: string[];
  ownership?: string;
  onOtherModels?: () => void;
  onComplete?: (result: { connectionId: string; grantId: string; method: "subscription" | "api_key" }) => void;
} = {};

let capturedGatewayProps: {
  companyId?: string;
  agentId?: string;
  environmentId?: string;
} = {};

let credentialMountCount = 0;

vi.mock("./AiConnectionCredentialStep", () => ({
  AiConnectionCredentialStep: (props: typeof capturedCredentialProps) => {
    capturedCredentialProps = props;
    const [mountNumber] = useState(() => ++credentialMountCount);
    return (
      <div data-testid="mock-credential-step" data-mount-number={String(mountNumber)} data-provider={props.provider}>
        <button
          type="button"
          onClick={() =>
            props.onComplete?.({
              connectionId: "conn-new-1",
              grantId: "grant-new-1",
              method: "subscription",
            })
          }
        >
          Complete Auth
        </button>
        <button type="button" onClick={() => props.onOtherModels?.()}>
          Other Models
        </button>
      </div>
    );
  },
}));

vi.mock("../onboarding/OnboardingGatewaySetup", () => ({
  OnboardingCloudProviderSetup: (props: {
    companyId: string;
    agentId?: string;
    environmentId?: string;
    onComplete: (binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>) => void;
  }) => {
    capturedGatewayProps = props;
    return (
      <button
        type="button"
        data-testid="mock-gateway-setup"
        onClick={() =>
          props.onComplete({
            provider: "openrouter",
            method: "api_key",
            mode: "shared",
            connectionId: "conn-gw-1",
            grantId: "grant-gw-1",
          })
        }
      >
        Use Microsoft Foundry, Bedrock, or another model gateway
      </button>
    );
  },
}));

vi.mock("./AiProviderSetup", () => ({
  AiProviderSetup: () => <div data-testid="mock-fallback-provider-setup" />,
}));

describe("AiProviderConnectHostDialog", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    capturedCredentialProps = {};
    capturedGatewayProps = {};
    credentialMountCount = 0;
    mockIsCloud = false;
    mockIsCloudHarnessAllowed.mockReturnValue(true);
    mockIsCloudRunnerProviderAllowed.mockReturnValue(true);
    mockAgentsList.mockResolvedValue([
      {
        id: "agent-1",
        companyId: "company-1",
        name: "Ada",
        status: "idle",
        defaultEnvironmentId: "env-agent-1",
        adapterConfig: {
          provider: "opencode",
          model: "paperclip/default",
          instructionsBundleMode: "managed",
          instructionsFilePath: "/workspace/AGENTS.md",
          cwd: "/repo",
        },
        runtimeConfig: {
          heartbeat: { enabled: true },
          aiConnection: {
            connectionId: "conn-starter",
            grantId: "grant-starter",
            provider: "openrouter",
            method: "api_key",
            mode: "shared",
          },
        },
      },
    ]);
    mockAgentsUpdate.mockResolvedValue({ id: "agent-1" });
    mockAgentsResetSession.mockResolvedValue(undefined);
    mockIssuesListAll.mockResolvedValue([]);
    mockIssuesRetryTask.mockResolvedValue({
      requestId: "req-1",
      accepted: true,
      stale: false,
      presentation: null,
    });
    mockAgentsAdapterModels.mockResolvedValue([
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    ]);
    mockAdaptersList.mockResolvedValue([
      { type: "claude_local", loaded: true, disabled: false },
      { type: "codex_local", loaded: true, disabled: false },
      { type: "grok_local", loaded: true, disabled: false },
      {
        type: "paperclip_runner",
        loaded: true,
        disabled: false,
        supportedRunners: ["paperclip"],
        supportedAdapters: ["claude_local", "codex_local", "grok_local", "antigravity_runtime"],
      },
    ]);
    mockAiConnectionsList.mockResolvedValue({
      canManageConnections: true,
      connections: [],
      pluginProviders: [],
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    vi.clearAllMocks();
  });

  async function flushQueries() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  function renderDialog() {
    return act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiProviderConnectHostDialog />
        </QueryClientProvider>,
      );
    });
  }

  it("reuses Step 2 ModelSourceTiles + AiConnectionCredentialStep on paperclip:connect-ai-provider and runs onConnected", async () => {
    await renderDialog();
    expect(document.body.querySelector("[role='radiogroup']")).toBeNull();

    const onConnected = vi.fn(async () => ({
      title: "Model provider connected",
      description: "Updated Ada to use your new model provider.",
    }));
    const onClose = vi.fn();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            title: "Connect a model",
            description: "Paperclip works with your subscription or API keys.",
            agentIds: ["agent-1"],
            onConnected,
            onClose,
          },
        }),
      );
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Connect a model");
    expect(document.body.textContent).toContain("Claude");
    expect(document.body.textContent).toContain("OpenAI");
    expect(document.body.textContent).toContain("Antigravity");
    // Dialog header should not render a boxed Sparkles icon next to the title.
    const dialogTitle = document.body.querySelector("[role='dialog'] h2");
    expect(dialogTitle?.parentElement?.querySelector("svg")).toBeNull();
    expect(mockAdaptersList).toHaveBeenCalledWith(
      {
        companyId: "company-1",
        environmentId: "env-agent-1",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(document.body.querySelector("[data-testid='mock-gateway-setup']")).not.toBeNull();
    expect(capturedGatewayProps.agentId).toBe("agent-1");
    expect(capturedGatewayProps.environmentId).toBe("env-agent-1");

    // Pick Claude tile -> transitions to AiConnectionCredentialStep (ProviderAuthStep).
    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    expect(claudeTile).toBeDefined();
    await act(async () => {
      claudeTile!.click();
    });

    expect(document.body.querySelector("[data-testid='mock-credential-step']")).not.toBeNull();
    expect(capturedCredentialProps.companyId).toBe("company-1");
    expect(capturedCredentialProps.provider).toBe("anthropic");
    expect(capturedCredentialProps.environmentId).toBe("env-agent-1");
    expect(capturedCredentialProps.loginAgentId).toBe("agent-1");
    expect(capturedCredentialProps.ownership).toBe("shared");
    // Must not pass onOtherModels (no "Other Models" tile); top-left Back button returns to provider tiles.
    expect(capturedCredentialProps.onOtherModels).toBeUndefined();
    const backBtn = Array.from(document.body.querySelectorAll("[role='dialog'] button")).find(
      (b) => b.textContent?.trim() === "Back",
    ) as HTMLButtonElement | undefined;
    expect(backBtn).toBeDefined();
    await act(async () => {
      backBtn!.click();
    });
    expect(document.body.querySelector("[data-testid='mock-credential-step']")).toBeNull();
    expect(document.body.querySelector("button[role='radio']")).not.toBeNull();
    const claudeTileAgain = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      claudeTileAgain!.click();
    });
    expect(document.body.querySelector("[data-testid='mock-credential-step']")).not.toBeNull();

    const completeBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Auth"),
    );
    await act(async () => {
      completeBtn!.click();
    });

    expect(onConnected).toHaveBeenCalledWith({
      provider: "anthropic",
      method: "subscription",
      mode: "shared",
      connectionId: "conn-new-1",
      grantId: "grant-new-1",
    });
    expect(document.body.textContent).toContain("Model provider connected");
    expect(document.body.textContent).toContain("Updated Ada to use your new model provider.");

    const doneBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Done",
    );
    await act(async () => {
      doneBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("[role='dialog']")).toBeNull();
  });

  it("supports connecting via OnboardingCloudProviderSetup and retries onConnected failures", async () => {
    await renderDialog();

    let attempts = 0;
    const onConnected = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Temporary network error");
      }
      return { title: "Recovered" };
    });

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            onConnected,
          },
        }),
      );
    });
    await flushQueries();

    const gatewayBtn = document.body.querySelector("[data-testid='mock-gateway-setup']") as HTMLButtonElement;
    await act(async () => {
      gatewayBtn.click();
    });

    expect(document.body.textContent).toContain("Could not finish updating your agent");
    expect(document.body.textContent).toContain("Temporary network error");

    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    await act(async () => {
      retryBtn!.click();
    });

    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Recovered");
  });

  it("ignores stale onComplete callbacks from an unmounted or replaced request", async () => {
    await renderDialog();

    const firstOnConnected = vi.fn(async () => ({ title: "Stale completion" }));
    const secondOnConnected = vi.fn(async () => ({ title: "Fresh completion" }));

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            title: "First request",
            onConnected: firstOnConnected,
          },
        }),
      );
    });
    await flushQueries();
    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement;
    await act(async () => {
      claudeTile.click();
    });
    const staleOnComplete = capturedCredentialProps.onComplete;

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-2",
            title: "Second request",
            onConnected: secondOnConnected,
          },
        }),
      );
    });

    await act(async () => {
      staleOnComplete?.({
        connectionId: "conn-stale",
        grantId: "grant-stale",
        method: "api_key",
      });
    });

    expect(firstOnConnected).not.toHaveBeenCalled();
    expect(secondOnConnected).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Second request");
  });

  it("waits for connection permissions before rendering Step 2 tiles and retries when loading permissions fails", async () => {
    let resolveAccounts!: (value: unknown) => void;
    mockAiConnectionsList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAccounts = resolve;
        }),
    );

    await renderDialog();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
          },
        }),
      );
    });
    await flushQueries();

    // Must remain in loading state while accountsQuery is pending so sign-in cannot start with stale personal ownership.
    expect(document.body.querySelector("[role='status']")).not.toBeNull();
    expect(document.body.querySelector("button[role='radio']")).toBeNull();

    resolveAccounts({
      canManageConnections: true,
      connections: [],
      pluginProviders: [],
    });
    await flushQueries();

    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    expect(claudeTile).toBeDefined();
    await act(async () => {
      claudeTile!.click();
    });
    expect(capturedCredentialProps.ownership).toBe("shared");

    // Verify error + retry recovery when accountsQuery fails.
    mockAiConnectionsList
      .mockRejectedValueOnce(new Error("Permissions endpoint offline"))
      .mockResolvedValueOnce({
        canManageConnections: true,
        connections: [],
        pluginProviders: [],
      });

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-2",
          },
        }),
      );
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Could not load model connection permissions");
    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Claude");
  });

  it("shows Antigravity via paperclip_runner availability and hides it when runner or cloud policy disallows it", async () => {
    await renderDialog();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
          },
        }),
      );
    });
    await flushQueries();

    // Selecting Antigravity transitions into AiConnectionCredentialStep with provider="google".
    const antigravityTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Antigravity"),
    ) as HTMLButtonElement | undefined;
    expect(antigravityTile).toBeDefined();
    await act(async () => {
      antigravityTile!.click();
    });
    expect(capturedCredentialProps.provider).toBe("google");

    // When Cloud policy disallows antigravity, hide the tile even if paperclip_runner is loaded.
    mockIsCloud = true;
    mockIsCloudRunnerProviderAllowed.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-2",
          },
        }),
      );
    });
    await flushQueries();
    expect(
      Array.from(document.body.querySelectorAll("button[role='radio']")).some((b) =>
        b.textContent?.includes("Antigravity"),
      ),
    ).toBe(false);
    expect(mockIsCloudRunnerProviderAllowed).toHaveBeenCalledWith("antigravity");

    // When paperclip_runner omits antigravity_runtime from supportedAdapters, hide the tile.
    mockIsCloud = false;
    mockAdaptersList.mockResolvedValueOnce([
      { type: "claude_local", loaded: true, disabled: false },
      {
        type: "paperclip_runner",
        loaded: true,
        disabled: false,
        supportedRunners: ["paperclip"],
        supportedAdapters: ["claude_local"],
      },
    ]);
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-3",
          },
        }),
      );
    });
    await flushQueries();
    expect(
      Array.from(document.body.querySelectorAll("button[role='radio']")).some((b) =>
        b.textContent?.includes("Antigravity"),
      ),
    ).toBe(false);
  });

  it("shows an error with retry instead of offering unchecked providers when scoped adapter discovery fails", async () => {
    mockAdaptersList
      .mockRejectedValueOnce(new Error("Environment offline"))
      .mockResolvedValueOnce([
        { type: "claude_local", loaded: true, disabled: false },
        {
          type: "paperclip_runner",
          loaded: true,
          disabled: false,
          supportedRunners: ["paperclip"],
          supportedAdapters: ["claude_local", "antigravity_runtime"],
        },
      ]);

    await renderDialog();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
          },
        }),
      );
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Could not check available model providers");
    expect(document.body.querySelector("button[role='radio']")).toBeNull();

    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Claude");
    expect(document.body.textContent).toContain("Antigravity");
  });

  it("applies connected providers to target agents using the shared New Agent config builder when applyToAgents is true", async () => {
    await renderDialog();

    const onConnected = vi.fn(async (_binding, applyResult) => ({
      title: "Model provider connected",
      description: `Updated ${applyResult?.migratedAgentNames.join(", ")}`,
    }));

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
            applyToAgents: true,
            onlyIfConnectionId: "conn-starter",
            onConnected,
          },
        }),
      );
    });
    await flushQueries();

    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    expect(claudeTile).toBeDefined();
    await act(async () => {
      claudeTile!.click();
    });

    const completeBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Auth"),
    );
    await act(async () => {
      completeBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsUpdate).toHaveBeenCalledTimes(1);
    const [agentId, patch, companyId] = mockAgentsUpdate.mock.calls[0]!;
    expect(agentId).toBe("agent-1");
    expect(companyId).toBe("company-1");
    expect(patch.adapterType).toBe("claude_local");
    expect(patch.runner).toBe("auto");
    expect(patch.adapterConfig.model).toBe("");
    expect(patch.adapterConfig.cwd).toBe("/repo");
    expect(patch.adapterConfig.instructionsBundleMode).toBeUndefined();
    expect(patch.adapterConfig.instructionsFilePath).toBeUndefined();
    expect(patch.runtimeConfig.aiConnection).toEqual({
      provider: "anthropic",
      method: "subscription",
      mode: "shared",
      connectionId: "conn-new-1",
      grantId: "grant-new-1",
    });
    expect(mockAgentsResetSession).toHaveBeenCalledWith("agent-1", null, "company-1");
    expect(onConnected).toHaveBeenCalledWith(
      {
        provider: "anthropic",
        method: "subscription",
        mode: "shared",
        connectionId: "conn-new-1",
        grantId: "grant-new-1",
      },
      {
        applied: true,
        migratedCount: 1,
        migratedAgentNames: ["Ada"],
        failedAgents: [],
      },
    );
    expect(document.body.textContent).toContain("Updated Ada");

    // Verify Antigravity migration via the same shared New Agent builder uses
    // paperclip_runner + acpx/antigravity + discovered model.
    mockAgentsUpdate.mockClear();
    mockAgentsResetSession.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
            applyToAgents: true,
            onlyIfConnectionId: "conn-starter",
          },
        }),
      );
    });
    await flushQueries();

    const antigravityTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Antigravity"),
    ) as HTMLButtonElement | undefined;
    expect(antigravityTile).toBeDefined();
    await act(async () => {
      antigravityTile!.click();
    });
    const antigravityCompleteBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Auth"),
    );
    await act(async () => {
      antigravityCompleteBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsUpdate).toHaveBeenCalledTimes(1);
    const [, agPatch] = mockAgentsUpdate.mock.calls[0]!;
    expect(agPatch.adapterType).toBe("paperclip_runner");
    expect(agPatch.adapterConfig).toMatchObject({
      provider: "acpx",
      acpxAgent: "antigravity",
      acpxPermissionMode: "approve-all",
      lifecycleMode: "per_turn",
      model: "gemini-3.8-flash-low",
      cwd: "/repo",
    });
  });

  it("clears stripped provider env with env: {} and respects routing.harnesses for plugin connections", async () => {
    const { buildAgentUpdateForAiBinding } = await import("../new-agent/agent-basics-config");

    // When an agent's env contains only old routing/credential keys, emit env: {}
    // so PATCH /api/agents/:id does not carry over the old OPENAI_BASE_URL.
    const clearedEnvPatch = await buildAgentUpdateForAiBinding({
      companyId: "company-1",
      agent: {
        defaultEnvironmentId: "env-1",
        adapterConfig: {
          provider: "opencode",
          model: "paperclip/default",
          env: {
            OPENAI_BASE_URL: { type: "plain", value: "https://old.example/v1" },
            OPENAI_API_KEY: { type: "plain", value: "sk-old" },
          },
        },
        runtimeConfig: {},
      },
      binding: {
        provider: "anthropic",
        method: "subscription",
        mode: "shared",
        connectionId: "conn-anthropic",
        grantId: "grant-anthropic",
      },
    });
    expect(clearedEnvPatch.adapterType).toBe("claude_local");
    expect(clearedEnvPatch.adapterConfig.env).toEqual({});

    // Plugin connections declaring harnesses: ["hermes_local"] must select hermes_local
    // instead of assuming every chat provider supports opencode_local.
    const pluginPatch = await buildAgentUpdateForAiBinding({
      companyId: "company-1",
      agent: {
        defaultEnvironmentId: "env-1",
        adapterConfig: { model: "paperclip/default" },
        runtimeConfig: {},
      },
      binding: {
        provider: "openrouter",
        method: "api_key",
        mode: "shared",
        connectionId: "conn-plugin",
        grantId: "grant-plugin",
      },
      connectionSummary: {
        routing: {
          kind: "plugin",
          pluginKey: "example.hermes-provider",
          protocol: "chat",
          auth: "bearer",
          harnesses: ["hermes_local"],
          models: [{ id: "hermes/default" }],
        },
      },
    });
    expect(pluginPatch.adapterType).toBe("hermes_local");
    expect(pluginPatch.adapterConfig.model).toBe("hermes/default");

    // Switching from Codex with provider-owned fields (command, extraArgs) to
    // OpenRouter drops provider-owned settings while preserving shared keys (cwd).
    const openRouterPatch = await buildAgentUpdateForAiBinding({
      companyId: "company-1",
      agent: {
        defaultEnvironmentId: "env-1",
        adapterConfig: {
          command: "codex",
          extraArgs: ["--foo"],
          cwd: "/repo",
          model: "gpt-6-luna",
        },
        runtimeConfig: {},
      },
      binding: {
        provider: "openrouter",
        method: "api_key",
        mode: "shared",
        connectionId: "conn-or",
        grantId: "grant-or",
      },
    });
    expect(openRouterPatch.adapterType).toBe("opencode_local");
    expect(openRouterPatch.adapterConfig.cwd).toBe("/repo");
    expect(openRouterPatch.adapterConfig.command).toBeUndefined();
    expect(openRouterPatch.adapterConfig.extraArgs).toBeUndefined();
  });

  it("reuses the already-applied agent result when retrying a failed onConnected callback", async () => {
    await renderDialog();

    let attempts = 0;
    const onConnected = vi.fn(async (_binding, applyResult) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Transient refresh failure");
      }
      return {
        title: "Model provider connected",
        description: `Recovered ${applyResult?.migratedAgentNames.join(", ")}`,
      };
    });

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
            applyToAgents: true,
            onlyIfConnectionId: "conn-starter",
            onConnected,
          },
        }),
      );
    });
    await flushQueries();

    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      claudeTile!.click();
    });
    const completeBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Auth"),
    );
    await act(async () => {
      completeBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsUpdate).toHaveBeenCalledTimes(1);
    expect(mockAgentsResetSession).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Transient refresh failure");

    // Simulate the agent now being on the new connection; Retry must reuse the
    // saved apply result without re-updating or losing the migrated agent list.
    mockAgentsList.mockResolvedValue([
      {
        id: "agent-1",
        companyId: "company-1",
        name: "Ada",
        status: "idle",
        runtimeConfig: { aiConnection: { connectionId: "conn-new-1" } },
      },
    ]);
    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    await act(async () => {
      retryBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsUpdate).toHaveBeenCalledTimes(1);
    expect(mockAgentsResetSession).toHaveBeenCalledTimes(1);
    expect(onConnected).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionId: "conn-new-1" }),
      {
        applied: true,
        migratedCount: 1,
        migratedAgentNames: ["Ada"],
        failedAgents: [],
      },
    );
    expect(document.body.textContent).toContain("Recovered Ada");
  });
});
