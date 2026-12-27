// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkTimelineResult } from "@paperclipai/shared";
import { mergeTimelinePages, Timeline } from "./Timeline";

const timelineApi = vi.hoisted(() => ({
  get: vi.fn(),
}));
const routeState = vi.hoisted(() => ({
  search: "",
  setBreadcrumbs: vi.fn(),
  streamlined: false,
  streamlinedLoaded: true,
  usePageContentReady: vi.fn(),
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
  useStreamlinedUiEnabled: () => ({
    enabled: routeState.streamlined,
    loaded: routeState.streamlinedLoaded,
  }),
}));
vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    routeState.usePageContentReady(ready, paintedAt, options),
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
    routeState.streamlinedLoaded = true;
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
      expect.objectContaining({
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-07T23:59:59.999Z",
        limit: 200,
        offset: 200,
      }),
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

  it("aborts an in-flight Load older request when the range changes", async () => {
    let page2Signal: AbortSignal | undefined;
    let callIndex = 0;

    timelineApi.get.mockImplementation(
      (_companyId, params, options?: { signal?: AbortSignal }) => {
        callIndex += 1;
        if (callIndex === 1) {
          return Promise.resolve(
            makePage({
              offset: 0,
              limit: 200,
              totalIssues: 450,
              hasMore: true,
              spans: [makeSpan("run-1", "issue-1")],
            }),
          );
        }
        if ((params.offset ?? 0) === 200) {
          page2Signal = options?.signal;
        }
        return new Promise<WorkTimelineResult>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });

    const loadOlderButton = [...container.querySelectorAll("button")].find((btn) =>
      /Load older/i.test(btn.textContent ?? ""),
    );
    expect(loadOlderButton).toBeDefined();

    await act(async () => {
      loadOlderButton!.click();
    });
    await vi.waitFor(() => {
      expect(page2Signal).toBeDefined();
    });
    expect(page2Signal!.aborted).toBe(false);

    // Page 1 remains visible while page 2 is in flight, so range controls stay mounted.
    const thirtyDayBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "30 days",
    );
    expect(thirtyDayBtn).toBeDefined();

    await act(async () => {
      thirtyDayBtn!.click();
    });

    expect(page2Signal!.aborted).toBe(true);
    expect(timelineApi.get).toHaveBeenCalledTimes(3);
  });

  it("aborts an in-flight workTimelineApi.get request on unmount", async () => {
    let capturedSignal: AbortSignal | undefined;
    timelineApi.get.mockImplementation(
      (_companyId, _params, options?: { signal?: AbortSignal }) =>
        new Promise<WorkTimelineResult>((_resolve, reject) => {
          capturedSignal = options?.signal;
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal!.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(capturedSignal!.aborted).toBe(true);
  });

  it("merges multiple large timeline pages in linear work with deterministic bounds", () => {
    const pageCount = 5;
    const actorsPerPage = 40;
    const spansPerPage = 200;
    const eventsPerPage = 200;
    const edgesPerPage = 100;
    const totalInputItems = pageCount * (actorsPerPage + spansPerPage + eventsPerPage + edgesPerPage);
    const maxAllowedReads = totalInputItems * 2;
    let keyReads = 0;

    const trackKey = <T extends object, K extends keyof T>(obj: T, key: K, value: T[K]): T => {
      Object.defineProperty(obj, key, {
        enumerable: true,
        get() {
          keyReads += 1;
          if (keyReads > maxAllowedReads) {
            throw new Error(`mergeTimelinePages exceeded linear read budget (${keyReads} > ${maxAllowedReads})`);
          }
          return value;
        },
      });
      return obj;
    };

    const pages: WorkTimelineResult[] = Array.from({ length: pageCount }, (_, pageIdx) => {
      const actors: WorkTimelineResult["actors"] = Array.from({ length: actorsPerPage }, (_, i) => {
        // 50% overlap across consecutive pages
        const idNum = pageIdx * (actorsPerPage / 2) + i;
        return trackKey(
          { id: "", type: "agent" as const, name: `Agent ${idNum}`, avatar: null, appearance: null },
          "id",
          `agent:a-${idNum}`,
        );
      });
      const spans: WorkTimelineResult["spans"] = Array.from({ length: spansPerPage }, (_, i) => {
        const idNum = pageIdx * (spansPerPage / 2) + i;
        return trackKey(
          makeSpan(`run-${idNum}`, `issue-${idNum}`),
          "runId",
          `run-${idNum}`,
        );
      });
      const events: WorkTimelineResult["events"] = Array.from({ length: eventsPerPage }, (_, i) => {
        const idNum = pageIdx * (eventsPerPage / 2) + i;
        return trackKey(
          {
            actorId: "",
            kind: "created" as const,
            issueId: `issue-${idNum}`,
            at: "2026-03-04T10:00:00.000Z",
          },
          "actorId",
          `agent:a-${idNum % 60}`,
        );
      });
      const edges: WorkTimelineResult["edges"] = Array.from({ length: edgesPerPage }, (_, i) => {
        const idNum = pageIdx * (edgesPerPage / 2) + i;
        return trackKey(
          {
            fromActorId: "",
            toActorId: `agent:a-${(idNum + 1) % 60}`,
            issueId: `issue-${idNum}`,
            at: "2026-03-04T10:05:00.000Z",
            kind: "delegation" as const,
          },
          "fromActorId",
          `agent:a-${idNum % 60}`,
        );
      });
      return makePage({
        offset: pageIdx * 200,
        limit: 200,
        totalIssues: pageCount * 200,
        hasMore: pageIdx < pageCount - 1,
        actors,
        spans,
        events,
        edges,
      });
    });

    const merged = mergeTimelinePages(pages);
    expect(merged).toBeDefined();
    expect(merged!.actors).toHaveLength((pageCount - 1) * (actorsPerPage / 2) + actorsPerPage);
    expect(merged!.spans).toHaveLength((pageCount - 1) * (spansPerPage / 2) + spansPerPage);
    expect(merged!.events).toHaveLength((pageCount - 1) * (eventsPerPage / 2) + eventsPerPage);
    expect(merged!.edges).toHaveLength((pageCount - 1) * (edgesPerPage / 2) + edgesPerPage);
    expect(keyReads).toBe(totalInputItems);
  });

  it("fires only 1x initial GET /timeline when streamlined UI settles without ?projectId=", async () => {
    timelineApi.get.mockResolvedValue(
      makePage({
        offset: 0,
        limit: 200,
        totalIssues: 1,
        hasMore: false,
        spans: [makeSpan("run-1", "issue-1")],
      }),
    );

    routeState.search = "";
    routeState.streamlined = false;
    routeState.streamlinedLoaded = false;

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(timelineApi.get).toHaveBeenCalledTimes(1);
    });

    routeState.streamlined = true;
    routeState.streamlinedLoaded = true;
    await render(<Timeline />);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });
    expect(timelineApi.get).toHaveBeenCalledTimes(1);
  });

  it("waits for streamlined UI setting before fetching when ?projectId= is present so only 1x GET /timeline fires", async () => {
    timelineApi.get.mockResolvedValue(
      makePage({
        offset: 0,
        limit: 200,
        totalIssues: 1,
        hasMore: false,
        spans: [makeSpan("run-1", "issue-1")],
      }),
    );

    routeState.search = "?projectId=project-1";
    routeState.streamlined = false;
    routeState.streamlinedLoaded = false;

    await render(<Timeline />);
    expect(timelineApi.get).toHaveBeenCalledTimes(0);

    routeState.streamlined = true;
    routeState.streamlinedLoaded = true;
    await render(<Timeline />);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });
    expect(timelineApi.get).toHaveBeenCalledTimes(1);
    expect(timelineApi.get).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ projectId: "project-1", limit: 200, offset: 0 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("fires only 1x initial GET /timeline without aborting under StrictMode mount", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let resolveFetch!: (value: WorkTimelineResult) => void;
    timelineApi.get.mockImplementation(
      (_companyId, _params, options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        return new Promise<WorkTimelineResult>((resolve, reject) => {
          resolveFetch = resolve;
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <Timeline />
          </QueryClientProvider>
        </StrictMode>,
      );
    });

    await vi.waitFor(() => {
      expect(timelineApi.get).toHaveBeenCalledTimes(1);
    });
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      resolveFetch(
        makePage({
          offset: 0,
          limit: 200,
          totalIssues: 1,
          hasMore: false,
          spans: [makeSpan("run-1", "issue-1")],
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });
    expect(timelineApi.get).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  it("aborts an in-flight request when switching back to a fresh cached scope", async () => {
    routeState.streamlined = true;
    routeState.streamlinedLoaded = true;
    routeState.search = "?projectId=project-1";

    let secondSignal: AbortSignal | undefined;
    timelineApi.get.mockImplementation(
      (_companyId, params, options?: { signal?: AbortSignal }) => {
        if (params.projectId === "project-1") {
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
        secondSignal = options?.signal;
        return new Promise<WorkTimelineResult>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });
    expect(timelineApi.get).toHaveBeenCalledTimes(1);

    routeState.search = "?projectId=project-2";
    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(secondSignal).toBeDefined();
    });
    expect(secondSignal!.aborted).toBe(false);
    expect(timelineApi.get).toHaveBeenCalledTimes(2);

    routeState.search = "?projectId=project-1";
    await render(<Timeline />);

    expect(secondSignal!.aborted).toBe(true);
    expect(timelineApi.get).toHaveBeenCalledTimes(2);
  });

  it("aborts an in-flight Load older request when clearing the start date input", async () => {
    let page2Signal: AbortSignal | undefined;
    let callIndex = 0;
    timelineApi.get.mockImplementation(
      (_companyId, params, options?: { signal?: AbortSignal }) => {
        callIndex += 1;
        if (callIndex === 1) {
          return Promise.resolve(
            makePage({
              offset: 0,
              limit: 200,
              totalIssues: 450,
              hasMore: true,
              spans: [makeSpan("run-1", "issue-1")],
            }),
          );
        }
        if ((params.offset ?? 0) === 200) {
          page2Signal = options?.signal;
        }
        return new Promise<WorkTimelineResult>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });

    const loadOlderButton = [...container.querySelectorAll("button")].find((btn) =>
      /Load older/i.test(btn.textContent ?? ""),
    );
    await act(async () => {
      loadOlderButton!.click();
    });
    await vi.waitFor(() => {
      expect(page2Signal).toBeDefined();
    });
    expect(page2Signal!.aborted).toBe(false);

    const startInput = container.querySelector<HTMLInputElement>('input[aria-label="Timeline start date"]');
    expect(startInput).not.toBeNull();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeInputValueSetter.call(startInput!, "");
      startInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(page2Signal!.aborted).toBe(true);
    expect(timelineApi.get).toHaveBeenCalledTimes(2);
  });

  it("allocates distinct AbortSignals per page cursor and aborts in-flight pages on scope change", async () => {
    const signalsByOffset = new Map<number, AbortSignal | undefined>();
    timelineApi.get.mockImplementation(
      (_companyId, params, options?: { signal?: AbortSignal }) => {
        const offset = params.offset ?? 0;
        signalsByOffset.set(offset, options?.signal);
        if (offset === 0) {
          return Promise.resolve(
            makePage({
              offset: 0,
              limit: 200,
              totalIssues: 450,
              hasMore: true,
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

    await render(<Timeline />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-chart"]')).not.toBeNull();
    });

    const loadOlderButton = [...container.querySelectorAll("button")].find((btn) =>
      /Load older/i.test(btn.textContent ?? ""),
    );
    await act(async () => {
      loadOlderButton!.click();
    });
    await vi.waitFor(() => {
      expect(signalsByOffset.get(200)).toBeDefined();
    });

    expect(signalsByOffset.get(0)).toBeDefined();
    expect(signalsByOffset.get(200)).not.toBe(signalsByOffset.get(0));
    expect(signalsByOffset.get(200)!.aborted).toBe(false);

    const thirtyDayBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "30 days",
    );
    await act(async () => {
      thirtyDayBtn!.click();
    });
    expect(signalsByOffset.get(200)!.aborted).toBe(true);
  });

  it("wires usePageContentReady and avoids duplicate GET /timeline on reconnect after staleTime expires", async () => {
    let nowMs = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      let resolvePage!: (value: WorkTimelineResult) => void;
      timelineApi.get.mockImplementation(
        () =>
          new Promise<WorkTimelineResult>((resolve) => {
            resolvePage = resolve;
          }),
      );

      await render(<Timeline embedded />);
      expect(routeState.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);
      expect(timelineApi.get).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvePage(
          makePage({
            offset: 0,
            limit: 200,
            totalIssues: 1,
            hasMore: false,
            spans: [makeSpan("run-1", "issue-1")],
          }),
        );
      });

      await vi.waitFor(() => {
        expect(routeState.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
      });

      nowMs += 60_001;
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await Promise.resolve();
      });

      expect(timelineApi.get).toHaveBeenCalledTimes(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
