// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { markCachedSession, verifyCachedSession } from "@/lib/cached-session";
import { legacyPinnedNavigationStorageKey, usePinnedNavigation } from "./usePinnedNavigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  getPinnedNavigation: vi.fn(),
  updatePinnedNavigation: vi.fn(),
}));
vi.mock("@/api/sidebarPreferences", () => ({ sidebarPreferencesApi: api }));
// The session check never answers; tests confirm the session through the cache.
vi.mock("@/api/auth", () => ({ authApi: { getSession: () => new Promise(() => {}) } }));

const COMPANY = "company-a";
const USER = "pin-review";

async function flush() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

function mount(client: QueryClient, options?: { activeAgentIds?: ReadonlySet<string> | null }) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const ref: { current: ReturnType<typeof usePinnedNavigation> | null } = { current: null };
  function Harness() { ref.current = usePinnedNavigation(COMPANY, USER, options); return null; }
  return {
    ref,
    render: () => act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)),
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

describe("usePinnedNavigation", () => {
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: USER } });
    api.getPinnedNavigation.mockReset();
    api.updatePinnedNavigation.mockReset();
    // Like the server: a save changes what the next read returns.
    api.updatePinnedNavigation.mockImplementation((_company: string, data: { pins: string[] }) => {
      const saved = { pins: data.pins, updatedAt: new Date(2_000) };
      api.getPinnedNavigation.mockResolvedValue(saved);
      return Promise.resolve(saved);
    });
    localStorage.clear();
  });
  afterEach(() => { localStorage.clear(); });

  it("shows the pins the server keeps for this company, so every client sees the same list", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: [`agent-chat:${COMPANY}:agent-1`, "/skills"], updatedAt: new Date(1_000) });
    // A stale local list on this browser must not win over the server.
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/routines"]));
    const view = mount(client);
    await view.render(); await flush();
    expect(view.ref.current!.pins).toEqual([`agent-chat:${COMPANY}:agent-1`, "/skills"]);
    expect(view.ref.current!.canPin).toBe(true);
    expect(api.getPinnedNavigation).toHaveBeenCalledWith(COMPANY);
    expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("shows the default pin before the person saves any pins, without writing it", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    const view = mount(client);
    await view.render(); await flush();
    expect(view.ref.current!.pins).toEqual(["/apps"]);
    expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("saves a browser's local pins for this company once, dropping other companies' pins", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify([
      "/apps", `task:other-company:task-1`, `project:${COMPANY}:project-1`, 7,
    ]));
    const view = mount(client);
    await view.render(); await flush();
    expect(api.updatePinnedNavigation).toHaveBeenCalledTimes(1);
    expect(api.updatePinnedNavigation).toHaveBeenCalledWith(COMPANY, { pins: ["/apps", `project:${COMPANY}:project-1`] });
    expect(view.ref.current!.pins).toEqual(["/apps", `project:${COMPANY}:project-1`]);
    await view.unmount();
  });

  it("saves each toggle to the server, building on the previous change", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: ["/apps"], updatedAt: null });
    const view = mount(client);
    await view.render(); await flush();
    await act(async () => { view.ref.current!.toggle("/skills"); view.ref.current!.toggle("/apps"); });
    await flush();
    expect(view.ref.current!.pins).toEqual(["/skills"]);
    expect(api.updatePinnedNavigation.mock.calls.map(call => call[1])).toEqual([
      { pins: ["/apps", "/skills"] },
      { pins: ["/skills"] },
    ]);
    await view.unmount();
  });

  it("reports a failed save and reloads the server's pins", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: ["/apps"], updatedAt: null });
    api.updatePinnedNavigation.mockRejectedValue(new Error("offline"));
    const view = mount(client);
    await view.render(); await flush();
    await act(async () => { view.ref.current!.toggle("/skills"); });
    await flush();
    expect(view.ref.current!.error).toMatch(/Couldn’t save pinned items/);
    expect(view.ref.current!.pins).toEqual(["/apps"]);
    await view.unmount();
  });

  it("keeps a pin change when an older read finishes after it", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: ["/apps"], updatedAt: null });
    const view = mount(client);
    await view.render(); await flush();
    let finishStaleRead: (value: unknown) => void = () => {};
    api.getPinnedNavigation.mockReturnValueOnce(new Promise(resolve => { finishStaleRead = resolve; }));
    await act(async () => { void client.invalidateQueries({ queryKey: queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER) }); });
    await act(async () => { view.ref.current!.toggle("/skills"); });
    await act(async () => { finishStaleRead({ pins: ["/apps"], updatedAt: null }); });
    await flush();
    expect(view.ref.current!.pins).toEqual(["/apps", "/skills"]);
    await act(async () => { view.ref.current!.toggle("/routines"); });
    await flush();
    expect(api.updatePinnedNavigation).toHaveBeenLastCalledWith(COMPANY, { pins: ["/apps", "/skills", "/routines"] });
    await view.unmount();
  });

  it("reads the server again after the last save, so another client's change shows", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: ["/apps"], updatedAt: null });
    const view = mount(client);
    await view.render(); await flush();
    api.updatePinnedNavigation.mockImplementation((_company: string, data: { pins: string[] }) => {
      // Another client saves after this one, before this response arrives.
      api.getPinnedNavigation.mockResolvedValue({ pins: [...data.pins, "/routines"], updatedAt: new Date(3_000) });
      return Promise.resolve({ pins: data.pins, updatedAt: new Date(2_000) });
    });
    await act(async () => { view.ref.current!.toggle("/skills"); });
    await flush();
    expect(view.ref.current!.pins).toEqual(["/apps", "/skills", "/routines"]);
    await view.unmount();
  });

  it("explains a failed read and lets the person try again", async () => {
    api.getPinnedNavigation.mockRejectedValueOnce(new Error("offline"));
    const view = mount(client);
    await view.render(); await flush();
    expect(view.ref.current!.error).toMatch(/Couldn’t load pinned items/);
    expect(view.ref.current!.canPin).toBe(false);
    api.getPinnedNavigation.mockResolvedValue({ pins: ["/skills"], updatedAt: null });
    await act(async () => { view.ref.current!.retry!(); });
    await flush();
    expect(view.ref.current!.error).toBeNull();
    expect(view.ref.current!.retry).toBeNull();
    expect(view.ref.current!.pins).toEqual(["/skills"]);
    await view.unmount();
  });

  it("keeps this browser's pins when saving them fails, and says so until a retry saves them", async () => {
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/skills"]));
    api.updatePinnedNavigation.mockRejectedValueOnce(new Error("offline"));
    const view = mount(client);
    await view.render(); await flush();
    expect(view.ref.current!.pins).toEqual(["/skills"]);
    expect(view.ref.current!.error).toMatch(/other devices don’t show them/);
    await act(async () => { view.ref.current!.retry!(); });
    await flush();
    expect(api.updatePinnedNavigation).toHaveBeenLastCalledWith(COMPANY, { pins: ["/skills"] });
    expect(view.ref.current!.error).toBeNull();
    expect(view.ref.current!.pins).toEqual(["/skills"]);
    await view.unmount();
  });

  it("does not let a retried save of this browser's pins replace a newer pin change", async () => {
    let server: { pins: string[] | null; updatedAt: Date | null } = { pins: null, updatedAt: null };
    api.getPinnedNavigation.mockImplementation(() => Promise.resolve(server));
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/skills"]));
    const pendingWrites: Array<() => void> = [];
    api.updatePinnedNavigation.mockRejectedValueOnce(new Error("offline"));
    const view = mount(client);
    await view.render(); await flush();
    expect(view.ref.current!.error).toMatch(/other devices don’t show them/);
    // Each write reaches the server only when the test lets it finish.
    api.updatePinnedNavigation.mockImplementation((_company: string, data: { pins: string[] }) =>
      new Promise(resolve => pendingWrites.push(() => {
        server = { pins: data.pins, updatedAt: new Date(2_000) };
        resolve(server);
      })));
    await act(async () => { view.ref.current!.retry!(); });
    await flush();
    expect(pendingWrites).toHaveLength(1);
    await act(async () => { view.ref.current!.toggle("/routines"); });
    await flush();
    // The newest write that has started finishes first.
    while (pendingWrites.length > 0) {
      await act(async () => { pendingWrites.pop()!(); });
      await flush();
    }
    expect(server.pins).toEqual(["/skills", "/routines"]);
    expect(view.ref.current!.pins).toEqual(["/skills", "/routines"]);
    await view.unmount();
  });

  it("does not save this browser's pins over a pin change that saved while the read ran", async () => {
    let server: { pins: string[] | null; updatedAt: Date | null } = { pins: ["/apps"], updatedAt: null };
    api.getPinnedNavigation.mockImplementation(() => Promise.resolve(server));
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/skills"]));
    const view = mount(client);
    await view.render(); await flush();
    let finishSave: () => void = () => {};
    api.updatePinnedNavigation.mockImplementation((_company: string, data: { pins: string[] }) =>
      new Promise(resolve => { finishSave = () => { server = { pins: data.pins, updatedAt: new Date(2_000) }; resolve(server); }; }));
    await act(async () => { view.ref.current!.toggle("/routines"); });
    // Another read starts while the save runs and sees the server before the save.
    api.getPinnedNavigation.mockResolvedValueOnce({ pins: null, updatedAt: null });
    await act(async () => { void client.refetchQueries({ queryKey: queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER) }); });
    await flush();
    await act(async () => { finishSave(); });
    await flush();
    expect(api.updatePinnedNavigation).toHaveBeenCalledTimes(1);
    expect(server.pins).toEqual(["/apps", "/routines"]);
    expect(view.ref.current!.pins).toEqual(["/apps", "/routines"]);
    await view.unmount();
  });

  it("does not save one account's browser pins into another signed-in account", async () => {
    // The cookie now belongs to another person, but this browser kept pins for USER.
    client.setQueryData(queryKeys.auth.session, { user: { id: "someone-else" } });
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/skills"]));
    const view = mount(client);
    await view.render(); await flush();
    expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("waits for a cached session to be checked before saving this browser's pins", async () => {
    markCachedSession(client);
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    localStorage.setItem(legacyPinnedNavigationStorageKey(USER), JSON.stringify(["/skills"]));
    const view = mount(client);
    await view.render(); await flush();
    expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
    // The server confirms the cached session belongs to USER.
    await act(async () => {
      verifyCachedSession(client);
      client.setQueryData(queryKeys.auth.session, { user: { id: USER } });
    });
    await flush();
    expect(api.updatePinnedNavigation).toHaveBeenCalledWith(COMPANY, { pins: ["/skills"] });
    expect(view.ref.current!.pins).toEqual(["/skills"]);
    await view.unmount();
  });

  it("does not let a person pin before the saved list loads", async () => {
    api.getPinnedNavigation.mockReturnValue(new Promise(() => {}));
    const view = mount(client);
    await view.render();
    expect(view.ref.current!.canPin).toBe(false);
    view.ref.current!.toggle("/skills");
    expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("reorders hundreds of pins without nested scans and preserves hidden pins' slots", async () => {
    const visible = Array.from({ length: 500 }, (_, index) => `agent-chat:${COMPANY}:agent-${index}`);
    const hidden = `agent-chat:${COMPANY}:deleted-agent`;
    client.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER), {
      pins: [...visible.slice(0, 250), hidden, ...visible.slice(250)], updatedAt: null,
    });
    const view = mount(client);
    const original = Array.prototype.includes;
    let scanned = 0;
    const includes = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: unknown[], value: unknown, from?: number) {
      if (this.length >= 500 && typeof value === "string" && value.startsWith("agent-chat:")) {
        scanned += this.length;
        if (scanned > visible.length * 3) throw new Error("Pin reordering scans growing lists repeatedly");
      }
      return original.call(this, value, from);
    });
    try {
      await view.render();
      const before = view.ref.current!.pins;
      await view.render();
      expect(view.ref.current!.pins).toBe(before);
      await act(async () => view.ref.current!.reorder([...visible].reverse()));
      await flush();
      const saved = view.ref.current!.pins;
      expect(saved[250]).toBe(hidden);
      expect(saved.filter(entry => entry !== hidden)).toEqual([...visible].reverse());
      expect(scanned).toBeLessThanOrEqual(visible.length * 3);
    } finally {
      includes.mockRestore();
      await view.unmount();
    }
  });

  it("normalizes legacy /records pins to /databases while keeping a stable array reference across renders", async () => {
    client.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER), {
      pins: ["/apps", "/records", "/skills"],
      updatedAt: null,
    });
    const view = mount(client);
    try {
      await view.render();
      const first = view.ref.current!.pins;
      expect(first).toEqual(["/apps", "/databases", "/skills"]);
      await view.render();
      expect(view.ref.current!.pins).toBe(first);
    } finally {
      await view.unmount();
    }
  });

  it("enforces a 9-agent pin limit while still allowing unpinning and non-agent pins", async () => {
    const nineAgents = Array.from({ length: 9 }, (_, i) => `agent-chat:${COMPANY}:agent-${i}`);
    const tenthAgent = `agent-chat:${COMPANY}:agent-9`;
    let serverPins = nineAgents;
    api.getPinnedNavigation.mockImplementation(async () => ({
      pins: serverPins,
      updatedAt: new Date(1_000),
    }));
    api.updatePinnedNavigation.mockImplementation(async (_companyId, body) => {
      serverPins = body.pins;
      return {
        pins: body.pins,
        updatedAt: new Date(2_000),
      };
    });
    const view = mount(client);
    try {
      await view.render();
      await flush();

      expect(view.ref.current!.canPinAgent).toBe(false);

      // Attempting to pin a 10th agent is blocked.
      await act(async () => view.ref.current!.toggle(tenthAgent));
      await flush();
      expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
      expect(view.ref.current!.pins).toEqual(nineAgents);

      // Pinning a non-agent destination still works at 9 pinned agents.
      await act(async () => view.ref.current!.toggle("/skills"));
      await flush();
      expect(api.updatePinnedNavigation).toHaveBeenCalledWith(COMPANY, { pins: [...nineAgents, "/skills"] });

      // Unpinning one of the 9 agents works and re-enables pinning agents.
      await act(async () => view.ref.current!.toggle(nineAgents[0]!));
      await flush();
      expect(view.ref.current!.canPinAgent).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  it("caps legacy localStorage agent pins at 9 during migration while preserving non-agent pins", async () => {
    const elevenAgents = Array.from({ length: 11 }, (_, i) => `agent-chat:${COMPANY}:agent-${i}`);
    api.getPinnedNavigation.mockResolvedValue({ pins: null, updatedAt: null });
    api.updatePinnedNavigation.mockImplementation(async (_companyId, body) => ({
      pins: body.pins,
      updatedAt: new Date(2_000),
    }));
    localStorage.setItem(
      legacyPinnedNavigationStorageKey(USER),
      JSON.stringify(["/apps", ...elevenAgents, "/skills"]),
    );
    const view = mount(client);
    try {
      await view.render();
      await flush();
      expect(api.updatePinnedNavigation).toHaveBeenCalledWith(COMPANY, {
        pins: ["/apps", ...elevenAgents.slice(0, 9), "/skills"],
      });
    } finally {
      await view.unmount();
    }
  });

  it("refetches authoritative server pins when a pinned agent is absent from activeAgentIds without destructively pruning on the client", async () => {
    const activeEight = Array.from({ length: 8 }, (_, i) => `agent-chat:${COMPANY}:agent-${i}`);
    const deletedPin = `agent-chat:${COMPANY}:deleted-agent`;
    const replacementPin = `agent-chat:${COMPANY}:agent-replacement`;
    // Seed a cached pin list containing a deleted agent (as if it was deleted after initial load).
    client.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER), {
      pins: [...activeEight, deletedPin, "/apps"],
      updatedAt: new Date(1_000),
    });
    // The server authoritatively returns only active agents on refetch.
    let serverPins = [...activeEight, "/apps"];
    api.getPinnedNavigation.mockImplementation(async () => ({
      pins: serverPins,
      updatedAt: new Date(2_000),
    }));
    api.updatePinnedNavigation.mockImplementation(async (_companyId, body) => {
      serverPins = body.pins;
      return { pins: body.pins, updatedAt: new Date(3_000) };
    });

    const activeAgentIds = new Set([
      ...Array.from({ length: 8 }, (_, i) => `agent-${i}`),
      "agent-replacement",
    ]);
    const view = mount(client, { activeAgentIds });
    try {
      await view.render();
      await flush();

      // The hook reconciled via server refetch instead of mutating from the client roster.
      expect(api.getPinnedNavigation).toHaveBeenCalledTimes(1);
      expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
      expect(view.ref.current!.pinnedAgentCount).toBe(8);
      expect(view.ref.current!.canPinAgent).toBe(true);

      // Pinning a replacement agent now succeeds cleanly with 9 active agents.
      await act(async () => view.ref.current!.toggle(replacementPin));
      await flush();
      expect(api.updatePinnedNavigation).toHaveBeenLastCalledWith(COMPANY, {
        pins: [...activeEight, "/apps", replacementPin],
      });
      expect(view.ref.current!.pinnedAgentCount).toBe(9);
      expect(view.ref.current!.canPinAgent).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  it("never drops a valid agent pin missing from a stale client roster when toggling at the 9-agent limit", async () => {
    const nineAgents = Array.from({ length: 9 }, (_, i) => `agent-chat:${COMPANY}:agent-${i}`);
    const tenthAgent = `agent-chat:${COMPANY}:agent-9`;
    // Server still has all 9 agents (agent-8 was newly created on another device).
    api.getPinnedNavigation.mockResolvedValue({
      pins: nineAgents,
      updatedAt: new Date(1_000),
    });
    api.updatePinnedNavigation.mockImplementation(async (_companyId, body) => ({
      pins: body.pins,
      updatedAt: new Date(2_000),
    }));

    // Client roster is stale and does not include agent-8 yet.
    const staleActiveAgentIds = new Set(Array.from({ length: 8 }, (_, i) => `agent-${i}`));
    const view = mount(client, { activeAgentIds: staleActiveAgentIds });
    try {
      await view.render();
      await flush();

      expect(view.ref.current!.pinnedAgentCount).toBe(9);
      expect(view.ref.current!.canPinAgent).toBe(false);

      // Attempting to pin a 10th agent does not overwrite or remove agent-8.
      await act(async () => view.ref.current!.toggle(tenthAgent));
      await flush();
      expect(api.updatePinnedNavigation).not.toHaveBeenCalled();
      expect(view.ref.current!.pins).toEqual(nineAgents);
    } finally {
      await view.unmount();
    }
  });

  it("defers missing-agent reconciliation while a pin save is pending so in-flight changes are not overwritten", async () => {
    const activePin = `agent-chat:${COMPANY}:agent-0`;
    const missingPin = `agent-chat:${COMPANY}:deleted-agent`;
    client.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER), {
      pins: [activePin],
      updatedAt: new Date(1_000),
    });
    let resolveSave!: (value: { pins: string[]; updatedAt: Date }) => void;
    api.updatePinnedNavigation.mockImplementation(
      () => new Promise((resolve) => { resolveSave = resolve; }),
    );
    api.getPinnedNavigation.mockResolvedValue({
      pins: [activePin, "/skills"],
      updatedAt: new Date(2_000),
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const ref: { current: ReturnType<typeof usePinnedNavigation> | null } = { current: null };
    let currentActiveIds = new Set(["agent-0", "deleted-agent"]);
    function Harness() {
      ref.current = usePinnedNavigation(COMPANY, USER, { activeAgentIds: currentActiveIds });
      return null;
    }

    try {
      await act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
      await flush();

      // Start an in-flight save adding /skills while deleted-agent is also in pins.
      client.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY, USER), {
        pins: [activePin, missingPin],
        updatedAt: new Date(1_000),
      });
      await act(async () => ref.current!.toggle("/skills"));

      // Roster drops deleted-agent while the save is still pending: no refetch should fire yet.
      currentActiveIds = new Set(["agent-0"]);
      await act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
      await flush();
      expect(api.getPinnedNavigation).not.toHaveBeenCalled();

      // Once the save settles, onSettled triggers the authoritative server refresh.
      await act(async () => resolveSave({ pins: [activePin, "/skills"], updatedAt: new Date(2_000) }));
      await flush();
      expect(api.getPinnedNavigation).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
