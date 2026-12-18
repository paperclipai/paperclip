import { QueryClient, QueryObserver, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";

const mocks = vi.hoisted(() => ({
  listLabels: vi.fn(),
  listGoals: vi.fn(),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listLabels: (...args: unknown[]) => mocks.listLabels(...args),
  },
}));

vi.mock("@/api/goals", () => ({
  goalsApi: {
    list: (...args: unknown[]) => mocks.listGoals(...args),
  },
}));

import { COMPANY_LABELS_STALE_TIME_MS, companyLabelsQuery } from "./company-labels-query";
import { COMPANY_GOALS_STALE_TIME_MS, companyGoalsQuery } from "./company-goals-query";

describe("companyLabelsQuery and companyGoalsQuery", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.listLabels.mockReset().mockResolvedValue([
      { id: "label-1", name: "bug", color: "#ef4444" },
    ]);
    mocks.listGoals.mockReset().mockResolvedValue([
      { id: "goal-1", title: "Ship v1", status: "active", level: "company" },
    ]);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    queryClient.mount();
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    queryClient.unmount();
    queryClient.clear();
  });

  it("shares a single issuesApi.listLabels fetch across +45s mount, refetches after +65s mount, skips focus refetch, and refetches on invalidation", async () => {
    expect(COMPANY_LABELS_STALE_TIME_MS).toBe(60_000);
    const options = companyLabelsQuery("company-1");
    expect(options.queryKey).toEqual(queryKeys.issues.labels("company-1"));
    expect(options.staleTime).toBe(60_000);
    expect(options.refetchOnWindowFocus).toBe(false);

    let nowMs = Date.parse("2026-12-18T00:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      let firstIds: string[] | undefined;
      const firstObserver = new QueryObserver(queryClient, companyLabelsQuery("company-1"));
      const unsubscribeFirst = firstObserver.subscribe((result) => {
        firstIds = result.data?.map((label) => label.id);
      });
      await vi.waitFor(() => expect(firstIds).toEqual(["label-1"]));
      expect(mocks.listLabels).toHaveBeenCalledTimes(1);
      expect(mocks.listLabels).toHaveBeenCalledWith("company-1");
      unsubscribeFirst();

      const controlFetch = vi.fn().mockResolvedValue("ok");
      const controlObserver = new QueryObserver(queryClient, {
        queryKey: ["focus-control", "labels"],
        queryFn: controlFetch,
        staleTime: 60_000,
        refetchOnWindowFocus: true,
      });
      const unsubscribeControl = controlObserver.subscribe(() => {});
      await vi.waitFor(() => expect(controlObserver.getCurrentResult().data).toBe("ok"));
      expect(controlFetch).toHaveBeenCalledTimes(1);

      nowMs += 45_000;
      const secondObserver = new QueryObserver(queryClient, companyLabelsQuery("company-1"));
      let secondIds = secondObserver.getCurrentResult().data?.map((label) => label.id);
      const unsubscribeSecond = secondObserver.subscribe((result) => {
        secondIds = result.data?.map((label) => label.id);
      });
      await vi.waitFor(() => expect(secondIds).toEqual(["label-1"]));
      expect(mocks.listLabels).toHaveBeenCalledTimes(1);

      nowMs += 20_000;
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await vi.waitFor(() => expect(controlFetch).toHaveBeenCalledTimes(2));
      expect(mocks.listLabels).toHaveBeenCalledTimes(1);
      unsubscribeControl();
      unsubscribeSecond();

      mocks.listLabels.mockResolvedValue([
        { id: "label-1", name: "bug", color: "#ef4444" },
        { id: "label-2", name: "perf", color: "#10b981" },
      ]);
      const thirdObserver = new QueryObserver(queryClient, companyLabelsQuery("company-1"));
      let thirdIds = thirdObserver.getCurrentResult().data?.map((label) => label.id);
      const unsubscribeThird = thirdObserver.subscribe((result) => {
        thirdIds = result.data?.map((label) => label.id);
      });
      await vi.waitFor(() => expect(thirdIds).toEqual(["label-1", "label-2"]));
      expect(mocks.listLabels).toHaveBeenCalledTimes(2);

      mocks.listLabels.mockResolvedValue([
        { id: "label-1", name: "bug", color: "#ef4444" },
        { id: "label-2", name: "perf", color: "#10b981" },
        { id: "label-3", name: "docs", color: "#3b82f6" },
      ]);
      await queryClient.invalidateQueries({ queryKey: queryKeys.issues.labels("company-1") });
      await vi.waitFor(() => expect(thirdIds).toEqual(["label-1", "label-2", "label-3"]));
      expect(mocks.listLabels).toHaveBeenCalledTimes(3);
      unsubscribeThird();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("shares a single goalsApi.list fetch across +45s mount, refetches after +65s mount, skips focus refetch, and refetches on invalidation", async () => {
    expect(COMPANY_GOALS_STALE_TIME_MS).toBe(60_000);
    const options = companyGoalsQuery("company-1");
    expect(options.queryKey).toEqual(queryKeys.goals.list("company-1"));
    expect(options.staleTime).toBe(60_000);
    expect(options.refetchOnWindowFocus).toBe(false);

    let nowMs = Date.parse("2026-12-18T00:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      let firstIds: string[] | undefined;
      const firstObserver = new QueryObserver(queryClient, companyGoalsQuery("company-1"));
      const unsubscribeFirst = firstObserver.subscribe((result) => {
        firstIds = result.data?.map((goal) => goal.id);
      });
      await vi.waitFor(() => expect(firstIds).toEqual(["goal-1"]));
      expect(mocks.listGoals).toHaveBeenCalledTimes(1);
      expect(mocks.listGoals).toHaveBeenCalledWith("company-1");
      unsubscribeFirst();

      const controlFetch = vi.fn().mockResolvedValue("ok");
      const controlObserver = new QueryObserver(queryClient, {
        queryKey: ["focus-control", "goals"],
        queryFn: controlFetch,
        staleTime: 60_000,
        refetchOnWindowFocus: true,
      });
      const unsubscribeControl = controlObserver.subscribe(() => {});
      await vi.waitFor(() => expect(controlObserver.getCurrentResult().data).toBe("ok"));
      expect(controlFetch).toHaveBeenCalledTimes(1);

      nowMs += 45_000;
      const secondObserver = new QueryObserver(queryClient, companyGoalsQuery("company-1"));
      let secondIds = secondObserver.getCurrentResult().data?.map((goal) => goal.id);
      const unsubscribeSecond = secondObserver.subscribe((result) => {
        secondIds = result.data?.map((goal) => goal.id);
      });
      await vi.waitFor(() => expect(secondIds).toEqual(["goal-1"]));
      expect(mocks.listGoals).toHaveBeenCalledTimes(1);

      nowMs += 20_000;
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await vi.waitFor(() => expect(controlFetch).toHaveBeenCalledTimes(2));
      expect(mocks.listGoals).toHaveBeenCalledTimes(1);
      unsubscribeControl();
      unsubscribeSecond();

      mocks.listGoals.mockResolvedValue([
        { id: "goal-1", title: "Ship v1", status: "active", level: "company" },
        { id: "goal-2", title: "Fast UI", status: "planned", level: "team" },
      ]);
      const thirdObserver = new QueryObserver(queryClient, companyGoalsQuery("company-1"));
      let thirdIds = thirdObserver.getCurrentResult().data?.map((goal) => goal.id);
      const unsubscribeThird = thirdObserver.subscribe((result) => {
        thirdIds = result.data?.map((goal) => goal.id);
      });
      await vi.waitFor(() => expect(thirdIds).toEqual(["goal-1", "goal-2"]));
      expect(mocks.listGoals).toHaveBeenCalledTimes(2);

      mocks.listGoals.mockResolvedValue([
        { id: "goal-1", title: "Ship v1", status: "active", level: "company" },
        { id: "goal-2", title: "Fast UI", status: "planned", level: "team" },
        { id: "goal-3", title: "Zero Flake", status: "planned", level: "task" },
      ]);
      await queryClient.invalidateQueries({ queryKey: queryKeys.goals.list("company-1") });
      await vi.waitFor(() => expect(thirdIds).toEqual(["goal-1", "goal-2", "goal-3"]));
      expect(mocks.listGoals).toHaveBeenCalledTimes(3);
      unsubscribeThird();
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
