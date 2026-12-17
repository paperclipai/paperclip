import type { QueryClient } from "@tanstack/react-query";
import { isUuidLike, type Agent, type AgentDetail } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "./queryKeys";

export const AGENT_DETAIL_STALE_TIME_MS = 30_000;

export function agentDetailQueryKey(agentRef: string, companyId?: string | null) {
  return [...queryKeys.agents.detail(agentRef), companyId ?? null] as const;
}

export function agentLifecycleQueryKey(agentId: string, companyId?: string) {
  return [...queryKeys.agents.detail(agentId), "lifecycle", companyId] as const;
}

type AgentAliasEntry = {
  companyId: string | null;
  slugs: Set<string>;
};

const inFlightAgentDetailFetches = new WeakMap<QueryClient, Map<string, Promise<AgentDetail>>>();
const inFlightLifecycleFetches = new WeakMap<
  QueryClient,
  Map<string, { promise: Promise<AgentDetail>; generation: number }>
>();
const uuidInvalidationGen = new WeakMap<QueryClient, Map<string, number>>();
const pendingUuidInvalidations = new WeakMap<QueryClient, Set<string>>();
const pendingSlugInvalidationGen = new WeakMap<QueryClient, Map<string, number>>();
const agentSlugAliases = new WeakMap<QueryClient, Map<string, AgentAliasEntry>>();
const subscribedAliasClients = new WeakSet<QueryClient>();

function getInFlightMap(queryClient: QueryClient) {
  let map = inFlightAgentDetailFetches.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightAgentDetailFetches.set(queryClient, map);
  }
  return map;
}

function getInFlightLifecycleMap(queryClient: QueryClient) {
  let map = inFlightLifecycleFetches.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightLifecycleFetches.set(queryClient, map);
  }
  return map;
}

function getUuidInvalidationGen(queryClient: QueryClient, agentId: string) {
  return uuidInvalidationGen.get(queryClient)?.get(agentId) ?? 0;
}

function bumpUuidInvalidationGen(queryClient: QueryClient, agentId: string) {
  let map = uuidInvalidationGen.get(queryClient);
  if (!map) {
    map = new Map();
    uuidInvalidationGen.set(queryClient, map);
  }
  const next = (map.get(agentId) ?? 0) + 1;
  map.set(agentId, next);
  return next;
}

function getPendingSlugInvalidationMap(queryClient: QueryClient) {
  let map = pendingSlugInvalidationGen.get(queryClient);
  if (!map) {
    map = new Map();
    pendingSlugInvalidationGen.set(queryClient, map);
  }
  return map;
}

