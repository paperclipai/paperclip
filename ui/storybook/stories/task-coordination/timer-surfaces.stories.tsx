import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type { IssueTimer } from "@paperclipai/shared";
import {
  IssueTimerInlineReceipt,
  IssueTimersHeaderPill,
  IssueTimersPropertyRow,
} from "@/components/IssueTimersSurface";

const inTwoHours = () => new Date(Date.now() + 2 * 60 * 60_000).toISOString();
const inOneDay = () => new Date(Date.now() + 26 * 60 * 60_000).toISOString();
const anHourAgo = () => new Date(Date.now() - 60 * 60_000).toISOString();

const sampleTimers: IssueTimer[] = [
  {
    id: "timer-1",
    companyId: "company-1",
    issueId: "issue-1",
    status: "scheduled",
    fireAt: inTwoHours(),
    timezone: "America/Los_Angeles",
    label: "Remind to switch routine to Private",
    prompt: "Check whether the routine UI is live and remind the user to switch the routine to Private.",
    idempotencyKey: "remind-routine-private",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    createdByRunId: "run-1",
    firedAt: null,
    cancelledAt: null,
    createdAt: anHourAgo(),
    updatedAt: anHourAgo(),
  },
  {
    id: "timer-2",
    companyId: "company-1",
    issueId: "issue-1",
    status: "scheduled",
    fireAt: inOneDay(),
    timezone: "America/Los_Angeles",
    label: "Follow up on PR feedback",
    prompt: "Check if there are unresolved comments on the PR and summarize them.",
    idempotencyKey: "followup-pr",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    createdByRunId: "run-1",
    firedAt: null,
    cancelledAt: null,
    createdAt: anHourAgo(),
    updatedAt: anHourAgo(),
  },
];

function TimerSurfacesShowcase() {
  const [timers, setTimers] = useState<IssueTimer[]>(sampleTimers);

  const handleCancel = (timerId: string) => {
    setTimers((prev) =>
      prev.map((t) =>
        t.id === timerId ? { ...t, status: "cancelled", cancelledAt: new Date().toISOString() } : t,
      ),
    );
  };

  const handleRunNow = (timerId: string) => {
    setTimers((prev) =>
      prev.map((t) =>
        t.id === timerId ? { ...t, status: "fired", firedAt: new Date().toISOString() } : t,
      ),
    );
  };

  const handleReschedule = (timerId: string, fireAt: string) => {
    setTimers((prev) => prev.map((t) => (t.id === timerId ? { ...t, fireAt } : t)));
  };

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <section className="flex items-center justify-between rounded-lg border border-border bg-background px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Chat / Task Header Pill</h3>
          <p className="text-xs text-muted-foreground">
            Quiet header pill shown only when active timers exist — never docks over the composer.
          </p>
        </div>
        <IssueTimersHeaderPill
          issueId="issue-1"
          timersOverride={timers}
          onCancelOverride={handleCancel}
          onRunNowOverride={handleRunNow}
          onRescheduleOverride={handleReschedule}
        />
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">In-Thread Receipts</h3>
        {timers.map((timer) => (
          <IssueTimerInlineReceipt
            key={timer.id}
            timer={timer}
            onCancel={handleCancel}
            onReschedule={handleReschedule}
          />
        ))}
        <IssueTimerInlineReceipt
          timer={{
            ...sampleTimers[0]!,
            id: "timer-done",
            status: "fired",
            fireAt: anHourAgo(),
            firedAt: anHourAgo(),
            label: "Send morning digest",
          }}
        />
        <IssueTimerInlineReceipt
          timer={{
            ...sampleTimers[0]!,
            id: "timer-cancelled",
            status: "cancelled",
            cancelledAt: anHourAgo(),
            label: "Check staging deploy",
          }}
        />
      </section>

      <section className="rounded-lg border border-border bg-background p-4">
        <h3 className="mb-3 text-sm font-semibold text-foreground">Task Properties Row</h3>
        <IssueTimersPropertyRow
          issueId="issue-1"
          timersOverride={timers}
          onCancelOverride={handleCancel}
          onRunNowOverride={handleRunNow}
          onRescheduleOverride={handleReschedule}
        />
      </section>
    </div>
  );
}

const meta = {
  id: "product-issue-timer-surfaces",
  title: "Tasks and conversations/Delegation, dependencies, and signoff/Product/Issue Timer surfaces",
  component: TimerSurfacesShowcase,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["task-coordination/tree-control", "tasks/properties"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof TimerSurfacesShowcase>;

export default meta;
type Story = StoryObj<typeof TimerSurfacesShowcase>;

export const QuietTimerSurfaces: Story = {};
