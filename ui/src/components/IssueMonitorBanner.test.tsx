// @vitest-environment jsdom
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Issue, IssueWorkProduct } from "@paperclipai/shared";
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

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  );
}

function findCheckNowButton(container: HTMLElement): HTMLButtonElement | undefined {
  return findButton(container, "Check now");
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

function monitoredIssue(serviceName = "github_pr_checks") {
  return {
    id: "issue-2",
    status: "in_progress",
    executionState: {
      monitor: {
        status: "scheduled",
        nextCheckAt: new Date(Date.now() + 3 * 60_000).toISOString(),
        attemptCount: 1,
        serviceName,
      },
    },
  } as unknown as Issue;
}

function pendingPullRequestWorkProduct(): IssueWorkProduct {
  return {
    id: "wp-pr-1",
    type: "pull_request",
    title: "PR #23763",
    status: "open",
    reviewState: "needs_board_review",
    url: "https://github.com/paperclipai/paperclip/pull/23763",
    isPrimary: true,
    updatedAt: new Date().toISOString(),
  } as unknown as IssueWorkProduct;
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

it("renders the relocated pullRequestReview and active-run strip hints inside the centered row", () => {
  const workProducts = [pendingPullRequestWorkProduct()];

  const reviewContainer = render(
    <IssueMonitorComposerStrip
      issue={monitoredIssue("github")}
      workProducts={workProducts}
      onCheckNow={() => {}}
    />,
  );
  const reviewHint = Array.from(reviewContainer.querySelectorAll("p")).find((node) =>
    node.textContent?.includes("Review on GitHub, then check status to have the agent verify the result."),
  );
  const checkStatusButton = findButton(reviewContainer, "Check status");
  expect(reviewHint).toBeDefined();
  expect(checkStatusButton).toBeDefined();
  const reviewRow = checkStatusButton!.parentElement;
  const reviewLeftColumn = reviewHint!.parentElement;
  expect(reviewRow?.classList.contains("sm:flex-row")).toBe(true);
  expect(reviewRow?.classList.contains("sm:items-center")).toBe(true);
  expect(reviewLeftColumn?.parentElement).toBe(reviewRow);
  expect(reviewLeftColumn?.contains(checkStatusButton!)).toBe(false);

  const activeReviewContainer = render(
    <IssueMonitorComposerStrip
      issue={monitoredIssue("github")}
      workProducts={workProducts}
      hasActiveRun
      onCheckNow={() => {}}
    />,
  );
  expect(activeReviewContainer.textContent).toContain(
    "Review on GitHub while the current run finishes saving its work.",
  );
  expect(findButton(activeReviewContainer, "Check status")).toBeUndefined();

  const activeRunContainer = render(
    <IssueMonitorComposerStrip
      issue={monitoredIssue()}
      hasActiveRun
      onCheckNow={() => {}}
    />,
  );
  expect(activeRunContainer.textContent).toContain(
    "You can keep sending instructions while the agent waits.",
  );
  expect(findCheckNowButton(activeRunContainer)).toBeUndefined();
});
