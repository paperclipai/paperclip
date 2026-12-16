import type { QueryClient } from "@tanstack/react-query";
import type { Agent, AgentDetail } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "./queryKeys";

export const AGENT_DETAIL_STALE_TIME_MS = 30_000;

export function agentDetailQueryKey(agentRef: string, companyId?: string | null) {
  return [...queryKeys.agents.detail(agentRef), companyId ?? null] as const;
}

export function agentLifecycleQueryKey(agentId: string, companyId?: string) {
  return [...queryKeys.agents.detail(agentId), "lifecycle", companyId] as const;
}

const inFlightAgentDetailFetches = new WeakMap<QueryClient, Map<string, Promise<AgentDetail>>>();

function getInFlightMap(queryClient: QueryClient) {
  let map = inFlightAgentDetailFetches.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightAgentDetailFetches.set(queryClient, map);
  }
  return map;
}

function inFlightKey(agentRef: string, companyId?: string | null) {
  return `${companyId ?? ""}:${agentRef}`;
}

export function getInFlightAgentDetailFetch(
  queryClient: QueryClient,
  agent: Pick<Agent, "id" | "urlKey" | "companyId">,
): Promise<AgentDetail> | undefined {
  const map = inFlightAgentDetailFetches.get(queryClient);
  if (!map) return undefined;
  const candidates = [
    inFlightKey(agent.id, agent.companyId),
    ...(agent.urlKey ? [inFlightKey(agent.urlKey, agent.companyId)] : []),
    inFlightKey(agent.id, null),
    ...(agent.urlKey ? [inFlightKey(agent.urlKey, null)] : []),
  ];
  for (const key of candidates) {
    const pending = map.get(key);
    if (pending) return pending;
  }
  return undefined;
}

/**
 * Fetches an agent detail record and seeds both its canonical UUID/slug
 * cache aliases and its lifecycle query entry so subsequent observers,
 * UUID-to-slug redirects, and lifecycle polls reuse the same response
 * without issuing a duplicate `GET /api/agents/:id`.
 */
export function fetchAgentDetailWithAliases(
  queryClient: QueryClient,
  agentRef: string,
  companyId?: string | null,
): Promise<AgentDetail> {
  const inFlightMap = getInFlightMap(queryClient);
  const key = inFlightKey(agentRef, companyId);
  const existing = inFlightMap.get(key);
  if (existing) return existing;

  const request = agentsApi.get(agentRef, companyId ?? undefined).then((data) => {
    const companyKey = companyId ?? data.companyId ?? null;
    if (data.id && data.id !== agentRef) {
      queryClient.setQueryData(agentDetailQueryKey(data.id, companyKey), data);
    }
    if (data.urlKey && data.urlKey !== agentRef) {
      queryClient.setQueryData(agentDetailQueryKey(data.urlKey, companyKey), data);
    }
    if (data.id) {
      queryClient.setQueryData(agentLifecycleQueryKey(data.id, data.companyId), data);
    }
    return data;
  });

  const tracked = request.finally(() => {
    if (inFlightMap.get(key) === tracked) {
      inFlightMap.delete(key);
    }
  });
  inFlightMap.set(key, tracked);
  return tracked;
}
