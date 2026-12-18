import { QueryClient, QueryObserver, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("@/api/environments", () => ({
  environmentsApi: {
    list: (...args: unknown[]) => mocks.list(...args),
  },
}));

import {
  COMPANY_ENVIRONMENTS_STALE_TIME_MS,
  companyEnvironmentsQuery,
} from "./company-environments-query";

describe("companyEnvironmentsQuery", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue([
      { id: "env-1", name: "Local", driver: "local", status: "active" },
    ]);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 30_000,
          refetchOnWindowFocus: true,
        },
      },
    });
    queryClient.mount();
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    queryClient.unmount();
    queryClient.clear();
  });

  it("reuses warm cache at +45s, skips window-focus refetch at +65s while control refetches, refetches on remount at +65s, and refetches on invalidation", async () => {
    expect(COMPANY_ENVIRONMENTS_STALE_TIME_MS).toBe(60_000);
    const options = companyEnvironmentsQuery("company-1");
    expect(options.queryKey).toEqual(queryKeys.environments.list("company-1"));
    expect(options.staleTime).toBe(60_000);
    expect(options.refetchOnWindowFocus).toBe(false);

    let nowMs = Date.UTC(2025, 0, 1);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const controlFetch = vi.fn().mockResolvedValue({ ok: true });
    const unsubscribes: Array<() => void> = [];

    try {
      const firstObserver = new QueryObserver(queryClient, companyEnvironmentsQuery("company-1"));
      const unsubFirst = firstObserver.subscribe(() => {});
      unsubscribes.push(unsubFirst);

      const controlObserver = new QueryObserver(queryClient, {
        queryKey: ["focus-control", "company-1"],
        queryFn: controlFetch,
        staleTime: COMPANY_ENVIRONMENTS_STALE_TIME_MS,
        refetchOnWindowFocus: true,
      });
      const unsubControl = controlObserver.subscribe(() => {});
      unsubscribes.push(unsubControl);

      await vi.waitFor(() => {
        expect(firstObserver.getCurrentResult().data).toEqual([
          { id: "env-1", name: "Local", driver: "local", status: "active" },
        ]);
        expect(controlObserver.getCurrentResult().data).toEqual({ ok: true });
      });
      expect(mocks.list).toHaveBeenCalledTimes(1);
      expect(mocks.list).toHaveBeenCalledWith("company-1");
      expect(controlFetch).toHaveBeenCalledTimes(1);

      unsubFirst();
      nowMs += 45_000;

      const warmObserver = new QueryObserver(queryClient, companyEnvironmentsQuery("company-1"));
      const unsubWarm = warmObserver.subscribe(() => {});
      unsubscribes.push(unsubWarm);
      await Promise.resolve();
      expect(warmObserver.getCurrentResult().data).toEqual([
        { id: "env-1", name: "Local", driver: "local", status: "active" },
      ]);
      expect(mocks.list).toHaveBeenCalledTimes(1);

      nowMs += 20_000;
      focusManager.setFocused(false);
      focusManager.setFocused(true);

      await vi.waitFor(() => expect(controlFetch).toHaveBeenCalledTimes(2));
      await Promise.resolve();
      expect(mocks.list).toHaveBeenCalledTimes(1);

      unsubWarm();
      const remountObserver = new QueryObserver(queryClient, companyEnvironmentsQuery("company-1"));
      const unsubRemount = remountObserver.subscribe(() => {});
      unsubscribes.push(unsubRemount);

      await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));

      mocks.list.mockResolvedValue([
        { id: "env-1", name: "Local", driver: "local", status: "active" },
        { id: "env-2", name: "Sandbox", driver: "sandbox", status: "active" },
      ]);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.environments.list("company-1"),
      });

      await vi.waitFor(() => {
        expect(remountObserver.getCurrentResult().data).toEqual([
          { id: "env-1", name: "Local", driver: "local", status: "active" },
          { id: "env-2", name: "Sandbox", driver: "sandbox", status: "active" },
        ]);
      });
      expect(mocks.list).toHaveBeenCalledTimes(3);
    } finally {
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
      dateNowSpy.mockRestore();
    }
  });
});
