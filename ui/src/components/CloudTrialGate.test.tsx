// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginTrialGateOverlayProps } from "@paperclipai/plugin-sdk/ui";
import { _resetPluginModuleLoader, registerPluginReactComponent } from "@/plugins/slots";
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
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: gateMocks.selectedCompanyId,
    selectedCompany: gateMocks.selectedCompany,
  }),
}));

vi.mock("@/hooks/useCloudTrialStatus", () => ({
  useCloudTrialStatus: () => gateMocks.cloudTrialStatus,
}));

vi.mock("@/plugins/slots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/slots")>();
  return {
    ...actual,
    usePluginSlots: (...args: unknown[]) => gateMocks.usePluginSlots(...args),
  };
});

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

describe("CloudTrialGate trialGateOverlay plugin slot", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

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
    _resetPluginModuleLoader();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    _resetPluginModuleLoader();
    queryClient.clear();
    host.remove();
    vi.restoreAllMocks();
  });

  async function renderGate() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <div data-testid="app-shell">
            <CloudTrialGate />
            <div data-testid="app-main">Workspace</div>
          </div>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("mounts the registered trialGateOverlay plugin slot via real PluginSlotMount with expected props and context", async () => {
    const capturedProps: Array<{
      context: { companyId?: string | null; companyPrefix?: string | null };
      trialGateOverlay?: PluginTrialGateOverlayProps;
    }> = [];

    registerPluginReactComponent(
      OVERLAY_PLUGIN_SLOT.pluginKey,
      OVERLAY_PLUGIN_SLOT.exportName,
      ({
        slot,
        context,
        trialGateOverlay,
      }: {
        slot: { id: string; displayName: string };
        context: { companyId?: string | null; companyPrefix?: string | null };
        trialGateOverlay?: PluginTrialGateOverlayProps;
      }) => {
        capturedProps.push({ context, trialGateOverlay });
        return (
          <div
            data-testid={`plugin-trial-gate-overlay-${slot.id}`}
            data-open={String(Boolean(trialGateOverlay?.open))}
          >
            {slot.displayName}
          </div>
        );
      },
    );

    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderGate();

    expect(gateMocks.usePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["trialGateOverlay"],
      companyId: "company-1",
      enabled: true,
    });
    const overlay = host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-open")).toBe("true");

    const latest = capturedProps.at(-1);
    expect(latest).toMatchObject({
      context: { companyId: "company-1", companyPrefix: "ACM" },
      trialGateOverlay: {
        companyId: "company-1",
        open: true,
        reason: "work_requires_model",
        canMigrate: true,
      },
    });
    expect(latest?.trialGateOverlay).toBeDefined();

    // Closing via plugin callback unmounts the overlay cleanly.
    await act(async () => {
      latest!.trialGateOverlay!.onClose();
    });
    expect(host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();

    // Explicit CTA re-opens the dismissed overlay.
    await act(async () => {
      requestCloudTrialConnectModal();
    });
    expect(host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).not.toBeNull();
  });

  it("keeps the plugin overlay mounted across a racing status refresh when onMigrationStart fires first", async () => {
    const capturedProps: Array<{ trialGateOverlay?: PluginTrialGateOverlayProps }> = [];

    registerPluginReactComponent(
      OVERLAY_PLUGIN_SLOT.pluginKey,
      OVERLAY_PLUGIN_SLOT.exportName,
      ({
        slot,
        trialGateOverlay,
      }: {
        slot: { id: string; displayName: string };
        trialGateOverlay?: PluginTrialGateOverlayProps;
      }) => {
        capturedProps.push({ trialGateOverlay });
        return (
          <div
            data-testid={`plugin-trial-gate-overlay-${slot.id}`}
            data-open={String(Boolean(trialGateOverlay?.open))}
          >
            {slot.displayName}
          </div>
        );
      },
    );

    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderGate();

    const initialProps = capturedProps.at(-1)?.trialGateOverlay;
    expect(typeof initialProps?.onMigrationStart).toBe("function");

    await act(async () => {
      initialProps?.onMigrationStart?.();
    });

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
    await renderGate();

    const overlay = host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-open")).toBe("true");

    const heldProps = capturedProps.at(-1)?.trialGateOverlay;
    await act(async () => {
      heldProps?.onClose();
    });
    expect(host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
  });

  it("renders nothing while discovery is loading, empty, failing, or missing component registration", async () => {
    for (const [index, discoveryState] of [
      { slots: [], isLoading: true, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: true, errorMessage: "discovery failed" },
      // Discovered slot without a registered bundle -> real PluginSlotMount honors fallback={null}.
      { slots: [OVERLAY_PLUGIN_SLOT], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
    ].entries()) {
      gateMocks.selectedCompanyId = `company-${index}`;
      gateMocks.usePluginSlots.mockReturnValue(discoveryState);
      await renderGate();
      expect(host.querySelector('[data-testid="app-main"]')?.textContent).toBe("Workspace");
      expect(host.querySelector('[data-testid="app-shell"]')?.children).toHaveLength(1);
    }
  });

  it("contains a throwing plugin overlay inside real PluginSlotMount ErrorBoundary with fallback={null}", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginReactComponent(
      OVERLAY_PLUGIN_SLOT.pluginKey,
      OVERLAY_PLUGIN_SLOT.exportName,
      () => {
        throw new Error("Simulated plugin gate overlay crash");
      },
    );

    gateMocks.usePluginSlots.mockReturnValue({
      slots: [OVERLAY_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderGate();

    expect(host.querySelector('[data-testid="app-main"]')?.textContent).toBe("Workspace");
    expect(host.querySelector('[data-testid="plugin-trial-gate-overlay-trial-gate-overlay"]')).toBeNull();
    expect(host.querySelector(".text-destructive")).toBeNull();
    expect(host.textContent).not.toContain("failed to render");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Plugin slot render failed",
      expect.objectContaining({
        pluginKey: OVERLAY_PLUGIN_SLOT.pluginKey,
        slotId: OVERLAY_PLUGIN_SLOT.id,
      }),
    );
  });
});
