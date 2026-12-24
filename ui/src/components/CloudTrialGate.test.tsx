// @vitest-environment jsdom

import { act, Component, type ReactElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginTrialGateOverlayProps } from "@paperclipai/plugin-sdk/ui";
import { CloudTrialBlockedBanner } from "./CloudTrialBlockedBanner";
import { CloudTrialExhaustedModal } from "./CloudTrialExhaustedModal";
import { CloudTrialGate } from "./CloudTrialGate";
import {
  getCloudTrialGateReason,
  isCloudTrialLlmBlocked,
  isFreeInferenceOnboardingVariant,
  requestCloudTrialConnectModal,
  shouldSkipEarlyOnboardingSetupDraft,
  subscribeCloudTrialConnectModal,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";

vi.mock("@/components/ai-connections/AiProviderSetup", () => ({
  AiProviderSetup: ({ onCancel }: { onCancel?: () => void }) => (
    <div data-testid="ai-provider-setup-mock">
      <button type="button" onClick={onCancel}>
        Cancel setup
      </button>
    </div>
  ),
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    trackTelemetry: vi.fn().mockResolvedValue(undefined),
    migrate: vi.fn(),
  },
}));

const gateMocks = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  selectedCompany: { id: "company-1", issuePrefix: "ACM" } as { id: string; issuePrefix: string } | null,
  cloudTrialStatus: {
    status: null as CloudTrialInferenceStatusCompat | null,
    gateReason: null as "exhausted" | "work_requires_model" | null,
    heldIssueIds: [] as string[],
    llmBlocked: false,
  },
  usePluginSlots: vi.fn(),
  throwingSlotIds: new Set<string>(),
  capturedOverlayProps: [] as Array<{
    slotId: string;
    context: { companyId: string | null; companyPrefix: string | null };
    overlayProps?: PluginTrialGateOverlayProps;
  }>,
}));

class TestOverlayErrorBoundary extends Component<
  { fallback?: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  override componentDidCatch() {}
  override render() {
    if (this.state.hasError) return <>{this.props.fallback ?? null}</>;
    return this.props.children;
  }
}

function ThrowingOrValidOverlay({
  slot,
  overlayProps,
}: {
  slot: { id: string; displayName: string };
  overlayProps?: PluginTrialGateOverlayProps;
}) {
  if (gateMocks.throwingSlotIds.has(slot.id)) {
    throw new Error("Simulated plugin gate overlay crash");
  }
  return (
    <div
      data-testid={`plugin-trial-gate-overlay-${slot.id}`}
      data-open={String(Boolean(overlayProps?.open))}
    >
      {slot.displayName}
    </div>
  );
}

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: gateMocks.selectedCompanyId,
    selectedCompany: gateMocks.selectedCompany,
  }),
}));

vi.mock("@/hooks/useCloudTrialStatus", () => ({
  useCloudTrialStatus: () => gateMocks.cloudTrialStatus,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: (...args: unknown[]) => gateMocks.usePluginSlots(...args),
  PluginSlotMount: ({
    slot,
    context,
    componentProps,
    fallback,
  }: {
    slot: { id: string; displayName: string };
    context: { companyId: string | null; companyPrefix: string | null };
    componentProps?: { trialGateOverlay?: PluginTrialGateOverlayProps };
    fallback?: ReactNode;
  }) => {
    gateMocks.capturedOverlayProps.push({
      slotId: slot.id,
      context,
      overlayProps: componentProps?.trialGateOverlay,
    });
    return (
      <TestOverlayErrorBoundary fallback={fallback}>
        <ThrowingOrValidOverlay slot={slot} overlayProps={componentProps?.trialGateOverlay} />
      </TestOverlayErrorBoundary>
    );
  },
}));

const baseStatus: CloudTrialInferenceStatusCompat = {
  enabled: true,
  onboardingVariant: "free_inference_1",
  provider: "openrouter",
  status: "active",
  gateReason: "work_requires_model",
  llmBlocked: true,
  heldIssueIds: ["issue-1"],
  heldIssues: [
    {
      id: "issue-1",
      identifier: "ACME-2",
      title: "Draft Q3 launch memo",
      assigneeAgentId: "agent-1",
      heldAt: "2026-12-01T12:00:00Z",
    },
  ],
  limitUsdCents: 100,
  spentUsdCents: 12,
  remainingUsdCents: 88,
  defaultModel: "openrouter/openai/gpt-6-luna",
  canMigrate: true,
  trialAgentIds: ["agent-1"],
  trialAgents: [
    {
      id: "agent-1",
      name: "Nova",
      role: "ceo",
      title: "Chief of Staff",
    },
  ],
  blockedRun: null,
};

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeContainer?.remove();
  activeContainer = null;
  document.body.innerHTML = "";
});

