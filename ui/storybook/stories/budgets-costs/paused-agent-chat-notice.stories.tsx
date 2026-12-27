import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Agent, BudgetIncident } from "@paperclipai/shared";
import { expect, userEvent, within } from "storybook/test";
import { IssueAssigneePausedNotice } from "@/components/IssueAssigneePausedNotice";
import { BudgetIncidentCard } from "@/components/BudgetIncidentCard";
import { TaskChatBubble } from "@/components/task-chat/TaskChatBubble";

const baseAgent: Agent = {
  id: "agent-dorian",
  companyId: "company-storybook",
  name: "Dorian",
  urlKey: "dorian",
  role: "general",
  status: "paused",
  pauseReason: "budget",
} as Agent;

const unpricedIncident: BudgetIncident = {
  id: "incident-unpriced",
  companyId: "company-storybook",
  policyId: "policy-dorian",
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
};

function PausedAgentChatSurface({
  pauseReason = "budget",
  showIncidentCard = false,
}: {
  pauseReason?: "budget" | "manual" | "company_archived";
  showIncidentCard?: boolean;
}) {
  const [resumed, setResumed] = useState(false);
  const [incidentStatus, setIncidentStatus] = useState<"open" | "resolved" | "dismissed">("open");
  const agent: Agent = {
    ...baseAgent,
    status: resumed ? "idle" : "paused",
    pauseReason: resumed ? null : pauseReason,
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 py-4">
      <TaskChatBubble
        item={{
          id: "msg-agent-reply",
          kind: "message",
          author: "agent",
          authorName: "Dorian",
          text: "Open Budgets and set the monthly spend cap to $1,000. No cap is set yet.",
        }}
      />
      <TaskChatBubble
        item={{
          id: "msg-human-followup",
          kind: "message",
          author: "human",
          text: "Okay, I set the $1,000 cap and connected GitHub. Ready to check the repo?",
        }}
      />

      {resumed ? (
        <div
          role="status"
          className="rounded-lg border border-border bg-card px-4 py-3 text-sm text-foreground"
        >
          Dorian has been resumed and can reply to new messages.
        </div>
      ) : (
        <IssueAssigneePausedNotice
          agent={agent}
          issueStatus="in_progress"
          onResume={pauseReason === "manual" ? () => setResumed(true) : undefined}
        />
      )}

      {showIncidentCard ? (
        <div className="pt-2">
          <BudgetIncidentCard
            incident={{ ...unpricedIncident, status: incidentStatus }}
            onRaiseAndResume={() => undefined}
            onAllowUnpricedUsage={() => {
              setIncidentStatus("resolved");
              setResumed(true);
            }}
            onKeepPaused={() => setIncidentStatus("dismissed")}
          />
        </div>
      ) : null}
    </div>
  );
}

const meta = {
  id: "feature-paused-agent-budget-notice",
  title: "Oversight and operation/Costs and budgets/Paused agent chat notice",
  component: PausedAgentChatSurface,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["budgets-costs/resolution"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production IssueAssigneePausedNotice and BudgetIncidentCard rendered together in a chat thread so reviewers can inspect budget-paused chat messaging, Review budget link, manual Resume agent button, and unpriced-usage hard-stop clarity.",
    },
  },
} satisfies Meta<typeof PausedAgentChatSurface>;

export default meta;
type Story = StoryObj<typeof meta>;

export const BudgetPausedInChat: Story = {
  args: { pauseReason: "budget", showIncidentCard: false },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText(/is paused \(budget\)/i)).toBeInTheDocument();
    await expect(c.getByText(/Messages won’t get a reply/i)).toBeInTheDocument();
    await expect(c.getByRole("link", { name: "Review budget" })).toBeInTheDocument();
  },
};

export const BudgetPausedWithUnpricedIncident: Story = {
  args: { pauseReason: "budget", showIncidentCard: true },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText(/\$1\.67 of \$1,000\.00 spent · paused on unpriced or pending usage\./)).toBeInTheDocument();
    await expect(c.getByRole("button", { name: "Allow unpriced usage" })).toBeInTheDocument();
    await expect(c.queryByRole("button", { name: "Raise budget & resume" })).not.toBeInTheDocument();
  },
};

export const ManuallyPausedInChat: Story = {
  args: { pauseReason: "manual", showIncidentCard: false },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const resume = c.getByRole("button", { name: "Resume agent" });
    await userEvent.click(resume);
    await expect(c.getByText(/Dorian has been resumed/i)).toBeInTheDocument();
  },
};
