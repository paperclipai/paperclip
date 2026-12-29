// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import {
  BROWSER_DATA_OWNER_KEY,
  clearBrowserDataForSignOut,
  isAccountStorageKey,
  reconcileBrowserDataOwner,
  startBrowserDataOwnerGuard,
} from "./account-browser-data";
import {
  clearProjectChatPreferenceMemory,
  readProjectChatPreference,
  resolveProjectChatAgentId,
  resolveProjectChatSidebarOpen,
  saveProjectChatPreference,
} from "./project-chat-preferences";

const makeAgent = (overrides: Partial<Agent> & { id: string; name: string }): Agent =>
  ({
    companyId: "company-1",
    urlKey: overrides.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    role: "general",
    title: null,
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    ...overrides,
  }) as Agent;

describe("project-chat-preferences", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearProjectChatPreferenceMemory();
  });

  afterEach(() => {
    window.localStorage.clear();
    clearProjectChatPreferenceMemory();
    vi.restoreAllMocks();
  });

  it("defaults sidebar to open and persists agent + sidebar independently per project", () => {
    expect(resolveProjectChatSidebarOpen(readProjectChatPreference("company-1", "user-1", "proj-a"))).toBe(true);

    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-2" });
    saveProjectChatPreference("company-1", "user-1", "proj-a", { sidebarOpen: false });
    saveProjectChatPreference("company-1", "user-1", "proj-b", { agentId: "agent-3", sidebarOpen: true });

    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-2",
      sidebarOpen: false,
    });
    expect(readProjectChatPreference("company-1", "user-1", "proj-b")).toEqual({
      agentId: "agent-3",
      sidebarOpen: true,
    });
    expect(resolveProjectChatSidebarOpen(readProjectChatPreference("company-1", "user-1", "proj-a"))).toBe(false);
    expect(resolveProjectChatSidebarOpen(readProjectChatPreference("company-1", "user-1", "proj-b"))).toBe(true);

    // Keys must be treated as account-scoped so sign-out clears them.
    const storedKeys = Object.keys(window.localStorage);
    expect(storedKeys.length).toBeGreaterThanOrEqual(2);
    for (const storedKey of storedKeys) {
      expect(isAccountStorageKey(storedKey)).toBe(true);
    }
  });

  it("resolves saved agent first, then primary agent, then first selectable agent", () => {
    const agents = [
      makeAgent({ id: "agent-1", name: "Alpha" }),
      makeAgent({ id: "agent-2", name: "Beta" }),
      makeAgent({ id: "agent-3", name: "Terminated", status: "terminated" }),
    ];

    expect(
      resolveProjectChatAgentId({ agents, primaryAgentId: "agent-2", savedAgentId: null }),
    ).toBe("agent-2");

    expect(
      resolveProjectChatAgentId({ agents, primaryAgentId: "agent-2", savedAgentId: "agent-1" }),
    ).toBe("agent-1");

    // Terminated saved agent falls back to primary agent.
    expect(
      resolveProjectChatAgentId({ agents, primaryAgentId: "agent-2", savedAgentId: "agent-3" }),
    ).toBe("agent-2");

    // Missing primary falls back to first selectable active agent.
    expect(
      resolveProjectChatAgentId({ agents, primaryAgentId: null, savedAgentId: null }),
    ).toBe("agent-1");

    expect(
      resolveProjectChatAgentId({
        agents: [makeAgent({ id: "agent-3", name: "Terminated", status: "terminated" })],
        primaryAgentId: "agent-3",
        savedAgentId: null,
      }),
    ).toBeNull();
  });

  it("falls back to in-memory storage when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });

    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-2", sidebarOpen: false });
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-2",
      sidebarOpen: false,
    });
  });

  it("retains pending in-memory choices when localStorage reads succeed after a failed write", () => {
    // Seed an older stored preference that remains readable in browser storage.
    saveProjectChatPreference("company-1", "user-1", "proj-a", {
      agentId: "agent-old",
      sidebarOpen: true,
    });

    // Simulate quota failure on writes while reads still return the stale stored value.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-new" });
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-new",
      sidebarOpen: true,
    });

    // A subsequent partial update must preserve the earlier unsaved agent choice.
    saveProjectChatPreference("company-1", "user-1", "proj-a", { sidebarOpen: false });
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-new",
      sidebarOpen: false,
    });

    // Once storage writes recover, the latest merged choices persist cleanly again.
    setItemSpy.mockRestore();
    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-recovered" });
    clearProjectChatPreferenceMemory();
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-recovered",
      sidebarOpen: false,
    });
  });

  it("clears in-memory and dirty fallback preferences on sign-out, account switch, cross-tab owner change, and storage removal", async () => {
    window.localStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-1");
    window.sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-1");

    // 1. Clean stored choice must not be resurrected after sign-out without a page reload.
    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-2", sidebarOpen: false });
    await clearBrowserDataForSignOut();
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({});

    // 2. Dirty in-memory choice (failed storage write) must also clear on sign-out.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    saveProjectChatPreference("company-1", "user-1", "proj-a", { agentId: "agent-dirty", sidebarOpen: false });
    setItemSpy.mockRestore();
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({
      agentId: "agent-dirty",
      sidebarOpen: false,
    });
    await clearBrowserDataForSignOut();
    expect(readProjectChatPreference("company-1", "user-1", "proj-a")).toEqual({});

    // 3. Account-owner change clears in-memory choices too.
    window.localStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-1");
    window.sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-1");
    saveProjectChatPreference("company-1", "user-1", "proj-b", { agentId: "agent-3", sidebarOpen: false });
    await reconcileBrowserDataOwner("user-2");
    expect(readProjectChatPreference("company-1", "user-1", "proj-b")).toEqual({});

    // 4. Cross-tab owner change clears dirty in-memory choices immediately.
    window.localStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-2");
    window.sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-2");
    const dirtyCrossTabSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    saveProjectChatPreference("company-1", "user-2", "proj-c", { agentId: "agent-4", sidebarOpen: false });
    dirtyCrossTabSpy.mockRestore();
    const stop = startBrowserDataOwnerGuard(new QueryClient(), window);
    try {
      window.dispatchEvent(new StorageEvent("storage", { key: BROWSER_DATA_OWNER_KEY, newValue: "user-3" }));
      expect(readProjectChatPreference("company-1", "user-2", "proj-c")).toEqual({});
    } finally {
      stop();
    }

    // 5. Clearing localStorage directly does not resurrect a previously persisted clean key.
    saveProjectChatPreference("company-1", "user-3", "proj-d", { agentId: "agent-5", sidebarOpen: false });
    window.localStorage.clear();
    expect(readProjectChatPreference("company-1", "user-3", "proj-d")).toEqual({});
  });
});
