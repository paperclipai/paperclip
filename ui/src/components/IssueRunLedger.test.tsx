// @vitest-environment jsdom
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, HeartbeatRun } from "@paperclipai/shared";
import type { RunForIssue } from "../api/activity";
import { RunsTab } from "../pages/AgentDetail";
import { IssueRunLedgerContent } from "./IssueRunLedger";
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

  it("folds self-healed attempts in AgentDetail RunsTab by default and reveals them on toggle or direct deep link", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const runs = [
      {
        id: "winner00-1111-2222-3333-444444444444",
        companyId: "comp-1",
        agentId: "agent-1",
        status: "succeeded",
        invocationSource: "assignment",
        retryOfRunId: "failed00-1111-2222-3333-444444444444",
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
    expect(listView.textContent).toContain("Recovered after 1 automatic retry");

    const toggle = Array.from(listView.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Recovered after 1 automatic retry"),
    );
    expect(toggle).toBeDefined();
    flushSync(() => toggle!.click());
    expect(listView.textContent).toContain("failed00");
  });
});
