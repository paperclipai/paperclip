// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolConnection } from "@paperclipai/shared";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";
import { ConnectedAggregatorApps } from "./ConnectedAggregatorApps";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true, failed: false }),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listAggregatorApps: vi.fn(),
    syncAggregatorApps: vi.fn(),
  },
}));

const connection: ToolConnection = {
  id: "conn-arcade-1",
  companyId: "company-1",
  applicationId: null,
  name: "Arcade",
  uid: "arcade",
  connectionKind: "mcp",
  connectionPurpose: "tool",
  ownership: "organization",
  transport: "mcp_remote",
  authKind: "oauth",
  credentialSource: "managed",
  credentialPolicy: "organization",
  status: "active",
  enabled: true,
  config: { sourceTemplateKey: "arcade" },
  transportConfig: {},
  healthStatus: "healthy",
  healthCheckedAt: null,
  createdByAgentId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-04-10T12:00:00.000Z"),
  updatedAt: new Date("2026-04-10T12:00:00.000Z"),
} as unknown as ToolConnection;

function makeResponse(): AggregatorAppsResponse {
  return {
    provider: "arcade",
    apps: [
      {
        provider: "arcade",
        toolkit: "github",
        appSlug: "github",
        appName: "GitHub",
        freshness: "fresh",
        accounts: [
          {
            id: "acct-1",
            status: "ACTIVE",
            alias: "octocat",
          },
        ],
      },
    ],
    discovery: { availability: "unavailable" },
    sync: {
      status: "idle",
      checked: 1,
      total: 1,
      lastCompletedAt: new Date().toISOString(),
    },
  } as unknown as AggregatorAppsResponse;
}

function BrowseCacheConsumer({ connectionId }: { connectionId: string }) {
  const query = useQuery({
    queryKey: queryKeys.tools.aggregatorApps(connectionId, "user-1"),
    queryFn: ({ signal }) => toolsApi.listAggregatorApps(connectionId, { signal }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  return <div data-testid="browse-count">{query.data?.apps.length ?? 0}</div>;
}

describe("ConnectedAggregatorApps shared query cache", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue(makeResponse());
    vi.mocked(toolsApi.syncAggregatorApps).mockResolvedValue(makeResponse());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("reuses the fresh Browse cache across apps -> detail -> apps and window focus with a single fetch", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BrowseCacheConsumer connectionId={connection.id} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedAggregatorApps connection={connection} />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BrowseCacheConsumer connectionId={connection.id} />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
  });

  it("does not refetch on window focus even after cached data becomes stale", async () => {
    let nowMs = Date.parse("2026-04-10T12:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedAggregatorApps connection={connection} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });

    nowMs += 61_000;

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await Promise.resolve();
    });

    expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
  });

  it("skips redundant mount sync when cached aggregator apps are already fresh or syncing", async () => {
    const freshAvailable: AggregatorAppsResponse = {
      ...makeResponse(),
      discovery: { availability: "available", message: null },
      sync: {
        status: "ready",
        coverage: "supported_catalog",
        checked: 1,
        total: 1,
        failed: 0,
        lastCompletedAt: new Date().toISOString(),
        error: null,
      },
    };
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValueOnce(freshAvailable);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedAggregatorApps connection={connection} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(toolsApi.listAggregatorApps).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(toolsApi.syncAggregatorApps).not.toHaveBeenCalled();
  });

  it("still triggers mount sync when sync.status is error despite a recent lastCompletedAt", async () => {
    const erroredAvailable: AggregatorAppsResponse = {
      ...makeResponse(),
      discovery: { availability: "available", message: null },
      sync: {
        status: "error",
        coverage: "supported_catalog",
        checked: 1,
        total: 1,
        failed: 1,
        lastCompletedAt: new Date().toISOString(),
        error: "upstream timeout",
      },
    };
    vi.mocked(toolsApi.listAggregatorApps).mockResolvedValueOnce(erroredAvailable);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedAggregatorApps connection={connection} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(toolsApi.syncAggregatorApps).toHaveBeenCalledTimes(1);
    });
    expect(toolsApi.syncAggregatorApps).toHaveBeenCalledWith(connection.id, true);
  });
});
