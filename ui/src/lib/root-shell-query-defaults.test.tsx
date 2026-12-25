// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";
import { isLiveReconciledQuery } from "./live-reconcile";
import { applyRootShellQueryDefaults } from "./root-shell-query-defaults";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("applyRootShellQueryDefaults", () => {
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    applyRootShellQueryDefaults(client);
  });

  afterEach(() => {
    container.remove();
    client.clear();
    vi.useRealTimers();
  });

  it("keeps raw observers of auth.session, companies.list, projects.list, and health fresh past 30s while still refreshing on invalidation", async () => {
    const fetchSession = vi.fn().mockResolvedValue({ user: { id: "user-1" } });
    const fetchCompanies = vi.fn().mockResolvedValue({ companies: [], unauthorized: false });
    const fetchProjects = vi.fn().mockResolvedValue([]);
    const fetchProjectDetail = vi.fn().mockResolvedValue({ id: "project-1" });
    const fetchHealth = vi.fn().mockResolvedValue({ status: "ok", deploymentMode: "authenticated" });

    // Mirrors raw observers in useResolvedViewerId, LiveUpdatesProvider, SidebarAccountMenu, and Inbox.
    function RawObservers() {
      useQuery({ queryKey: queryKeys.auth.session, queryFn: fetchSession });
      useQuery({ queryKey: queryKeys.companies.list("user-1"), queryFn: fetchCompanies });
      useQuery({ queryKey: queryKeys.projects.list("company-1", { includeArchived: true }), queryFn: fetchProjects });
      useQuery({ queryKey: queryKeys.projects.detail("project-1"), queryFn: fetchProjectDetail });
      useQuery({ queryKey: queryKeys.health, queryFn: fetchHealth });
      return null;
    }

    let root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RawObservers />
        </QueryClientProvider>,
      );
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSession).toHaveBeenCalledTimes(1);
    expect(fetchCompanies).toHaveBeenCalledTimes(1);
    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(fetchProjectDetail).toHaveBeenCalledTimes(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    // Remount 45s later: root-shell reads stay fresh; project detail still uses the 30s default.
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(45_000);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RawObservers />
        </QueryClientProvider>,
      );
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSession).toHaveBeenCalledTimes(1);
    expect(fetchCompanies).toHaveBeenCalledTimes(1);
    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(fetchProjectDetail).toHaveBeenCalledTimes(2);

    // Explicit invalidation still refreshes every root-shell query immediately.
    await act(async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.auth.session }),
        client.invalidateQueries({ queryKey: queryKeys.companies.all }),
        client.invalidateQueries({ queryKey: queryKeys.projects.all("company-1") }),
        client.invalidateQueries({ queryKey: queryKeys.health }),
      ]);
    });
    expect(fetchSession).toHaveBeenCalledTimes(2);
    expect(fetchCompanies).toHaveBeenCalledTimes(2);
    expect(fetchProjects).toHaveBeenCalledTimes(2);
    expect(fetchHealth).toHaveBeenCalledTimes(2);

    // All four remain live-reconciled on socket reconnects.
    expect(isLiveReconciledQuery({ queryKey: queryKeys.auth.session })).toBe(true);
    expect(isLiveReconciledQuery({ queryKey: queryKeys.companies.list("user-1") })).toBe(true);
    expect(isLiveReconciledQuery({ queryKey: queryKeys.projects.list("company-1", { includeArchived: true }) })).toBe(true);
    expect(isLiveReconciledQuery({ queryKey: queryKeys.health })).toBe(true);

    await act(async () => root.unmount());
  });
});