function mount(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  activeContainer = document.createElement("div");
  document.body.appendChild(activeContainer);
  activeRoot = createRoot(activeContainer);
  flushSync(() => {
    activeRoot!.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  });
  return activeContainer;
}

describe("cloud-trial-gate helpers", () => {
  it("recognizes free_inference_1 and defaults unknown/missing to baseline", () => {
    expect(isFreeInferenceOnboardingVariant(baseStatus)).toBe(true);
    expect(isFreeInferenceOnboardingVariant({ ...baseStatus, onboardingVariant: "baseline" })).toBe(false);
    expect(isFreeInferenceOnboardingVariant(null)).toBe(false);
  });

  it("skips Step 3 early setup draft when free_inference_1 is active or variant is still pending", () => {
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: true,
        onboardingVariantPending: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: false,
        onboardingVariantPending: true,
      }),
    ).toBe(true);
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: false,
        onboardingVariantPending: false,
      }),
    ).toBe(false);
  });

  it("derives gateReason and llmBlocked for both work_requires_model and exhausted", () => {
    expect(getCloudTrialGateReason(baseStatus)).toBe("work_requires_model");
    expect(isCloudTrialLlmBlocked(baseStatus)).toBe(true);

    const legacyExhausted = {
      ...baseStatus,
      status: "exhausted",
      gateReason: null,
      llmBlocked: false,
    } as CloudTrialInferenceStatusCompat;
    expect(getCloudTrialGateReason(legacyExhausted)).toBe("exhausted");
    expect(isCloudTrialLlmBlocked(legacyExhausted)).toBe(true);

    const activeUngated: CloudTrialInferenceStatusCompat = {
      ...baseStatus,
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
    };
    expect(getCloudTrialGateReason(activeUngated)).toBeNull();
    expect(isCloudTrialLlmBlocked(activeUngated)).toBe(false);
  });

  it("notifies connect-modal subscribers on requestCloudTrialConnectModal", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCloudTrialConnectModal(listener);
    requestCloudTrialConnectModal();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    requestCloudTrialConnectModal();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("CloudTrialBlockedBanner", () => {
  it("renders work_requires_model copy with held subtask and calls onConnect", () => {
    const onConnect = vi.fn();
    const container = mount(
      <CloudTrialBlockedBanner
        gateReason="work_requires_model"
        heldIssues={baseStatus.heldIssues}
        onConnect={onConnect}
      />,
    );
    expect(container.textContent).toContain("Connect a model to run tasks and keep chatting");
    expect(container.textContent).toContain("ACME-2 (Draft Q3 launch memo)");
    const button = container.querySelector("button");
    expect(button?.textContent).toContain("Connect a model");
    button?.click();
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("renders exhausted copy and hides button for viewers", () => {
    const container = mount(
      <CloudTrialBlockedBanner
        gateReason="exhausted"
        canMigrate={false}
        onConnect={vi.fn()}
      />,
    );
    expect(container.textContent).toContain("Connect a model to keep chatting");
    expect(container.textContent).toContain("Ask a company administrator");
    expect(container.querySelector("button")).toBeNull();
  });
});

describe("CloudTrialExhaustedModal", () => {
  it("shows work_requires_model copy, held subtask pill, and allows dismissal", () => {
    const onOpenChange = vi.fn();
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={baseStatus}
        required={false}
        onOpenChange={onOpenChange}
      />,
    );
    expect(document.body.textContent).toContain("Connect a model to run tasks");
    expect(document.body.textContent).toContain("ACME-2");
    expect(document.body.textContent).toContain("Draft Q3 launch memo");
    const cancelBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Cancel setup",
    );
    expect(cancelBtn).toBeTruthy();
    cancelBtn?.click();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows exhausted copy for quota exhaustion", () => {
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={{
          ...baseStatus,
          status: "exhausted",
          gateReason: "exhausted",
          heldIssueIds: [],
          heldIssues: [],
        }}
        required={false}
      />,
    );
    expect(document.body.textContent).toContain("Connect a model to keep going");
  });

  it("does not claim held tasks started when migration resumed zero runs and zero issues", () => {
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={baseStatus}
        required={false}
        initialPhase="done"
        initialResult={{
          migratedCount: 1,
          agents: [
            {
              agentId: "agent-1",
              name: "Nova",
              adapterType: "paperclip_runner",
              runnerProvider: "claude",
              model: "claude-sonnet-4-6",
            },
          ],
          resumedRunIds: [],
          resumedIssueId: null,
          resumedIssueIds: [],
        }}
      />,
    );
    expect(document.body.textContent).not.toContain("automatically started");
    expect(document.body.textContent).toContain("could not be started automatically");
  });
});

