import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import {
  AGGREGATOR_ACCOUNTS_POLL_MS,
  AGGREGATOR_SYNCING_POLL_BACKOFF_MS,
  AGGREGATOR_WARM_SYNC_INTERVAL_MS,
  aggregatorAccountsRefetchInterval,
  aggregatorAppsQueryOptions,
  aggregatorAppsSyncQueryOptions,
} from "./aggregator-apps-query";

function responseWithStatus(status: AggregatorAppsResponse["sync"]["status"]): AggregatorAppsResponse {
  return {
    provider: "composio",
    apps: [],
    discovery: { availability: "available", message: null },
    sync: {
      status,
      coverage: "supported_catalog",
      checked: 0,
      total: 10,
      failed: 0,
      lastCompletedAt: null,
      error: null,
    },
  } as AggregatorAppsResponse;
}

describe("aggregatorApps refetch interval backoff and background polling", () => {
  it("applies progressive backoff while syncing, stays stable across re-renders, and resets after ready", () => {
    const query = {
      state: {
        data: responseWithStatus("syncing"),
        dataUpdateCount: 1,
      },
    };

    expect(aggregatorAccountsRefetchInterval(query)).toBe(AGGREGATOR_SYNCING_POLL_BACKOFF_MS[0]);
    expect(aggregatorAccountsRefetchInterval(query)).toBe(2_500);

    query.state.dataUpdateCount = 2;
    expect(aggregatorAccountsRefetchInterval(query)).toBe(5_000);

    query.state.dataUpdateCount = 3;
    expect(aggregatorAccountsRefetchInterval(query)).toBe(10_000);

    query.state.dataUpdateCount = 4;
    expect(aggregatorAccountsRefetchInterval(query)).toBe(10_000);

    query.state.data = responseWithStatus("ready");
    query.state.dataUpdateCount = 5;
    expect(aggregatorAccountsRefetchInterval(query)).toBe(AGGREGATOR_ACCOUNTS_POLL_MS);

    query.state.data = responseWithStatus("syncing");
    query.state.dataUpdateCount = 6;
    expect(aggregatorAccountsRefetchInterval(query)).toBe(2_500);
  });

  it("disables background interval polling and window-focus refetches so intervals resume cleanly on visibility", () => {
    const queryClient = new QueryClient();
    const accountsOptions = aggregatorAppsQueryOptions("conn-1", "user-1", {
      enabled: true,
      queryClient,
    });
    const syncOptions = aggregatorAppsSyncQueryOptions("conn-1", "user-1", {
      completedAtMs: 0,
      queryClient,
    });

    expect(accountsOptions.refetchIntervalInBackground).toBe(false);
    expect(accountsOptions.refetchOnWindowFocus).toBe(false);
    expect(accountsOptions.refetchInterval).toBe(aggregatorAccountsRefetchInterval);

    expect(syncOptions.refetchIntervalInBackground).toBe(false);
    expect(syncOptions.refetchOnWindowFocus).toBe(false);
    expect(syncOptions.refetchInterval).toBe(AGGREGATOR_WARM_SYNC_INTERVAL_MS);
  });
});
