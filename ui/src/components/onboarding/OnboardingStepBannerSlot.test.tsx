// @vitest-environment jsdom

import { act } from "react";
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
}>);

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
    fallback?: React.ReactNode;
  }) => {
    capturedMountProps.push({
      slotId: slot.id,
      context,
      bannerProps: componentProps?.onboardingStepBanner,
    });
    if (mockFailingSlotIds.has(slot.id)) {
      return <>{fallback ?? null}</>;
    }
    return (
      <div data-testid={`plugin-onboarding-banner-${slot.id}`}>
        {slot.displayName}
      </div>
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
          fallback={<div data-testid="legacy-mobile-desktop-nudge">Legacy Mobile Nudge</div>}
          {...overrides}
        />,
      );
    });
    return { onDismiss };
  }

  it("mounts the registered onboardingStepBanner plugin slot with generic context and suppresses the legacy fallback", () => {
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
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();
    expect(capturedMountProps).toHaveLength(1);
    expect(capturedMountProps[0]).toMatchObject({
      slotId: "mobile-handoff-banner",
      context: { companyId: "company-1", companyPrefix: "ACM" },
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

  it("defers the legacy fallback while onboardingStepBanner discovery is loading", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("falls back to the legacy nudge when the onboardingStepBanner plugin slot fails to render", () => {
    mockFailingSlotIds.add(PLUGIN_SLOT.id);
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).not.toBeNull();
  });

  it("renders the legacy fallback when no plugin registers onboardingStepBanner or discovery fails", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: true,
      errorMessage: "failed",
    });
    renderSlot({ companyId: "company-2" });
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).not.toBeNull();
  });

  it("clears a mounted plugin banner and restores the legacy fallback when a successful discovery no longer includes the plugin", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();

    // Transient reload while already mounted keeps the plugin banner instead of flashing fallback.
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();

    // Once discovery settles without the disabled/uninstalled plugin, clear the banner and restore fallback.
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).not.toBeNull();
  });

  it("suppresses the legacy fallback when one of two registered banner slots fails and the second renders cleanly", () => {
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
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();
  });

  it("renders the legacy fallback only when every registered banner slot fails and resets when activeSlots changes", () => {
    mockFailingSlotIds.add(PLUGIN_SLOT.id);
    mockFailingSlotIds.add(SECOND_PLUGIN_SLOT.id);
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT, SECOND_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-secondary-onboarding-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).not.toBeNull();

    // When activeSlots updates to include a working slot, failed slot state resets and fallback is suppressed.
    mockFailingSlotIds.delete(SECOND_PLUGIN_SLOT.id);
    mockUsePluginSlots.mockReturnValue({
      slots: [
        PLUGIN_SLOT,
        { ...SECOND_PLUGIN_SLOT, pluginVersion: "1.0.1" },
      ],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="plugin-onboarding-banner-secondary-onboarding-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="legacy-mobile-desktop-nudge"]')).toBeNull();
  });
});
