// @vitest-environment jsdom
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent, Agent, HeartbeatRun } from "@paperclipai/shared";
import { accessApi } from "../api/access";
import { activityApi, type RunForIssue } from "../api/activity";
import { heartbeatsApi } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { resetIssueChatBootstrapsForTest, startIssueChatBootstrap } from "../lib/issue-chat-bootstrap";
import { PanelProvider } from "../context/PanelContext";
import { ToastProvider } from "../context/ToastContext";
import { RunsTab } from "../pages/AgentDetail";
import { IssueRunLedger, IssueRunLedgerContent } from "./IssueRunLedger";
import { RecoveredAttemptNotice } from "./RecoveredRetryDisclosure";

const sidebarState = { isMobile: true };
vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => sidebarState,
}));
vi.mock("@/lib/router", async () => {
  const actual = await import("react-router-dom");
  return { ...actual, Link: actual.Link };
});

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    flushSync(() => entry.root.unmount());
    entry.container.remove();
  }
});

function render(element: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(<MemoryRouter>{element}</MemoryRouter>));
  mounted.push({ root, container });
  return container;
}

function makeLedgerRun(overrides: Partial<RunForIssue> & { runId: string; status: string }): RunForIssue {
  return {
    agentId: "agent-1",
    adapterType: "codex_local",
    createdAt: "2026-12-15T10:00:00.000Z",
    startedAt: "2026-12-15T10:00:01.000Z",
    finishedAt: "2026-12-15T10:00:10.000Z",
    invocationSource: "assignment",
    usageJson: null,
    resultJson: null,
    ...overrides,
  } as RunForIssue;
}

const agentMap = new Map<string, Pick<Agent, "name">>([["agent-1", { name: "Codie" }]]);

