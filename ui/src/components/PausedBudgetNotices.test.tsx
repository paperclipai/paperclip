// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, BudgetIncident, BudgetPolicySummary } from "@paperclipai/shared";
import { MemoryRouter } from "@/lib/router";
import { IssueAssigneePausedNotice } from "./IssueAssigneePausedNotice";
import { BudgetIncidentCard } from "./BudgetIncidentCard";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", issuePrefix: "FIF" },
    selectedCompanyId: "company-1",
    companies: [{ id: "company-1", issuePrefix: "FIF" }],
  }),
}));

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

    expect(container.textContent).toContain("Dorian is paused by a budget stop.");
    expect(container.textContent).toContain("Messages you send won’t get a reply");
    const budgetLink = container.querySelector<HTMLAnchorElement>('[data-testid="issue-assignee-paused-budget"]');
    expect(budgetLink).not.toBeNull();
    expect(budgetLink?.getAttribute("href")).toBe("/FIF/agents/dorian/budgets");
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

    expect(container.textContent).toContain("Dorian is paused.");
    expect(container.textContent).toContain("Messages you send won’t get a reply");
    const resumeBtn = container.querySelector<HTMLButtonElement>('[data-testid="issue-assignee-paused-resume"]');
    expect(resumeBtn).not.toBeNull();
    act(() => {
      resumeBtn?.click();
    });
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("distinguishes incomplete-accounting stops from spend-limit stops and omits the invalid raise-budget action", () => {
    act(() => {
      root.render(
        <BudgetIncidentCard
          incident={makeIncident({ amountObserved: 167, amountLimit: 100000 })}
          onRaiseAndResume={vi.fn()}
          onKeepPaused={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("incomplete accounting stop");
    expect(container.textContent).toContain("$1.67 of $1,000.00");
    expect(container.textContent).toContain("unpriced or unaccounted usage");
    expect(container.textContent).toContain("Raising the dollar limit will not clear this stop");
    expect(container.textContent).toContain("Keeping paused dismisses this alert without resuming work.");
    expect(container.textContent).not.toContain("Raise budget & resume");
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

    expect(container.textContent).toContain("Spending reached $1,200.00 against a limit of $1,000.00.");
    expect(container.textContent).toContain("Raise budget & resume");
    expect(container.textContent).not.toContain("incomplete accounting stop");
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

    expect(container.textContent).toContain("incomplete accounting stop");
    expect(container.textContent).not.toContain("Raise budget & resume");
  });
});
