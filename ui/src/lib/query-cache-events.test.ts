import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { subscribeToQueryState } from "./query-cache-events";

let client: QueryClient;
afterEach(() => client.clear());

it("reports data changes but not the renders of hundreds of readers", () => {
  client = new QueryClient();
  const listener = vi.fn();
  client.setQueryData(["issues", "detail", "a"], { id: "a" });
  const unsubscribe = subscribeToQueryState(client, listener);
  const stops = Array.from({ length: 300 }, () => {
    const observer = new QueryObserver(client, { queryKey: ["issues", "detail", "a"], enabled: false });
    const stop = observer.subscribe(() => {});
    observer.setOptions({ queryKey: ["issues", "detail", "a"], enabled: false, staleTime: 5 });
    return stop;
  });
  expect(listener).not.toHaveBeenCalled();
  client.setQueryData(["issues", "detail", "a"], { id: "a", title: "New" });
  expect(listener).toHaveBeenCalledOnce();
  stops.forEach((stop) => stop());
  client.removeQueries({ queryKey: ["issues", "detail", "a"] });
  expect(listener.mock.calls.at(-1)?.[0].type).toBe("removed");
  unsubscribe();
});
