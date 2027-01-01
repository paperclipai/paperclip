// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { ChatShareComposer } from "./ChatShareComposer";
import { ChatShareSelectionProvider, useChatShareSelection } from "./selection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  checkRecipients: vi.fn(),
  create: vi.fn(),
  ensure: vi.fn(),
  addComment: vi.fn(),
  issue: vi.fn(),
  pushToast: vi.fn(),
  agents: vi.fn(),
}));
vi.mock("@/api/chatShares", () => ({ chatSharesApi: { checkRecipients: api.checkRecipients, create: api.create } }));
vi.mock("@/api/agentChats", () => ({ agentChatsApi: { ensure: api.ensure } }));
vi.mock("@/api/issues", () => ({ issuesApi: { get: api.issue, addComment: api.addComment } }));
vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: async () => ({ users: [{ principalId: "maya", status: "active", membershipRole: "operator", user: { id: "maya", name: "Maya Okafor", email: null, image: null } }] }) },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: (...args: unknown[]) => api.agents(...args) } }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: api.pushToast }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ id: "c1", issuePrefix: "ACM" }, { id: "c2", issuePrefix: "BET" }] }) }));
vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));

const COMMENT = "11111111-1111-4111-8111-111111111111";
const ITEMS: TaskChatItem[] = [{ id: COMMENT, kind: "message", author: "agent", authorName: "Designer", text: "Approved." }];

function Begin() {
  const selection = useChatShareSelection()!;
  return selection.stage === "rest" ? <button onClick={() => selection.begin(COMMENT)}>begin</button> : <span data-stage={selection.stage} />;
}

function Staged() {
  const selection = useChatShareSelection()!;
  if (selection.stage === "share") {
    return <ChatShareComposer companyId="c1" issueId="i1" currentUserId="me" mobile={false} streamlined selectionText={() => ""} />;
  }
  return (
    <>
      <button data-testid="to-share" onClick={() => { if (selection.stage === "rest") selection.begin(COMMENT); selection.setStage("share"); }}>share</button>
      <button data-testid="cancel" onClick={() => selection.cancel()}>cancel</button>
    </>
  );
}