describe("IssueRunLedgerContent self-healed retry folding", () => {
  it("folds intermediate failed attempts under their succeeding retry and expands full diagnostics on click", () => {
    const runs: RunForIssue[] = [
      makeLedgerRun({
        runId: "winner00-1111-2222-3333-444444444444",
        status: "succeeded",
        livenessState: "completed",
        invocationSource: "automation",
        retryOfRunId: "failed00-1111-2222-3333-444444444444",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:02:00.000Z",
        startedAt: "2026-12-15T10:02:01.000Z",
        finishedAt: "2026-12-15T10:02:20.000Z",
      }),
      makeLedgerRun({
        runId: "failed00-1111-2222-3333-444444444444",
        status: "failed",
        livenessState: "failed",
        errorCode: "workspace_storage_incomplete",
        createdAt: "2026-12-15T10:00:00.000Z",
        startedAt: "2026-12-15T10:00:01.000Z",
        finishedAt: "2026-12-15T10:00:05.000Z",
      }),
    ];

    const container = render(
      <IssueRunLedgerContent
        runs={runs}
        issueStatus="done"
        childIssues={[]}
        agentMap={agentMap}
      />,
    );

    expect(container.textContent).toContain("winner00");
    expect(container.textContent).not.toContain("failed00");
    expect(container.textContent).toContain("Recovered after 1 automatic retry");

    const toggle = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Recovered after 1 automatic retry"),
    );
    expect(toggle).toBeDefined();
    flushSync(() => toggle!.click());

    expect(container.textContent).toContain("failed00");
  });

  it("keeps unhealed failures visible and shows Retry pending while an automatic retry is scheduled", () => {
    const unhealed = render(
      <IssueRunLedgerContent
        runs={[
          makeLedgerRun({
            runId: "realerr0-1111-2222-3333-444444444444",
            status: "failed",
            livenessState: "failed",
          }),
        ]}
        issueStatus="blocked"
        childIssues={[]}
        agentMap={agentMap}
      />,
    );
    expect(unhealed.textContent).toContain("realerr0");
    expect(unhealed.textContent).toContain("Failed");

    const retrying = render(
      <IssueRunLedgerContent
        runs={[
          makeLedgerRun({
            runId: "sched000-1111-2222-3333-444444444444",
            status: "scheduled_retry",
            invocationSource: "automation",
            retryOfRunId: "blip0000-1111-2222-3333-444444444444",
            scheduledRetryReason: "transient_failure",
            createdAt: "2026-12-15T10:01:00.000Z",
            startedAt: null,
            finishedAt: null,
          }),
          makeLedgerRun({
            runId: "blip0000-1111-2222-3333-444444444444",
            status: "failed",
            livenessState: "failed",
            createdAt: "2026-12-15T10:00:00.000Z",
          }),
        ]}
        issueStatus="in_progress"
        childIssues={[]}
        agentMap={agentMap}
      />,
    );
    expect(retrying.textContent).toContain("Retry pending");
    expect(retrying.textContent).not.toContain("Failed");

    const notice = render(
      <RecoveredAttemptNotice winnerRunId="winner00-1111-2222-3333-444444444444" agentRouteId="codie" />,
    );
    expect(notice.textContent).toContain("Recovered automatically in run winner00");
    expect(notice.querySelector('a[href="/agents/codie/runs/winner00-1111-2222-3333-444444444444"]')).not.toBeNull();
  });

  it("folds self-healed attempts in AgentDetail RunsTab, auto-expands when deep-linked, and lets Hide attempts collapse it", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const runs = [
      {
        id: "winner00-1111-2222-3333-444444444444",
        companyId: "comp-1",
        agentId: "agent-1",
        status: "succeeded",
        invocationSource: "automation",
        retryOfRunId: "failed00-1111-2222-3333-444444444444",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 1,
        createdAt: "2026-12-15T10:02:00.000Z",
        startedAt: "2026-12-15T10:02:01.000Z",
        finishedAt: "2026-12-15T10:02:10.000Z",
        exitCode: 0,
        usageJson: null,
        resultJson: { summary: "Completed task" },
        contextSnapshot: null,
      },
      {
        id: "failed00-1111-2222-3333-444444444444",
        companyId: "comp-1",
        agentId: "agent-1",
        status: "failed",
        invocationSource: "assignment",
        createdAt: "2026-12-15T10:00:00.000Z",
        startedAt: "2026-12-15T10:00:01.000Z",
        finishedAt: "2026-12-15T10:00:05.000Z",
        exitCode: 1,
        error: "Transient socket reset",
        usageJson: null,
        resultJson: null,
        contextSnapshot: null,
      },
    ] as unknown as HeartbeatRun[];

    sidebarState.isMobile = true;
    const listView = render(
      <QueryClientProvider client={client}>
        <RunsTab
          runs={runs}
          companyId="comp-1"
          agentId="agent-1"
          agentRouteId="codie"
          selectedRunId={null}
          adapterType="codex_local"
          adapterConfig={{}}
        />
      </QueryClientProvider>,
    );

    expect(listView.textContent).toContain("winner00");
    expect(listView.textContent).not.toContain("failed00");

    // Desktop deep link to the folded attempt auto-expands the group, and Hide attempts can still collapse it.
    sidebarState.isMobile = false;
    const deepLinked = render(
      <QueryClientProvider client={client}>
        <PanelProvider>
          <ToastProvider>
            <RunsTab
              runs={runs}
              companyId="comp-1"
              agentId="agent-1"
              agentRouteId="codie"
              selectedRunId="failed00-1111-2222-3333-444444444444"
              adapterType="codex_local"
              adapterConfig={{}}
            />
          </ToastProvider>
        </PanelProvider>
      </QueryClientProvider>,
    );
    const leftPane = deepLinked.querySelector(".w-72")!;
    expect(leftPane.textContent).toContain("failed00");
    expect(deepLinked.textContent).toContain("Recovered automatically in run winner00");

    const hideButton = Array.from(leftPane.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Hide attempts"),
    );
    expect(hideButton).toBeDefined();
    flushSync(() => hideButton!.click());
    expect(leftPane.textContent).not.toContain("failed00");
  });

  it("renders a 300-run ledger derived from shipped fixtures with all grouping and feed modes active within a strict linear work bound", async () => {
    const { storybookAgents, storybookIssueRuns, storybookLiveRuns } =
      await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
        "../../storybook/fixtures/paperclipData",
      );
    const seedRuns = storybookIssueRuns;
    expect(seedRuns.length).toBeGreaterThan(0);

    const runs: RunForIssue[] = [];
    for (let i = 0; i < 300; i += 2) {
      const template = seedRuns[i % seedRuns.length]!;
      const failedId = `failed-${String(i).padStart(4, "0")}-1111-2222-333333333333`;
      const winnerId = `winner-${String(i + 1).padStart(4, "0")}-1111-2222-333333333333`;
      const useSuperseded = i % 4 === 0;
      const failedTime = new Date(1_700_000_000_000 + i * 1000).toISOString();
      const winnerTime = new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString();
      runs.push(
        {
          ...template,
          runId: failedId,
          status: "failed",
          livenessState: "failed",
          responsibleUserId: "user-1",
          createdAt: failedTime,
          startedAt: failedTime,
          finishedAt: failedTime,
          retryOfRunId: null,
          scheduledRetryReason: null,
          scheduledRetryAttempt: 0,
          resultJson: useSuperseded
            ? { ...(template.resultJson ?? {}), freshContinuationSupersededAt: winnerTime }
            : template.resultJson,
        },
        {
          ...template,
          runId: winnerId,
          status: "succeeded",
          livenessState: "completed",
          invocationSource: "automation",
          responsibleUserId: "user-1",
          createdAt: winnerTime,
          startedAt: winnerTime,
          finishedAt: winnerTime,
          retryOfRunId: useSuperseded ? null : failedId,
          scheduledRetryReason: useSuperseded ? null : "transient_failure",
          scheduledRetryAttempt: useSuperseded ? 0 : 1,
        },
      );
    }

    const activityEvents: ActivityEvent[] = Array.from({ length: 40 }, (_, idx) => ({
      id: `evt-${idx}`,
      companyId: "company-storybook",
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: "issue-1",
      details: {},
      createdAt: new Date(1_700_000_000_000 + idx * 5000),
    })) as unknown as ActivityEvent[];

    const agentsByName = new Map(storybookAgents.map((agent) => [agent.id, { name: agent.name }]));
    let labelLookups = 0;
    let renderedEvents = 0;
    const maxVisibleSliceWork = 25;

    const container = render(
      <IssueRunLedgerContent
        runs={runs}
        liveRuns={storybookLiveRuns}
        issueStatus="in_progress"
        childIssues={[]}
        agentMap={agentsByName}
        activityEvents={activityEvents}
        renderActivityEvent={(event) => {
          renderedEvents += 1;
          if (renderedEvents > maxVisibleSliceWork) {
            throw new Error(`Exceeded visible feed slice render bound: ${renderedEvents}`);
          }
          return <span>{event.id}</span>;
        }}
        resolveUserLabel={(userId) => {
          labelLookups += 1;
          if (labelLookups > maxVisibleSliceWork) {
            throw new Error(`Exceeded visible row user-label lookup bound: ${labelLookups}`);
          }
          return userId;
        }}
      />,
    );

    expect(container.textContent).toContain("Recovered after 1 automatic retry");
    expect(container.textContent).toContain("older items not shown");
  });
});

