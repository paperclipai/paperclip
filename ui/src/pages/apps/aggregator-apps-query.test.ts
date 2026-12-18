import { afterEach, describe, expect, it, vi } from "vitest";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import {
  AGGREGATOR_ACCOUNTS_POLL_MS,
  AGGREGATOR_SYNCING_POLL_BACKOFF_MS,
  AGGREGATOR_WARM_SYNC_INTERVAL_MS,
  aggregatorAccountsRefetchInterval,
  aggregatorWarmSyncRefetchInterval,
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

describe("aggregatorApps refetch interval backoff and visibility", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("applies progressive backoff while syncing, stays stable across re-renders, and resets after ready", () => {
    vi.stubGlobal("document", { visibilityState: "visible" });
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

  it("pauses both accounts polling and warm sync when document is hidden", () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const syncingQuery = {
      state: {
        data: responseWithStatus("syncing"),
        dataUpdateCount: 1,
      },
    };
    const readyQuery = {
      state: {
        data: responseWithStatus("ready"),
        dataUpdateCount: 1,
      },
    };

    expect(aggregatorAccountsRefetchInterval(syncingQuery)).toBe(false);
    expect(aggregatorAccountsRefetchInterval(readyQuery)).toBe(false);
    expect(aggregatorWarmSyncRefetchInterval()).toBe(false);

    vi.stubGlobal("document", { visibilityState: "visible" });
    expect(aggregatorWarmSyncRefetchInterval()).toBe(AGGREGATOR_WARM_SYNC_INTERVAL_MS);
  });
});
