import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { BudgetIncident, BudgetPolicySummary, BudgetWindowKind } from "@paperclipai/shared";
import { BudgetIncidentCard } from "@/components/BudgetIncidentCard";
import { BudgetPolicyCard } from "@/components/BudgetPolicyCard";

interface AttemptedRunCapStoryProps {
  initialSummary: BudgetPolicySummary;
  initialIncident?: BudgetIncident | null;
}

function AttemptedRunCapStoryHost({ initialSummary, initialIncident = null }: AttemptedRunCapStoryProps) {
  const [summary, setSummary] = useState<BudgetPolicySummary>(initialSummary);
  const [incident, setIncident] = useState<BudgetIncident | null>(initialIncident);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <BudgetPolicyCard
        summary={summary}
        onWindowKindChange={(windowKind: BudgetWindowKind) =>
          setSummary((prev) => ({ ...prev, windowKind }))
        }
        onSave={(amount) => {
          setSummary((prev) => {
            const utilizationPercent = amount > 0 ? Number(((prev.observedAmount / amount) * 100).toFixed(2)) : 0;
            const status =
              amount > 0 && prev.observedAmount >= amount
                ? "hard_stop"
                : amount > 0 && utilizationPercent >= prev.warnPercent
                  ? "warning"
                  : "ok";
            return {
              ...prev,
              amount,
              remainingAmount: amount > 0 ? Math.max(0, amount - prev.observedAmount) : 0,
              utilizationPercent,
              status,
              paused: status === "hard_stop",
              pauseReason: status === "hard_stop" ? "budget" : null,
            };
          });
          if (amount === 0 || summary.observedAmount < amount) {
            setIncident(null);
          }
        }}
      />
      {incident && (
        <BudgetIncidentCard
          incident={incident}
          policy={summary}
          onRaiseAndResume={(nextAmount) => {
            setSummary((prev) => ({
              ...prev,
              amount: nextAmount,
              remainingAmount: Math.max(0, nextAmount - prev.observedAmount),
              utilizationPercent: Number(((prev.observedAmount / nextAmount) * 100).toFixed(2)),
              status: "ok",
              paused: false,
              pauseReason: null,
            }));
            setIncident(null);
          }}
          onKeepPaused={() => {
            setIncident((prev) => (prev ? { ...prev, status: "dismissed" } : null));
          }}
        />
      )}
    </div>
  );
}

const baseSummary: BudgetPolicySummary = {
  policyId: "policy-run-cap-1",
  companyId: "company-storybook",
  scopeType: "company",
  scopeId: "company-storybook",
  scopeName: "Acme Research",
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
  oldestAttemptExpiresAt: new Date("2026-12-15T12:00:00Z"),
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
  windowStart: new Date("2026-12-09T12:00:00Z"),
  windowEnd: new Date("2026-12-12T12:00:00Z"),
};

const hardStopIncident: BudgetIncident = {
  id: "incident-run-cap-1",
  companyId: "company-storybook",
  policyId: "policy-run-cap-1",
  scopeType: "company",
  scopeId: "company-storybook",
  scopeName: "Acme Research",
  metric: "attempted_runs",
  windowKind: "rolling_72h",
  windowStart: new Date("2026-12-09T12:00:00Z"),
  windowEnd: new Date("2026-12-12T12:00:00Z"),
  thresholdType: "hard",
  amountLimit: 12,
  amountObserved: 12,
  status: "open",
  approvalId: "approval-run-cap-1",
  approvalStatus: "pending",
  resolvedAt: null,
  createdAt: new Date("2026-12-12T11:45:00Z"),
  updatedAt: new Date("2026-12-12T11:45:00Z"),
};

const meta = {
  id: "feature-budget-attempted-run-cap",
  title: "Oversight and operation/Costs and budgets/Attempted run cap",
  component: AttemptedRunCapStoryHost,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["budgets-costs/budgets", "budgets-costs/incidents", "budgets-costs/resolution"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production BudgetPolicyCard and BudgetIncidentCard mounted with attempted_runs metric, rolling windows (24h/72h/7d/month/lifetime), trigger breakdown, and hard-stop cap resolution. Local fixture state only; server pre-lease enforcement is verified by embedded-Postgres tests.",
    },
  },
} satisfies Meta<typeof AttemptedRunCapStoryHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Healthy: Story = {
  args: {
    initialSummary: baseSummary,
  },
};

export const WarningThreshold: Story = {
  args: {
    initialSummary: {
      ...baseSummary,
      observedAmount: 10,
      observedAmountExact: "10.0000000",
      remainingAmount: 2,
      utilizationPercent: 83.33,
      status: "warning",
      attemptBreakdown: {
        manual: 3,
        scheduled: 3,
        delegated: 2,
        webhook: 1,
        retried: 1,
        preLeaseFailed: 0,
      },
    },
  },
};

export const HardStopReached: Story = {
  args: {
    initialSummary: {
      ...baseSummary,
      observedAmount: 12,
      observedAmountExact: "12.0000000",
      remainingAmount: 0,
      utilizationPercent: 100,
      status: "hard_stop",
      paused: true,
      pauseReason: "budget",
      attemptBreakdown: {
        manual: 3,
        scheduled: 3,
        delegated: 2,
        webhook: 1,
        retried: 2,
        preLeaseFailed: 1,
      },
    },
    initialIncident: hardStopIncident,
  },
};
