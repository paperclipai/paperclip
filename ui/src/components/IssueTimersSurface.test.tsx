// @vitest-environment jsdom
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueTimer } from "@paperclipai/shared";
import {
  IssueTimerInlineReceipt,
  IssueTimersHeaderPill,
  IssueTimersPropertyRow,
} from "./IssueTimersSurface";

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    flushSync(() => entry.root.unmount());
    entry.container.remove();
  }
});

function makeTimer(overrides: Partial<IssueTimer> = {}): IssueTimer {
  const future = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  return {
    id: "timer-1",
    companyId: "company-1",
    issueId: "issue-1",
    status: "scheduled",
    fireAt: future,
    timezone: "America/Los_Angeles",
    label: "Remind to switch routine to Private",
    prompt: "Check whether the routine UI is live and remind the user.",
    idempotencyKey: "remind-routine-private",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    createdByRunId: "run-1",
    firedAt: null,
    cancelledAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function render(element: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  flushSync(() => {
    root.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
  });
  mounted.push({ root, container });
  return container;
}

describe("IssueTimersHeaderPill", () => {
  it("renders nothing when there are no scheduled timers", () => {
    const container = render(
      <IssueTimersHeaderPill
        issueId="issue-1"
        timersOverride={[makeTimer({ status: "fired" }), makeTimer({ id: "t2", status: "cancelled" })]}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders a quiet count pill and opens a popover with Cancel and Run now actions", () => {
    const onCancel = vi.fn();
    const onRunNow = vi.fn();
    const container = render(
      <IssueTimersHeaderPill
        issueId="issue-1"
        timersOverride={[
          makeTimer({ id: "t1", label: "Remind to switch routine to Private" }),
          makeTimer({ id: "t2", label: "Follow up on PR feedback" }),
        ]}
        onCancelOverride={onCancel}
        onRunNowOverride={onRunNow}
      />,
    );

    const trigger = container.querySelector('button[aria-label="2 scheduled timers"]') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent).toContain("2");

    flushSync(() => trigger!.click());
    expect(document.body.textContent).toContain("Scheduled timers (2)");
    expect(document.body.textContent).toContain("Remind to switch routine to Private");
    expect(document.body.textContent).toContain("Follow up on PR feedback");

    const cancelBtn = document.body.querySelector(
      'button[aria-label=\'Cancel "Remind to switch routine to Private"\']',
    ) as HTMLButtonElement | null;
    expect(cancelBtn).not.toBeNull();
    flushSync(() => cancelBtn!.click());
    expect(onCancel).toHaveBeenCalledWith("t1");

    const runBtn = document.body.querySelector(
      'button[aria-label=\'Run "Follow up on PR feedback" now\']',
    ) as HTMLButtonElement | null;
    expect(runBtn).not.toBeNull();
    flushSync(() => runBtn!.click());
    expect(onRunNow).toHaveBeenCalledWith("t2");
  });
});

describe("IssueTimerInlineReceipt", () => {
  it("renders scheduled receipt with Reschedule and Cancel buttons", () => {
    const onCancel = vi.fn();
    const onReschedule = vi.fn();
    const container = render(
      <IssueTimerInlineReceipt
        timer={makeTimer()}
        onCancel={onCancel}
        onReschedule={onReschedule}
      />,
    );

    expect(container.textContent).toContain("Scheduled ·");
    expect(container.textContent).toContain("Remind to switch routine to Private");
    const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Cancel");
    expect(cancelBtn).toBeDefined();
    flushSync(() => cancelBtn!.click());
    expect(onCancel).toHaveBeenCalledWith("timer-1");
  });

  it("renders muted resolved states without mutation buttons", () => {
    const firedContainer = render(
      <IssueTimerInlineReceipt timer={makeTimer({ status: "fired" })} onCancel={vi.fn()} />,
    );
    expect(firedContainer.textContent).toContain("Done ·");
    expect(firedContainer.querySelectorAll("button")).toHaveLength(0);

    const cancelledContainer = render(
      <IssueTimerInlineReceipt timer={makeTimer({ status: "cancelled" })} onCancel={vi.fn()} />,
    );
    expect(cancelledContainer.textContent).toContain("Cancelled");
    expect(cancelledContainer.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("IssueTimersPropertyRow", () => {
  it("hides the row when no scheduled timers exist and renders Scheduled row when present", () => {
    const emptyContainer = render(
      <IssueTimersPropertyRow issueId="issue-1" timersOverride={[]} />,
    );
    expect(emptyContainer.innerHTML).toBe("");

    const activeContainer = render(
      <IssueTimersPropertyRow
        issueId="issue-1"
        timersOverride={[makeTimer({ label: "Check deploy at 2 PM" })]}
      />,
    );
    expect(activeContainer.textContent).toContain("Scheduled");
    expect(activeContainer.textContent).toContain("Check deploy at 2 PM");
  });
});