function registerAgentSlugAlias(
  queryClient: QueryClient,
  agentId: string,
  urlKey: string,
  companyId?: string | null,
) {
  if (!agentId || !urlKey || agentId === urlKey) return;
  let aliasMap = agentSlugAliases.get(queryClient);
  if (!aliasMap) {
    aliasMap = new Map();
    agentSlugAliases.set(queryClient, aliasMap);
  }
  let entry = aliasMap.get(agentId);
  if (!entry) {
    entry = { companyId: companyId ?? null, slugs: new Set() };
    aliasMap.set(agentId, entry);
  } else if (companyId && !entry.companyId) {
    entry.companyId = companyId;
  }
  entry.slugs.add(urlKey);

  if (subscribedAliasClients.has(queryClient)) return;
  subscribedAliasClients.add(queryClient);
  let propagating = false;
  queryClient.getQueryCache().subscribe((event) => {
    if (propagating || event.type !== "updated" || event.action.type !== "invalidate") return;
    const queryKey = event.query.queryKey;
    if (queryKey[0] !== "agents" || queryKey[1] !== "detail" || queryKey[3] === "lifecycle") return;
    const invalidatedRef = typeof queryKey[2] === "string" ? queryKey[2] : null;
    if (!invalidatedRef) return;
    const known = agentSlugAliases.get(queryClient)?.get(invalidatedRef);
    if (!known || known.slugs.size === 0) return;
    let pendingUuids = pendingUuidInvalidations.get(queryClient);
    if (!pendingUuids) {
      pendingUuids = new Set();
      pendingUuidInvalidations.set(queryClient, pendingUuids);
    }
    if (pendingUuids.has(invalidatedRef)) return;
    pendingUuids.add(invalidatedRef);

    const slugsToRefresh = [...known.slugs];
    const generation = bumpUuidInvalidationGen(queryClient, invalidatedRef);
    const inFlightMap = inFlightAgentDetailFetches.get(queryClient);
    const preExistingBySlug = new Map<string, Set<Promise<AgentDetail>>>();
    for (const slug of slugsToRefresh) {
      const existing = new Set<Promise<AgentDetail>>();
      if (inFlightMap) {
        const suffix = `:${slug}`;
        for (const [k, promise] of inFlightMap.entries()) {
          if (k.endsWith(suffix)) existing.add(promise);
        }
      }
      preExistingBySlug.set(slug, existing);
    }

    propagating = true;
    try {
      for (const slug of slugsToRefresh) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agents.detail(slug),
          refetchType: "none",
        });
      }
    } finally {
      propagating = false;
    }
    // Defer active slug refresh to a microtask so paired UUID+slug invalidations
    // (which start a new slug fetch synchronously) are not duplicated, while
    // UUID-only live-event invalidations refresh active slug-keyed views by UUID
    // (avoiding 404s when an agent rename changes its slug) even if a slower
    // pre-invalidation slug fetch was already in flight.
    queueMicrotask(() => {
      pendingUuidInvalidations.get(queryClient)?.delete(invalidatedRef);
      const pendingMap = getPendingSlugInvalidationMap(queryClient);
      const currentMap = inFlightAgentDetailFetches.get(queryClient);
      const activeQueriesToSeed: Array<{ queryKey: readonly unknown[]; companyId: string | null }> = [];
      for (const slug of slugsToRefresh) {
        const preExisting = preExistingBySlug.get(slug);
        let hasNewFetch = false;
        if (currentMap) {
          const suffix = `:${slug}`;
          for (const [k, promise] of currentMap.entries()) {
            if (k.endsWith(suffix) && !preExisting?.has(promise)) {
              hasNewFetch = true;
              break;
            }
          }
        }
        if (hasNewFetch) continue;
        const matching = queryClient.getQueryCache().findAll({
          queryKey: queryKeys.agents.detail(slug),
          type: "active",
        });
        const invalidatedActive = matching.filter((query) => query.state.isInvalidated);
        if (invalidatedActive.length === 0) continue;
        void queryClient.cancelQueries({ queryKey: queryKeys.agents.detail(slug), type: "active" });
        // Evict stale pre-invalidation slug promises from inFlightMap so the fresh UUID
        // refresh does not coalesce onto them and their late resolution cannot overwrite cache.
        if (currentMap && preExisting) {
          for (const [k, promise] of [...currentMap.entries()]) {
            if (preExisting.has(promise)) currentMap.delete(k);
          }
        }
        for (const query of invalidatedActive) {
          const keyCompanyId = typeof query.queryKey[3] === "string" ? query.queryKey[3] : known.companyId;
          activeQueriesToSeed.push({ queryKey: query.queryKey, companyId: keyCompanyId ?? null });
        }
      }
      if (activeQueriesToSeed.length === 0) return;
      const targetCompanyId = activeQueriesToSeed[0]!.companyId ?? known.companyId;
      pendingMap.set(invalidatedRef, generation);
      let refreshPromise: Promise<AgentDetail>;
      try {
        refreshPromise = fetchAgentDetailWithAliases(queryClient, invalidatedRef, targetCompanyId);
      } finally {
        if (pendingMap.get(invalidatedRef) === generation) {
          pendingMap.delete(invalidatedRef);
        }
      }
      void refreshPromise.then(
        (data) => {
          for (const entry of activeQueriesToSeed) {
            queryClient.setQueryData(entry.queryKey, data);
          }
        },
        () => {
          // Swallow unhandled rejection; active observers handle errors if they refetch directly.
        },
      );
    });
  });
}

function inFlightKey(agentRef: string, companyId?: string | null) {
  return `${companyId ?? ""}:${agentRef}`;
}

