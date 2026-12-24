// @vitest-environment jsdom

import { act, Component, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTrialBlockedBannerProps } from "@paperclipai/plugin-sdk/ui";
import { TrialBlockedBannerSlot } from "./TrialBlockedBannerSlot";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockThrowingSlotIds = vi.hoisted(() => new Set<string>());
const capturedMountProps = vi.hoisted(() => [] as Array<{
  slotId: string;
  context: { companyId: string | null; companyPrefix: string | null };
  bannerProps?: PluginTrialBlockedBannerProps;
}>);

class TestSlotErrorBoundary extends Component<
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

function ThrowingOrValidSlot({ slot }: { slot: { id: string; displayName: string } }) {
  if (mockThrowingSlotIds.has(slot.id)) {
    throw new Error("Simulated plugin banner crash");
  }
  return <div data-testid={`plugin-trial-blocked-banner-${slot.id}`}>{slot.displayName}</div>;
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
    componentProps?: { trialBlockedBanner?: PluginTrialBlockedBannerProps };
    fallback?: ReactNode;
  }) => {
    capturedMountProps.push({
      slotId: slot.id,
      context,
      bannerProps: componentProps?.trialBlockedBanner,
    });
    return (
      <TestSlotErrorBoundary fallback={fallback}>
        <ThrowingOrValidSlot slot={slot} />
      </TestSlotErrorBoundary>
    );
  },
}));

const PLUGIN_SLOT = {
  id: "trial-blocked-banner",
  type: "trialBlockedBanner" as const,
  displayName: "Managed Trial Blocked Banner",
  exportName: "TrialBlockedBanner",
  pluginId: "plugin-managed-trial",
  pluginKey: "example.managed-trial-provider",
  pluginDisplayName: "Managed Trial Provider",
  pluginVersion: "0.2.0",
};

describe("TrialBlockedBannerSlot", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockUsePluginSlots.mockReset();
    mockThrowingSlotIds.clear();
    capturedMountProps.length = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function renderSlot(overrides: Partial<Parameters<typeof TrialBlockedBannerSlot>[0]> = {}) {
    const onConnect = overrides.onConnect ?? vi.fn();
    act(() => {
      root.render(
        <TrialBlockedBannerSlot
          companyId="company-1"
          companyPrefix="ACM"
          gateReason="work_requires_model"
          canMigrate={true}
          onConnect={onConnect}
          className="mb-2"
          {...overrides}
        />,
      );
    });
    return { onConnect };
  }

  it("mounts the registered trialBlockedBanner plugin slot and suppresses legacy CloudTrialBlockedBanner", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    const { onConnect } = renderSlot();

    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["trialBlockedBanner"],
      companyId: "company-1",
    });
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).toBeNull();
    expect(capturedMountProps).toHaveLength(1);
    expect(capturedMountProps[0]).toMatchObject({
      slotId: "trial-blocked-banner",
      context: { companyId: "company-1", companyPrefix: "ACM" },
      bannerProps: {
        companyId: "company-1",
        reason: "work_requires_model",
        canMigrate: true,
        className: "mb-2",
      },
    });
    capturedMountProps[0]!.bannerProps!.onConnectModel();
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("defers the legacy fallback while trialBlockedBanner discovery is loading", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("falls back to legacy CloudTrialBlockedBanner when the plugin slot throws inside ErrorBoundary", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockThrowingSlotIds.add(PLUGIN_SLOT.id);
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();

    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).not.toBeNull();
  });

  it("renders legacy CloudTrialBlockedBanner when no plugin registers trialBlockedBanner or discovery fails", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    renderSlot();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: true,
      errorMessage: "discovery failed",
    });

    renderSlot({ companyId: "company-2" });
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).not.toBeNull();
  });

  it("keeps the plugin banner mounted across transient reloads and restores legacy fallback if removed", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-trial-blocked-banner"]')).not.toBeNull();
  });
});
