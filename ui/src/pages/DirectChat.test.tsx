// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectChatMessage, DirectChatThread } from "@paperclipai/shared";
import { composerSubmitKeyLabel } from "@/lib/composer-submit";
import * as inboxLib from "@/lib/inbox";
import { DirectChat } from "./DirectChat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  getThread: vi.fn(),
  send: vi.fn(),
  markRead: vi.fn(),
  experimentalSettings: vi.fn(),
  directory: vi.fn(),
  preference: vi.fn(),
  focusShare: { id: "share-1" },
}));

vi.mock("@/api/directChats", () => ({ directChatsApi: { getThread: api.getThread, send: api.send, markRead: api.markRead } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/api/workspacePreferences", () => ({ workspacePreferencesApi: { get: api.preference } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: async () => ({ user: { id: "user-1" }, session: { userId: "user-1" } }) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/lib/router", () => ({
  useParams: () => ({ userId: "user-2" }),
  useSearchParams: () => [new URLSearchParams(`share=${api.focusShare.id}`)],
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => <div data-markdown>{children}</div>,
}));

const snapshot = {
  authorType: "user" as const, authorUserId: "user-2", authorAgentId: null, body: "Approved up to **$2,000**.",
  title: null, detail: null, createdAt: "2026-12-01T10:00:00.000Z", attachments: [],
};
const shareMessage: DirectChatMessage = {
  id: "m1", authorUserId: "user-2", body: null, shareId: "share-1", createdAt: "2026-12-01T12:00:00.000Z",
  share: {
    id: "share-1", companyId: "company-1", issueId: "issue-9", issueIdentifier: "PAP-42", issueTitle: "Quarterly budget",
    note: "Worth a look", createdByUserId: "user-2", createdAt: "2026-12-01T12:00:00.000Z",
    items: [{ id: "i1", type: "comment", sourceId: "comment-1", position: 0, snapshot }],
    recipients: [{ type: "user", id: "user-1", readAt: null }],
  },
};
const thread = (messages: DirectChatMessage[]): DirectChatThread => ({ chatId: "chat-1", userId: "user-2", messages, nextBefore: null });

describe("DirectChat", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    api.focusShare.id = "share-1";
    Element.prototype.scrollIntoView = vi.fn();
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.markRead.mockResolvedValue({ changed: true });
    api.preference.mockResolvedValue({ userId: "user-1", submitWithModEnter: false });
    api.directory.mockResolvedValue({
      users: [{ principalId: "user-2", status: "active", user: { id: "user-2", name: "Dana Sender", email: null, image: null } }],
    });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  async function render() {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><DirectChat /></QueryClientProvider>);
    });
    // Settings, then the thread, then the read call each settle on their own turn.
    for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it("shows a received share in the conversation with its sender and reads the conversation once", async () => {
    api.getThread.mockResolvedValue(thread([shareMessage]));
    await render();

    const card = container.querySelector('[data-testid="direct-chat-share"]')!;
    expect(card.textContent).toContain("Shared 1 message");
    expect(card.textContent).toContain("Worth a look");
    expect(card.textContent).toContain("Approved up to **$2,000**.");
    expect(card.querySelector("a")?.getAttribute("href")).toBe("/issues/PAP-42#comment-comment-1");
    expect(container.querySelector("#direct-chat-share-share-1")).not.toBeNull();
    expect(container.textContent).toContain("Dana Sender");
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(api.markRead).toHaveBeenCalledWith("company-1", "user-2", shareMessage.createdAt);
  });

  it("offers the share's own page when the conversation does not hold the share the link named", async () => {
    api.getThread.mockResolvedValue(thread([{ id: "m1", authorUserId: "user-2", body: "Hello", shareId: null, share: null, createdAt: "2026-12-01T12:00:00.000Z" }]));
    await render();
    const notice = container.querySelector('[data-testid="direct-chat-missing-share"]')!;
    expect(notice.querySelector("a")!.getAttribute("href")).toBe("/shares/share-1");
  });

  it("drops the missing-share notice when the link changes to a share the conversation holds", async () => {
    api.focusShare.id = "share-gone";
    api.getThread.mockResolvedValue(thread([shareMessage]));
    await render();
    expect(container.querySelector('[data-testid="direct-chat-missing-share"] a')!.getAttribute("href")).toBe("/shares/share-gone");

    api.focusShare.id = "share-1";
    await render();
    expect(container.querySelector('[data-testid="direct-chat-missing-share"]')).toBeNull();

    api.focusShare.id = "share-gone";
    await render();
    expect(container.querySelector('[data-testid="direct-chat-missing-share"] a')!.getAttribute("href")).toBe("/shares/share-gone");
  });

  it("does not read a conversation opened in a background tab until the reader comes to it", async () => {
    const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      api.getThread.mockResolvedValue(thread([shareMessage]));
      await render();
      expect(container.querySelector('[data-testid="direct-chat-share"]')).not.toBeNull();
      expect(api.markRead).not.toHaveBeenCalled();
      state.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(api.markRead).toHaveBeenCalledTimes(1);
    } finally {
      state.mockRestore();
    }
  });

  it("says so when a share can no longer be opened, and reads the visit under my own newest message", async () => {
    api.getThread.mockResolvedValue(thread([
      { ...shareMessage, share: null },
      { id: "m2", authorUserId: "user-1", body: "Thanks", shareId: null, share: null, createdAt: "2026-12-01T13:00:00.000Z" },
    ]));
    await render();

    expect(container.querySelector('[data-testid="direct-chat-share-unavailable"]')).not.toBeNull();
    expect(container.querySelector('[data-direct-chat-message="mine"]')?.textContent).toContain("Thanks");
    expect(api.markRead).toHaveBeenCalledTimes(1);
  });

  it("shows a failed read with a retry that reads up to the newest message on screen", async () => {
    api.getThread.mockResolvedValue(thread([shareMessage]));
    api.markRead.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ changed: true });
    await render();

    expect(container.textContent).toContain("boom");
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    await act(async () => { retry.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.markRead).toHaveBeenCalledTimes(2);
    expect(api.markRead).toHaveBeenLastCalledWith("company-1", "user-2", shareMessage.createdAt);
    expect(container.textContent).not.toContain("boom");
  });

  it("loads earlier messages until the share the Inbox pointed to is on the page", async () => {
    const newer: DirectChatMessage = { id: "m5", authorUserId: "user-2", body: "Later", shareId: null, share: null, createdAt: "2026-12-02T12:00:00.000Z" };
    api.getThread.mockImplementation(async (_company: string, _user: string, before?: string | null) =>
      before ? thread([shareMessage]) : { ...thread([newer]), nextBefore: newer.createdAt });
    await render();

    expect(api.getThread).toHaveBeenCalledTimes(2);
    expect(api.getThread.mock.calls.at(-1)!.slice(0, 3)).toEqual(["company-1", "user-2", newer.createdAt]);
    const card = container.querySelector("#direct-chat-share-share-1")!;
    expect(card).not.toBeNull();
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(card);
  });

  it("shows a failed settings read with a retry, not a missing conversation", async () => {
    api.experimentalSettings.mockRejectedValueOnce(new Error("settings down")).mockResolvedValue({ enableChatSharing: true });
    api.getThread.mockResolvedValue(thread([]));
    await render();
    expect(container.textContent).not.toContain("Conversation not found");
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    expect(retry).toBeDefined();
    await act(async () => { retry.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("No messages yet");
  });

  it("shows a failed lookup of names with a retry, and keeps the messages", async () => {
    const loaded = await api.directory();
    api.directory.mockReset();
    api.directory.mockRejectedValueOnce(new Error("names down")).mockResolvedValue(loaded);
    api.getThread.mockResolvedValue(thread([shareMessage]));
    await render();
    expect(container.querySelector('[data-testid="direct-chat-share"]')).not.toBeNull();
    expect(container.textContent).toContain("names down");
    expect(container.textContent).not.toContain("Dana Sender");
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    await act(async () => { retry.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    for (let turn = 0; turn < 3; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain("names down");
    expect(container.textContent).toContain("Dana Sender");
  });

  it("keeps the reader's place when a message arrives while they read older ones", async () => {
    let report: (entries: Array<{ isIntersecting: boolean }>) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { report = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const older: DirectChatMessage = { id: "m1", authorUserId: "user-2", body: "First", shareId: null, share: null, createdAt: "2026-12-01T12:00:00.000Z" };
      const arriving = (id: string, at: string): DirectChatMessage => ({ id, authorUserId: "user-2", body: `New ${id}`, shareId: null, share: null, createdAt: at });
      api.getThread.mockResolvedValue(thread([older]));
      await render();
      const scrolls = () => vi.mocked(Element.prototype.scrollIntoView).mock.calls.length;
      const refresh = async (messages: DirectChatMessage[]) => {
        api.getThread.mockResolvedValue(thread(messages));
        await act(async () => { await client.refetchQueries({ queryKey: ["direct-chats"] }); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      };
      // At the end: a new message scrolls to it.
      act(() => report([{ isIntersecting: true }]));
      const atEnd = scrolls();
      await refresh([older, arriving("m2", "2026-12-01T12:05:00.000Z")]);
      expect(scrolls()).toBeGreaterThan(atEnd);
      // Scrolled up: the next message leaves the reader where they are.
      act(() => report([{ isIntersecting: false }]));
      const scrolledUp = scrolls();
      await refresh([older, arriving("m2", "2026-12-01T12:05:00.000Z"), arriving("m3", "2026-12-01T12:06:00.000Z")]);
      expect(container.textContent).toContain("New m3");
      expect(scrolls()).toBe(scrolledUp);
      // The message they have not reached stays unread; scrolling down to it reads it.
      expect(api.markRead).toHaveBeenLastCalledWith("company-1", "user-2", "2026-12-01T12:05:00.000Z");
      await act(async () => { report([{ isIntersecting: true }]); });
      expect(api.markRead).toHaveBeenLastCalledWith("company-1", "user-2", "2026-12-01T12:06:00.000Z");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the work for a long conversation linear, and does none of it while typing", async () => {
    const perPage = 100;
    const pages = 3;
    // Oldest first within a page; every third message is a share with a comment by an agent.
    const page = (index: number): DirectChatThread => ({
      chatId: "chat-1", userId: "user-2",
      messages: Array.from({ length: perPage }, (_unused, row) => {
        const n = (pages - 1 - index) * perPage + row;
        const createdAt = new Date(1_800_000_000_000 + n * 60_000).toISOString();
        return n % 3 === 0
          ? { ...shareMessage, id: `m${n}`, shareId: `share-${n}`, createdAt,
              share: { ...shareMessage.share!, id: `share-${n}`, items: [{ id: `i${n}`, type: "comment" as const, sourceId: `c${n}`, position: 0, snapshot: { ...snapshot, authorType: "agent" as const, authorUserId: null, authorAgentId: "agent-1" } }] } }
          : { id: `m${n}`, authorUserId: n % 2 ? "user-1" : "user-2", body: `Message ${n}`, shareId: null, share: null, createdAt };
      }),
      nextBefore: index < pages - 1 ? `cursor-${index + 1}` : null,
    });
    api.getThread.mockImplementation(async (_company: string, _user: string, before?: string | null) => page(before ? Number(before.split("-")[1]) : 0));
    // Each share card describes its items once per render of the messages.
    // Loading a page renders the cards loaded so far. The counter throws if a
    // card is described again and again, or if the work grows with the square
    // of the conversation; typing must not describe any card at all.
    const shares = Math.ceil((perPage * pages) / 3);
    const WORK_LIMIT = shares * 4;
    let described = 0;
    const realDescribe = inboxLib.describeChatShareItems;
    const describeSpy = vi.spyOn(inboxLib, "describeChatShareItems").mockImplementation((counts) => {
      if (++described > WORK_LIMIT) throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      return realDescribe(counts);
    });
    try {
      await render();
      const rows = () => container.querySelectorAll("[data-direct-chat-message]").length;
      // The Inbox link in this test names a share that is not in the
      // conversation, so the page loads every earlier page looking for it.
      await vi.waitFor(() => expect(rows()).toBe(perPage * pages));
      expect(container.querySelectorAll('[data-testid="direct-chat-share"]')).toHaveLength(shares);

      const beforeTyping = described;
      const field = container.querySelector("textarea")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      for (const value of ["L", "Lu", "Lun", "Lunc", "Lunch"]) {
        await act(async () => {
          setValue.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      expect(field.value).toBe("Lunch");
      expect(described).toBe(beforeTyping);
    } finally {
      describeSpy.mockRestore();
    }
  });

  it("keeps the messages and shows a notice when a refresh fails", async () => {
    const mine: DirectChatMessage = { id: "m2", authorUserId: "user-1", body: "Thanks", shareId: null, share: null, createdAt: "2026-12-01T13:00:00.000Z" };
    api.getThread.mockResolvedValueOnce(thread([mine])).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(thread([mine]));
    await render();
    expect(container.textContent).toContain("Thanks");

    await act(async () => { await client.refetchQueries({ queryKey: ["direct-chats"] }).catch(() => {}); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("Thanks");
    expect(container.textContent).toContain("offline");
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    await act(async () => { retry.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain("offline");
  });

  it("stops looking for the share when earlier messages fail to load, and offers a retry", async () => {
    const newer: DirectChatMessage = { id: "m5", authorUserId: "user-2", body: "Later", shareId: null, share: null, createdAt: "2026-12-02T12:00:00.000Z" };
    api.getThread.mockImplementation(async (_company: string, _user: string, before?: string | null) => {
      if (before) throw new Error("boom");
      return { ...thread([newer]), nextBefore: newer.createdAt };
    });
    await render();

    expect(api.getThread).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Later");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect([...container.querySelectorAll("button")].some((button) => /retry|try again/i.test(button.textContent ?? ""))).toBe(true);
  });

  it("sends a message with one request id across a retry", async () => {
    api.getThread.mockResolvedValue(thread([]));
    api.send.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ id: "m9" });
    await render();
    expect(container.textContent).toContain("No messages yet");

    const field = container.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(field, "Lunch?");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = container.querySelector("form")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't send the message.");
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(api.send).toHaveBeenCalledTimes(2);
    const [first, second] = api.send.mock.calls.map((call) => call[2]);
    expect(first.body).toBe("Lunch?");
    expect(second.clientRequestId).toBe(first.clientRequestId);
    expect(field.value).toBe("");
  });

  it("sends a message on a plain-HTTP preview, where the browser has no crypto.randomUUID", async () => {
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      api.getThread.mockResolvedValue(thread([]));
      api.send.mockResolvedValueOnce({ id: "m9" });
      await render();

      const field = container.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Lunch?");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

      expect(api.send).toHaveBeenCalledTimes(1);
      expect(api.send.mock.calls[0]![2].clientRequestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      Reflect.deleteProperty(globalThis.crypto, "randomUUID");
    }
  });

  it("sends an edited retry as a new message and keeps text typed while a send is on its way", async () => {
    api.getThread.mockResolvedValue(thread([]));
    let finish: (value: { id: string }) => void = () => {};
    api.send
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render();

    const field = container.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    const type = (value: string) => act(async () => {
      setValue.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = container.querySelector("form")!;
    const submit = async () => {
      await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    await type("Lunch?");
    await submit();
    await type("Lunch at noon?");
    await submit();
    const [first, second] = api.send.mock.calls.map((call) => call[2]);
    expect(second.body).toBe("Lunch at noon?");
    expect(second.clientRequestId).not.toBe(first.clientRequestId);

    await type("Lunch at noon? Or one?");
    await act(async () => { finish({ id: "m9" }); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(field.value).toBe("Lunch at noon? Or one?");
  });

  describe("the Return key", () => {
    async function typeAndPress(keys: KeyboardEventInit) {
      api.getThread.mockResolvedValue(thread([]));
      api.send.mockResolvedValue({ id: "m9" });
      await render();
      const field = container.querySelector("textarea")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(field, "Lunch?");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...keys }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    it("sends when the person sends with Enter", async () => {
      await typeAndPress({});
      expect(api.send).toHaveBeenCalledTimes(1);
      expect(container.querySelector('button[type="submit"]')?.getAttribute("title")).toBe(`Send (${composerSubmitKeyLabel("enter")})`);
    });

    it("adds a line and does not send when the person sends with Cmd/Ctrl+Enter", async () => {
      api.preference.mockResolvedValue({ userId: "user-1", submitWithModEnter: true });
      await typeAndPress({});
      expect(api.send).not.toHaveBeenCalled();
      expect(container.querySelector('button[type="submit"]')?.getAttribute("title")).toBe(`Send (${composerSubmitKeyLabel("mod-enter")})`);
    });

    it("sends on Cmd/Ctrl+Enter when that is the person's shortcut", async () => {
      api.preference.mockResolvedValue({ userId: "user-1", submitWithModEnter: true });
      await typeAndPress({ ctrlKey: true });
      expect(api.send).toHaveBeenCalledTimes(1);
    });

    it("does not send while the person's shortcut is not known", async () => {
      api.preference.mockRejectedValue(new Error("offline"));
      await typeAndPress({});
      expect(api.send).not.toHaveBeenCalled();
    });
  });
});
