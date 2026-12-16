import type { QueryClient } from "@tanstack/react-query";
import type { AgentDetail } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "./queryKeys";

export function agentDetailQueryKey(agentRef: string, companyId?: string | null) {
  return [...queryKeys.agents.detail(agentRef), companyId ?? null] as const;
}

/**
 * Fetches an agent detail record and seeds both its canonical UUID and slug
 * cache aliases so subsequent observers or UUID-to-slug redirects reuse the
 * same response without issuing a duplicate `GET /api/agents/:id`.
 */
export async function fetchAgentDetailWithAliases(
  queryClient: QueryClient,
  agentRef: string,
  companyId?: string | null,
): Promise<AgentDetail> {
  const data = await agentsApi.get(agentRef, companyId ?? undefined);
  const companyKey = companyId ?? data.companyId ?? null;
  if (data.id && data.id !== agentRef) {
    queryClient.setQueryData(agentDetailQueryKey(data.id, companyKey), data);
  }
  if (data.urlKey && data.urlKey !== agentRef) {
    queryClient.setQueryData(agentDetailQueryKey(data.urlKey, companyKey), data);
  }
  return data;
}