export function getInFlightAgentDetailFetch(
  queryClient: QueryClient,
  agent: Pick<Agent, "id" | "urlKey" | "companyId">,
  options?: { excludeKey?: string },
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
    if (key === options?.excludeKey) continue;
    const pending = map.get(key);
    if (pending) return pending;
  }
  return undefined;
}

export function getFreshSeededAgentDetail(
  queryClient: QueryClient,
  agent: Pick<Agent, "id" | "urlKey" | "companyId">,
): { data: Agent; dataUpdatedAt: number } | undefined {
  const candidateKeys = [
    agentDetailQueryKey(agent.id, agent.companyId),
    ...(agent.urlKey ? [agentDetailQueryKey(agent.urlKey, agent.companyId)] : []),
    agentDetailQueryKey(agent.id, null),
    ...(agent.urlKey ? [agentDetailQueryKey(agent.urlKey, null)] : []),
  ];
  let best: { data: Agent; dataUpdatedAt: number } | undefined;
  for (const key of candidateKeys) {
    const state = queryClient.getQueryState<AgentDetail>(key);
    if (!state?.data || state.isInvalidated || state.dataUpdatedAt <= 0) continue;
    if (agent.companyId && state.data.companyId && state.data.companyId !== agent.companyId) continue;
    if (state.data.id !== agent.id) continue;
    if (!best || state.dataUpdatedAt > best.dataUpdatedAt) {
      best = { data: state.data, dataUpdatedAt: state.dataUpdatedAt };
    }
  }
  return best;
}

export interface FetchAgentDetailOptions {
  /** When false, coalesce onto any active detail fetch but do not register in-flight or overwrite detail alias caches. */
  seedDetailCache?: boolean;
  /** Optional known urlKey so UUID-keyed callers can coalesce onto an in-flight slug fetch before alias registration. */
  urlKey?: string | null;
}

function findAlternateInFlightAgentDetailFetch(
  queryClient: QueryClient,
  agentRef: string,
  companyId: string | null | undefined,
  excludeKey: string | undefined,
  urlKey?: string | null,
): Promise<AgentDetail> | undefined {
  const map = inFlightAgentDetailFetches.get(queryClient);
  if (!map || map.size === 0) return undefined;

  const scopedCached = companyId
    ? queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(agentRef, companyId))
    : undefined;
  const nullCached = queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(agentRef, null));
  const cachedAgent =
    scopedCached
    ?? (nullCached && (!companyId || nullCached.companyId === companyId) ? nullCached : undefined);
  if (cachedAgent) {
    const coalesced = getInFlightAgentDetailFetch(queryClient, cachedAgent, { excludeKey });
    if (coalesced) return coalesced;
  }

  const refs = new Set<string>([agentRef]);
  if (urlKey) refs.add(urlKey);
  const aliasMap = agentSlugAliases.get(queryClient);
  if (aliasMap) {
    const byId = aliasMap.get(agentRef);
    if (byId && (!companyId || !byId.companyId || byId.companyId === companyId)) {
      for (const slug of byId.slugs) refs.add(slug);
    }
    for (const [knownId, entry] of aliasMap.entries()) {
      if (!entry.slugs.has(agentRef)) continue;
      if (companyId && entry.companyId !== companyId) continue;
      refs.add(knownId);
      for (const slug of entry.slugs) refs.add(slug);
    }
  }

  for (const ref of refs) {
    if (companyId) {
      const candidateKeys = isUuidLike(ref)
        ? [inFlightKey(ref, companyId), inFlightKey(ref, null)]
        : [inFlightKey(ref, companyId)];
      for (const candidateKey of candidateKeys) {
        if (candidateKey === excludeKey) continue;
        const pending = map.get(candidateKey);
        if (pending) return pending;
      }
    } else {
      const suffix = `:${ref}`;
      for (const [candidateKey, pending] of map.entries()) {
        if (candidateKey === excludeKey) continue;
        if (candidateKey.endsWith(suffix)) return pending;
      }
    }
  }
  return undefined;
}

