// @vitest-environment jsdom

import { act, Component, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginOnboardingStepBannerProps } from "@paperclipai/plugin-sdk/ui";
import { OnboardingStepBannerSlot } from "./OnboardingStepBannerSlot";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockFailingSlotIds = vi.hoisted(() => new Set<string>());
const capturedMountProps = vi.hoisted(() => [] as Array<{
  slotId: string;
  context: { companyId: string | null; companyPrefix: string | null };
  bannerProps?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
  fallback?: ReactNode;
}>);

class TestSlotErrorBoundary extends Component<
  { fallback?: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  override componentDidCatch() {
    // Expected in error boundary tests.
  }
  override render() {
    if (this.state.hasError) {
      return this.props.fallback ?? null;
    }
    return this.props.children;
  }
}

function ThrowingSlot(): never {
  throw new Error("onboarding banner plugin crashed");
}

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
  PluginSlotMount: ({
    slot,
    context,
    componentProps,
    fallback,
  }: {
    slot: { id: string; displayName: string };
    context: { companyId: string | null; companyPrefix: string | null };
    componentProps?: { onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"] };
    fallback?: ReactNode;
  }) => {
    capturedMountProps.push({
      slotId: slot.id,
      context,
      bannerProps: componentProps?.onboardingStepBanner,
      fallback,
    });
    return (
      <TestSlotErrorBoundary fallback={fallback}>
        {mockFailingSlotIds.has(slot.id) ? (
          <ThrowingSlot />
        ) : (
          <div data-testid={`plugin-onboarding-banner-${slot.id}`}>
            {slot.displayName}
          </div>
        )}
      </TestSlotErrorBoundary>
    );
  },
}));

const PLUGIN_SLOT = {
  id: "mobile-handoff-banner",
  type: "onboardingStepBanner" as const,
  displayName: "Plugin Onboarding Banner",
  exportName: "OnboardingBanner",
  pluginId: "plugin-onboarding",
  pluginKey: "example.onboarding-plugin",
  pluginDisplayName: "Example Onboarding Plugin",
  pluginVersion: "1.0.0",
};

const SECOND_PLUGIN_SLOT = {
  id: "secondary-onboarding-banner",
  type: "onboardingStepBanner" as const,
  displayName: "Secondary Onboarding Banner",
  exportName: "SecondaryOnboardingBanner",
  pluginId: "plugin-onboarding-secondary",
  pluginKey: "example.secondary-onboarding-plugin",
  pluginDisplayName: "Secondary Onboarding Plugin",
  pluginVersion: "1.0.0",
};

describe("OnboardingStepBannerSlot", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockUsePluginSlots.mockReset();
    mockFailingSlotIds.clear();
    capturedMountProps.length = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function renderSlot(overrides: Partial<Parameters<typeof OnboardingStepBannerSlot>[0]> = {}) {
    const onDismiss = overrides.onDismiss ?? vi.fn();
    act(() => {
      root.render(
        <OnboardingStepBannerSlot
          step={4}
          companyId="company-1"
          companyPrefix="ACM"
          isMobile={true}
          hasSelectedSource={false}
          hasSetupAgent={false}
          hasCreatedAgent={false}
          dismissed={false}
          onDismiss={onDismiss}
          {...overrides}
        />,
      );
    });
    return { onDismiss };
  }

  it("mounts the registered onboardingStepBanner plugin slot with generic context and fallback={null}", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    const { onDismiss } = renderSlot();

    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["onboardingStepBanner"],
      companyId: "company-1",
    });
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();
    expect(capturedMountProps).toHaveLength(1);
    expect(capturedMountProps[0]).toMatchObject({
      slotId: "mobile-handoff-banner",
      context: { companyId: "company-1", companyPrefix: "ACM" },
      fallback: null,
      bannerProps: {
        step: 4,
        companyId: "company-1",
        isMobile: true,
        hasSelectedSource: false,
        hasSetupAgent: false,
        hasCreatedAgent: false,
        dismissed: false,
      },
    });
    capturedMountProps[0]!.bannerProps!.onDismiss();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders nothing while onboardingStepBanner discovery is loading, empty, or failing", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.innerHTML).toBe("");

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.innerHTML).toBe("");

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: true,
      errorMessage: "failed",
    });
    renderSlot({ companyId: "company-2" });
    expect(host.innerHTML).toBe("");
  });

  it("isolates a throwing onboardingStepBanner plugin slot via fallback={null} without crashing or rendering legacy UI", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockFailingSlotIds.add(PLUGIN_SLOT.id);
      mockUsePluginSlots.mockReturnValue({
        slots: [PLUGIN_SLOT],
        isLoading: false,
        hasDiscoveryFailure: false,
        errorMessage: null,
      });

      renderSlot();

      expect(capturedMountProps[0]?.fallback).toBeNull();
      expect(host.innerHTML).toBe("");
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("isolates one failing banner slot while keeping sibling banner slots mounted", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockFailingSlotIds.add(PLUGIN_SLOT.id);
      mockUsePluginSlots.mockReturnValue({
        slots: [PLUGIN_SLOT, SECOND_PLUGIN_SLOT],
        isLoading: false,
        hasDiscoveryFailure: false,
        errorMessage: null,
      });

      renderSlot();

      expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
      expect(host.querySelector('[data-testid="plugin-onboarding-banner-secondary-onboarding-banner"]')).not.toBeNull();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("retains a mounted plugin banner during transient reloads and clears it when discovery returns empty", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.innerHTML).toBe("");
  });
});
