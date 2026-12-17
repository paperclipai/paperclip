// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkTimelineResult } from "@paperclipai/shared";
import { Timeline } from "./Timeline";

const timelineApi = vi.hoisted(() => ({
  get: vi.fn(),
}));
const routeState = vi.hoisted(() => ({
  search: "",
  setBreadcrumbs: vi.fn(),
  streamlined: false,
}));

vi.mock("@/api/workTimeline", () => ({
  workTimelineApi: {
    get: timelineApi.get,
  },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: routeState.setBreadcrumbs }),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/activity/timeline", search: routeState.search, hash: "" }),
}));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: routeState.streamlined }),
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: () => <div data-testid="timeline-skeleton" />,
}));
vi.mock("@/components/timeline/WorkTimelineChart", () => ({
  WorkTimelineChart: ({ data }: { data: WorkTimelineResult }) => (
    <div
      data-testid="timeline-chart"
      data-span-ids={data.spans.map((span) => span.runId).join(",")}
      data-actor-ids={data.actors.map((actor) => actor.id).join(",")}
      data-event-count={data.events.length}
      data-edge-count={data.edges.length}
    />
  ),
  clampZoomScale: (value: number) => value,
  defaultZoomForWindow: () => "day",
  nearestZoomForScale: () => "day",
  zoomScaleForLevel: () => 1,
}));

function makePage(overrides: {
  offset: number;
  limit: number;
  totalIssues: number;
  hasMore: boolean;
  spans: WorkTimelineResult["spans"];
  actors?: WorkTimelineResult["actors"];
  events?: WorkTimelineResult["events"];
  edges?: WorkTimelineResult["edges"];
  capped?: boolean;
}): WorkTimelineResult {
  return {
    actors: overrides.actors ?? [
      { id: "agent:a1", type: "agent", name: "Builder", avatar: null, appearance: null },
    ],
    spans: overrides.spans,
    events: overrides.events ?? [],
    edges: overrides.edges ?? [],
    pagination: {
      limit: overrides.limit,
      offset: overrides.offset,
      totalIssues: overrides.totalIssues,
      hasMore: overrides.hasMore,
    },
    window: {
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-07T23:59:59.999Z",
      capped: overrides.capped ?? false,
    },
  };
}

function makeSpan(runId: string, issueId: string): WorkTimelineResult["spans"][number] {
  return {
    actorId: "agent:a1",
    laneHint: "issue_assigned",
    runId,
    issueId,
    issueIdentifier: `TSK-${issueId}`,
    issueTitle: `Task ${issueId}`,
    start: "2026-03-04T10:00:00.000Z",
    end: "2026-03-04T10:15:00.000Z",
    status: "succeeded",
    retryOfRunId: null,
    continuationAttempt: 0,
    invocationSource: "issue_assigned",
    usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, totalTokens: 150 },
  };
}

