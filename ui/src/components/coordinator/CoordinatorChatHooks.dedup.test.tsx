// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTaskHandoff } from "@paperclipai/shared";
import { detachInflightGets } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { useCoordinatorChatDecisionReceipts } from "./CoordinatorChatDecisionReceipts";
import { useCoordinatorChatPendingQuestions } from "./CoordinatorChatPendingQuestions";
import { splitChatTasks, useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const viewerState = vi.hoisted(() => ({
  enabled: true,
  userId: "user-1" as string | null,
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => viewerState,
}));

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function Probe({ issueId, tag }: { issueId: string; tag: string }) {
  const receipts = useCoordinatorChatDecisionReceipts(issueId, true);
  const questions = useCoordinatorChatPendingQuestions(issueId, true);
  const handoffs = useCoordinatorChatTaskHandoffs(issueId, true);
  return (
    <div data-testid={tag}>
      {receipts.receipts.length}:{questions.questions.length}:{handoffs.handoffs.length}
    </div>
  );
}

describe("CoordinatorChat hooks deduplication and viewer isolation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    viewerState.enabled = true;
    viewerState.userId = "user-1";
    detachInflightGets();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    detachInflightGets();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("coalesces concurrent mounts and reuses fresh cache across thread switches with 1 fetch per endpoint", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/pending-questions")) return jsonResponse([]);
      return jsonResponse({ items: [], nextCursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Two concurrent subscribers (e.g. TaskChatThread + TaskSidePanel) on the same chat.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId="chat-1" tag="first" />
          <Probe issueId="chat-1" tag="second" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    // Unmount and remount (simulating thread switch back within staleTime) -> 0 new fetches.
    await act(async () => {
      root.render(<QueryClientProvider client={client} />);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId="chat-1" tag="remount" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("lists a task that only asked something here, without showing it as work the chat started", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/pending-questions") ? jsonResponse([])
      : jsonResponse({ items: String(input).includes("/chat-handoffs") ? [{ id: "started", origin: "created" }, { id: "asked", origin: "asked" }] : [], nextCursor: null })));
    function Lists() {
      const { tasks, handoffs } = useCoordinatorChatTaskHandoffs("chat-1", true);
      return <p>{`${tasks.map((task) => task.id)} | ${handoffs.map((task) => task.id)}`}</p>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><Lists /></QueryClientProvider>));
    await vi.waitFor(() => expect(container.textContent).toBe("started,asked | started"));
  });

  it("sorts hundreds of tasks from several pages in one pass", () => {
    const items = Array.from({ length: 600 }, (_, index) => ({ id: `task-${index}`, origin: (["created", "followed", "asked"] as const)[index % 3] }) as ConversationTaskHandoff);
    const pages = [0, 1, 2, 3, 4, 5].map((page) => ({ items: items.slice(page * 100, (page + 1) * 100), nextCursor: null }));
    pages[0]!.items.push(items[599]!);
    let visits = 0;
    const { tasks, handoffs } = splitChatTasks(pages, () => { visits += 1; });
    expect([tasks.length, handoffs.length, visits]).toEqual([600, 400, 601]);
    expect(handoffs.some((task) => task.origin === "asked")).toBe(false);
  });

  it("detaches in-flight URL fetches when the viewer changes so a new account never joins an older account's request", async () => {
    const resolvers: Array<() => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const viewer = viewerState.userId;
      return new Promise<Response>((resolve) => {
        resolvers.push(() => {
          if (url.includes("/pending-questions")) {
            resolve(jsonResponse([]));
            return;
          }
          resolve(jsonResponse({
            items: [{ id: `item-${viewer}` }],
            nextCursor: null,
          }));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Mount as user-1; all 3 requests stay in flight.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId="chat-2" tag="viewer-1" />
        </QueryClientProvider>,
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Switch viewer to user-2 while user-1's requests are still in flight.
    viewerState.userId = "user-2";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId="chat-2" tag="viewer-2" />
        </QueryClientProvider>,
      );
    });

    // Must issue 3 fresh requests for user-2 instead of joining user-1's in-flight requests.
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await act(async () => {
      for (const resolve of resolvers.splice(0)) resolve();
      await Promise.resolve();
    });
  });

  it("coalesces overlapping HTTP GETs across separate QueryClients for the same viewer", async () => {
    const secondClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const secondHost = document.body.appendChild(document.createElement("div"));
    const secondRoot = createRoot(secondHost);
    const resolvers: Array<() => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      return new Promise<Response>((resolve) => {
        resolvers.push(() => {
          if (url.includes("/pending-questions")) resolve(jsonResponse([]));
          else resolve(jsonResponse({ items: [], nextCursor: null }));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // Two independent QueryClients bypass React Query dedup and hit the HTTP coalescing layer directly.
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <Probe issueId="chat-3" tag="client-1" />
          </QueryClientProvider>,
        );
        secondRoot.render(
          <QueryClientProvider client={secondClient}>
            <Probe issueId="chat-3" tag="client-2" />
          </QueryClientProvider>,
        );
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      await act(async () => {
        for (const resolve of resolvers.splice(0)) resolve();
        await Promise.resolve();
      });
    } finally {
      await act(async () => secondRoot.unmount());
      secondClient.clear();
      secondHost.remove();
    }
  });

  it("canonicalizes identifier to cached UUID from agent-chats so identifier and UUID observers fire 1x per endpoint", async () => {
    const issueUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    client.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      { id: issueUuid, identifier: "ACME-42", companyId: "company-1" },
    ]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/pending-questions")) return jsonResponse([]);
      return jsonResponse({ items: [], nextCursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId="ACME-42" tag="by-identifier" />
          <Probe issueId={issueUuid} tag="by-uuid" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain(`/issues/${issueUuid}/`);
    }
  });

  it("does not refetch on window focus while preserving explicit live-update invalidations", async () => {
    const issueUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/pending-questions")) return jsonResponse([]);
      return jsonResponse({ items: [], nextCursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe issueId={issueUuid} tag="focus-probe" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    // Mark queries stale and simulate blur -> focus: must trigger 0 refetches.
    await act(async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["issues", "chat-handoffs"], refetchType: "none" }),
        client.invalidateQueries({ queryKey: ["issues", "pending-questions"], refetchType: "none" }),
        client.invalidateQueries({ queryKey: ["issues", "decision-receipts"], refetchType: "none" }),
      ]);
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Explicit live-update invalidation must still refetch all 3 endpoints.
    await act(async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["issues", "chat-handoffs"] }),
        client.invalidateQueries({ queryKey: ["issues", "pending-questions"] }),
        client.invalidateQueries({ queryKey: ["issues", "decision-receipts"] }),
      ]);
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });
  });
});
