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
const agentSlugAliases = new WeakMap<QueryClient, Map<string, Set<string>>>();
const subscribedAliasClients = new WeakSet<QueryClient>();

function getInFlightMap(queryClient: QueryClient) {
  let map = inFlightAgentDetailFetches.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightAgentDetailFetches.set(queryClient, map);
  }
  return map;
}

function registerAgentSlugAlias(queryClient: QueryClient, agentId: string, urlKey: string) {
  if (!agentId || !urlKey || agentId === urlKey) return;
  let aliasMap = agentSlugAliases.get(queryClient);
  if (!aliasMap) {
    aliasMap = new Map();
    agentSlugAliases.set(queryClient, aliasMap);
  }
  let slugs = aliasMap.get(agentId);
  if (!slugs) {
    slugs = new Set();
    aliasMap.set(agentId, slugs);
  }
  slugs.add(urlKey);

  if (subscribedAliasClients.has(queryClient)) return;
  subscribedAliasClients.add(queryClient);
  let propagating = false;
  queryClient.getQueryCache().subscribe((event) => {
    if (propagating || event.type !== "updated" || event.action.type !== "invalidate") return;
    const queryKey = event.query.queryKey;
    if (queryKey[0] !== "agents" || queryKey[1] !== "detail" || queryKey[3] === "lifecycle") return;
    const invalidatedRef = typeof queryKey[2] === "string" ? queryKey[2] : null;
    if (!invalidatedRef) return;
    const knownSlugs = agentSlugAliases.get(queryClient)?.get(invalidatedRef);
    if (!knownSlugs || knownSlugs.size === 0) return;
    propagating = true;
    try {
      for (const slug of knownSlugs) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agents.detail(slug),
          refetchType: "none",
        });
      }
    } finally {
      propagating = false;
    }
  });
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

export function fetchAgentDetailWithAliases(
  queryClient: QueryClient,
  agentRef: string,
  companyId?: string | null,
): Promise<AgentDetail> {
  const inFlightMap = getInFlightMap(queryClient);
  const key = inFlightKey(agentRef, companyId);

  let tracked!: Promise<AgentDetail>;
  const request = agentsApi.get(agentRef, companyId ?? undefined).then((data) => {
    const isLatest = inFlightMap.get(key) === tracked;
    if (data.id && data.urlKey) {
      registerAgentSlugAlias(queryClient, data.id, data.urlKey);
    }
    if (!isLatest) {
      return data;
    }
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

  tracked = request.finally(() => {
    if (inFlightMap.get(key) === tracked) {
      inFlightMap.delete(key);
    }
  });
  inFlightMap.set(key, tracked);
  return tracked;
}
