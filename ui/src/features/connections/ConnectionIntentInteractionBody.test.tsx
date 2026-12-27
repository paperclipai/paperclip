// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionIntentInteraction } from "@paperclipai/shared";
import { ConnectionIntentInteractionBody } from "./ConnectionIntentInteractionBody";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  setupOptions: vi.fn(),
  decline: vi.fn(),
  setupFlowProps: vi.fn(),
}));

vi.mock("@/api/connection-intents", () => ({
  connectionIntentsApi: {
    setupOptions: mocks.setupOptions,
    complete: vi.fn(),
    decline: mocks.decline,
    setPhase: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    adoptAiConnection: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    setDefault: vi.fn(),
  },
}));

vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("./ConnectionSetupFlow", () => ({
  ConnectionSetupFlow: (props: Record<string, unknown>) => {
    mocks.setupFlowProps(props);
    return <div data-testid="setup-flow" />;
  },
}));

function buildInteraction(): ConnectionIntentInteraction {
  return {
    id: "intent-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "connection_intent",
    status: "pending",
    title: "Connect GitHub",
    summary: null,
    continuationPolicy: "wake_assignee",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicy: "human_only",
    legacyResolverPolicyAliases: { requested: null, effective: null },
    resolverPolicyProvenance: "explicit",
    effectiveResolverPolicySource: "requested",
    addresseeAgentId: null,
    addresseeUserId: "user-1",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    sourceRunId: "run-1",
    sourceCommentId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    dismissedAt: null,
    dismissedByUserId: null,
    payload: {
      version: 1,
      serviceSlug: "github",
      serviceName: "GitHub",
      requestingAgentId: "agent-1",
      requestingAgentName: "Agent One",
      phase: "requested",
    },
    result: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

describe("ConnectionIntentInteractionBody setup-options caching", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("reuses fresh setup-options across remounts without refetching and invalidates on decline", async () => {
    const interaction = buildInteraction();
    mocks.setupOptions.mockResolvedValue({
      version: 1,
      interaction,
      service: {
        service: "github",
        name: "GitHub",
        description: null,
        logoUrl: null,
        methods: [],
        source: "catalog",
        state: "available",
        connectionId: null,
      },
      existingConnections: [],
      requestedAgentId: "agent-1",
    });
    mocks.decline.mockResolvedValue({
      ...interaction,
      status: "rejected",
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionIntentInteractionBody interaction={interaction} currentUserId="user-1" addresseeLabel="User One" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(mocks.setupOptions).toHaveBeenCalledTimes(1));

    // Unmount and remount within staleTime -> should reuse cache without refetching.
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><div /></QueryClientProvider>);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionIntentInteractionBody interaction={interaction} currentUserId="user-1" addresseeLabel="User One" />
        </QueryClientProvider>,
      );
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(mocks.setupOptions).toHaveBeenCalledTimes(1);

    // Declining must invalidate the setup-options query key.
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const declineButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Not now"),
    );
    expect(declineButton).toBeTruthy();
    await act(async () => {
      declineButton!.click();
    });
    await vi.waitFor(() => expect(mocks.decline).toHaveBeenCalledTimes(1));
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["connection-intent", interaction.id, "setup-options"],
    });
  });

  it("locks setup to the requesting agent and forces a new connection when requestedAgentLowTrust is true", async () => {
    const interaction: ConnectionIntentInteraction = {
      ...buildInteraction(),
      id: "intent-low-trust",
      title: "Connect Plain",
      payload: {
        version: 1,
        serviceSlug: "plain",
        serviceName: "Plain",
        requestingAgentId: "agent-low-trust",
        requestingAgentName: "Plain Support",
        phase: "requested",
      },
    };
    mocks.setupOptions.mockResolvedValue({
      version: 1,
      interaction,
      service: {
        service: "plain",
        name: "Plain",
        description: null,
        logoUrl: null,
        methods: [],
        source: "catalog",
        state: "available",
        connectionId: null,
      },
      existingConnections: [],
      requestedAgentId: "agent-low-trust",
      requestedAgentLowTrust: true,
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionIntentInteractionBody
            interaction={interaction}
            currentUserId="user-1"
            addresseeLabel="User One"
            renderSetup={(props) => {
              mocks.setupFlowProps(props);
              return <div data-testid="setup-flow" />;
            }}
          />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(mocks.setupOptions).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Low-trust agents can’t use company-wide connections");
    });

    const connectButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.trim() === "Connect",
    );
    expect(connectButton).toBeTruthy();
    await act(async () => {
      connectButton!.click();
    });
    await vi.waitFor(() => expect(mocks.setupFlowProps).toHaveBeenCalled());
    const lastProps = mocks.setupFlowProps.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(lastProps).toMatchObject({
      requestedAgentId: "agent-low-trust",
      requiredAgentId: undefined,
      forceNewConnection: true,
    });
  });

  it("renders access-mismatch copy and personal connection actions instead of a dead end", async () => {
    const { connectionIntentsApi } = await import("@/api/connection-intents");
    const { aiConnectionsApi } = await import("@/api/ai-connections");
    const { agentsApi } = await import("@/api/agents");
    const interaction: ConnectionIntentInteraction = {
      ...buildInteraction(),
      id: "intent-ai-mismatch",
      title: "Connect Claude",
      payload: {
        version: 1,
        serviceSlug: "anthropic",
        serviceName: "Anthropic (Claude)",
        purpose: "ai",
        requestingAgentId: "agent-bug-bot",
        requestingAgentName: "Bug Bot",
        phase: "requested",
      },
    };
    mocks.setupOptions.mockResolvedValue({
      version: 1,
      interaction,
      service: {
        service: "anthropic",
        name: "Anthropic (Claude)",
        description: null,
        logoUrl: null,
        methods: [],
        source: "catalog",
        state: "available",
        connectionId: null,
      },
      existingConnections: [],
      requestedAgentId: "agent-bug-bot",
      aiConnection: {
        provider: "anthropic",
        method: "subscription",
        mode: "shared",
        connectionId: "conn-devin",
        grantId: "grant-devin",
      },
      aiAccessMismatch: {
        configuredConnectionName: "Devin Claude",
        canSwitchToResponsibleUserDefault: true,
        availableConnections: [
          {
            id: "conn-dotta",
            grantId: "grant-dotta",
            companyId: "company-1",
            provider: "anthropic",
            method: "subscription",
            name: "My Claude subscription",
            ownership: "personal",
            ownerUserId: "user-1",
            ownerName: "Dotta",
            isDefault: false,
            status: "connected",
          },
        ],
      },
    });
    vi.mocked(aiConnectionsApi.setDefault).mockResolvedValue(undefined as never);
    vi.mocked(connectionIntentsApi.complete).mockResolvedValue({
      ...interaction,
      status: "accepted",
      result: { version: 1, outcome: "connected", connectionId: "conn-dotta" },
    });
    vi.mocked(agentsApi.get).mockResolvedValue({
      id: "agent-bug-bot",
      runtimeConfig: {
        aiConnection: {
          provider: "anthropic",
          method: "subscription",
          mode: "shared",
          connectionId: "conn-devin",
          grantId: "grant-devin",
        },
      },
    } as never);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionIntentInteractionBody interaction={interaction} currentUserId="user-1" addresseeLabel="Dotta" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("You don’t have access to Bug Bot’s");
      expect(container.textContent).not.toContain("authentication required");
    });

    const openButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Use my") && button.textContent?.includes("connection"),
    );
    expect(openButton).toBeTruthy();
    await act(async () => {
      openButton!.click();
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Set My Claude subscription as my default and use");
      expect(container.textContent).toContain("also applies to your other agents that use Responsible user’s default");
      // Without an existing personal default, the switch-agent button is hidden so it cannot fail validation.
      expect(container.textContent).not.toContain("Switch Bug Bot to Responsible user’s default");
    });

    const usePersonalButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Set My Claude subscription as my default and use"),
    );
    await act(async () => {
      usePersonalButton!.click();
    });

    await vi.waitFor(() => {
      expect(aiConnectionsApi.setDefault).toHaveBeenCalledWith("company-1", "grant-dotta");
      expect(connectionIntentsApi.complete).toHaveBeenCalledWith("intent-ai-mismatch", "conn-dotta");
    });
  });
});
