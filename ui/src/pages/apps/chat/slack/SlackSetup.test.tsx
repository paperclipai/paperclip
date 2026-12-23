// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { SlackSetup } from "./SlackSetup";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockPluginSlotMount = vi.hoisted(() => vi.fn());
const mockSlackSetupOptions = vi.hoisted(() => vi.fn());

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
  PluginSlotMount: (props: {
    slot: { id: string; displayName: string };
    componentProps?: Record<string, unknown>;
    fallback?: ReactNode;
  }) => {
    mockPluginSlotMount(props);
    return (
      <div data-testid={`plugin-chat-setup-${props.slot.id}`}>
        {props.slot.displayName}
      </div>
    );
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    slackSetupOptions: (...args: unknown[]) => mockSlackSetupOptions(...args),
    update: vi.fn(),
  },
}));

const mockManagedSlackMount = vi.hoisted(() => vi.fn());
const mockManagedSlackUnmount = vi.hoisted(() => vi.fn());

vi.mock("./ManagedSlackSetup", async () => {
  const React = await import("react");
  return {
    ManagedSlackSetup: () => {
      React.useEffect(() => {
        mockManagedSlackMount();
        return () => mockManagedSlackUnmount();
      }, []);
      return <div data-testid="legacy-managed-slack-setup">Legacy Managed Slack</div>;
    },
  };
});

vi.mock("./OwnSlackAppSetup", () => ({
  OwnSlackAppSetup: () => <div data-testid="own-slack-app-setup">Own Slack App</div>,
}));

function makeEndpoint(method: "managed" | "automatic" = "managed"): ChatEndpoint {
  return {
    id: "7e8e41da-6db0-4d7d-9101-71d3a59f0668",
    companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
    provider: "slack",
    assignedAgentId: "1cd0145a-6159-42b1-943c-33be025d2aec",
    assignedAgentName: "Codie",
    status: "verifying",
    setup: {
      step: "credentials",
      slackSetupMethod: method,
    },
  } as unknown as ChatEndpoint;
}