const OVERLAY_PLUGIN_SLOT = {
  id: "trial-gate-overlay",
  type: "trialGateOverlay" as const,
  displayName: "Managed Trial Gate Overlay",
  exportName: "TrialGateOverlay",
  pluginId: "plugin-managed-trial",
  pluginKey: "example.managed-trial-provider",
  pluginDisplayName: "Managed Trial Provider",
  pluginVersion: "0.2.0",
};

describe("CloudTrialGate trialGateOverlay plugin slot", () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    gateMocks.selectedCompanyId = "company-1";
    gateMocks.selectedCompany = { id: "company-1", issuePrefix: "ACM" };
    gateMocks.cloudTrialStatus = {
      status: baseStatus,
      gateReason: "work_requires_model",
      heldIssueIds: ["issue-1"],
      llmBlocked: true,
    };
    gateMocks.usePluginSlots.mockReset();
    gateMocks.throwingSlotIds.clear();
    gateMocks.capturedOverlayProps.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mountGate() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    activeContainer = document.createElement("div");
    document.body.appendChild(activeContainer);
    activeRoot = createRoot(activeContainer);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={client}>
          <CloudTrialGate />
        </QueryClientProvider>,
      );
    });
    return activeContainer;
  }

  it("mounts the registered trialGateOverlay plugin slot and suppresses legacy CloudTrialExhaustedModal", async () => {
    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await mountGate();

    expect(gateMocks.usePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["trialGateOverlay"],
      companyId: "company-1",
      enabled: true,
    });
    const overlay = document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-open")).toBe("true");
    expect(document.body.textContent).not.toContain("Connect a model to run tasks");

    const latest = gateMocks.capturedOverlayProps.at(-1)!;
    expect(latest).toMatchObject({
      slotId: "trial-gate-overlay",
      context: { companyId: "company-1", companyPrefix: "ACM" },
      overlayProps: {
        companyId: "company-1",
        open: true,
        reason: "work_requires_model",
        canMigrate: true,
      },
    });

    // Closing via plugin callback unmounts the overlay cleanly.
    await act(async () => {
      latest.overlayProps!.onClose();
    });
    expect(document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
  });

  it("keeps the plugin overlay mounted across a racing status refresh when onMigrationStart fires first", async () => {
    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    activeContainer = document.createElement("div");
    document.body.appendChild(activeContainer);
    activeRoot = createRoot(activeContainer);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={client}>
          <CloudTrialGate />
        </QueryClientProvider>,
      );
    });

    const initialProps = gateMocks.capturedOverlayProps.at(-1)!.overlayProps!;
    expect(typeof initialProps.onMigrationStart).toBe("function");

    // 1. Plugin invokes onMigrationStart BEFORE the migrate request completes.
    await act(async () => {
      initialProps.onMigrationStart?.();
    });

    // 2. A racing WebSocket status update flips the company to migrated/unblocked
    //    before onMigrated() runs.
    gateMocks.cloudTrialStatus = {
      status: {
        ...baseStatus,
        status: "migrated",
        gateReason: null,
        llmBlocked: false,
        trialAgentIds: [],
        trialAgents: [],
      },
      gateReason: null,
      heldIssueIds: [],
      llmBlocked: false,
    };
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={client}>
          <CloudTrialGate />
        </QueryClientProvider>,
      );
    });

    // 3. The plugin overlay MUST stay mounted for its confirmation screen.
    const overlay = document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-open")).toBe("true");

    // 4. Only once the user closes the confirmation screen does the overlay unmount.
    const heldProps = gateMocks.capturedOverlayProps.at(-1)!.overlayProps!;
    await act(async () => {
      heldProps.onClose();
    });
    expect(document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
  });

  it("defers the legacy CloudTrialExhaustedModal while trialGateOverlay discovery is loading", async () => {
    gateMocks.usePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await mountGate();

    expect(document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Connect a model to run tasks");
  });

  it("falls back to legacy CloudTrialExhaustedModal when the plugin overlay throws inside ErrorBoundary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    gateMocks.throwingSlotIds.add(OVERLAY_PLUGIN_SLOT.id);
    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await mountGate();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connect a model to run tasks");
    });
    expect(document.body.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
  });

  it("renders legacy CloudTrialExhaustedModal when no plugin registers trialGateOverlay or discovery fails", async () => {
    gateMocks.usePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await mountGate();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connect a model to run tasks");
    });

    if (activeRoot) {
      await act(async () => activeRoot?.unmount());
      activeRoot = null;
    }
    activeContainer?.remove();
    activeContainer = null;
    document.body.innerHTML = "";

    gateMocks.usePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: true,
      errorMessage: "discovery failed",
    });

    await mountGate();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connect a model to run tasks");
    });
  });
});