describe("IssueRunLedger request abort and bootstrap reuse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetIssueChatBootstrapsForTest();
  });

  it("aborts in-flight liveRunsForIssue and activeRunForIssue requests on unmount", async () => {
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue({
      source: "local_implicit",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    } as Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>);
    vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);

    let liveRunsSignal: AbortSignal | undefined;
    let activeRunSignal: AbortSignal | undefined;
    vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockImplementation((_issueId, options) => {
      liveRunsSignal = options?.signal;
      return new Promise(() => {});
    });
    vi.spyOn(heartbeatsApi, "activeRunForIssue").mockImplementation((_issueId, options) => {
      activeRunSignal = options?.signal;
      return new Promise(() => {});
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter>
              <IssueRunLedger
                issueId="issue-abort-1"
                companyId="company-1"
                issueStatus="in_progress"
                childIssues={[]}
                agentMap={new Map<string, Agent>()}
                hasLiveRuns={true}
              />
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.liveRunsForIssue).toHaveBeenCalledTimes(1);
      expect(heartbeatsApi.activeRunForIssue).toHaveBeenCalledTimes(1);
    });
    expect(liveRunsSignal).toBeDefined();
    expect(liveRunsSignal?.aborted).toBe(false);
    expect(activeRunSignal).toBeDefined();
    expect(activeRunSignal?.aborted).toBe(false);

    flushSync(() => root.unmount());
    container.remove();
    queryClient.clear();

    expect(liveRunsSignal?.aborted).toBe(true);
    expect(activeRunSignal?.aborted).toBe(true);
  });

  it("reuses chat-bootstrap activeRun instead of firing a duplicate activeRunForIssue request", async () => {
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue({
      source: "local_implicit",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    } as Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>);
    vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);
    const activeRunSpy = vi.spyOn(heartbeatsApi, "activeRunForIssue").mockResolvedValue(null);
    vi.spyOn(issuesApi, "chatBootstrap").mockResolvedValue({
      items: [
        {
          ref: "issue-boot-1",
          issue: {
            id: "issue-boot-1",
            identifier: "TASK-BOOT-1",
            companyId: "company-1",
            title: "Bootstrapped task",
            status: "in_progress",
            workMode: "standard",
            priority: "medium",
            projectId: null,
            parentId: null,
            description: null,
            assigneeAgentId: null,
            assigneeUserId: null,
            executionRunId: null,
            issueNumber: 1,
            requestDepth: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          recentComments: { comments: [], totalCount: 0, hasMore: false },
          commentInputFacts: {},
          recentActivity: [],
          recentRuns: [],
          interactions: [],
          attachments: [],
          liveRuns: [],
          activeRun: null,
        },
      ],
    } as unknown as Awaited<ReturnType<typeof issuesApi.chatBootstrap>>);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const bootstrapPromise = startIssueChatBootstrap(queryClient, "company-1", "issue-boot-1");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter>
              <IssueRunLedger
                issueId="issue-boot-1"
                companyId="company-1"
                issueStatus="in_progress"
                childIssues={[]}
                agentMap={new Map<string, Agent>()}
                hasLiveRuns={false}
              />
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await bootstrapPromise;
    await vi.waitFor(() => {
      expect(issuesApi.chatBootstrap).toHaveBeenCalledTimes(1);
    });
    expect(activeRunSpy).not.toHaveBeenCalled();

    flushSync(() => root.unmount());
    container.remove();
    queryClient.clear();
  });
});
