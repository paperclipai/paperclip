// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginAppShellOverlays } from "./PluginAppShellOverlays";

const accountState = vi.hoisted(() => ({
  userId: "user-1" as string | null,
  settled: true,
}));

const companyState = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  selectedCompany: { issuePrefix: "PAP" } as { issuePrefix: string } | null,
  loading: false,
}));

const dialogState = vi.hoisted(() => ({
  onboardingOpen: false,
  onboardingRouteDismissed: false,
}));

const locationState = vi.hoisted(() => ({
  pathname: "/PAP/dashboard",
}));

const slotsState = vi.hoisted(() => ({
  slots: [] as Array<{
    pluginId: string;
    pluginKey: string;
    pluginDisplayName: string;
    pluginVersion: string;
    type: "appShellOverlay";
    id: string;
    displayName: string;
    exportName: string;
    mountScope?: "shell" | "session";
  }>,
  errorMessage: null as string | null,
}));

const mountCounts = vi.hoisted(() => ({
  mounts: new Map<string, number>(),
  unmounts: new Map<string, number>(),
}));

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => accountState,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => companyState,
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogState: () => dialogState,
}));

vi.mock("@/lib/router", () => ({
  useLocation: () => locationState,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: slotsState.slots,
    errorMessage: slotsState.errorMessage,
  }),
  PluginSlotMount: ({ slot }: { slot: { id: string } }) => {
    useEffect(() => {
      mountCounts.mounts.set(slot.id, (mountCounts.mounts.get(slot.id) ?? 0) + 1);
      return () => {
        mountCounts.unmounts.set(slot.id, (mountCounts.unmounts.get(slot.id) ?? 0) + 1);
      };
    }, [slot.id]);
    return <div data-testid={`slot-${slot.id}`} />;
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("PluginAppShellOverlays", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    accountState.userId = "user-1";
    accountState.settled = true;
    companyState.selectedCompanyId = "company-1";
    companyState.selectedCompany = { issuePrefix: "PAP" };
    companyState.loading = false;
    dialogState.onboardingOpen = false;
    dialogState.onboardingRouteDismissed = false;
    locationState.pathname = "/PAP/dashboard";
    slotsState.errorMessage = null;
    slotsState.slots = [
      {
        pluginId: "p-support",
        pluginKey: "support",
        pluginDisplayName: "Support",
        pluginVersion: "1.0.0",
        type: "appShellOverlay",
        id: "support-chat",
        displayName: "Support",
        exportName: "SupportChat",
      },
      {
        pluginId: "p-analytics",
        pluginKey: "analytics",
        pluginDisplayName: "Analytics",
        pluginVersion: "1.0.0",
        type: "appShellOverlay",
        id: "runtime-analytics",
        displayName: "Analytics",
        exportName: "AnalyticsRuntime",
        mountScope: "session",
      },
    ];
    mountCounts.mounts.clear();
    mountCounts.unmounts.clear();
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("mounts only shell-scoped slots by default and hides them during onboarding", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<PluginAppShellOverlays />);
    });
    expect(container.querySelector('[data-testid="slot-support-chat"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).toBeNull();

    locationState.pathname = "/onboarding";
    await act(async () => {
      root.render(<PluginAppShellOverlays />);
    });
    expect(container.querySelector('[data-testid="slot-support-chat"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("keeps session-scoped slots mounted on /onboarding, while loading companies, and across company switches", async () => {
    locationState.pathname = "/onboarding";
    companyState.selectedCompanyId = null;
    companyState.selectedCompany = null;
    companyState.loading = true;
    dialogState.onboardingOpen = true;

    const root = createRoot(container);
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" />);
    });

    expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="slot-support-chat"]')).toBeNull();
    expect(mountCounts.mounts.get("runtime-analytics")).toBe(1);
    expect(mountCounts.unmounts.get("runtime-analytics") ?? 0).toBe(0);

    // Company creation / navigation into dashboard must not remount the session slot.
    locationState.pathname = "/PAP/dashboard";
    companyState.selectedCompanyId = "company-1";
    companyState.selectedCompany = { issuePrefix: "PAP" };
    companyState.loading = false;
    dialogState.onboardingOpen = false;
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" />);
    });
    expect(mountCounts.mounts.get("runtime-analytics")).toBe(1);
    expect(mountCounts.unmounts.get("runtime-analytics") ?? 0).toBe(0);

    // Account switch disposes and remounts the session slot cleanly.
    accountState.userId = "user-2";
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" />);
    });
    expect(mountCounts.mounts.get("runtime-analytics")).toBe(2);
    expect(mountCounts.unmounts.get("runtime-analytics")).toBe(1);

    // Sign-out disposes the session slot.
    accountState.userId = null;
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" />);
    });
    expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).toBeNull();
    expect(mountCounts.unmounts.get("runtime-analytics")).toBe(2);

    await act(async () => {
      root.unmount();
    });
  });

  it("never mounts session-scoped slots on /auth even in localTrusted mode", async () => {
    accountState.userId = null;
    locationState.pathname = "/auth";

    const root = createRoot(container);
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" localTrusted />);
    });
    expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).toBeNull();

    locationState.pathname = "/onboarding";
    await act(async () => {
      root.render(<PluginAppShellOverlays scope="session" localTrusted />);
    });
    expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
