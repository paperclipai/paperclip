import { QueryClient } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { queryKeys } from "./queryKeys";
import { shouldRefreshOnboardingFirstTask } from "./live-invalidation-policy";

describe("shouldRefreshOnboardingFirstTask", () => {
  const companyId = "company-1";

  it("skips live invalidations once onboarding first task is completed or cancelled", () => {
    const client = new QueryClient();
    const key = queryKeys.issues.onboardingFirstTask(companyId);

    for (const status of ["done", "cancelled"] as const) {
      client.setQueryData(key, [
        { id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status },
      ]);
      expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.created")).toBe(false);
      expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.updated")).toBe(false);
      expect(shouldRefreshOnboardingFirstTask(client, companyId, "board.task.completed")).toBe(false);
    }

    client.clear();
  });

  it("skips issue.created invalidation when onboardingFirstTask is empty and the company already has cached issues", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.onboardingFirstTask(companyId), []);
    client.setQueryData(
      [...queryKeys.issues.list(companyId), "participant-agent", "__all__", "index", "infinite"],
      { pages: [[{ id: "issue-1", status: "in_progress" }]], pageParams: [0] },
    );

    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.created")).toBe(false);
    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.updated")).toBe(false);
    client.clear();
  });

  it("still refreshes on issue.created when onboardingFirstTask is empty on a brand-new company with no cached issues", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.onboardingFirstTask(companyId), []);

    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.created")).toBe(true);
    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.updated")).toBe(false);
    client.clear();
  });

  it("continues refreshing on status transitions while onboarding first task is unfinished", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.onboardingFirstTask(companyId), [
      { id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "in_progress" },
    ]);

    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.updated")).toBe(true);
    expect(shouldRefreshOnboardingFirstTask(client, companyId, "board.task.completed")).toBe(true);
    expect(shouldRefreshOnboardingFirstTask(client, companyId, "board.task.cancelled")).toBe(true);
    expect(shouldRefreshOnboardingFirstTask(client, companyId, "issue.comment_added")).toBe(false);
    client.clear();
  });
});
