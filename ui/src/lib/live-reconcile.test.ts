import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  LIVE_EVENT_FREE_STALE_TIME_MS,
  applyLiveEventFreeQueryDefaults,
  isLiveReconciledQuery,
  isVisibilityReconciledQuery,
} from "./live-reconcile";
import { queryKeys } from "./queryKeys";

describe("live reconcile scope", () => {
  it("skips instance and personal preference reads", () => {
    for (const queryKey of [
      queryKeys.instance.settings,
      queryKeys.instance.experimentalSettings,
      queryKeys.instance.generalSettings,
      queryKeys.plugins.uiContributions,
      queryKeys.cloud.stacks,
      queryKeys.stagingCommit,
      queryKeys.workspacePreferences.mine("user-1"),
      queryKeys.sidebarPreferences.companyOrder("user-1"),
      queryKeys.sidebarPreferences.projectOrder("company-1", "user-1"),
      ["agent-setup-progress-handoff", "user-1", "company-1", "aws_connection", "conn-1"],
    ]) {
      expect(isLiveReconciledQuery({ queryKey }), JSON.stringify(queryKey)).toBe(false);
      expect(isVisibilityReconciledQuery({ queryKey, isStale: () => true }), JSON.stringify(queryKey)).toBe(false);
    }
  });

  it("keeps company data and the sign-out and reconnect checks", () => {
    for (const queryKey of [
      queryKeys.auth.session,
      queryKeys.health,
      queryKeys.companies.all,
      queryKeys.agents.list("company-1"),
      ["issues", "comment-inputs", "chat-1", "batch", ["comment-1"]],
      queryKeys.projects.all("company-1"),
      queryKeys.routines.list("company-1"),
      queryKeys.tools.profiles("company-1"),
      [...queryKeys.tools.profiles("company-1"), "summary"],
      queryKeys.tools.applications("company-1"),
      queryKeys.tools.connections("company-1"),
      queryKeys.tools.catalog("conn-1"),
      queryKeys.tools.actionRequests("company-1", "pending"),
      ["tools", "company-1", "trust-rules"],
      queryKeys.statusCards.updates("card-1"),
      queryKeys.statusCards.summaryRevisions("card-1"),
      queryKeys.statusCards.dryRun("card-1"),
      ["plugins", "company-1"],
      ["instance-admin"],
      // The checklist's progress still reconciles; only its prompt token and URLs do not.
      queryKeys.agentSetupProgress("progress-1"),
    ]) {
      expect(isLiveReconciledQuery({ queryKey }), JSON.stringify(queryKey)).toBe(true);
    }
  });

  it("skips visibility reconcile only while fresh for tool and status-card detail reads", () => {
    for (const queryKey of [
      queryKeys.tools.profiles("company-1"),
      [...queryKeys.tools.profiles("company-1"), "summary"],
      queryKeys.tools.applications("company-1"),
      queryKeys.tools.connections("company-1"),
      queryKeys.tools.catalog("conn-1"),
      queryKeys.statusCards.updates("card-1"),
      queryKeys.statusCards.summaryRevisions("card-1"),
      queryKeys.statusCards.dryRun("card-1"),
    ]) {
      expect(isVisibilityReconciledQuery({ queryKey, isStale: () => false }), JSON.stringify(queryKey)).toBe(false);
      expect(isVisibilityReconciledQuery({ queryKey, isStale: () => true }), JSON.stringify(queryKey)).toBe(true);
    }
    for (const queryKey of [
      queryKeys.agents.list("company-1"),
      queryKeys.projects.all("company-1"),
      queryKeys.routines.list("company-1"),
      queryKeys.tools.actionRequests("company-1", "pending"),
    ]) {
      expect(isVisibilityReconciledQuery({ queryKey, isStale: () => false }), JSON.stringify(queryKey)).toBe(true);
    }
  });

  it("gives event-free reads a longer stale time and leaves others on the app default", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    applyLiveEventFreeQueryDefaults(client);
    for (const queryKey of [
      queryKeys.instance.settings,
      queryKeys.instance.generalSettings,
      queryKeys.instance.experimentalSettings,
      queryKeys.plugins.uiContributions,
      queryKeys.cloud.stacks,
      queryKeys.stagingCommit,
      queryKeys.sidebarPreferences.companyOrder("user-1"),
    ]) {
      expect(client.defaultQueryOptions({ queryKey }).staleTime, JSON.stringify(queryKey)).toBe(LIVE_EVENT_FREE_STALE_TIME_MS);
    }
    expect(client.defaultQueryOptions({ queryKey: queryKeys.workspacePreferences.mine("user-1") }).staleTime)
      .toBe(LIVE_EVENT_FREE_STALE_TIME_MS);
    expect(client.defaultQueryOptions({ queryKey: queryKeys.agents.list("company-1") }).staleTime).toBe(30_000);
  });
});
