// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { _resetPluginModuleLoader, usePluginSlots } from "@/plugins/slots";
import { SentryGate } from "./SentryGate";

const getSessionMock = vi.hoisted(() => vi.fn());
const listUiContributionsMock = vi.hoisted(() => vi.fn<() => Promise<PluginUiContribution[]>>());
const initBrowserErrorMonitoringMock = vi.hoisted(() => vi.fn(async (_dsn: string, _environment?: string) => {}));
const teardownBrowserErrorMonitoringMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/api/auth", () => ({
  authApi: { getSession: () => getSessionMock() },
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: { listUiContributions: () => listUiContributionsMock() },
}));

vi.mock("@/lib/sentry", () => ({
  initBrowserErrorMonitoring: (dsn: string, environment?: string) => initBrowserErrorMonitoringMock(dsn, environment),
  teardownBrowserErrorMonitoring: () => teardownBrowserErrorMonitoringMock(),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("SentryGate", () => {
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    listUiContributionsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    queryClient.clear();
    _resetPluginModuleLoader();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderGate() {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SentryGate />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
    return root;
  }

  it("loads no SDK when the session query answers null", async () => {
    getSessionMock.mockResolvedValue(null);

    const root = await renderGate();

    expect(initBrowserErrorMonitoringMock).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
    root.unmount();
  });

  it("loads no SDK when the session sentryDsn is null", async () => {
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: null,
    });

    const root = await renderGate();

    expect(initBrowserErrorMonitoringMock).not.toHaveBeenCalled();
    root.unmount();
  });

  it("opens the gate once when the session carries a DSN", async () => {
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });

    const root = await renderGate();

    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledWith("https://public@o0.ingest.sentry.io/1", undefined);
    root.unmount();
  });

  it("opens the gate after a signed-out session query refetches with a DSN", async () => {
    getSessionMock.mockResolvedValue(null);
    const root = await renderGate();
    expect(initBrowserErrorMonitoringMock).not.toHaveBeenCalled();

    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.auth.session });
    });
    await flushReact();

    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledWith("https://public@o0.ingest.sentry.io/1", undefined);
    root.unmount();
  });

  it("restarts monitoring when the session environment changes with the same DSN", async () => {
    const session = {
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
      sentryEnvironment: "staging",
    };
    getSessionMock.mockResolvedValue(session);
    const root = await renderGate();
    try {
      expect(initBrowserErrorMonitoringMock).toHaveBeenLastCalledWith(session.sentryDsn, "staging");
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKeys.auth.session });
      });
      await flushReact();
      expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
      expect(teardownBrowserErrorMonitoringMock).not.toHaveBeenCalled();

      getSessionMock.mockResolvedValue({ ...session, sentryEnvironment: "production" });
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKeys.auth.session });
      });
      await flushReact();
      expect(teardownBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
      expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(2);
      expect(initBrowserErrorMonitoringMock).toHaveBeenLastCalledWith(session.sentryDsn, "production");
      expect(teardownBrowserErrorMonitoringMock.mock.invocationCallOrder[0])
        .toBeLessThan(initBrowserErrorMonitoringMock.mock.invocationCallOrder[1]);
    } finally {
      root.unmount();
    }
  });

  it("closes browser monitoring when sign-out clears the session's DSN", async () => {
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });
    const root = await renderGate();
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(teardownBrowserErrorMonitoringMock).not.toHaveBeenCalled();

    // `useSignOut` resets the session query on sign-out; a mounted observer
    // (this component) sees its data drop to `undefined` immediately.
    getSessionMock.mockResolvedValue(null);
    await act(async () => {
      queryClient.resetQueries({ queryKey: queryKeys.auth.session });
    });
    await flushReact();

    expect(teardownBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    // Signing back in must start a fresh client, not skip re-init.
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    root.unmount();
  });

  it("closes browser monitoring when the gate unmounts while a session DSN is set", async () => {
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });
    const root = await renderGate();
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);

    root.unmount();

    expect(teardownBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
  });

  it("suppresses fallback Sentry initialization when the cloud-observability slot is active", async () => {
    vi.stubGlobal("__paperclipPluginBridge__", {});
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    listUiContributionsMock.mockResolvedValue([
      {
        pluginId: "observability-plugin",
        pluginKey: "paperclip-cloud.plugin-observability",
        displayName: "Observability",
        version: "1.0.0",
        uiEntryFile: "index.js",
        launchers: [],
        slots: [
          {
            id: "cloud-observability",
            type: "appShellOverlay",
            displayName: "Observability Runtime",
            exportName: "ObservabilityRuntime",
          },
        ],
      },
    ]);
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });

    const root = await renderGate();

    expect(initBrowserErrorMonitoringMock).not.toHaveBeenCalled();
    root.unmount();
  });

  it("waits while appShellOverlay slots are loading before opening fallback Sentry", async () => {
    let resolveContributions!: (value: PluginUiContribution[]) => void;
    listUiContributionsMock.mockReturnValue(
      new Promise<PluginUiContribution[]>((resolve) => {
        resolveContributions = resolve;
      }),
    );
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });

    const root = await renderGate();
    expect(initBrowserErrorMonitoringMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveContributions([]);
    });
    await flushReact();

    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledWith("https://public@o0.ingest.sentry.io/1", undefined);
    root.unmount();
  });

  it("fails open to fallback Sentry when plugin discovery ends with a temporary HTTP 503 error", async () => {
    listUiContributionsMock.mockRejectedValue(
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
    );
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });

    let observedSlots: ReturnType<typeof usePluginSlots> | null = null;
    function SlotsProbe() {
      observedSlots = usePluginSlots({ slotTypes: ["appShellOverlay"] });
      return null;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlotsProbe />
          <SentryGate />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();

    // Confirm the real hook exposes the transient-error shape (isLoading stays
    // true and errorMessage stays null while hasDiscoveryFailure is true).
    expect(observedSlots).toMatchObject({
      isLoading: true,
      isDiscoveryLoading: true,
      hasDiscoveryFailure: true,
      errorMessage: null,
    });
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledWith("https://public@o0.ingest.sentry.io/1", undefined);
    root.unmount();
  });

  it("fails open to fallback Sentry when appShellOverlay slot loading errors", async () => {
    listUiContributionsMock.mockRejectedValue(
      Object.assign(new Error("Internal server error"), { status: 500 }),
    );
    getSessionMock.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "a@b.com", name: "Jane", image: null },
      sentryDsn: "https://public@o0.ingest.sentry.io/1",
    });

    const root = await renderGate();

    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initBrowserErrorMonitoringMock).toHaveBeenCalledWith("https://public@o0.ingest.sentry.io/1", undefined);
    root.unmount();
  });
});