function findSameGenerationLifecycleFetch(
  queryClient: QueryClient,
  agentRef: string,
  companyId: string | null | undefined,
  generation: number,
): Promise<AgentDetail> | undefined {
  const lifecycleMap = inFlightLifecycleFetches.get(queryClient);
  if (!lifecycleMap || lifecycleMap.size === 0) return undefined;
  const directCandidates = companyId
    ? [inFlightKey(agentRef, companyId), inFlightKey(agentRef, null)]
    : [inFlightKey(agentRef, null)];
  for (const candidateKey of directCandidates) {
    const pending = lifecycleMap.get(candidateKey);
    if (pending && pending.generation === generation) {
      return pending.promise;
    }
  }
  const aliasMap = agentSlugAliases.get(queryClient);
  if (!aliasMap) return undefined;
  for (const [knownId, entry] of aliasMap.entries()) {
    if (!entry.slugs.has(agentRef)) continue;
    if (companyId && entry.companyId && entry.companyId !== companyId) continue;
    const candidates = companyId
      ? [inFlightKey(knownId, companyId), inFlightKey(knownId, null)]
      : [inFlightKey(knownId, entry.companyId), inFlightKey(knownId, null)];
    for (const candidateKey of candidates) {
      const pending = lifecycleMap.get(candidateKey);
      if (pending && pending.generation === generation) {
        return pending.promise;
      }
    }
  }
  return undefined;
}

export function fetchAgentDetailWithAliases(
  queryClient: QueryClient,
  agentRef: string,
  companyId?: string | null,
  options?: FetchAgentDetailOptions,
): Promise<AgentDetail> {
  const inFlightMap = getInFlightMap(queryClient);
  const key = inFlightKey(agentRef, companyId);
  const seedDetailCache = options?.seedDetailCache ?? true;

  const coalesced = findAlternateInFlightAgentDetailFetch(
    queryClient,
    agentRef,
    companyId,
    seedDetailCache ? key : undefined,
    options?.urlKey,
  );
  if (coalesced) {
    return coalesced;
  }

  if (!seedDetailCache) {
    const lifecycleMap = getInFlightLifecycleMap(queryClient);
    const generation = getUuidInvalidationGen(queryClient, agentRef);
    let trackedLifecycle!: Promise<AgentDetail>;
    const lifecycleRequest = agentsApi.get(agentRef, companyId ?? undefined).then((data) => {
      if (data.id && data.urlKey) {
        registerAgentSlugAlias(queryClient, data.id, data.urlKey, data.companyId ?? companyId ?? null);
      }
      return data;
    });
    trackedLifecycle = lifecycleRequest.finally(() => {
      if (lifecycleMap.get(key)?.promise === trackedLifecycle) {
        lifecycleMap.delete(key);
      }
    });
    lifecycleMap.set(key, { promise: trackedLifecycle, generation });
    return trackedLifecycle;
  }

  const pendingGen = pendingSlugInvalidationGen.get(queryClient)?.get(agentRef);
  const sharedLifecyclePromise =
    pendingGen !== undefined
      ? findSameGenerationLifecycleFetch(queryClient, agentRef, companyId, pendingGen)
      : undefined;

  let tracked!: Promise<AgentDetail>;
  const baseRequest = sharedLifecyclePromise ?? agentsApi.get(agentRef, companyId ?? undefined);
  const request = baseRequest.then((data) => {
    const isLatest = inFlightMap.get(key) === tracked;
    if (data.id && data.urlKey) {
      registerAgentSlugAlias(queryClient, data.id, data.urlKey, data.companyId ?? companyId ?? null);
    }
    if (!isLatest) {
      return data;
    }
    const companyKey = companyId ?? data.companyId ?? null;
    const requestedCompanyKey = companyId ?? null;
    const seedCompanyKeys = companyKey !== null ? [companyKey, null] : [null];
    const seedRefs = [data.id, data.urlKey].filter((ref): ref is string => Boolean(ref));
    for (const ref of seedRefs) {
      for (const cKey of seedCompanyKeys) {
        if (ref === agentRef && cKey === requestedCompanyKey) continue;
        queryClient.setQueryData(agentDetailQueryKey(ref, cKey), data);
      }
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
