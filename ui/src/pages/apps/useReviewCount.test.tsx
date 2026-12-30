// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolActionRequestsResponse } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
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
    expect(api.listActionRequests).toHaveBeenCalledWith(COMPANY_ID, "pending");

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
});
