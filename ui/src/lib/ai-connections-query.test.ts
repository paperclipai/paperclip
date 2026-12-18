// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  controlFetch: vi.fn(),
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => mocks.list(...args),
  },
}));

import {
  AI_CONNECTIONS_STALE_TIME_MS,
  aiConnectionsQueryOptions,
} from "./ai-connections-query";
import { queryKeys } from "./queryKeys";
import { invalidatePluginLifecycleQueries } from "@/pages/PluginManager";

describe("aiConnectionsQueryOptions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: "conn-1",
          grantId: "grant-1",
          name: "Company OpenAI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          status: "connected",
          isDefault: true,
          ownerUserId: "user-1",
        },
      ],
    });
    mocks.controlFetch.mockReset().mockResolvedValue({ ok: true });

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

  it("builds canonical keys, disables on missing companyId or enabled:false, and forwards AbortSignal", async () => {
    expect(AI_CONNECTIONS_STALE_TIME_MS).toBe(60_000);

    const companyOpts = aiConnectionsQueryOptions("company-1");
    expect(companyOpts.queryKey).toEqual(queryKeys.aiConnections.all("company-1"));
    expect(companyOpts.queryKey).toEqual(["ai-connections", "company-1"]);
    expect(companyOpts.staleTime).toBe(60_000);
    expect(companyOpts.refetchOnWindowFocus).toBe(false);
    expect(companyOpts.enabled).toBe(true);

    const nullAgentOpts = aiConnectionsQueryOptions("company-1", { agentId: null });
    expect(nullAgentOpts.queryKey).toEqual(queryKeys.aiConnections.all("company-1"));

    const emptyAgentOpts = aiConnectionsQueryOptions("company-1", { agentId: "" });
    expect(emptyAgentOpts.queryKey).toEqual(queryKeys.aiConnections.all("company-1"));

    const agentOpts = aiConnectionsQueryOptions("company-1", { agentId: "agent-1" });
    expect(agentOpts.queryKey).toEqual(queryKeys.aiConnections.forAgent("company-1", "agent-1"));
    expect(agentOpts.queryKey).toEqual(["ai-connections", "company-1", "agent-1"]);
    expect(agentOpts.enabled).toBe(true);

    expect(aiConnectionsQueryOptions(null).enabled).toBe(false);
    expect(aiConnectionsQueryOptions(undefined).enabled).toBe(false);
    expect(aiConnectionsQueryOptions("company-1", { enabled: false }).enabled).toBe(false);

    await queryClient.fetchQuery(companyOpts);
    expect(mocks.list).toHaveBeenLastCalledWith(
      "company-1",
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await queryClient.fetchQuery(agentOpts);
    expect(mocks.list).toHaveBeenLastCalledWith(
      "company-1",
      "agent-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const customList = vi.fn().mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
    });
    await queryClient.fetchQuery(
      aiConnectionsQueryOptions("company-2", { listConnections: customList }),
    );
    expect(customList).toHaveBeenCalledTimes(1);
    expect(customList).toHaveBeenCalledWith(
      "company-2",
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reuses warm 60s cache across callers, suppresses window-focus refetch vs a control query, and invalidates company + agent queries via prefix", async () => {
    let nowMs = Date.parse("2026-12-18T12:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      const seen: Record<string, string[] | undefined> = {};

      function FirstCaller() {
        const { data } = useQuery(aiConnectionsQueryOptions("company-1"));
        seen.first = data?.connections.map((item) => item.id);
        return null;
      }

      function SecondCallerAndAgentScoped() {
        const companyQuery = useQuery(aiConnectionsQueryOptions("company-1"));
        const agentQuery = useQuery(aiConnectionsQueryOptions("company-1", { agentId: "agent-1" }));
        useQuery({
          queryKey: ["control-focus-query", "company-1"],
          queryFn: () => mocks.controlFetch(),
          staleTime: 0,
          refetchOnWindowFocus: true,
        });
        seen.second = companyQuery.data?.connections.map((item) => item.id);
        seen.agent = agentQuery.data?.connections.map((item) => item.id);
        return null;
      }

      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(FirstCaller),
          ),
        );
      });
      await vi.waitFor(() => expect(seen.first).toEqual(["conn-1"]));
      expect(mocks.list).toHaveBeenCalledTimes(1);
      expect(mocks.list).toHaveBeenCalledWith(
        "company-1",
        undefined,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      nowMs += 30_000;
      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(SecondCallerAndAgentScoped),
          ),
        );
      });
      await vi.waitFor(() => {
        expect(seen.second).toEqual(["conn-1"]);
        expect(seen.agent).toEqual(["conn-1"]);
        expect(mocks.controlFetch).toHaveBeenCalledTimes(1);
      });
      expect(mocks.list).toHaveBeenCalledTimes(2);
      expect(mocks.list).toHaveBeenLastCalledWith(
        "company-1",
        "agent-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      nowMs += 35_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await vi.waitFor(() => expect(mocks.controlFetch).toHaveBeenCalledTimes(2));
      expect(mocks.list).toHaveBeenCalledTimes(2);

      mocks.list.mockResolvedValue({
        currentUserId: "user-1",
        canManageConnections: true,
        connections: [
          {
            id: "conn-1",
            grantId: "grant-1",
            name: "Company OpenAI",
            provider: "openai",
            method: "api_key",
            ownership: "shared",
            status: "connected",
            isDefault: true,
            ownerUserId: "user-1",
          },
          {
            id: "conn-2",
            grantId: "grant-2",
            name: "Company Anthropic",
            provider: "anthropic",
            method: "api_key",
            ownership: "shared",
            status: "connected",
            isDefault: false,
            ownerUserId: "user-1",
          },
        ],
      });

      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["ai-connections", "company-1"] });
      });
      await vi.waitFor(() => {
        expect(seen.second).toEqual(["conn-1", "conn-2"]);
        expect(seen.agent).toEqual(["conn-1", "conn-2"]);
      });
      expect(mocks.list).toHaveBeenCalledTimes(4);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("aborts an in-flight background refresh via AbortSignal when invalidated and caches the post-save response", async () => {
    const signals: AbortSignal[] = [];
    let releaseBackground: ((value: unknown) => void) | undefined;

    mocks.list.mockImplementation((_companyId: string, _agentId: string | undefined, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      if (signals.length === 1) {
        return Promise.resolve({
          currentUserId: "user-1",
          canManageConnections: true,
          connections: [
            {
              id: "conn-initial",
              grantId: "grant-initial",
              name: "Initial Connection",
              provider: "openai",
              method: "api_key",
              ownership: "shared",
              status: "connected",
              isDefault: true,
              ownerUserId: "user-1",
            },
          ],
        });
      }
      if (signals.length === 2) {
        return new Promise((resolve, reject) => {
          releaseBackground = resolve;
          opts?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      return Promise.resolve({
        currentUserId: "user-1",
        canManageConnections: true,
        connections: [
          {
            id: "conn-fresh",
            grantId: "grant-fresh",
            name: "Fresh Post-Save Connection",
            provider: "openai",
            method: "api_key",
            ownership: "shared",
            status: "connected",
            isDefault: true,
            ownerUserId: "user-1",
          },
        ],
      });
    });

    let latestIds: string[] | undefined;
    let triggerRefetch: (() => Promise<unknown>) | undefined;
    function Consumer() {
      const query = useQuery(aiConnectionsQueryOptions("company-1"));
      latestIds = query.data?.connections.map((item) => item.id);
      triggerRefetch = () => query.refetch();
      return null;
    }

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(Consumer),
        ),
      );
    });
    await vi.waitFor(() => expect(latestIds).toEqual(["conn-initial"]));

    const backgroundRefresh = triggerRefetch?.();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all("company-1") });
    });

    expect(signals[1]?.aborted).toBe(true);
    expect(signals).toHaveLength(3);
    expect(signals[2]?.aborted).toBe(false);
    await vi.waitFor(() => expect(latestIds).toEqual(["conn-fresh"]));
    releaseBackground?.({ currentUserId: "user-1", canManageConnections: true, connections: [] });
    await backgroundRefresh?.catch(() => undefined);
  });

  it("invalidates warm ai-connections caches across companies when plugin lifecycle state changes", async () => {
    const seen: Record<string, string[] | undefined> = {};
    function MultiCompanyConsumer() {
      const companyOne = useQuery(aiConnectionsQueryOptions("company-1"));
      const agentScoped = useQuery(aiConnectionsQueryOptions("company-1", { agentId: "agent-1" }));
      const companyTwo = useQuery(aiConnectionsQueryOptions("company-2"));
      seen.companyOne = companyOne.data?.pluginProviders?.map((p) => p.slug);
      seen.agentScoped = agentScoped.data?.pluginProviders?.map((p) => p.slug);
      seen.companyTwo = companyTwo.data?.pluginProviders?.map((p) => p.slug);
      return null;
    }

    mocks.list.mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pluginProviders: [],
    });

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(MultiCompanyConsumer),
        ),
      );
    });
    await vi.waitFor(() => {
      expect(seen.companyOne).toEqual([]);
      expect(seen.agentScoped).toEqual([]);
      expect(seen.companyTwo).toEqual([]);
    });
    expect(mocks.list).toHaveBeenCalledTimes(3);

    mocks.list.mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pluginProviders: [{ slug: "ai-provider-demo", pluginKey: "demo", name: "Demo", available: true }],
    });

    await act(async () => {
      invalidatePluginLifecycleQueries(queryClient);
    });
    await vi.waitFor(() => {
      expect(seen.companyOne).toEqual(["ai-provider-demo"]);
      expect(seen.agentScoped).toEqual(["ai-provider-demo"]);
      expect(seen.companyTwo).toEqual(["ai-provider-demo"]);
    });
    expect(mocks.list).toHaveBeenCalledTimes(6);
  });
});