describe("chat share composer", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const click = async (element: Element | null | undefined) => {
    await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
  };
  const type = async (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Add a person or agent"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const add = async (needle: string, name: string) => {
    await type(needle);
    await click([...container.querySelectorAll("li button")].find((button) => button.textContent?.includes(name)));
  };
  const mount = async (visibility: "open" | "private", taskLoads = true, prepare?: (thread: HTMLDivElement) => void) => {
    if (taskLoads) api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility });
    else api.issue.mockRejectedValue(new Error("offline"));
    container = document.createElement("div");
    prepare?.(container);
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={ITEMS}>
            <Begin />
            <ChatShareComposer companyId="c1" issueId="i1" currentUserId="me" mobile={false} streamlined selectionText={() => "**Designer**\n\nApproved."} />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    await click(container.querySelector("button"));
  };

  beforeEach(() => {
    Object.values(api).forEach((mock) => mock.mockReset());
    api.checkRecipients.mockResolvedValue({ blocked: [] });
    // The server answers with the share, which names its recipients.
    api.create.mockImplementation(async (_companyId: string, input: { recipients: unknown[]; note: string | null; items: Array<{ type: string; id: string }> }) => ({
      id: "s1",
      recipients: input.recipients,
      note: input.note,
      items: input.items.map((item, position) => ({ type: item.type, sourceId: item.id, position })),
    }));
    api.ensure.mockResolvedValue({ id: "chat-1" });
    api.addComment.mockResolvedValue({ id: "c-new" });
    api.agents.mockResolvedValue([{ id: "buyer", name: "Print Buyer", status: "idle" }]);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("sends people a share and posts the excerpt into the chat with each agent", async () => {
    await mount("open");
    await add("may", "Maya Okafor");
    await add("print", "Print Buyer");
    expect(container.querySelector("[data-testid=chat-share-warning]")).toBeNull();
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledWith("c1", {
      issueId: "i1",
      items: [{ type: "comment", id: COMMENT }],
      // One record names the person and the agent; the agent still gets the excerpt in its chat.
      recipients: [{ type: "user", id: "maya" }, { type: "agent", id: "buyer" }],
      note: null,
      clientRequestId: expect.any(String),
    });
    expect(api.ensure).toHaveBeenCalledWith("c1", "buyer");
    expect(api.addComment.mock.calls[0]![0]).toBe("chat-1");
    expect(api.addComment.mock.calls[0]![1]).toBe("Shared from ACM-3 · Brand deck:\n\n> **Designer**\n>\n> Approved.");
    // The link is tied to the company the share was sent in.
    expect(api.pushToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Sent to Maya Okafor and Print Buyer", action: { label: "View sent", href: "/ACM/shares" },
    }));
    expect(container.querySelector("[data-stage]")).toBeNull();
  });

  it("keeps the recipients and the note when Back unmounts the form, and drops them on Cancel", async () => {
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={ITEMS}>
            <Staged />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    const note = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]');
    const back = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Back");
    await click(container.querySelector('[data-testid="to-share"]'));
    await add("may", "Maya Okafor");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note(), "For Friday");
      note()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(back());
    expect(note()).toBeNull();
    await click(container.querySelector('[data-testid="to-share"]'));
    expect(note()!.value).toBe("For Friday");
    expect(container.querySelector('button[aria-label="Remove Maya Okafor"]')).not.toBeNull();

    await click(back());
    await click(container.querySelector('[data-testid="cancel"]'));
    await click(container.querySelector('[data-testid="to-share"]'));
    expect(note()!.value).toBe("");
    expect(container.querySelector('button[aria-label="Remove Maya Okafor"]')).toBeNull();
  });

  it("keeps a newer draft when an earlier send finishes after Cancel", async () => {
    function Harness() {
      const selection = useChatShareSelection()!;
      return (
        <>
          <button data-testid="cancel-now" onClick={() => selection.cancel()}>cancel</button>
          <button data-testid="share-now" onClick={() => { if (selection.stage === "rest") selection.begin(COMMENT); selection.setStage("share"); }}>share</button>
          {selection.stage === "share" ? (
            <ChatShareComposer companyId="c1" issueId="i1" currentUserId="me" mobile={false} streamlined selectionText={() => ""} />
          ) : null}
        </>
      );
    }
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    let finishFirstSend: (value: { id: string; recipients: unknown[]; note: string | null; items: unknown[] }) => void = () => {};
    api.create.mockReturnValueOnce(new Promise((resolve) => { finishFirstSend = resolve; }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={ITEMS}>
            <Harness />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    const note = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]');
    await click(container.querySelector('[data-testid="share-now"]'));
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(api.create).toHaveBeenCalledTimes(1);

    await click(container.querySelector('[data-testid="cancel-now"]'));
    await click(container.querySelector('[data-testid="share-now"]'));
    await add("may", "Maya Okafor");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note(), "Second share");
      note()!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => { finishFirstSend({ id: "s1", recipients: [{ type: "user", id: "maya" }], note: null, items: [{ type: "comment", sourceId: COMMENT, position: 0 }] }); });
    await settle();
    expect(api.pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Sent to Maya Okafor" }));
    expect(note()?.value).toBe("Second share");
    expect(container.querySelector('button[aria-label="Remove Maya Okafor"]')).not.toBeNull();
  });

  it("sends a new share in full when Cancel came during the check of an earlier send", async () => {
    function Harness() {
      const selection = useChatShareSelection()!;
      return (
        <>
          <button data-testid="cancel-now" onClick={() => selection.cancel()}>cancel</button>
          <button data-testid="share-now" onClick={() => { if (selection.stage === "rest") selection.begin(COMMENT); selection.setStage("share"); }}>share</button>
          {selection.stage === "share" ? (
            <ChatShareComposer companyId="c1" issueId="i1" currentUserId="me" mobile={false} streamlined selectionText={() => ""} />
          ) : null}
        </>
      );
    }
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={ITEMS}>
            <Harness />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    await click(container.querySelector('[data-testid="share-now"]'));
    await add("may", "Maya Okafor");
    let finishFirstCheck: (value: { blocked: never[] }) => void = () => {};
    api.checkRecipients.mockReturnValueOnce(new Promise((resolve) => { finishFirstCheck = resolve; }));
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(api.create).not.toHaveBeenCalled();

    await click(container.querySelector('[data-testid="cancel-now"]'));
    await click(container.querySelector('[data-testid="share-now"]'));
    await add("may", "Maya Okafor");
    await act(async () => { finishFirstCheck({ blocked: [] }); });
    await settle();
    expect(api.create).toHaveBeenCalledTimes(1);

    await click(container.querySelector('button[aria-label="Send"]'));
    expect(api.create).toHaveBeenCalledTimes(2);
  });

  it("previews what the recipient will get", async () => {
    await mount("open");
    expect(container.querySelector("[data-testid=chat-share-excerpt]")).toBeNull();
    await click(container.querySelector("button[aria-expanded]"));
    const excerpt = container.querySelector("[data-testid=chat-share-excerpt]");
    expect(excerpt?.textContent).toContain("Designer");
    expect(excerpt?.textContent).toContain("1 message");
    await click(container.querySelector("button[aria-expanded]"));
    expect(container.querySelector("[data-testid=chat-share-excerpt]")).toBeNull();
  });

  it("scrolls the fields inside a capped form and keeps Send outside the scrolling part", async () => {
    await mount("open");
    const form = container.querySelector('[data-testid="chat-share-composer"]')!;
    const fields = container.querySelector('[data-testid="chat-share-composer-fields"]')!;
    const sendButton = container.querySelector('button[aria-label="Send"]')!;
    expect(form.className).toContain("chat-share-composer");
    expect(fields.className).toContain("overflow-y-auto");
    expect(fields.className).toContain("min-h-0");
    expect(fields.contains(container.querySelector('input[aria-label="Add a person or agent"]'))).toBe(true);
    expect(fields.contains(container.querySelector('textarea[aria-label="Note"]'))).toBe(true);
    expect(fields.contains(sendButton)).toBe(false);
    expect(sendButton.parentElement!.className).toContain("shrink-0");
  });

  it("keeps the form below the top of the thread when the thread is short", async () => {
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 375, width: 375, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });
    const formRect = vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect(102, 366));
    try {
      await mount("open", true, (thread) => {
        thread.dataset.testid = "task-chat-thread";
        thread.getBoundingClientRect = () => rect(133, 440);
      });
      const form = container.querySelector<HTMLFormElement>('[data-testid="chat-share-composer"]')!;
      expect(form.style.getPropertyValue("--chat-share-room")).toBe("233px");
    } finally {
      formRect.mockRestore();
    }
  });

  it("reports no room outside a thread, so the stylesheet cap alone applies", async () => {
    await mount("open");
    expect(container.querySelector<HTMLFormElement>('[data-testid="chat-share-composer"]')!.style.getPropertyValue("--chat-share-room")).toBe("");
  });

  it("warns and holds back a person the server says cannot open the task", async () => {
    api.checkRecipients.mockResolvedValue({ blocked: [{ type: "user", id: "maya", reason: "no_access" }] });
    await mount("open");
    await add("may", "Maya Okafor");
    expect(container.querySelector("[data-testid=chat-share-warning]")?.textContent).toContain("Maya Okafor can't open ACM-3");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
  });

  it("holds an agent back when the server says the task is not company-visible", async () => {
    api.checkRecipients.mockResolvedValue({ blocked: [{ type: "agent", id: "buyer", reason: "restricted_source" }] });
    await mount("open");
    await add("print", "Print Buyer");
    expect(container.querySelector("[data-testid=chat-share-warning]")?.textContent).toContain("isn't visible to the whole company");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
    expect(api.ensure).not.toHaveBeenCalled();
  });

  it("says when agents could not be loaded and keeps people usable", async () => {
    api.agents.mockRejectedValue(new Error("offline"));
    await mount("open");
    await settle();
    expect(container.querySelector("[data-testid=chat-share-agents-error]")?.textContent).toContain("Couldn't load agents");
    expect(container.querySelector("[data-testid=chat-share-people-error]")).toBeNull();
    await add("may", "Maya Okafor");
    expect(container.querySelector("[data-blocked]")).toBeNull();
    api.agents.mockResolvedValue([{ id: "buyer", name: "Print Buyer", status: "idle" }]);
    await click(container.querySelector("[data-testid=chat-share-agents-error] button"));
    expect(container.querySelector("[data-testid=chat-share-agents-error]")).toBeNull();
  });

  it("says when the source task could not be loaded, and keeps the form usable", async () => {
    await mount("open", false);
    await settle();
    expect(container.querySelector("[data-testid=chat-share-task-error]")?.textContent).toContain("Couldn't load the task");
    await add("may", "Maya Okafor");
    expect(container.querySelector("[data-blocked]")).toBeNull();
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    await click(container.querySelector("[data-testid=chat-share-task-error] button"));
    await settle();
    expect(container.querySelector("[data-testid=chat-share-task-error]")).toBeNull();
  });

  it("treats a failed access check as no permission to send", async () => {
    api.checkRecipients.mockRejectedValue(new Error("offline"));
    await mount("open");
    await add("print", "Print Buyer");
    expect(container.querySelector("[data-testid=chat-share-check-error]")).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
  });

  it("keeps what was delivered when Back unmounts the form before a retry", async () => {
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    api.addComment.mockRejectedValueOnce(new Error("agent paused"));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={ITEMS}>
            <Staged />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    await click(container.querySelector('[data-testid="to-share"]'));
    await add("may", "Maya Okafor");
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("agent paused");
    await click([...container.querySelectorAll("button")].find((button) => button.textContent === "Back"));
    await click(container.querySelector('[data-testid="to-share"]'));
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.addComment).toHaveBeenCalledTimes(2);
    expect(api.addComment.mock.calls[1]![5]).toBe(api.addComment.mock.calls[0]![5]);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("sends only what is still owed when a retry follows a partial failure", async () => {
    api.addComment.mockRejectedValueOnce(new Error("agent paused"));
    await mount("open");
    await add("may", "Maya Okafor");
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("agent paused");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.addComment).toHaveBeenCalledTimes(2);
    expect(api.addComment.mock.calls[1]![5]).toBe(api.addComment.mock.calls[0]![5]);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("sends the same request id again when the first save got no answer", async () => {
    api.create.mockRejectedValueOnce(new Error("network down"));
    await mount("open");
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("network down");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(2);
    const [first, second] = api.create.mock.calls.map((call) => call[1].clientRequestId);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("sends an agent the note of the first save when the note is edited after a lost answer", async () => {
    // The first save reached the server with the first note, and its answer was lost.
    // The retry gets that share back.
    api.create.mockRejectedValueOnce(new Error("network down"));
    api.create.mockResolvedValueOnce({ id: "s1", recipients: [{ type: "agent", id: "buyer" }], note: "First note", items: [{ type: "comment", sourceId: COMMENT, position: 0 }] });
    await mount("open");
    await add("print", "Print Buyer");
    const noteField = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"], [aria-label="Note"]')!;
    const setNote = async (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(noteField), "value")!.set!;
      await act(async () => {
        setter.call(noteField, value);
        noteField.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setNote("First note");
    await click(container.querySelector('button[aria-label="Send"]'));
    await setNote("Edited note");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1]![1].clientRequestId).toBe(api.create.mock.calls[0]![1].clientRequestId);
    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.addComment.mock.calls[0]![1]).toContain("First note");
    expect(api.addComment.mock.calls[0]![1]).not.toContain("Edited note");
  });

  it("sends an agent the messages of the first save when the selection is changed after a lost answer", async () => {
    const SECOND = "22222222-2222-4222-8222-222222222222";
    const two: TaskChatItem[] = [
      { id: COMMENT, kind: "message", author: "agent", authorName: "Designer", text: "First message." },
      { id: SECOND, kind: "message", author: "agent", authorName: "Designer", text: "Second message." },
    ];
    function Harness() {
      const selection = useChatShareSelection()!;
      const text = () => selection.picked.map((item) => (item.kind === "message" ? item.text : "")).join("\n");
      return (
        <>
          <button data-testid="share-now" onClick={() => { selection.begin(COMMENT); selection.setStage("share"); }}>share</button>
          <button data-testid="swap" onClick={() => { selection.toggle(COMMENT); selection.toggle(SECOND); }}>swap</button>
          {selection.stage === "share" ? (
            <ChatShareComposer companyId="c1" issueId="i1" currentUserId="me" mobile={false} streamlined selectionText={text} />
          ) : null}
        </>
      );
    }
    api.issue.mockResolvedValue({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" });
    // The first save reached the server with the first message, and its answer was lost.
    api.create.mockRejectedValueOnce(new Error("network down"));
    api.create.mockResolvedValueOnce({ id: "s1", recipients: [{ type: "agent", id: "buyer" }], note: null, items: [{ type: "comment", sourceId: COMMENT, position: 0 }] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ChatShareSelectionProvider items={two}>
            <Harness />
          </ChatShareSelectionProvider>
        </QueryClientProvider>,
      );
    });
    await click(container.querySelector('[data-testid="share-now"]'));
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));
    await click(container.querySelector('[data-testid="swap"]'));
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1]![1].items).toEqual([{ type: "comment", id: SECOND }]);
    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.addComment.mock.calls[0]![1]).toContain("First message.");
    expect(api.addComment.mock.calls[0]![1]).not.toContain("Second message.");
  });

  it("makes no second share for a recipient removed and added again after a lost answer", async () => {
    // The first save reached the server for Maya and the agent, and its answer was lost.
    api.create.mockRejectedValueOnce(new Error("network down"));
    api.create.mockResolvedValueOnce({
      id: "s1",
      recipients: [{ type: "user", id: "maya" }, { type: "agent", id: "buyer" }],
      note: null,
      items: [{ type: "comment", sourceId: COMMENT, position: 0 }],
    });
    // The retry gets that share back, and then the message to the agent fails.
    api.addComment.mockRejectedValueOnce(new Error("agent paused"));
    await mount("open");
    await add("may", "Maya Okafor");
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));
    await click(container.querySelector('button[aria-label="Remove Maya Okafor"]'));
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("agent paused");
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));

    // Maya is on the share that came back. She gets no share of her own.
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.addComment).toHaveBeenCalledTimes(2);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("saves a share for new recipients when all recipients were replaced after a lost answer", async () => {
    // The first save reached the server for Maya, and its answer was lost.
    api.create.mockRejectedValueOnce(new Error("network down"));
    api.create.mockResolvedValueOnce({ id: "s1", recipients: [{ type: "user", id: "maya" }], note: null, items: [{ type: "comment", sourceId: COMMENT, position: 0 }] });
    await mount("open");
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));
    await click(container.querySelector('button[aria-label="Remove Maya Okafor"]'));
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(api.create).toHaveBeenCalledTimes(3);
    const calls = api.create.mock.calls.map((call) => call[1]);
    expect(calls[2].clientRequestId).not.toBe(calls[1].clientRequestId);
    expect(calls[2].recipients).toEqual([{ type: "agent", id: "buyer" }]);
    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("saves a recipient added before a retry, when the first save had reached the server", async () => {
    // The first save reached the server and its answer was lost. The retry
    // gets that share back: it names Maya only.
    api.create.mockRejectedValueOnce(new Error("network down"));
    api.create.mockResolvedValueOnce({ id: "s1", recipients: [{ type: "user", id: "maya" }], note: null, items: [{ type: "comment", sourceId: COMMENT, position: 0 }] });
    await mount("open");
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(3);
    const calls = api.create.mock.calls.map((call) => call[1]);
    expect(calls[1].clientRequestId).toBe(calls[0].clientRequestId);
    expect(calls[2].clientRequestId).not.toBe(calls[0].clientRequestId);
    expect(calls[2].recipients).toEqual([{ type: "agent", id: "buyer" }]);
    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.pushToast).toHaveBeenCalledTimes(1);
  });

  it("sends an agent the note the record holds when the note is edited before a retry", async () => {
    api.addComment.mockRejectedValueOnce(new Error("agent paused"));
    await mount("open");
    await add("print", "Print Buyer");
    const noteField = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"], [aria-label="Note"]')!;
    const setNote = async (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(noteField), "value")!.set!;
      await act(async () => {
        setter.call(noteField, value);
        noteField.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setNote("First note");
    await click(container.querySelector('button[aria-label="Send"]'));
    expect(api.create.mock.calls[0]![1].note).toBe("First note");
    await setNote("Edited note");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.addComment).toHaveBeenCalledTimes(2);
    expect(api.addComment.mock.calls[1]![1]).toBe(api.addComment.mock.calls[0]![1]);
    expect(api.addComment.mock.calls[1]![1]).toContain("First note");
  });
});
