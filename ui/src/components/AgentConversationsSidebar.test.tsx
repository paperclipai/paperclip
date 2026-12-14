// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentConversationsSidebar } from "./AgentConversationsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof PointerEvent === "undefined") {
  (globalThis as { PointerEvent?: typeof MouseEvent }).PointerEvent = MouseEvent;
}

const agent = (id: string, name: string) => ({ id, name, companyId: "company-1", urlKey: name.toLowerCase(), role: "general", title: null,
  status: "idle", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }) as unknown as Agent;
const query = <T,>(data: T) => ({ data, isSuccess: true, isPending: false, isFetched: true, error: null, status: "success", fetchStatus: "idle", refetch: vi.fn() });
const smallRoster = [agent("a-1", "Alpha"), agent("b-1", "Bravo"), agent("c-1", "Charlie"), agent("d-1", "Delta")];
const smallChats = [{ id: "chat-c", conversationAgentId: "c-1" }, { id: "chat-a", conversationAgentId: "a-1" }] as Issue[];
const data = { roster: smallRoster, chats: smallChats };
const api = vi.hoisted(() => ({ terminate: vi.fn(), remove: vi.fn(), get: vi.fn() }));

vi.mock("@/api/agents", () => ({ agentsApi: api }));
vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({ companyId: "company-1", userId: "user-1", agents: query(data.roster), chats: query(data.chats), session: query({}) }),
  useOpenAgentChat: () => vi.fn(),
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" } }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewAgent: vi.fn() }) }));
vi.mock("@/hooks/useResourceMemberships", () => ({ useResourceMemberships: () => ({ isSuccess: false }), resourceMembershipState: () => "member" }));
vi.mock("./AgentChatPin", () => ({
  useAgentChatPins: () => ({ orderedKeys: [], error: null, reorder: vi.fn() }),
  agentChatPinKey: (companyId: string, id: string) => `agent-chat:${companyId}:${id}`,
  AgentChatPin: () => null,
}));

describe("AgentConversationsSidebar", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let navigateTo: NavigateFunction = () => undefined;
  let pathname = "";

  function Probe() {
    navigateTo = useNavigate();
    pathname = useLocation().pathname;
    return null;
  }

  beforeEach(() => {
    data.roster = smallRoster;
    data.chats = smallChats;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  function renderAt(path: string) {
    act(() => root?.unmount());
    container?.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}><AgentConversationsSidebar /><Probe /></MemoryRouter>
    </QueryClientProvider>));
    return [...container.querySelectorAll('nav[aria-label="Agent conversations"] a')].map(link => link.getAttribute("aria-label"));
  }

  function openDeleteDialog(name: string) {
    const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${name}"]`)!;
    act(() => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      trigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });
    act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === `Delete ${name}`)!.click());
    return [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(button => button.textContent === "Delete agent")!;
  }

  it("keeps an opened agent without a chat in its place instead of moving it to the top", () => {
    const expected = ["Open chat with Charlie", "Open chat with Alpha", "Open chat with Bravo", "Open chat with Delta"];
    expect(renderAt("/chats")).toEqual(expected);
    expect(renderAt("/chats/delta")).toEqual(expected);
  });

  it("orders hundreds of agents with bounded work when one without a chat is opened", () => {
    data.roster = Array.from({ length: 600 }, (_, index) => agent(`agent-${index}`, `Agent${String(index).padStart(3, "0")}`));
    data.chats = data.roster.slice(0, 200).reverse().map(item => ({ id: `chat-${item.id}`, conversationAgentId: item.id }) as Issue);
    const compare = String.prototype.localeCompare;
    const limit = 8_000;
    let calls = 0;
    const spy = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, ...args: Parameters<string["localeCompare"]>) {
      calls += 1;
      if (calls > limit) throw new Error(`localeCompare ran more than ${limit} times`);
      return compare.apply(this, args);
    });
    try {
      const closed = renderAt("/chats");
      calls = 0;
      const opened = renderAt("/chats/agent450");
      expect(calls).toBeLessThanOrEqual(limit);
      expect(opened).toEqual(closed);
      expect(opened).toHaveLength(600);
      expect(opened[0]).toBe("Open chat with Agent199");
      expect(opened[200]).toBe("Open chat with Agent200");
      expect(opened.indexOf("Open chat with Agent450")).toBe(450);
    } finally {
      spy.mockRestore();
    }
  });

  it("moves the open chat to the agent id after terminating it, even when the roster updates first", async () => {
    let finish: (value: unknown) => void = () => undefined;
    api.terminate.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    renderAt("/chats/delta");
    const confirm = openDeleteDialog("Delta");
    act(() => confirm.click());
    data.roster = smallRoster.map(item => item.id === "d-1" ? { ...item, status: "terminated" } as Agent : item);
    act(() => navigateTo("/chats/delta", { replace: true, state: { rosterRefreshed: true } }));
    expect(document.querySelector('a[aria-current="page"]')).toBeNull();
    await act(async () => finish({}));
    expect(api.terminate).toHaveBeenCalledWith("d-1", "company-1");
    expect(pathname).toMatch(/\/chats\/d-1$/);
  });

  it("does not navigate after the person moved on while a delete was running", async () => {
    let finish: (value: unknown) => void = () => undefined;
    api.terminate.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    renderAt("/chats/delta");
    const confirm = openDeleteDialog("Delta");
    act(() => confirm.click());
    act(() => navigateTo("/chats/alpha"));
    await act(async () => finish({}));
    expect(pathname).toBe("/chats/alpha");
  });
});