describe("SlackSetup chatSetupMethod plugin slot", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockSlackSetupOptions.mockResolvedValue({
      defaultMethod: "managed",
      managedAvailable: true,
      workspaces: [],
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderSlackSetup(endpoint: ChatEndpoint) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSaved = vi.fn();
    const onBusy = vi.fn();
    const onSaveExit = vi.fn();
    const onContinue = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlackSetup
            endpoint={endpoint}
            stage="credentials"
            disabled={false}
            autoStart
            reconnect={false}
            saveDetails={vi.fn(async () => {})}
            onSaved={onSaved}
            onBusy={onBusy}
            onManual={vi.fn(async () => {})}
            onContinue={onContinue}
            onSaveExit={onSaveExit}
          />
        </QueryClientProvider>,
      );
    });
    return { onSaved, onBusy, onSaveExit, onContinue };
  }

  it("mounts the registered chatSetupMethod plugin slot and suppresses legacy ManagedSlackSetup", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [
        {
          id: "managed-slack-setup",
          type: "chatSetupMethod",
          displayName: "Managed Slack Setup",
          exportName: "ManagedSlackSetup",
          pluginId: "plugin-cloud-connectors",
          pluginKey: "paperclip-cloud.plugin-cloud-connectors",
          pluginDisplayName: "Paperclip Cloud Connectors",
          pluginVersion: "0.1.0",
        },
      ],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("managed"));

    expect(container.querySelector('[data-testid="plugin-chat-setup-managed-slack-setup"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeNull();
    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["chatSetupMethod"],
      companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
      enabled: true,
    });
    const mountCall = mockPluginSlotMount.mock.calls[0]?.[0] as {
      componentProps?: { chatSetupMethod?: Record<string, unknown> };
      fallback?: ReactNode;
    };
    expect(mountCall.componentProps?.chatSetupMethod).toMatchObject({
      channel: "slack",
      method: "managed",
      companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
      disabled: false,
      autoStart: true,
      reconnect: false,
    });
    expect(mountCall.fallback).toBeTruthy();
  });

  it("falls back to legacy ManagedSlackSetup when no plugin registers chatSetupMethod", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("managed"));

    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(mockPluginSlotMount).not.toHaveBeenCalled();
  });

  it("falls back to legacy ManagedSlackSetup when slot discovery errors", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: "Plugin discovery failed",
      error: new Error("boom"),
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("managed"));

    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(mockPluginSlotMount).not.toHaveBeenCalled();
  });

  it("renders a loading card while plugin slots are still resolving for managed setup", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("managed"));

    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeNull();
    expect(container.textContent).toContain("Loading Slack");
  });

  it("falls back to legacy ManagedSlackSetup when discovery fails transiently (e.g. exhausted 429)", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: true,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("managed"));

    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Loading Slack");
  });

  it("renders OwnSlackAppSetup without querying managed plugin slots for non-managed setup", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });

    await renderSlackSetup(makeEndpoint("automatic"));

    expect(container.querySelector('[data-testid="own-slack-app-setup"]')).toBeTruthy();
    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["chatSetupMethod"],
      companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
      enabled: false,
    });
  });

  it("keeps the mounted ManagedSlackSetup flow latched when slot discovery later retries or settles", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const endpoint = makeEndpoint("managed");
    const renderWith = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SlackSetup
              endpoint={endpoint}
              stage="credentials"
              disabled={false}
              autoStart
              reconnect={false}
              saveDetails={vi.fn(async () => {})}
              onSaved={vi.fn()}
              onBusy={vi.fn()}
              onManual={vi.fn(async () => {})}
              onContinue={vi.fn()}
              onSaveExit={vi.fn()}
            />
          </QueryClientProvider>,
        );
      });
    };

    // 1) Initial discovery fails -> mounts legacy ManagedSlackSetup and latches.
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: true,
      errorMessage: "Discovery failed",
      error: new Error("boom"),
      retry: vi.fn(),
    });
    await renderWith();
    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(mockManagedSlackMount).toHaveBeenCalledTimes(1);
    expect(mockManagedSlackUnmount).not.toHaveBeenCalled();

    // 2) Discovery retries (loading again) -> must NOT unmount ManagedSlackSetup or flash loading card.
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    await renderWith();
    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Loading Slack");
    expect(mockManagedSlackMount).toHaveBeenCalledTimes(1);
    expect(mockManagedSlackUnmount).not.toHaveBeenCalled();

    // 3) Discovery later settles with a plugin slot -> still keeps current session's legacy flow mounted.
    mockUsePluginSlots.mockReturnValue({
      slots: [
        {
          id: "managed-slack-setup",
          type: "chatSetupMethod",
          displayName: "Managed Slack Setup",
          exportName: "ManagedSlackSetup",
          pluginId: "plugin-cloud-connectors",
          pluginKey: "paperclip-cloud.plugin-cloud-connectors",
          pluginDisplayName: "Paperclip Cloud Connectors",
          pluginVersion: "0.1.0",
        },
      ],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    await renderWith();
    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(mockPluginSlotMount).not.toHaveBeenCalled();
    expect(mockManagedSlackMount).toHaveBeenCalledTimes(1);
    expect(mockManagedSlackUnmount).not.toHaveBeenCalled();
  });

  it("matches both pluginId and slot id when refreshing a latched plugin slot", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const endpoint = makeEndpoint("managed");
    const originalSlot = {
      id: "managed-slack-setup",
      type: "chatSetupMethod" as const,
      displayName: "Original Plugin Slack Setup",
      exportName: "ManagedSlackSetup",
      pluginId: "plugin-a",
      pluginKey: "paperclip-cloud.plugin-a",
      pluginDisplayName: "Plugin A",
      pluginVersion: "0.1.0",
    };
    const otherPluginSameSlotId = {
      id: "managed-slack-setup",
      type: "chatSetupMethod" as const,
      displayName: "Other Plugin Slack Setup",
      exportName: "ManagedSlackSetup",
      pluginId: "plugin-b",
      pluginKey: "paperclip-cloud.plugin-b",
      pluginDisplayName: "Plugin B",
      pluginVersion: "0.1.0",
    };
    const renderWith = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SlackSetup
              endpoint={endpoint}
              stage="credentials"
              disabled={false}
              autoStart
              reconnect={false}
              saveDetails={vi.fn(async () => {})}
              onSaved={vi.fn()}
              onBusy={vi.fn()}
              onManual={vi.fn(async () => {})}
              onContinue={vi.fn()}
              onSaveExit={vi.fn()}
            />
          </QueryClientProvider>,
        );
      });
    };

    mockUsePluginSlots.mockReturnValue({
      slots: [originalSlot],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    await renderWith();
    expect(mockPluginSlotMount).toHaveBeenLastCalledWith(
      expect.objectContaining({ slot: expect.objectContaining({ pluginId: "plugin-a" }) }),
    );

    // Refresh returns plugin-b first with the same slot id, plus updated plugin-a second.
    mockUsePluginSlots.mockReturnValue({
      slots: [otherPluginSameSlotId, { ...originalSlot, pluginVersion: "0.1.1" }],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    await renderWith();
    expect(mockPluginSlotMount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        slot: expect.objectContaining({ pluginId: "plugin-a", pluginVersion: "0.1.1" }),
      }),
    );
  });
});
