import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { queryKeys } from "./queryKeys";
import { refreshRecentTaskSummaries } from "./recent-task-summary-refresh";

it.each([
  ["a batch keyed by the task id", queryKeys.issues.summaryBatch("company-1", "viewer", ["task-1"]), [], true],
  ["a mention keyed by identifier that holds the task", [...queryKeys.issues.summaryBatch("company-1", "viewer", ["pap-1"]), "mention"], [{ id: "task-1", companyId: "company-1" }], true],
  ["a mention that holds another task", [...queryKeys.issues.summaryBatch("company-1", "viewer", ["pap-2"]), "mention"], [{ id: "task-2", companyId: "company-1" }], false],
])("invalidates %s: %s", (_name, queryKey, rows, invalidated) => {
  const client = new QueryClient();
  client.setQueryData(queryKey, rows);
  refreshRecentTaskSummaries(client, "company-1", "task-1", []);
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(invalidated);
});
