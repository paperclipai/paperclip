// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  agentsList: vi.fn(),
  projectsList: vi.fn(),
  attentionHistory: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mocks.agentsList(...args),
  },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: (...args: unknown[]) => mocks.projectsList(...args),
  },
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    history: (...args: unknown[]) => mocks.attentionHistory(...args),
  },
}));
vi.mock("@/lib/router", () => ({
  useNavigate: () => mocks.navigate,
}));

import { COMPANY_AGENTS_STALE_TIME_MS, companyAgentsQuery } from "./company-agents-query";
import { companyProjectsQuery } from "./company-projects-query";
import { DecisionHistoryPanel } from "@/components/DecisionHistoryPanel";

describe("companyAgentsQuery and DecisionHistoryPanel project cache reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.agentsList.mockReset().mockResolvedValue([
      { id: "agent-1", name: "Builder", role: "engineer", status: "idle" },
    ]);
    mocks.projectsList.mockReset().mockResolvedValue([
      { id: "p-active", name: "Active Project", archivedAt: null },
      { id: "p-archived", name: "Archived Project", archivedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    mocks.attentionHistory.mockReset().mockResolvedValue({ items: [], nextCursor: null });
    mocks.navigate.mockReset();

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    focusManager.setFocused(undefined);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("shares warm companyAgentsQuery cache across Inbox and Agents, forwards AbortSignal, skips window-focus refetch, and refreshes on invalidation", async () => {
    expect(COMPANY_AGENTS_STALE_TIME_MS).toBe(60_000);
    const options = companyAgentsQuery("company-1");
    expect(options.staleTime).toBe(60_000);
    expect(options.refetchOnWindowFocus).toBe(false);

    let nowMs = Date.parse("2026-12-17T08:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      const seen: Record<string, string[] | undefined> = {};
      function InboxConsumer() {
        const { data } = useQuery(companyAgentsQuery("company-1"));
        seen.inbox = data?.map((agent) => agent.id);
        return null;
      }
      function AgentsConsumer() {
        const { data } = useQuery(companyAgentsQuery("company-1"));
        seen.agents = data?.map((agent) => agent.id);
        return null;
      }

      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(InboxConsumer),
          ),
        );
      });
      await vi.waitFor(() => expect(seen.inbox).toEqual(["agent-1"]));
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);
      expect(mocks.agentsList).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      // Navigate from Inbox to Agents 30s later -> reuses warm 60s cache with 0 extra requests.
      nowMs += 30_000;
      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(AgentsConsumer),
          ),
        );
      });
      await vi.waitFor(() => expect(seen.agents).toEqual(["agent-1"]));
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);

      // Advance past 60s staleTime and trigger window focus -> refetchOnWindowFocus: false avoids refetch.
      nowMs += 35_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);

      // Live event invalidation refreshes immediately.
      mocks.agentsList.mockResolvedValue([
        { id: "agent-1", name: "Builder", role: "engineer", status: "running" },
        { id: "agent-2", name: "Reviewer", role: "qa", status: "idle" },
      ]);
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: queryKeys.agents.list("company-1") });
      });
      await vi.waitFor(() => expect(seen.agents).toEqual(["agent-1", "agent-2"]));
      expect(mocks.agentsList).toHaveBeenCalledTimes(2);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("reuses warm companyProjectsQuery cache in DecisionHistoryPanel with 0 duplicate GET /projects requests", async () => {
    await queryClient.prefetchQuery(companyProjectsQuery("company-1", { includeArchived: true }));
    expect(mocks.projectsList).toHaveBeenCalledTimes(1);
    expect(mocks.projectsList).toHaveBeenCalledWith("company-1", { includeArchived: true });

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(DecisionHistoryPanel, { companyId: "company-1", agents: [] }),
        ),
      );
    });
    await vi.waitFor(() => expect(mocks.attentionHistory).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Must reuse the shared companyProjectsQuery cache with zero duplicate GET /projects calls.
    expect(mocks.projectsList).toHaveBeenCalledTimes(1);
  });
});
