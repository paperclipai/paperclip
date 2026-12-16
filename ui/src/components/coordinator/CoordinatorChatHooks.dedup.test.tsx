// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detachInflightGets } from "@/api/client";
import { useCoordinatorChatDecisionReceipts } from "./CoordinatorChatDecisionReceipts";
import { useCoordinatorChatPendingQuestions } from "./CoordinatorChatPendingQuestions";
import { useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";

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
});
