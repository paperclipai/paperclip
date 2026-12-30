import type { QueryClient, QueryKey } from "@tanstack/react-query";

function isCoordinatorTaskListKey(key: QueryKey, companyId: string) {
  if (key[0] !== "issues" || key[1] !== companyId) return false;
  const list = key[2] === "project" ? key[4] : key[2];
  return list === "coordinator-table" || list === "coordinator-attention-index";
}

export function invalidateCoordinatorTaskLists(client: QueryClient, companyId: string) {
  return client.invalidateQueries({ predicate: ({ queryKey }) => isCoordinatorTaskListKey(queryKey, companyId) });
}
