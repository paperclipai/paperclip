// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceInboundCall } from "@paperclipai/shared";
import { SpekoIncomingCallCard, SpekoIncomingCalls } from "./SpekoIncomingCalls";

const incomingMock = vi.hoisted(() => vi.fn());
const listIssuesMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/voicePhone", () => ({
  voicePhoneApi: {
    incoming: (companyId: string, endpointId: string) => incomingMock(companyId, endpointId),
    decide: vi.fn(),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: (companyId: string, filters: unknown) => listIssuesMock(companyId, filters),
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function pendingCall(): VoiceInboundCall {
  return {
    id: "call-1",
    state: "awaiting_approval",
    approvalCode: "123456",
    intakeIssueId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-01T00:05:00.000Z",
    sessionId: null,
  };
}

// RAM-3348 finding 3: SPEKO_TASK_LIMIT bounds every request, but a selector
// with no search caps which task can ever be *chosen* once an agent has
// more active tasks than the page. These assert the search box exists and
// switches the request to a `q`-bounded server search instead of silently
// capping the agent's whole task set to the first page.
describe("SpekoIncomingCalls task selection (RAM-3348)", () => {
  beforeEach(() => {
    incomingMock.mockResolvedValue([pendingCall()]);
    listIssuesMock.mockResolvedValue([
      { id: "issue-1", identifier: "PAP-1", title: "Recent task", status: "todo" },
    ]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function render() {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SpekoIncomingCalls companyId="company-1" endpointId="endpoint-1" agentId="agent-1" />
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();
    return { container, root };
  }

  it("requests a bounded, recency-sorted page with no search text", async () => {
    const { container, root } = await render();
    expect(listIssuesMock).toHaveBeenCalledWith("company-1", expect.objectContaining({
      limit: 100,
      sortField: "updated",
      sortDir: "desc",
    }));
    expect(listIssuesMock.mock.calls[0]![1]).not.toHaveProperty("q");
    await act(async () => root.unmount());
    container.remove();
  });

  it("switches to a bounded server search once the agent types, instead of raising the page cap", async () => {
    const { container, root } = await render();
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search your tasks"]');
    expect(searchInput).toBeTruthy();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "older task");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    await flush();

    const searchCall = listIssuesMock.mock.calls.find(([, filters]) => (filters as { q?: string }).q === "older task");
    expect(searchCall).toBeTruthy();
    expect(searchCall![1]).toMatchObject({ q: "older task", limit: 25 });

    await act(async () => root.unmount());
    container.remove();
  });
});

// RAM-3348 Greptile finding 3: once search narrows `tasks`, a previously
// selected task can disappear from the options without the <select> firing
// onChange — leaving `issueId` pointed at a task the agent can no longer see,
// which approval would still submit.
describe("SpekoIncomingCallCard clears a selection that disappears from its options (RAM-3348)", () => {
  it("resets issueId, and the next approval omits it, once the selected task leaves `tasks`", async () => {
    const onDecide = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const call = pendingCall();
    const initialTasks = [{ id: "issue-1", label: "PAP-1 · Recent task" }];

    await act(async () => {
      root.render(<SpekoIncomingCallCard call={call} tasks={initialTasks} onDecide={onDecide} />);
    });

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Conversation task"]')!;
    await act(async () => {
      select.value = "issue-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe("issue-1");

    // The selected task leaves the options (e.g. a search narrowed them) —
    // simulate react-query's queryKey-change behavior where `data` goes
    // through undefined before the next page resolves.
    await act(async () => {
      root.render(<SpekoIncomingCallCard call={call} tasks={[]} onDecide={onDecide} />);
    });
    await act(async () => {
      root.render(<SpekoIncomingCallCard call={call} tasks={[{ id: "issue-2", label: "PAP-2 · Other task" }]} onDecide={onDecide} />);
    });
    expect(select.value).toBe("");

    const codeInput = container.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(codeInput, call.approvalCode);
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onDecide).toHaveBeenCalledWith({ approve: true, approvalCode: call.approvalCode });
    expect(onDecide.mock.calls[0]![0]).not.toHaveProperty("issueId");

    await act(async () => root.unmount());
    container.remove();
  });
});
