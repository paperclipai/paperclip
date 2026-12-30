import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import {
  registerPageContentGate,
  resetPageContentGatesForTest,
  setPageContentGateReady,
  unregisterPageContentGate,
} from "./page-content-gates";
import {
  installPageReadinessBridge,
  PAPERCLIP_PAGE_READINESS_EVENT,
  PAPERCLIP_PAGE_READINESS_GLOBAL,
  type PaperclipPageReadinessBridge,
  type PaperclipPageReadinessNavigationEvent,
} from "./page-readiness-bridge";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createTargetWindow() {
  return new EventTarget() as EventTarget & Record<string, unknown>;
}

describe("installPageReadinessBridge", () => {
  afterEach(() => {
    resetPageContentGatesForTest();
  });

  it("exposes blocking and content gate transitions through readGates()", () => {
    const queryClient = new QueryClient();
    const targetWindow = createTargetWindow();
    const handle = installPageReadinessBridge(queryClient, targetWindow);
    const bridge = targetWindow[PAPERCLIP_PAGE_READINESS_GLOBAL] as PaperclipPageReadinessBridge;

    expect(bridge.version).toBe(1);
    expect(bridge.readGates()).toEqual({
      blockingCount: 0,
      contentCount: 0,
      pendingContentCount: 0,
      lastContentReadyAt: null,
    });

    const blockingGate = registerPageContentGate("blocking");
    const contentGate = registerPageContentGate("content");
    expect(bridge.readGates()).toEqual({
      blockingCount: 1,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    unregisterPageContentGate(blockingGate);
    setPageContentGateReady(contentGate, 84.2);
    expect(bridge.readGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 0,
      lastContentReadyAt: 84.2,
    });

    unregisterPageContentGate(contentGate);
    handle.uninstall();
    expect(targetWindow[PAPERCLIP_PAGE_READINESS_GLOBAL]).toBeUndefined();
  });

  it("reports hasPendingPrimaryData() only for in-flight queries with undefined data", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const targetWindow = createTargetWindow();
    const handle = installPageReadinessBridge(queryClient, targetWindow);

    expect(handle.bridge.hasPendingPrimaryData()).toBe(false);

    const coldFetch = deferred<string[]>();
    const coldPromise = queryClient.fetchQuery({
      queryKey: ["tasks", "cold"],
      queryFn: () => coldFetch.promise,
    });
    expect(handle.bridge.hasPendingPrimaryData()).toBe(true);

    coldFetch.resolve(["task-1"]);
    await coldPromise;
    expect(handle.bridge.hasPendingPrimaryData()).toBe(false);

    const warmRefetch = deferred<string[]>();
    const refetchPromise = queryClient.fetchQuery({
      queryKey: ["tasks", "cold"],
      queryFn: () => warmRefetch.promise,
      staleTime: 0,
    });
    expect(handle.bridge.hasPendingPrimaryData()).toBe(false);

    warmRefetch.resolve(["task-1", "task-2"]);
    await refetchPromise;
    expect(handle.bridge.hasPendingPrimaryData()).toBe(false);
    handle.uninstall();
  });

  it("notifies navigation subscribers, dispatches discovery events, and preserves subscribers across shared leases", () => {
    const queryClient = new QueryClient();
    const targetWindow = createTargetWindow();
    const lifecycleEvents: boolean[] = [];
    targetWindow.addEventListener(PAPERCLIP_PAGE_READINESS_EVENT, (event) => {
      lifecycleEvents.push(Boolean((event as CustomEvent<{ installed: boolean }>).detail?.installed));
    });

    const firstLease = installPageReadinessBridge(queryClient, targetWindow);
    const secondLease = installPageReadinessBridge(queryClient, targetWindow);
    expect(lifecycleEvents).toEqual([true]);

    const navigations: PaperclipPageReadinessNavigationEvent[] = [];
    const unsubscribe = firstLease.bridge.subscribeNavigation((event) => {
      navigations.push(event);
    });

    firstLease.notifyNavigation(
      { pathname: "/ACME/projects", search: "", navigationType: "PUSH" },
      "key-1:/ACME/projects::PUSH",
    );
    secondLease.notifyNavigation(
      { pathname: "/ACME/projects", search: "", navigationType: "PUSH" },
      "key-1:/ACME/projects::PUSH",
    );
    expect(navigations).toEqual([
      { pathname: "/ACME/projects", search: "", navigationType: "PUSH" },
    ]);

    firstLease.uninstall();
    expect(targetWindow[PAPERCLIP_PAGE_READINESS_GLOBAL]).toBe(secondLease.bridge);
    expect(lifecycleEvents).toEqual([true]);

    secondLease.notifyNavigation({
      pathname: "/ACME/issues/ACME-1",
      search: "?tab=activity",
      navigationType: "REPLACE",
    });
    expect(navigations).toHaveLength(2);

    unsubscribe();
    secondLease.notifyNavigation({
      pathname: "/ACME/chats",
      search: "",
      navigationType: "POP",
    });
    expect(navigations).toHaveLength(2);

    secondLease.uninstall();
    expect(targetWindow[PAPERCLIP_PAGE_READINESS_GLOBAL]).toBeUndefined();
    expect(lifecycleEvents).toEqual([true, false]);
  });
});
