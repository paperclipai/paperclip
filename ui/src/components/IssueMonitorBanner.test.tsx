// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { IssueMonitorBanner, IssueMonitorComposerStrip } from "./IssueMonitorBanner";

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
  const markup = renderToStaticMarkup(
    <IssueMonitorComposerStrip issue={waitingIssue("ai_connection_pool_wait")} onCheckNow={() => {}} />,
  );
  expect(markup).toContain("Pool exhausted");
  expect(markup).toContain("Sending a reply checks usage again now.");
  expect(markup).not.toContain("wakes the agent now");
  expect(markup).toContain("sm:items-center");
  expect(markup).toContain("Check now");
  const hintIndex = markup.indexOf("Sending a reply checks usage again now.");
  const buttonIndex = markup.indexOf("Check now");
  expect(hintIndex).toBeGreaterThan(-1);
  expect(buttonIndex).toBeGreaterThan(hintIndex);
});

it("omits the reply wake copy for an ordinary scheduled retry", () => {
  const markup = renderToStaticMarkup(
    <IssueMonitorComposerStrip issue={waitingIssue("transient_failure")} onCheckNow={() => {}} />,
  );
  expect(markup).not.toContain("wakes the agent now");
  expect(markup).not.toContain("before the scheduled check");
  expect(markup).not.toMatch(/<p[\s>]/);
  expect(markup).toContain("sm:items-center");
  expect(markup).toContain("Check now");
});

it("omits the reply wake copy and centers Check now for a scheduled monitor", () => {
  const stripMarkup = renderToStaticMarkup(
    <IssueMonitorComposerStrip issue={monitoredIssue()} onCheckNow={() => {}} />,
  );
  expect(stripMarkup).toContain("Watching: github_pr_checks");
  expect(stripMarkup).not.toContain("wakes the agent now");
  expect(stripMarkup).not.toContain("before the scheduled check");
  expect(stripMarkup).not.toMatch(/<p[\s>]/);
  expect(stripMarkup).toContain("sm:items-center");
  expect(stripMarkup).toContain("Check now");

  const bannerMarkup = renderToStaticMarkup(
    <IssueMonitorBanner issue={monitoredIssue()} onCheckNow={() => {}} />,
  );
  expect(bannerMarkup).toContain("sm:items-center");
  expect(bannerMarkup).not.toContain("sm:items-start");
  expect(bannerMarkup).toContain("Check now");
});
