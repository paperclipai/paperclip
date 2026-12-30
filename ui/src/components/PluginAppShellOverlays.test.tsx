// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationType, UNSAFE_LocationContext } from "react-router-dom";
import { markAgentChatPainted, resetAgentChatPaintedForTest } from "@/hooks/useChatInitialLoadSettled";
import { useBlockingPageGate, usePageContentReady } from "@/hooks/usePageContentReady";
import { resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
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
  search: "",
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
    resetPageContentGatesForTest();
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
    resetPageContentGatesForTest();
    vi.restoreAllMocks();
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
    resetPageContentGatesForTest();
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

  it("defers both shell and session plugin overlays until markAgentChatPainted() on /:prefix/chats/:agentRef", async () => {
    resetAgentChatPaintedForTest();
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    try {
      locationState.pathname = "/ACME/chats/ceo";
      const locationContextValue = {
        location: { pathname: "/ACME/chats/ceo", search: "", hash: "", state: null, key: "chat" },
        navigationType: NavigationType.Pop,
      };
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <UNSAFE_LocationContext.Provider value={locationContextValue}>
            <PluginAppShellOverlays scope="shell" />
            <PluginAppShellOverlays scope="session" />
          </UNSAFE_LocationContext.Provider>,
        );
      });

      // Neither shell nor session plugin overlay mounts before conversation paint.
      expect(container.querySelector('[data-testid="slot-support-chat"]')).toBeNull();
      expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).toBeNull();
      expect(mountCounts.mounts.size).toBe(0);

      // Signal conversation paint and flush the two-frame browser paint boundary.
      await act(async () => {
        markAgentChatPainted();
      });
      await act(async () => {
        const first = rafQueue.splice(0);
        first.forEach((cb) => cb(16));
      });
      await act(async () => {
        const second = rafQueue.splice(0);
        second.forEach((cb) => cb(32));
      });

      expect(container.querySelector('[data-testid="slot-support-chat"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="slot-runtime-analytics"]')).not.toBeNull();
      expect(mountCounts.mounts.get("support-chat")).toBe(1);
      expect(mountCounts.mounts.get("runtime-analytics")).toBe(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      resetAgentChatPaintedForTest();
    }
  });

  it("installs __PAPERCLIP_PAGE_READINESS__, skips initial mount navigation, and emits deduplicated client route transitions", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const events: Array<{ pathname: string; search: string; navigationType: string }> = [];

    function GateProbe({ ready, blocking }: { ready: boolean; blocking: boolean }) {
      usePageContentReady(ready, ready ? 128 : null);
      if (blocking) return <BlockingProbe />;
      return null;
    }

    function BlockingProbe() {
      useBlockingPageGate();
      return null;
    }

    const renderShell = async (options: {
      pathname: string;
      search?: string;
      key: string;
      navigationType: NavigationType;
      ready: boolean;
      blocking: boolean;
    }) => {
      locationState.pathname = options.pathname;
      locationState.search = options.search ?? "";
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <UNSAFE_LocationContext.Provider
              value={{
                location: {
                  pathname: options.pathname,
                  search: options.search ?? "",
                  hash: "",
                  state: null,
                  key: options.key,
                },
                navigationType: options.navigationType,
              }}
            >
              <GateProbe ready={options.ready} blocking={options.blocking} />
              <PluginAppShellOverlays scope="shell" />
              <PluginAppShellOverlays scope="session" />
            </UNSAFE_LocationContext.Provider>
          </QueryClientProvider>,
        );
      });
    };

    const root = createRoot(container);
    await renderShell({
      pathname: "/ACME/dashboard",
      key: "initial",
      navigationType: NavigationType.Pop,
      ready: false,
      blocking: true,
    });

    const bridge = (
      window as unknown as Record<
        string,
        | {
            version: number;
            readGates(): {
              blockingCount: number;
              contentCount: number;
              pendingContentCount: number;
              lastContentReadyAt: number | null;
            };
            hasPendingPrimaryData(): boolean;
            subscribeNavigation(
              listener: (event: {
                pathname: string;
                search: string;
                navigationType: string;
              }) => void,
            ): () => void;
          }
        | undefined
      >
    ).__PAPERCLIP_PAGE_READINESS__;

    expect(bridge?.version).toBe(1);
    const unsubscribe = bridge!.subscribeNavigation((event) => {
      events.push(event);
    });
    expect(events).toEqual([]);
    expect(bridge!.readGates()).toEqual({
      blockingCount: 1,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    await renderShell({
      pathname: "/ACME/issues",
      search: "?status=todo",
      key: "nav-1",
      navigationType: NavigationType.Push,
      ready: true,
      blocking: false,
    });

    expect(events).toEqual([
      {
        pathname: "/ACME/issues",
        search: "?status=todo",
        navigationType: "PUSH",
      },
    ]);
    expect(bridge!.readGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 0,
      lastContentReadyAt: 128,
    });

    unsubscribe();
    await act(async () => {
      root.unmount();
    });
    expect(
      (window as unknown as Record<string, unknown>).__PAPERCLIP_PAGE_READINESS__,
    ).toBeUndefined();
  });
});
