// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { AgentScopedRuns } from "./AgentScopedRuns";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/api/issues", () => ({ issuesApi: { listCompact: vi.fn() } }));

it("links task, run, and routine destinations independently and hides private task context", async () => {
  const companyId = "company";
  const ordinaryId = "d88397cf-b196-41bc-8bf1-4fdba310e230";
  const routineTaskId = "fa340c7e-fb91-4fa6-a9e7-508510904950";
  const privateId = "c5a3949d-ba60-4039-ad35-75f41ed3e6cf";
  const startedAt = new Date("2026-12-10T10:00:00Z");
  const run = (id: string, fields: Partial<HeartbeatRun>) => ({
    id, companyId, agentId: "agent", invocationSource: "assignment",
    status: "succeeded", createdAt: new Date("2026-12-10T09:55:00Z"),
    startedAt, finishedAt: new Date("2026-12-10T10:04:12Z"), ...fields,
  }) as HeartbeatRun;
  const runs = [
    run("dce9239b-assignment", { issueId: ordinaryId }),
    run("ece9239b-routine", { issueId: routineTaskId, triggeredByRoutine: true }),
    run("fce9239b-reassignment", { issueId: routineTaskId }),
    run("bce9239b-private", { issueId: privateId, redacted: true }),
  ];
  vi.mocked(issuesApi.listCompact).mockResolvedValue([
    { id: ordinaryId, companyId, title: "Update the checklist", identifier: "PAP-1" },
    { id: routineTaskId, companyId, title: "Review nightly work", identifier: "PAP-2", originKind: "routine_execution", originId: "routine" },
  ] as CompactIssue[]);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><AgentScopedRuns companyId={companyId} runs={runs} /></QueryClientProvider>);
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Update the checklist");
    });

    const [assignment, automation, reassignment, privateRun] = [...container.querySelectorAll("li")];
    const links = (row: HTMLElement) => [...row.querySelectorAll("a")].map(link => [link.textContent, link.getAttribute("href")]);
    expect(assignment.textContent).toContain("4m 12s");
    expect(assignment.querySelector("time")?.dateTime).toBe(startedAt.toISOString());
    expect(links(assignment)).toEqual([
      ["PAP-1", "/issues/PAP-1"],
      ["Run dce9239b", "/agents/agent/runs/dce9239b-assignment"],
      ["Assignment", "/issues/PAP-1"],
    ]);
    expect(links(automation)).toContainEqual(["Automation", "/routines/routine"]);
    expect(links(reassignment)).toContainEqual(["Assignment", "/issues/PAP-2"]);
    expect(links(privateRun)).toEqual([]);
    expect(issuesApi.listCompact).toHaveBeenCalledTimes(1);
    expect(issuesApi.listCompact).toHaveBeenCalledWith(companyId, expect.objectContaining({ ids: [ordinaryId, routineTaskId] }), expect.anything());
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
