// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import type { CompactIssue, CostSummary, IssueCostSummary } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { costsApi } from "@/api/costs";
import { issuesApi } from "@/api/issues";
import { EMPTY_OVERVIEW_FILTER } from "@/components/overview/overview-data";
import { CompletedWorkTiles, DonePanel, useCompletedWork } from "./CompletedWork";

vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
  useSearchParams: () => [new URLSearchParams()],
}));
vi.mock("@/api/costs", () => ({
  costsApi: { summary: vi.fn(), byAgent: vi.fn(), byProject: vi.fn() },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: { listCompact: vi.fn(), getCostSummary: vi.fn() },
}));

let root: Root | undefined;
let container: HTMLDivElement;

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

function Work() {
  const work = useCompletedWork({ companyId: "company", range: "7d", filter: EMPTY_OVERVIEW_FILTER });
  return <><CompletedWorkTiles work={work} /><DonePanel work={work} /></>;
}

function renderWork(tasks: CompactIssue[], getCost: (id: string) => IssueCostSummary, spendCents = 0) {
  const summary: CostSummary = {
    companyId: "company", spendCents, eventCount: 0, pricingComplete: true,
    pendingRunCount: 0, unpricedEventCount: 0, budgetCents: 0, utilizationPercent: 0,
  };
  vi.mocked(issuesApi.listCompact).mockResolvedValue(tasks);
  vi.mocked(issuesApi.getCostSummary).mockImplementation(async (id) => getCost(id));
  vi.mocked(costsApi.summary).mockResolvedValue(summary);
  vi.mocked(costsApi.byAgent).mockResolvedValue([]);
  vi.mocked(costsApi.byProject).mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<QueryClientProvider client={client}><Work /></QueryClientProvider>));
}

function doneTask(id: string, title: string, minutes: number, costUnpriced: boolean): CompactIssue {
  const completedAt = new Date(Date.now() - 60_000);
  return {
    id, title, status: "done", scope: "board", completedAt, updatedAt: completedAt,
    startedAt: new Date(completedAt.getTime() - minutes * 60_000), costUnpriced,
  } as CompactIssue;
}

function costSummary(issueId: string, unpriced: boolean): IssueCostSummary {
  return {
    issueId, issueCount: 1, includeDescendants: true, costCents: 0,
    inputTokens: unpriced ? 100 : 0, cachedInputTokens: 0, outputTokens: 0,
    runCount: 1, runtimeMs: 4 * 60_000, unpricedEventCount: unpriced ? 1 : 0,
  };
}

describe("completed dashboard work", () => {
  it("shows the same start-to-done duration in Finished and the Time per task tile", async () => {
    renderWork([
      doneTask("long", "Long task", 102, true),
      doneTask("short", "Short task", 20, false),
    ], (id) => costSummary(id, id === "long"));

    await vi.waitFor(() => {
      const rows = [...container.querySelectorAll<HTMLTableRowElement>("tbody tr")];
      const long = rows.find((row) => row.textContent?.includes("Long task"));
      const short = rows.find((row) => row.textContent?.includes("Short task"));
      expect(long?.cells[2].textContent).toBe("1h 42m");
      expect(long?.cells[0].textContent).toContain("1 run");
      expect(container.textContent).toContain("Longest: Long task, 1h 42m.");
      expect([...container.querySelectorAll("p")].some((p) => p.textContent === "1h 1m")).toBe(true);
      expect(long?.cells[3].title).toBe("No price yet");
      expect(long?.cells[3].textContent).toBe("—");
      expect(short?.cells[3].textContent).toBe("$0.00");
    });
  });

  it("marks the Cost per task tile unpriced even if other work incurred spend", async () => {
    renderWork([doneTask("long", "Long task", 102, true)], (id) => costSummary(id, true), 400);

    await vi.waitFor(() => {
      const label = [...container.querySelectorAll("p")].find((p) => p.textContent === "Cost per task");
      expect(label?.previousElementSibling?.getAttribute("title")).toBe("No price yet");
      expect(label?.previousElementSibling?.textContent).toBe("—");
      expect(label?.parentElement?.textContent).toContain("Some usage has no price yet.");
    });
  });
});
