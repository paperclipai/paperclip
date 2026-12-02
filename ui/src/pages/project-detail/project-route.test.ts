import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { createProjectSaveSequence, syncProjectRouteAfterRename } from "./project-route";

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";

describe("syncProjectRouteAfterRename", () => {
  it("replaces the stale project route and keeps the current tab after a rename", () => {
    const queryClient = new QueryClient();
    const navigate = vi.fn();
    const previous = { id: PROJECT_ID, companyId: "company-1", name: "Old Project", urlKey: "old-project" };
    const updated = { ...previous, name: "Renamed Project", urlKey: "renamed-project" };
    queryClient.setQueryData([...queryKeys.projects.detail("old-project"), "company-1"], previous);

    const redirected = syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "old-project",
      lookupCompanyId: "company-1",
      pathname: "/PAP/projects/old-project/issues/backlog",
      search: "?view=board",
      updated,
    });

    expect(redirected).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/projects/renamed-project/issues/backlog?view=board", { replace: true });
    expect(queryClient.getQueryData([...queryKeys.projects.detail("old-project"), "company-1"])).toBeUndefined();
    expect(queryClient.getQueryData([...queryKeys.projects.detail("renamed-project"), "company-1"])).toEqual(updated);
  });

  it("does not redirect when the route ref still resolves", () => {
    const queryClient = new QueryClient();
    const navigate = vi.fn();
    const updated = { id: PROJECT_ID, companyId: "company-1", name: "Same Project", urlKey: "same-project" };

    expect(syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "same-project",
      lookupCompanyId: "company-1",
      pathname: "/projects/same-project/configuration",
      search: "",
      updated,
    })).toBe(false);
    expect(syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: PROJECT_ID,
      lookupCompanyId: "company-1",
      pathname: `/projects/${PROJECT_ID}/configuration`,
      search: "",
      updated: { ...updated, name: "Renamed", urlKey: "renamed" },
    })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("createProjectSaveSequence", () => {
  it("treats only the newest save as current when responses arrive out of order", () => {
    const sequence = createProjectSaveSequence();
    const first = sequence.begin();
    const second = sequence.begin();

    expect(sequence.isLatest(first)).toBe(false);
    expect(sequence.isLatest(second)).toBe(true);
  });
});
