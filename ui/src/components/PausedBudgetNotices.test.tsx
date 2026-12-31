// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, BudgetIncident, BudgetPolicySummary } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "@/lib/router";
import { IssueAssigneePausedNotice } from "./IssueAssigneePausedNotice";
import { BudgetIncidentCard } from "./BudgetIncidentCard";

const companyState = vi.hoisted(() => ({ pauseReason: null as string | null }));
const budgetsApiMock = vi.hoisted(() => ({ agentUnpricedUsage: vi.fn(), upsertPolicy: vi.fn() }));

vi.mock("@/api/budgets", () => ({ budgetsApi: budgetsApiMock }));
vi.mock("@/context/CompanyContext", () => {
  const useCompany = () => {
    const company = { id: "company-1", issuePrefix: "FIF", pauseReason: companyState.pauseReason };
    return { selectedCompany: company, selectedCompanyId: company.id, companies: [company] };
  };
  return { useCompany, useOptionalCompany: useCompany };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-dorian",
    companyId: "company-1",
    name: "Dorian",
    urlKey: "dorian",
    role: "general",
    status: "paused",
    pauseReason: "budget",
    ...overrides,
  } as Agent;
}

function makeIncident(overrides: Partial<BudgetIncident> = {}): BudgetIncident {
  return {
    id: "incident-1",
    companyId: "company-1",
    policyId: "policy-1",
    scopeType: "agent",
    scopeId: "agent-dorian",
    scopeName: "Dorian",
    metric: "billed_cents",
    windowKind: "calendar_month_utc",
    windowStart: new Date("2026-12-01T00:00:00Z"),
    windowEnd: new Date("2027-01-01T00:00:00Z"),
    thresholdType: "hard",
    amountLimit: 100000,
    amountObserved: 167,
    status: "open",
    approvalId: null,
    approvalStatus: null,
    resolvedAt: null,
    createdAt: new Date("2026-12-03T17:47:28Z"),
    updatedAt: new Date("2026-12-03T17:47:28Z"),
    ...overrides,
  };
}

