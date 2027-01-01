// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolActionRequestsResponse } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
  beginOptimisticToolActionDecisions,
  finishOptimisticToolActionDecisions,
  pendingToolActionRequestsQueryOptions,
  useReviewCount,
  useReviewQueue,
} from "./useReviewCount";
import { ReviewQueueCard } from "./ReviewQueueCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const api = vi.hoisted(() => ({
  listActionRequests: vi.fn(),
  approveActionRequest: vi.fn(),
  declineActionRequest: vi.fn(),
  listAgents: vi.fn(),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listActionRequests: api.listActionRequests,
    approveActionRequest: api.approveActionRequest,
    declineActionRequest: api.declineActionRequest,
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: api.listAgents,
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listInteractions: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
  }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({
    pushToast: vi.fn(),
  }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("./AppLogo", () => ({
  AppLogo: () => <span data-app-logo />,
}));
vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

function makePendingResponse(): ToolActionRequestsResponse {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    actionRequests: [
      {
        request: {
          id: "req-1",
          companyId: COMPANY_ID,
          invocationId: "inv-1",
          toolName: "send_email",
          status: "pending",
          requestedByAgentId: null,
          issueId: null,
          interactionId: null,
          approvalId: null,
          previewMarkdown: "Send status email",
          createdAt: now,
          updatedAt: now,
          resolvedAt: null,
          resolvedByUserId: null,
          decisionReason: null,
        } as unknown as ToolActionRequestsResponse["actionRequests"][number]["request"],
        connectionId: "conn-1",
        connectionName: "Gmail",
        applicationName: "gmail",
        toolName: "send_email",
        toolTitle: "Send email",
        riskLevel: "write",
        requestedByAgentId: null,
      },
    ],
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function CountConsumer() {
  const count = useReviewCount();
  return <span data-count={count} />;
}

function QueueConsumer() {
  const queue = useReviewQueue();
  return <span data-queue-count={queue.count} data-queue-apps={queue.apps.join(",")} />;
}

function ReviewConsumers({
  showCount,
  showQueue,
  showCard,
}: {
  showCount: boolean;
  showQueue: boolean;
  showCard: boolean;
}) {
  return (
    <div>
      {showCount ? <CountConsumer /> : null}
      {showQueue ? <QueueConsumer /> : null}
      {showCard ? <ReviewQueueCard /> : null}
    </div>
  );
}

describe("pendingToolActionRequestsQueryOptions and review queue polling dedupe", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let visibilityState: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.clearAllMocks();
    visibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    api.listActionRequests.mockResolvedValue(makePendingResponse());
    api.listAgents.mockResolvedValue([]);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    queryClient.clear();
    container.remove();
    vi.useRealTimers();
    focusManager.setFocused(undefined);
    visibilityState = "visible";
  });

  it("exposes shared query options with exact queryKeys prefix, 20s staleTime, and observer refetch disabled", () => {
    const options = pendingToolActionRequestsQueryOptions(COMPANY_ID);
    expect(options.queryKey).toEqual(queryKeys.tools.actionRequests(COMPANY_ID, "pending"));
    expect(options.enabled).toBe(true);
    expect(options.staleTime).toBe(20_000);
    expect(options.refetchInterval).toBe(false);
    expect(options.refetchIntervalInBackground).toBe(false);
    expect(options.refetchOnWindowFocus).toBe(false);

    const disabledOptions = pendingToolActionRequestsQueryOptions(null);
    expect(disabledOptions.queryKey).toEqual(queryKeys.tools.actionRequests("__none__", "pending"));
    expect(disabledOptions.enabled).toBe(false);
  });

  it("runs a single shared 20s poller across staggered consumers, skips hidden tabs, suppresses stale focus refetches, and stops on unmount", async () => {
    vi.useFakeTimers();
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={false} showCard={false} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);
    expect(api.listActionRequests).toHaveBeenCalledWith(COMPANY_ID, "pending", {
      signal: expect.any(AbortSignal),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={true} showCard={false} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_000);
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={true} showCard={true} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("1");
    expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe("1");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(4);

    visibilityState = "hidden";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(4);

    visibilityState = "visible";
    await act(async () => {
      focusManager.setFocused(false);
      await vi.advanceTimersByTimeAsync(40_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(4);

    await act(async () => {
      focusManager.setFocused(true);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(5);

    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.tools.actionRequests(COMPANY_ID, "pending"),
      });
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(6);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={false} showQueue={false} showCard={false} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(6);
  });

  it("does not cancel or restart an in-flight background refresh when the 20s poller ticks", async () => {
    vi.useFakeTimers();
    let resolveInFlight!: (value: ToolActionRequestsResponse) => void;
    api.listActionRequests
      .mockResolvedValueOnce(makePendingResponse())
      .mockImplementationOnce(
        () =>
          new Promise<ToolActionRequestsResponse>((resolve) => {
            resolveInFlight = resolve;
          }),
      );

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={false} showCard={false} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveInFlight(makePendingResponse());
    });
    await flushMicrotasks();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks();
    expect(api.listActionRequests).toHaveBeenCalledTimes(3);
  });

  it("keeps render and select work bounded linearly for a large 300-request queue with count and queue mounted together during a refetch", async () => {
    const TOTAL = 300;
    const now = new Date("2026-04-01T00:00:00.000Z");
    let idReads = 0;
    const MAX_ID_READS = TOTAL * 12;

    const makeLargeQueue = (count: number): ToolActionRequestsResponse => ({
      actionRequests: Array.from({ length: count }, (_, idx) => {
        const id = `req-${idx + 1}`;
        const reqObj = {
          companyId: COMPANY_ID,
          invocationId: `inv-${idx + 1}`,
          toolName: "send_email",
          status: "pending",
          requestedByAgentId: "agent-1",
          issueId: `issue-${idx + 1}`,
          interactionId: null,
          approvalId: null,
          previewMarkdown: `Action ${idx + 1}`,
          createdAt: new Date(now.getTime() - idx * 1_000),
          updatedAt: now,
          resolvedAt: null,
          resolvedByUserId: null,
          decisionReason: null,
        };
        Object.defineProperty(reqObj, "id", {
          enumerable: true,
          get() {
            idReads += 1;
            if (idReads > MAX_ID_READS) {
              throw new Error(`Runaway O(N^2) scan detected: ${idReads} id reads for ${count} items`);
            }
            return id;
          },
        });
        return {
          request: reqObj as unknown as ToolActionRequestsResponse["actionRequests"][number]["request"],
          connectionId: `conn-${idx % 5}`,
          connectionName: `App ${idx % 5}`,
          applicationName: `app_${idx % 5}`,
          toolName: "send_email",
          toolTitle: "Send email",
          riskLevel: "write" as const,
          requestedByAgentId: "agent-1",
        };
      }),
    });

    const initialResponse = makeLargeQueue(TOTAL);
    api.listActionRequests.mockResolvedValueOnce(initialResponse);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={true} showCard={false} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe(String(TOTAL));
      expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe(String(TOTAL));
    });

    // Start optimistic decisions for 5 items while a refetch returns the full list
    idReads = 0;
    const claimed = beginOptimisticToolActionDecisions(
      queryClient,
      COMPANY_ID,
      initialResponse.actionRequests[0]!,
      initialResponse.actionRequests.slice(1, 5),
    );
    expect(claimed).toHaveLength(5);

    api.listActionRequests.mockResolvedValueOnce(makeLargeQueue(TOTAL));
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: queryKeys.tools.actionRequests(COMPANY_ID, "pending"),
      });
    });
    await flushMicrotasks();

    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe(String(TOTAL - 5));
    expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe(String(TOTAL - 5));
    expect(idReads).toBeLessThanOrEqual(MAX_ID_READS);

    finishOptimisticToolActionDecisions(queryClient, COMPANY_ID, claimed!, "success");
    await flushMicrotasks();
    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe(String(TOTAL - 5));
  });

  it("forwards AbortSignal through real toolsApi.listActionRequests so cancelQueries aborts a stale coalescedGet before reconciliation", async () => {
    const actualTools = await vi.importActual<typeof import("@/api/tools")>("@/api/tools");
    const fetchCalls: Array<{ signal: AbortSignal | null | undefined; resolve: (res: Response) => void; reject: (err: unknown) => void }> = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
        fetchCalls.push({ signal, resolve, reject });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const controller1 = new AbortController();
      const firstPoll = actualTools.toolsApi.listActionRequests(COMPANY_ID, "pending", {
        signal: controller1.signal,
      });
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.signal?.aborted).toBe(false);

      // Simulates cancelQueries aborting the stale in-flight poll
      controller1.abort();
      await expect(firstPoll).rejects.toThrow();
      expect(fetchCalls[0]!.signal?.aborted).toBe(true);

      // Subsequent reconciliation GET starts a fresh fetch instead of coalescing onto the aborted stale GET
      const controller2 = new AbortController();
      const reconcileFetch = actualTools.toolsApi.listActionRequests(COMPANY_ID, "pending", {
        signal: controller2.signal,
      });
      expect(fetchCalls).toHaveLength(2);
      fetchCalls[1]!.resolve(
        new Response(JSON.stringify({ actionRequests: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await expect(reconcileFetch).resolves.toEqual({ actionRequests: [] });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores a failed review card and pending count even when a background refresh already put the card back into the raw cache while in flight", async () => {
    const initialResponse = makePendingResponse();
    api.listActionRequests.mockResolvedValue(initialResponse);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ReviewConsumers showCount={true} showQueue={true} showCard={true} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("1");
      expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe("1");
      expect(container.textContent).toContain("Send email");
    });

    // Begin optimistic decision: card disappears from view and count drops to 0.
    let claimed: ReturnType<typeof beginOptimisticToolActionDecisions> = null;
    await act(async () => {
      claimed = beginOptimisticToolActionDecisions(
        queryClient,
        COMPANY_ID,
        initialResponse.actionRequests[0]!,
      );
    });
    expect(claimed).toHaveLength(1);
    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("0");
    expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe("0");
    expect(container.textContent).not.toContain("Send email");

    // Background refresh completes while the decision is still in flight, putting
    // req-1 back into the raw cache while `select` keeps it hidden.
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: queryKeys.tools.actionRequests(COMPANY_ID, "pending"),
      });
    });
    await flushMicrotasks();
    expect(
      queryClient.getQueryData<ToolActionRequestsResponse>(
        queryKeys.tools.actionRequests(COMPANY_ID, "pending"),
      )?.actionRequests,
    ).toHaveLength(1);
    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("0");
    expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe("0");

    // Decision fails: rollback clears the in-flight ID. Even though req-1 is
    // already in the raw cache (so setQueryData returns the same reference),
    // the selector must rerun so the card and pending count reappear immediately.
    await act(async () => {
      finishOptimisticToolActionDecisions(queryClient, COMPANY_ID, claimed!, "error");
    });
    await flushMicrotasks();

    expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("1");
    expect(container.querySelector("[data-queue-count]")?.getAttribute("data-queue-count")).toBe("1");
    expect(container.textContent).toContain("Send email");
  });
});
