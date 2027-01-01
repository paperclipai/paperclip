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
  pushToast: vi.fn(),
}));
vi.mock("@/api/chatShares", () => ({ chatSharesApi: { checkRecipients: api.checkRecipients, create: api.create } }));
vi.mock("@/api/agentChats", () => ({ agentChatsApi: { ensure: api.ensure } }));
vi.mock("@/api/issues", () => ({
  issuesApi: { get: async () => ({ id: "i1", identifier: "ACM-3", title: "Brand deck", visibility: "open" }), addComment: api.addComment },
}));
vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: async () => ({ users: [{ principalId: "maya", status: "active", membershipRole: "operator", user: { id: "maya", name: "Maya Okafor", email: null, image: null } }] }) },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [{ id: "buyer", name: "Print Buyer", status: "idle" }] } }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: api.pushToast }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ id: "c1", issuePrefix: "ACM" }] }) }));
vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));

const COMMENT = "11111111-1111-4111-8111-111111111111";
const ITEMS: TaskChatItem[] = [{ id: COMMENT, kind: "message", author: "agent", authorName: "Designer", text: "Approved." }];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function Begin() {
  const selection = useChatShareSelection()!;
  return selection.stage === "rest" ? <button onClick={() => selection.begin(COMMENT)}>begin</button> : null;
}

/**
 * A page served over plain HTTP from another machine (a LAN or tailnet
 * preview) is not a secure context, and the browser gives it no
 * `crypto.randomUUID`. Sending a share must still work there.
 */
describe("chat share composer on a plain-HTTP preview", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const click = async (element: Element | null | undefined) => {
    await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
  };
  const add = async (needle: string, name: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Add a person or agent"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, needle);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click([...container.querySelectorAll("li button")].find((button) => button.textContent?.includes(name)));
  };
  const mount = async () => {
    container = document.createElement("div");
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
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Reflect.deleteProperty(globalThis.crypto, "randomUUID");
  });

  it("sends a share to a person", async () => {
    expect(globalThis.crypto.randomUUID).toBeUndefined();
    await mount();
    await add("may", "Maya Okafor");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]![1]).toMatchObject({ issueId: "i1", recipients: [{ type: "user", id: "maya" }] });
    expect(api.create.mock.calls[0]![1].clientRequestId).toMatch(UUID);
    expect(api.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "success" }));
  });

  it("posts the excerpt into the chat with an agent, with a request id", async () => {
    await mount();
    await add("print", "Print Buyer");
    await click(container.querySelector('button[aria-label="Send"]'));

    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.addComment.mock.calls[0]!.at(-1)).toMatch(UUID);
  });
});