describe("IssueAssigneePausedNotice and BudgetIncidentCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    companyState.pauseReason = null;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("explains budget pause in chat and links directly to the agent budgets page", () => {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/FIF/issues/issue-1"]}>
          <IssueAssigneePausedNotice
            agent={makeAgent({ pauseReason: "budget" })}
            issueStatus="in_progress"
            onResume={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.textContent).toContain("Dorian is paused (budget)");
    expect(container.textContent).toContain("Messages won’t get a reply");
    const budgetLink = container.querySelector<HTMLAnchorElement>('[data-testid="issue-assignee-paused-budget"]');
    expect(budgetLink).not.toBeNull();
    expect(budgetLink?.getAttribute("href")).toBe("/FIF/agents/dorian/budgets");
    expect(container.querySelector('[data-testid="issue-assignee-paused-resume"]')).toBeNull();
  });

  function renderNotice(agent: Agent) {
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter initialEntries={["/FIF/issues/issue-1"]}>
            <IssueAssigneePausedNotice agent={agent} issueStatus="in_progress" onResume={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("names the unpriced model and allows its usage from the chat", async () => {
    budgetsApiMock.agentUnpricedUsage.mockResolvedValue({ cause: "unpriced_usage", models: ["gemini-3.1-pro-low"], policies: [
      { scopeType: "company", scopeId: "company-1", scopeName: "Fifth", metric: "billed_cents", windowKind: "calendar_month_utc" },
    ] });
    budgetsApiMock.upsertPolicy.mockResolvedValue({});
    renderNotice(makeAgent({ pauseReason: "budget_unpriced" }));
    await vi.waitFor(() => expect(container.textContent).toContain("Dorian is paused: gemini-3.1-pro-low has no known price."));
    expect(container.textContent).toContain("can’t count this cost toward the company budget. Your messages are saved.");
    expect(container.querySelector('[data-testid="issue-assignee-paused-resume"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="unpriced-usage-allow"]')!.click());
    expect(budgetsApiMock.upsertPolicy).toHaveBeenCalledWith("company-1", { scopeType: "company", scopeId: "company-1",
      metric: "billed_cents", windowKind: "calendar_month_utc", unpricedUsagePolicy: "allow" });
  });

  it("says why an agent that another agent created waits", async () => {
    budgetsApiMock.agentUnpricedUsage.mockResolvedValue({ cause: "new_agent", models: [], policies: [
      { scopeType: "company", scopeId: "company-1", scopeName: "Fifth", metric: "billed_cents", windowKind: "calendar_month_utc" },
    ] });
    renderNotice(makeAgent({ pauseReason: "budget_unpriced" }));
    await vi.waitFor(() => expect(container.textContent).toContain("Dorian is paused: another agent created it, and this budget has usage with no known price."));
    expect(container.querySelector('[data-testid="unpriced-usage-allow"]')).not.toBeNull();
  });

  it("explains the pause without an allow action when the budget cannot be read", async () => {
    budgetsApiMock.agentUnpricedUsage.mockRejectedValue(new Error("Forbidden"));
    renderNotice(makeAgent({ pauseReason: "budget_unpriced" }));
    await vi.waitFor(() => expect(budgetsApiMock.agentUnpricedUsage).toHaveBeenCalled());
    expect(container.textContent).toContain("Dorian is paused: its model has no known price.");
    expect(container.querySelector('[data-testid="unpriced-usage-allow"]')).toBeNull();
  });

  it("explains a company budget stop instead of offering to resume one agent", () => {
    companyState.pauseReason = "budget";
    renderNotice(makeAgent({ pauseReason: "manual" }));
    expect(container.textContent).toContain("All agents are paused: the company budget is used up.");
    expect(container.querySelector('[data-testid="issue-assignee-paused-company-budget"]')?.getAttribute("href")).toBe("/FIF/activity/budgets");
    expect(container.querySelector('[data-testid="issue-assignee-paused-resume"]')).toBeNull();
  });

  it("offers direct Resume agent action for manual pauses and warns replies won't arrive", () => {
    const onResume = vi.fn();
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/FIF/issues/issue-1"]}>
          <IssueAssigneePausedNotice
            agent={makeAgent({ pauseReason: "manual" })}
            issueStatus="in_progress"
            onResume={onResume}
          />
        </MemoryRouter>,
      );
    });

    expect(container.textContent).toContain("Dorian is paused");
    expect(container.textContent).toContain("Messages won’t get a reply");
    const resumeBtn = container.querySelector<HTMLButtonElement>('[data-testid="issue-assignee-paused-resume"]');
    expect(resumeBtn).not.toBeNull();
    act(() => {
      resumeBtn?.click();
    });
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("distinguishes incomplete-accounting stops from spend-limit stops and offers Allow unpriced usage", () => {
    const onAllowUnpricedUsage = vi.fn();
    act(() => {
      root.render(
        <BudgetIncidentCard
          incident={makeIncident({ amountObserved: 167, amountLimit: 100000 })}
          onRaiseAndResume={vi.fn()}
          onAllowUnpricedUsage={onAllowUnpricedUsage}
          onKeepPaused={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("$1.67 of $1,000.00 spent · paused on unpriced or pending usage.");
    expect(container.textContent).toContain("Allow unpriced usage");
    expect(container.textContent).not.toContain("Raise budget & resume");
    const allowBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Allow unpriced usage"),
    );
    act(() => {
      allowBtn?.click();
    });
    expect(onAllowUnpricedUsage).toHaveBeenCalledTimes(1);
  });

  it("restores Raise budget & resume when live policy state shows usage settled above the limit", () => {
    const settledPolicy: BudgetPolicySummary = {
      policyId: "policy-1",
      companyId: "company-1",
      scopeType: "agent",
      scopeId: "agent-dorian",
      scopeName: "Dorian",
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 100000,
      observedAmount: 120000,
      unpricedEventCount: 0,
      pendingRunCount: 0,
      remainingAmount: 0,
      utilizationPercent: 120,
      warnPercent: 80,
      hardStopEnabled: true,
      unpricedUsagePolicy: "block",
      notifyEnabled: true,
      isActive: true,
      status: "hard_stop",
      paused: true,
      pauseReason: "budget",
      windowStart: new Date("2026-12-01T00:00:00Z"),
      windowEnd: new Date("2027-01-01T00:00:00Z"),
    };

    act(() => {
      root.render(
        <BudgetIncidentCard
          incident={makeIncident({ amountObserved: 167, amountLimit: 100000 })}
          policy={settledPolicy}
          onRaiseAndResume={vi.fn()}
          onKeepPaused={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("$1,200.00 of $1,000.00 spent · paused.");
    expect(container.textContent).toContain("Raise budget & resume");
    expect(container.textContent).not.toContain("paused on unpriced or pending usage");
  });

  it("keeps incomplete-accounting guidance when server reports unpricedUsageBlocked even above the cap", () => {
    const unknownBrowserBlockedPolicy: BudgetPolicySummary = {
      policyId: "policy-1",
      companyId: "company-1",
      scopeType: "agent",
      scopeId: "agent-dorian",
      scopeName: "Dorian",
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 100000,
      observedAmount: 120000,
      unpricedEventCount: 0,
      pendingRunCount: 0,
      unpricedUsageBlocked: true,
      remainingAmount: 0,
      utilizationPercent: 120,
      warnPercent: 80,
      hardStopEnabled: true,
      unpricedUsagePolicy: "block",
      notifyEnabled: true,
      isActive: true,
      status: "hard_stop",
      paused: true,
      pauseReason: "budget",
      windowStart: new Date("2026-12-01T00:00:00Z"),
      windowEnd: new Date("2027-01-01T00:00:00Z"),
    };

    act(() => {
      root.render(
        <BudgetIncidentCard
          incident={makeIncident({ amountObserved: 167, amountLimit: 100000 })}
          policy={unknownBrowserBlockedPolicy}
          onRaiseAndResume={vi.fn()}
          onKeepPaused={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("paused on unpriced or pending usage.");
    expect(container.textContent).not.toContain("Raise budget & resume");
  });
});
