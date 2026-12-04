// @vitest-environment jsdom
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { IssueMonitorBanner, IssueMonitorComposerStrip } from "./IssueMonitorBanner";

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
  flushSync(() => root.render(element));
  mounted.push({ root, container });
  return container;
}

function findCheckNowButton(container: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Check now",
  );
}

function waitingIssue(scheduledRetryReason: string) {
  return {
    id: "issue-1",
    status: "todo",
    scheduledRetry: {
      status: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      scheduledRetryAttempt: 1,
      scheduledRetryReason,
    },
  } as unknown as Issue;
}

function monitoredIssue() {
  return {
    id: "issue-2",
    status: "in_progress",
    executionState: {
      monitor: {
        status: "scheduled",
        nextCheckAt: new Date(Date.now() + 3 * 60_000).toISOString(),
        attemptCount: 1,
        serviceName: "github_pr_checks",
      },
    },
  } as unknown as Issue;
}

it("tells a user that a reply rechecks usage and keeps Check now vertically centered alongside the hint", () => {
  const container = render(
    <IssueMonitorComposerStrip issue={waitingIssue("ai_connection_pool_wait")} onCheckNow={() => {}} />,
  );
  const strip = container.querySelector('[data-testid="issue-monitor-composer-strip"]');
  expect(strip?.textContent).toContain("Pool exhausted");
  expect(strip?.textContent).not.toContain("wakes the agent now");

  const hint = Array.from(container.querySelectorAll("p")).find((node) =>
    node.textContent?.includes("Sending a reply checks usage again now."),
  );
  const button = findCheckNowButton(container);
  expect(hint).toBeDefined();
  expect(button).toBeDefined();

  const row = button!.parentElement;
  const leftColumn = hint!.parentElement;
  expect(row).not.toBeNull();
  expect(row!.classList.contains("sm:flex-row")).toBe(true);
  expect(row!.classList.contains("sm:items-center")).toBe(true);
  expect(leftColumn).not.toBeNull();
  expect(leftColumn).not.toBe(row);
  expect(leftColumn!.parentElement).toBe(row);
  expect(leftColumn!.textContent).toContain("Pool exhausted");
  expect(leftColumn!.contains(hint!)).toBe(true);
  expect(leftColumn!.contains(button!)).toBe(false);
  expect(row!.contains(hint!)).toBe(true);
  expect(row!.contains(button!)).toBe(true);
});

it("omits the reply wake copy for an ordinary scheduled retry", () => {
  const container = render(
    <IssueMonitorComposerStrip issue={waitingIssue("transient_failure")} onCheckNow={() => {}} />,
  );
  expect(container.textContent).not.toContain("wakes the agent now");
  expect(container.textContent).not.toContain("before the scheduled check");
  expect(container.querySelector("p")).toBeNull();

  const button = findCheckNowButton(container);
  expect(button).toBeDefined();
  expect(button!.parentElement?.classList.contains("sm:flex-row")).toBe(true);
  expect(button!.parentElement?.classList.contains("sm:items-center")).toBe(true);
});

it("omits the reply wake copy and centers Check now for a scheduled monitor", () => {
  const stripContainer = render(
    <IssueMonitorComposerStrip issue={monitoredIssue()} onCheckNow={() => {}} />,
  );
  expect(stripContainer.textContent).toContain("Watching: github_pr_checks");
  expect(stripContainer.textContent).not.toContain("wakes the agent now");
  expect(stripContainer.textContent).not.toContain("before the scheduled check");
  expect(stripContainer.querySelector("p")).toBeNull();

  const stripButton = findCheckNowButton(stripContainer);
  expect(stripButton).toBeDefined();
  expect(stripButton!.parentElement?.classList.contains("sm:flex-row")).toBe(true);
  expect(stripButton!.parentElement?.classList.contains("sm:items-center")).toBe(true);

  const bannerContainer = render(
    <IssueMonitorBanner issue={monitoredIssue()} onCheckNow={() => {}} />,
  );
  const banner = bannerContainer.querySelector('[role="note"]');
  const bannerButton = findCheckNowButton(bannerContainer);
  expect(banner).not.toBeNull();
  expect(banner!.classList.contains("sm:flex-row")).toBe(true);
  expect(banner!.classList.contains("sm:items-center")).toBe(true);
  expect(banner!.classList.contains("sm:items-start")).toBe(false);
  expect(bannerButton).toBeDefined();
  expect(bannerButton!.parentElement?.parentElement).toBe(banner);
});
