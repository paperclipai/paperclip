// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectChatPeopleNav, useDirectChatPeople } from "./DirectChatPeopleNav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ list: vi.fn(), directory: vi.fn(), unreadCount: vi.fn(), sharing: { on: true } }));

vi.mock("@/api/directChats", () => ({ directChatsApi: { list: api.list, unreadCount: (...args: unknown[]) => api.unreadCount(...args) } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: async () => ({ user: { id: "user-0" }, session: { userId: "user-0" } }) } }));
vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => api.sharing.on }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/chats" }),
  Link: ({ children, to, onClick }: { children: ReactNode; to: string; onClick?: () => void }) => <a href={to} onClick={onClick}>{children}</a>,
}));

const people = (count: number) => ({
  users: Array.from({ length: count }, (_unused, index) => ({
    principalId: `user-${index + 1}`,
    status: "active",
    user: { id: `user-${index + 1}`, name: `Person ${String(index + 1).padStart(2, "0")}`, email: null, image: null },
  })),
});

describe("DirectChatPeopleNav", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    api.unreadCount.mockResolvedValue({ count: 0 });
    api.sharing.on = true;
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

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
    });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it("mounts people in batches", async () => {
    api.directory.mockResolvedValue(people(10));
    api.list.mockResolvedValue([]);
    await render(<DirectChatPeopleNav companyId="company-1" batchSize={4} />);

    expect(container.querySelectorAll("a")).toHaveLength(4);
    const more = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Show 4 more"))!;
    await act(async () => more.click());
    expect(container.querySelectorAll("a")).toHaveLength(8);
  });

  it("keeps a conversation with someone who has left the company", async () => {
    api.directory.mockResolvedValue(people(1));
    api.list.mockResolvedValue([{
      id: "chat-gone", companyId: "company-1", userId: "user-gone", lastMessageAt: "2026-12-01T10:00:00.000Z",
      lastMessage: { authorUserId: "user-gone", body: "Bye for now", shareId: null, createdAt: "2026-12-01T10:00:00.000Z" }, unreadCount: 0,
    }]);
    await render(<DirectChatPeopleNav companyId="company-1" />);

    const rows = [...container.querySelectorAll("a")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute("href")).toBe("/chats/people/user-gone");
    expect(rows[0]!.textContent).toContain("Former teammate");
    expect(rows[0]!.textContent).toContain("Bye for now");
  });

  it("masks a preview the server cut, and shows a whole one as work content", async () => {
    api.directory.mockResolvedValue(people(1));
    const chat = (id: string, body: string, bodyCut: boolean) => ({
      id, companyId: "company-1", userId: `user-${id}`, lastMessageAt: "2026-12-01T10:00:00.000Z", unreadCount: 0,
      lastMessage: { authorUserId: `user-${id}`, body, bodyCut, shareId: null, createdAt: "2026-12-01T10:00:00.000Z" },
    });
    api.list.mockResolvedValue([chat("cut", "The key is sk-live-abc", true), chat("whole", "Lunch at noon?", false)]);
    await render(<DirectChatPeopleNav companyId="company-1" />);
    const preview = (text: string) => [...container.querySelectorAll("span")].find((span) => span.textContent === text && span.children.length === 0)!;
    // A cut can split a credential so that replay redaction no longer finds it.
    expect(preview("The key is sk-live-abc").className).toContain("ph-mask");
    expect(preview("The key is sk-live-abc").className).not.toContain("ph-work-content");
    expect(preview("Lunch at noon?").className).toContain("ph-work-content");
  });

  it("keeps the work for a company of hundreds linear through search and Show more", async () => {
    const count = 400;
    api.directory.mockResolvedValue(people(count));
    api.list.mockResolvedValue(Array.from({ length: 50 }, (_unused, index) => ({
      id: `chat-${index}`, companyId: "company-1", userId: `user-${index * 7 + 1}`,
      lastMessageAt: new Date(1_800_000_000_000 - index * 60_000).toISOString(), lastMessage: null, unreadCount: 0,
    })));
    // Each change of data or search sorts the list once: about n log n
    // comparisons. The counter throws if a re-render that changes nothing
    // sorts again, or if the work grows with the square of the list.
    const WORK_LIMIT = count * 60;
    let comparisons = 0;
    const realCompare = String.prototype.localeCompare;
    const compareSpy = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, ...args) {
      if (++comparisons > WORK_LIMIT) throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      return realCompare.apply(this, args as Parameters<typeof realCompare>);
    });
    try {
      const view = (search: string) => <DirectChatPeopleNav companyId="company-1" search={search} batchSize={8} />;
      await render(view(""));
      // Batching: 8 rows of 400, the people with conversations first and newest first.
      expect(container.querySelectorAll("a")).toHaveLength(8);
      expect(container.querySelector("a")!.getAttribute("href")).toBe("/chats/people/user-1");
      const more = () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Show 8 more"))!;
      await act(async () => more().click());
      await act(async () => more().click());
      expect(container.querySelectorAll("a")).toHaveLength(24);
      // Search: "Person 39" matches 390 to 399 and 39.
      await render(view("person 39"));
      expect(container.querySelectorAll("a")).toHaveLength(11);
      expect(comparisons).toBeGreaterThan(0);
    } finally {
      compareSpy.mockRestore();
    }
  });

  it("reads older conversations on request, a page at a time", async () => {
    api.directory.mockResolvedValue(people(1));
    const chat = (n: number) => ({
      id: `chat-${n}`, companyId: "company-1", userId: `gone-${n}`, unreadCount: 0,
      lastMessageAt: new Date(1_800_000_000_000 - n * 60_000).toISOString(),
      lastMessage: { authorUserId: `gone-${n}`, body: `Message ${n}`, shareId: null, createdAt: new Date(1_800_000_000_000 - n * 60_000).toISOString() },
    });
    const first = Array.from({ length: 200 }, (_unused, n) => chat(n));
    // The older page repeats a conversation of the first page; it is listed once.
    api.list.mockImplementation(async (_company: string, before?: string | null) => (before ? [chat(199), chat(200)] : first));
    await render(<DirectChatPeopleNav companyId="company-1" batchSize={300} />);
    // One person from the directory, and the 200 conversations of the first page.
    expect(container.querySelectorAll("a")).toHaveLength(201);
    expect(container.textContent).not.toContain("Message 200");

    const older = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Show older conversations")!;
    await act(async () => { older.click(); });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.list).toHaveBeenLastCalledWith("company-1", first[199]!.lastMessageAt);
    expect(container.querySelectorAll("a")).toHaveLength(202);
    expect(container.textContent).toContain("Message 200");
    // The older page was not full, so there is nothing more to ask for.
    expect(container.textContent).not.toContain("Show older conversations");

    // A new conversation pushes chat 199 out of the first page. The older
    // pages are read again from the new boundary, so chat 199 stays listed.
    const fresh = { ...chat(-1), id: "chat-new", userId: "gone-new" };
    const moved = [fresh, ...first.slice(0, 199)];
    api.list.mockImplementation(async (_company: string, before?: string | null) =>
      before ? (before === moved[199]!.lastMessageAt ? [chat(199), chat(200)] : [chat(200)]) : moved);
    await act(async () => { await client.invalidateQueries({ queryKey: ["direct-chats", "company-1", "list"], exact: true }); });
    for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.list).toHaveBeenLastCalledWith("company-1", moved[199]!.lastMessageAt);
    expect(container.querySelectorAll("a")).toHaveLength(203);
    expect(container.querySelector('a[href="/chats/people/gone-199"]')).not.toBeNull();
  });

  it("offers no people, paging or failure once Chat sharing is turned off", async () => {
    api.directory.mockResolvedValue(people(1));
    api.list.mockImplementation(async (_companyId: string, before?: string) => {
      if (before) throw new Error("older unavailable");
      return Array.from({ length: 200 }, (_unused, index) => ({
        id: `chat-${index}`, companyId: "company-1", userId: `gone-${index}`, unreadCount: 0,
        lastMessageAt: new Date(1_800_000_000_000 - index * 60_000).toISOString(),
        lastMessage: { authorUserId: `gone-${index}`, body: "Hi", shareId: null, createdAt: new Date(1_800_000_000_000 - index * 60_000).toISOString() },
      }));
    });
    let seen: ReturnType<typeof useDirectChatPeople> | null = null;
    function Probe() {
      seen = useDirectChatPeople("company-1");
      return null;
    }
    await render(<Probe />);
    expect(seen!.enabled).toBe(true);
    expect(seen!.older).not.toBeNull();
    await act(async () => { seen!.older!.load(); });
    await render(<Probe />);
    expect(seen!.failure).not.toBeNull();

    api.sharing.on = false;
    await render(<Probe />);
    expect(seen!.enabled).toBe(false);
    expect(seen!.people).toEqual([]);
    expect(seen!.older).toBeNull();
    expect(seen!.failure).toBeNull();
  });

  it("does not carry older conversations over to another company", async () => {
    api.directory.mockResolvedValue(people(1));
    const page = (company: string, from: number, count: number) => Array.from({ length: count }, (_unused, index) => {
      const n = from + index;
      const at = new Date(1_800_000_000_000 - n * 60_000).toISOString();
      return { id: `${company}-chat-${n}`, companyId: company, userId: `${company}-gone-${n}`, unreadCount: 0, lastMessageAt: at,
        lastMessage: { authorUserId: `${company}-gone-${n}`, body: `${company} message ${n}`, shareId: null, createdAt: at } };
    });
    api.list.mockImplementation(async (company: string, before?: string | null) => (before ? page(company, 200, 1) : page(company, 0, 200)));
    await render(<DirectChatPeopleNav companyId="company-1" batchSize={300} />);
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Show older conversations")!.click(); });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("company-1 message 200");

    // The same sidebar, now on another company: nothing of the first one is listed.
    await render(<DirectChatPeopleNav companyId="company-2" batchSize={300} />);
    expect(container.textContent).toContain("company-2 message 0");
    expect(container.textContent).not.toContain("company-1 message");
    expect(container.textContent).toContain("Show older conversations");
  });

  it("shows a failed unread count, the number behind the Chat badge, with a retry", async () => {
    api.directory.mockResolvedValue(people(2));
    api.list.mockResolvedValue([]);
    api.unreadCount.mockRejectedValueOnce(new Error("count down"));
    await render(<DirectChatPeopleNav companyId="company-1" />);
    expect(container.textContent).toContain("count down");
    // The people stay listed.
    expect(container.querySelectorAll("a").length).toBeGreaterThan(0);
    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!.click();
    });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain("count down");
  });

  it("keeps the older-conversations button when a search matches nobody listed", async () => {
    api.directory.mockResolvedValue(people(1));
    api.list.mockResolvedValue(Array.from({ length: 200 }, (_unused, n) => ({
      id: `chat-${n}`, companyId: "company-1", userId: "user-1", unreadCount: 0, lastMessage: null,
      lastMessageAt: new Date(1_800_000_000_000 - n * 60_000).toISOString(),
    })));
    await render(<DirectChatPeopleNav companyId="company-1" search="former teammate" />);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("Show older conversations");
  });

  it("returns the same failure while the failed read stays the same", async () => {
    api.directory.mockResolvedValue(people(2));
    api.list.mockRejectedValue(new Error("boom"));
    let seen: ReturnType<typeof useDirectChatPeople> | null = null;
    function Probe() {
      seen = useDirectChatPeople("company-1");
      return null;
    }
    await render(<Probe />);
    const first = seen!.failure;
    expect(first).not.toBeNull();
    await render(<Probe />);
    expect(seen!.failure).toBe(first);
  });

  it("keeps the people it has and shows the failure when conversations fail to load", async () => {
    api.directory.mockResolvedValue(people(2));
    api.list.mockRejectedValue(new Error("boom"));
    await render(<DirectChatPeopleNav companyId="company-1" />);

    expect(container.querySelectorAll("a")).toHaveLength(2);
    expect(container.textContent).toContain("boom");
    expect([...container.querySelectorAll("button")].some((button) => /retry|try again/i.test(button.textContent ?? ""))).toBe(true);
  });
});