describe("Timeline progressive loading and abort handling", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  const render = (children: ReactNode) =>
    act(async () => {
      root.render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
    });

  beforeEach(() => {
    vi.clearAllMocks();
    routeState.search = "";
    routeState.streamlined = false;
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  it("renders page 1 immediately while hasMore is true and merges page 2 on Load older", async () => {
    const sharedEvent: WorkTimelineResult["events"][number] = {
      actorId: "agent:a1",
      kind: "created",
      issueId: "issue-1",
      at: "2026-03-04T09:00:00.000Z",
    };
    const page2Event: WorkTimelineResult["events"][number] = {
      actorId: "agent:a1",
      kind: "created",
      issueId: "issue-2",
      at: "2026-03-03T09:00:00.000Z",
    };

    timelineApi.get.mockImplementation(async (_companyId, params) => {
      if ((params.offset ?? 0) === 0) {
        return makePage({
          offset: 0,
          limit: 200,
          totalIssues: 450,
          hasMore: true,
          spans: [makeSpan("run-1", "issue-1")],
          events: [sharedEvent],
        });
      }
      return makePage({
        offset: 200,
        limit: 200,
        totalIssues: 450,
        hasMore: false,
        spans: [makeSpan("run-1", "issue-1"), makeSpan("run-2", "issue-2")],
        events: [sharedEvent, page2Event],
      });
    });

    await render(<Timeline />);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });

    // Must NOT drain page 2 automatically before rendering page 1.
    expect(container.querySelector('[data-testid="timeline-skeleton"]')).toBeNull();
    expect(timelineApi.get).toHaveBeenCalledTimes(1);
    expect(timelineApi.get).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ limit: 200, offset: 0 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const chart = container.querySelector('[data-testid="timeline-chart"]')!;
    expect(chart.getAttribute("data-span-ids")).toBe("run-1");
    expect(chart.getAttribute("data-event-count")).toBe("1");

    const loadOlderButton = [...container.querySelectorAll("button")].find((btn) =>
      /Load older/i.test(btn.textContent ?? ""),
    );
    expect(loadOlderButton).toBeDefined();
    expect(loadOlderButton!.textContent).toContain("200 of 450 tasks");

    await act(async () => {
      loadOlderButton!.click();
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="timeline-chart"]')?.getAttribute("data-span-ids"),
      ).toBe("run-1,run-2");
    });

    expect(timelineApi.get).toHaveBeenCalledTimes(2);
    expect(timelineApi.get).toHaveBeenNthCalledWith(
      2,
      "company-1",
      expect.objectContaining({ limit: 200, offset: 200 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      container.querySelector('[data-testid="timeline-chart"]')?.getAttribute("data-event-count"),
    ).toBe("2");
    const buttonAfter = [...container.querySelectorAll("button")].find((btn) =>
      /Load older/i.test(btn.textContent ?? ""),
    );
    expect(buttonAfter).toBeUndefined();
  });

  it("aborts in-flight workTimelineApi.get requests on range change and unmount", async () => {
    const capturedSignals: AbortSignal[] = [];
    timelineApi.get.mockImplementation(
      (_companyId, _params, options?: { signal?: AbortSignal }) =>
        new Promise<WorkTimelineResult>((_resolve, reject) => {
          if (options?.signal) {
            capturedSignals.push(options.signal);
            options.signal.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }
        }),
    );

    await render(<Timeline />);

    await vi.waitFor(() => {
      expect(capturedSignals).toHaveLength(1);
    });
    expect(capturedSignals[0]!.aborted).toBe(false);

    // Trigger a date range change by clicking "30 days"
    // Range controls are only shown when not in skeleton or when error/data is present;
    // test unmount abort directly on the first in-flight request, and range-change abort
    // after page 1 settles.
    await act(async () => {
      root.unmount();
    });
    expect(capturedSignals[0]!.aborted).toBe(true);

    // Now re-mount, let page 1 resolve, then switch to "30 days" and verify abort on next switch.
    capturedSignals.length = 0;
    let callIndex = 0;
    timelineApi.get.mockImplementation(
      (_companyId, _params, options?: { signal?: AbortSignal }) => {
        callIndex += 1;
        if (options?.signal) capturedSignals.push(options.signal);
        if (callIndex === 1) {
          return Promise.resolve(
            makePage({
              offset: 0,
              limit: 200,
              totalIssues: 1,
              hasMore: false,
              spans: [makeSpan("run-1", "issue-1")],
            }),
          );
        }
        return new Promise<WorkTimelineResult>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    root = createRoot(container);
    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });

    const thirtyDayBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "30 days",
    );
    expect(thirtyDayBtn).toBeDefined();

    await act(async () => {
      thirtyDayBtn!.click();
    });

    await vi.waitFor(() => {
      expect(capturedSignals).toHaveLength(2);
    });
    expect(capturedSignals[1]!.aborted).toBe(false);

    const todayBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Today",
    );
    // While 30d is loading, page is in skeleton; unmount cancels the in-flight 30d request.
    if (todayBtn) {
      await act(async () => {
        todayBtn.click();
      });
    } else {
      await act(async () => {
        root.unmount();
      });
    }
    expect(capturedSignals[1]!.aborted).toBe(true);
  });
});
