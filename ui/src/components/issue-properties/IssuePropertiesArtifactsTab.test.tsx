// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssueWorkProduct } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityApi } from "@/api/activity";
import { agentsApi } from "@/api/agents";
import { issuesApi } from "@/api/issues";
import { IssuePropertiesArtifactsTab } from "./IssuePropertiesArtifactsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: false }),
}));

vi.mock("@/api/activity", () => ({
  activityApi: {
    runsForIssue: vi.fn(),
    runsByIdsForIssue: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAttachments: vi.fn(),
    listWorkProducts: vi.fn(),
    listDocuments: vi.fn(),
  },
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    companyId: "company-1",
    title: "Artifacts test task",
    status: "in_progress",
    priority: "medium",
    createdAt: new Date("2026-10-06T12:00:00Z"),
    updatedAt: new Date("2026-10-06T12:00:00Z"),
    ...overrides,
  } as Issue;
}

function makeWorkProduct(
  id: string,
  overrides: Partial<IssueWorkProduct> = {},
): IssueWorkProduct {
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    type: "artifact",
    provider: "local",
    title: `Artifact ${id}`,
    status: "ready",
    metadata: {},
    createdByRunId: null,
    createdAt: new Date("2026-10-06T12:00:00Z"),
    updatedAt: new Date("2026-10-06T12:00:00Z"),
    ...overrides,
  } as IssueWorkProduct;
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  vi.clearAllMocks();
  vi.mocked(issuesApi.listAttachments).mockResolvedValue([]);
  vi.mocked(issuesApi.listDocuments).mockResolvedValue([]);
  vi.mocked(agentsApi.list).mockResolvedValue([]);
  vi.mocked(activityApi.runsForIssue).mockResolvedValue([]);
  vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    queryClient.clear();
  });
  container.remove();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("IssuePropertiesArtifactsTab run loading", () => {
  it("skips /runs requests completely when work products reference no runIds", async () => {
    vi.mocked(issuesApi.listWorkProducts).mockResolvedValue([
      makeWorkProduct("wp-manual", { createdByRunId: null }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssuePropertiesArtifactsTab issue={makeIssue()} />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(activityApi.runsForIssue).not.toHaveBeenCalled();
    expect(activityApi.runsByIdsForIssue).not.toHaveBeenCalled();
  });

  it("loads only deduplicated sorted work-product runIds via runsByIdsForIssue instead of full run history", async () => {
    const runA = "10000000-0000-4000-8000-000000000001";
    const runB = "10000000-0000-4000-8000-000000000002";
    vi.mocked(issuesApi.listWorkProducts).mockResolvedValue([
      makeWorkProduct("wp-1", { createdByRunId: runB }),
      makeWorkProduct("wp-2", { createdByRunId: runA }),
      makeWorkProduct("wp-3", { createdByRunId: runB }),
      makeWorkProduct("wp-4", { createdByRunId: null }),
    ]);
    vi.mocked(agentsApi.list).mockResolvedValue([
      { id: "agent-1", name: "Builder Bot" } as never,
    ]);
    vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValue([
      { runId: runA, agentId: "agent-1", startedAt: "2026-10-06T12:01:00Z" } as never,
      { runId: runB, agentId: "agent-1", startedAt: "2026-10-06T12:02:00Z" } as never,
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssuePropertiesArtifactsTab issue={makeIssue()} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(async () => {
      await flush();
      expect(activityApi.runsByIdsForIssue).toHaveBeenCalledTimes(1);
    });

    expect(activityApi.runsForIssue).not.toHaveBeenCalled();
    expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith("issue-1", [runA, runB], {
      signal: expect.any(AbortSignal),
    });
    expect(container.textContent).toContain("Builder Bot");
  });

  // Rendering 400 rows in jsdom takes most of a second on an idle machine, so
  // the default 1s waitFor (and 5s test) budget times out on a loaded CI shard.
  // This test asserts the linear read bound, not render speed.
  it("collects deduplicated sorted runIds in linear work on large work-product lists", { timeout: 30_000 }, async () => {
    const rowCount = 400;
    const distinctRunCount = 25;
    const distinctRunIds = Array.from(
      { length: distinctRunCount },
      (_, index) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    );

    let runIdReads = 0;
    const maxLinearReads = rowCount * 6;
    const largeWorkProducts = Array.from({ length: rowCount }, (_, index) => {
      const assignedRunId = index % 7 === 0 ? null : distinctRunIds[index % distinctRunCount];
      const item = makeWorkProduct(`wp-${index}`, {
        createdAt: new Date(Date.UTC(2026, 9, 6, 12, 0, index % 60)),
        updatedAt: new Date(Date.UTC(2026, 9, 6, 12, 0, index % 60)),
      });
      Object.defineProperty(item, "createdByRunId", {
        enumerable: true,
        get() {
          runIdReads += 1;
          if (runIdReads > maxLinearReads) {
            throw new Error(`Run ID collection exceeded linear bound (${runIdReads} > ${maxLinearReads})`);
          }
          return assignedRunId;
        },
      });
      return item;
    });

    vi.mocked(issuesApi.listWorkProducts).mockResolvedValue(largeWorkProducts);
    vi.mocked(agentsApi.list).mockResolvedValue([
      { id: "agent-1", name: "Builder Bot" } as never,
    ]);
    vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValue(
      distinctRunIds.map((runId) => ({
        runId,
        agentId: "agent-1",
        startedAt: "2026-10-06T12:01:00Z",
      })) as never,
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssuePropertiesArtifactsTab issue={makeIssue()} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(
      async () => {
        await flush();
        expect(activityApi.runsByIdsForIssue).toHaveBeenCalledTimes(1);
      },
      { timeout: 15_000 },
    );

    expect(activityApi.runsForIssue).not.toHaveBeenCalled();
    expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith("issue-1", [...distinctRunIds].sort(), {
      signal: expect.any(AbortSignal),
    });
    expect(runIdReads).toBeGreaterThanOrEqual(rowCount);
    expect(runIdReads).toBeLessThanOrEqual(maxLinearReads);
  });

  it("forwards AbortSignal to runsByIdsForIssue and aborts when switching issues", async () => {
    const runA = "10000000-0000-4000-8000-000000000001";
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(issuesApi.listWorkProducts).mockResolvedValue([
      makeWorkProduct("wp-1", { createdByRunId: runA }),
    ]);
    vi.mocked(activityApi.runsByIdsForIssue).mockImplementation((_issueId, _runIds, options) => {
      capturedSignal = options?.signal;
      return new Promise(() => {});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssuePropertiesArtifactsTab issue={makeIssue({ id: "issue-1" })} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });
    const firstSignal = capturedSignal!;
    expect(firstSignal.aborted).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssuePropertiesArtifactsTab issue={makeIssue({ id: "issue-2" })} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(firstSignal.aborted).toBe(true);
    });
  });
});
