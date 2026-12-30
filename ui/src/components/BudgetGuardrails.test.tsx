// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetIncident, BudgetPolicySummary, CompanyStopStatus } from "@paperclipai/shared";
import { BudgetIncidentCard } from "./BudgetIncidentCard";
import { BudgetPolicyCard } from "./BudgetPolicyCard";
import { CompanyAiBillingPolicyCard } from "./CompanyAiBillingPolicyCard";
import { CompanyEmergencyStopCard } from "./CompanyEmergencyStopCard";

vi.mock("@/lib/ui-refresh", () => ({
  uiRefresh: true,
  uiStyle: (_production: string, refresh: string) => refresh,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("Budget guardrails UI components", () => {
  const summary: BudgetPolicySummary = {
    policyId: "pol-1",
    companyId: "co-1",
    scopeType: "company",
    scopeId: "co-1",
    scopeName: "Acme Co",
    metric: "attempted_runs",
    windowKind: "rolling_72h",
    amount: 12,
    observedAmount: 7,
    observedAmountExact: "7.0000000",
    unpricedEventCount: 0,
    pendingRunCount: 0,
    attemptBreakdown: {
      manual: 2,
      scheduled: 2,
      delegated: 1,
      webhook: 1,
      retried: 1,
      preLeaseFailed: 0,
    },
    remainingAmount: 5,
    utilizationPercent: 58.33,
    warnPercent: 80,
    hardStopEnabled: true,
    unpricedUsagePolicy: "block",
    notifyEnabled: true,
    isActive: true,
    status: "ok",
    paused: false,
    pauseReason: null,
    windowStart: new Date("2026-12-09T00:00:00Z"),
    windowEnd: new Date("2026-12-12T00:00:00Z"),
  };

  it.each(["card", "plain"] as const)("shows a paused %s policy as a warning even with healthy usage", (variant) => {
    const el = render(<BudgetPolicyCard variant={variant} summary={{ ...summary, paused: true }} />);
    const marker = Array.from(el.querySelectorAll("div")).find((node) => node.textContent === "Paused");
    expect(marker?.classList.contains("text-warning")).toBe(true);
    expect(marker?.querySelector("svg")).toBeTruthy();
  });

  it("renders BudgetPolicyCard for attempted_runs with rolling window selector and breakdown", () => {
    const onSave = vi.fn();
    const onWindowKindChange = vi.fn();
    const el = render(
      <BudgetPolicyCard summary={summary} onSave={onSave} onWindowKindChange={onWindowKindChange} />,
    );
    expect(el.textContent).toContain("7 runs");
    expect(el.textContent).toContain("12 runs");
    expect(el.textContent).toContain("Rolling 72 hours attempted-run cap");
    expect(el.textContent).toContain("Pre-lease failed:");

    const btn24h = Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.trim() === "24h");
    expect(btn24h).toBeTruthy();
    act(() => {
      btn24h!.click();
    });
    expect(onWindowKindChange).toHaveBeenCalledWith("rolling_24h");
  });

  it("renders BudgetIncidentCard for attempted_runs with raise cap action", () => {
    const onRaiseAndResume = vi.fn();
    const incident: BudgetIncident = {
      id: "inc-1",
      companyId: "co-1",
      policyId: "pol-1",
      scopeType: "company",
      scopeId: "co-1",
      scopeName: "Acme Co",
      metric: "attempted_runs",
      windowKind: "rolling_72h",
      windowStart: new Date("2026-12-09T00:00:00Z"),
      windowEnd: new Date("2026-12-12T00:00:00Z"),
      thresholdType: "hard",
      amountLimit: 12,
      amountObserved: 12,
      status: "open",
      approvalId: null,
      approvalStatus: null,
      resolvedAt: null,
      createdAt: new Date("2026-12-12T00:00:00Z"),
      updatedAt: new Date("2026-12-12T00:00:00Z"),
    };

    const el = render(
      <BudgetIncidentCard
        incident={incident}
        onRaiseAndResume={onRaiseAndResume}
        onKeepPaused={vi.fn()}
      />,
    );
    expect(el.textContent).toContain("12 runs of 12 runs attempted");
    const raiseBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Raise cap & resume"),
    );
    expect(raiseBtn).toBeTruthy();
    act(() => {
      raiseBtn!.click();
    });
    expect(onRaiseAndResume).toHaveBeenCalledWith(18);
  });

  it("renders CompanyEmergencyStopCard confirmation and verified-stopped proof", () => {
    const onEmergencyStop = vi.fn();
    const activeStatus: CompanyStopStatus = {
      companyId: "co-1",
      companyStatus: "active",
      emergencyStopped: false,
      pauseReason: null,
      stopReason: null,
      stoppedAt: null,
      admissionBlocked: false,
      queuedRuns: 2,
      scheduledRetryRuns: 1,
      activeRuns: 1,
      activeBrowserSessions: 0,
      activeControllerLeases: 1,
      liveProviderSandboxes: 1,
      terminationReceipts: 0,
      unconfirmedLeases: [],
      verifiedStopped: false,
      checkedAt: new Date("2026-12-12T10:00:00Z"),
    };

    const el = render(
      <CompanyEmergencyStopCard
        companyName="Acme Co"
        status={activeStatus}
        onEmergencyStop={onEmergencyStop}
        onResume={vi.fn()}
      />,
    );

    const stopBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Emergency STOP"),
    );
    expect(stopBtn).toBeTruthy();
    act(() => {
      stopBtn!.click();
    });
    expect(el.textContent).toContain("Confirm immediate Emergency STOP");

    const confirmBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Stop everything now"),
    );
    act(() => {
      confirmBtn!.click();
    });
    expect(onEmergencyStop).toHaveBeenCalledWith(null);
  });

  it("displays exact unconfirmedLeaseCount when unconfirmedLeases is capped", () => {
    const cappedStatus: CompanyStopStatus = {
      companyId: "co-1",
      companyStatus: "paused",
      emergencyStopped: true,
      pauseReason: "emergency_stop",
      stopReason: "Stop check",
      stoppedAt: new Date("2026-12-12T09:55:00Z"),
      admissionBlocked: true,
      queuedRuns: 0,
      scheduledRetryRuns: 0,
      activeRuns: 0,
      activeBrowserSessions: 0,
      activeControllerLeases: 0,
      liveProviderSandboxes: 506,
      terminationReceipts: 3,
      unconfirmedLeaseCount: 506,
      unconfirmedLeases: [
        {
          leaseId: "lease-1",
          provider: "daytona",
          providerLeaseId: "sbx-1",
          status: "released",
          cleanupStatus: "failed",
          failureReason: "timeout",
        },
        {
          leaseId: "lease-2",
          provider: "daytona",
          providerLeaseId: "sbx-2",
          status: "released",
          cleanupStatus: "failed",
          failureReason: "timeout",
        },
      ],
      verifiedStopped: false,
      checkedAt: new Date("2026-12-12T10:00:00Z"),
    };

    const el = render(
      <CompanyEmergencyStopCard
        companyName="Acme Co"
        status={cappedStatus}
        onResume={vi.fn()}
      />,
    );

    expect(el.textContent).toContain("506 provider sandbox termination receipts still unconfirmed");
    expect(el.textContent).toContain("Stopped (506 unconfirmed)");
    expect(el.textContent).toContain("506 unconfirmed · 3 receipts");
  });

  it("renders CompanyAiBillingPolicyCard and requires confirmation before relaxing from subscription_only", () => {
    const onChangePolicy = vi.fn();
    const el = render(
      <CompanyAiBillingPolicyCard
        companyName="Acme Co"
        policy="subscription_only"
        onChangePolicy={onChangePolicy}
      />,
    );
    expect(el.textContent).toContain("Subscription-only · No paid fallback");
    expect(el.textContent).toContain("Blocked by policy");
    expect(el.textContent).toContain("Grok");
    expect(el.textContent).toContain("Antigravity (paid credits off)");
    expect(el.textContent).toContain("Cursor");
    expect(el.textContent).toContain("External gateways");

    const allowPaidCard = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Allow API keys & hosted credits"),
    );
    act(() => {
      allowPaidCard!.click();
    });
    expect(onChangePolicy).not.toHaveBeenCalled();
    expect(el.textContent).toContain("enables metered spend on this company");

    const confirmBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Allow paid billing"),
    );
    act(() => {
      confirmBtn!.click();
    });
    expect(onChangePolicy).toHaveBeenCalledWith("allow_paid");
  });

  it("ignores no-op clicks on Allow API keys & hosted credits when allow_paid is already active", () => {
    const onChangePolicy = vi.fn();
    const el = render(
      <CompanyAiBillingPolicyCard
        companyName="Acme Co"
        policy="allow_paid"
        onChangePolicy={onChangePolicy}
      />,
    );

    const allowPaidCard = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Allow API keys & hosted credits"),
    );
    act(() => {
      allowPaidCard!.click();
    });
    expect(onChangePolicy).not.toHaveBeenCalled();
  });
});
