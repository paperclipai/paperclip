import type { QueryClient } from "@tanstack/react-query";
import { isUuidLike, type Agent, type AgentDetail } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import {
  captureQuerySessionOwner,
  isQueryOwnerCurrent,
  queryOwnerScopeKey,
} from "./in-flight-query";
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

type PendingSlugInvalidation = {
  generation: number;
  uuid: string;
  companyId: string | null;
};

const inFlightAgentDetailFetches = new WeakMap<QueryClient, Map<string, Promise<AgentDetail>>>();
const inFlightDetailGen = new WeakMap<Promise<AgentDetail>, number>();
const inFlightLifecycleFetches = new WeakMap<
  QueryClient,
  Map<string, { promise: Promise<AgentDetail>; generation: number }>
>();
const uuidInvalidationGen = new WeakMap<QueryClient, Map<string, number>>();
const pendingUuidInvalidations = new WeakMap<QueryClient, Set<string>>();
const pendingSlugInvalidationGen = new WeakMap<QueryClient, Map<string, PendingSlugInvalidation>>();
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

function resetTerminatedAgentSlugs(queryClient: QueryClient, agent: AgentDetail) {
  const aliasMap = agentSlugAliases.get(queryClient);
  const slugs = new Set(aliasMap?.get(agent.id)?.slugs);
  if (agent.urlKey && agent.urlKey !== agent.id) slugs.add(agent.urlKey);
  aliasMap?.delete(agent.id);
  const pending = pendingSlugInvalidationGen.get(queryClient);
  for (const slug of slugs) {
    if (pending?.get(slug)?.uuid === agent.id) pending.delete(slug);
    for (const scope of [agent.companyId, null]) {
      const queryKey = agentDetailQueryKey(slug, scope);
      const cached = queryClient.getQueryData<AgentDetail>(queryKey);
      if (cached?.id !== agent.id || cached.companyId !== agent.companyId) continue;
      void queryClient.resetQueries({ queryKey, exact: true });
    }
  }
}

function registerAgentSlugAlias(
  queryClient: QueryClient,
  agent: AgentDetail,
  companyId?: string | null,
) {
  if (agent.status === "terminated") return resetTerminatedAgentSlugs(queryClient, agent);
  const { id: agentId, urlKey } = agent;
  if (!agentId || !urlKey || agentId === urlKey) return;
  let aliasMap = agentSlugAliases.get(queryClient);
  if (!aliasMap) {
    aliasMap = new Map();
    agentSlugAliases.set(queryClient, aliasMap);
  }
  // If another agent in the same company previously held this slug, detach it so
  // live invalidations for the previous owner never target the new owner's query.
  const normalizedCompanyId = agent.companyId ?? companyId ?? null;
  const pending = pendingSlugInvalidationGen.get(queryClient);
  for (const [otherId, otherEntry] of aliasMap.entries()) {
    if (otherId === agentId) continue;
    if (normalizedCompanyId && otherEntry.companyId && otherEntry.companyId !== normalizedCompanyId) continue;
    if (otherEntry.slugs.delete(urlKey) && pending?.get(urlKey)?.uuid === otherId) {
      pending.delete(urlKey);
      void queryClient.cancelQueries({
        queryKey: queryKeys.agents.detail(urlKey),
        predicate: query => {
          const cached = query.state.data as AgentDetail | undefined;
          return cached?.id === otherId && cached.companyId === normalizedCompanyId;
        },
      });
    }
  }
  let entry = aliasMap.get(agentId);
  if (!entry) {
    entry = { companyId: normalizedCompanyId, slugs: new Set() };
    aliasMap.set(agentId, entry);
  } else if (normalizedCompanyId && !entry.companyId) {
    entry.companyId = normalizedCompanyId;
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
    // UUID-only live-event invalidations refresh matching active slug-keyed
    // queries through React Query's fetch path (preserving retries and errors)
    // using the agent's canonical UUID (avoiding 404s on rename).
    queueMicrotask(() => {
      pendingUuidInvalidations.get(queryClient)?.delete(invalidatedRef);
      const pendingMap = getPendingSlugInvalidationMap(queryClient);
      const currentMap = inFlightAgentDetailFetches.get(queryClient);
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
        const targetQueries = new Set(
          matching.filter((query) => {
            if (!query.state.isInvalidated) return false;
            const keyCompanyId = typeof query.queryKey[3] === "string" ? query.queryKey[3] : null;
            if (known.companyId && keyCompanyId && keyCompanyId !== known.companyId) return false;
            const cached = query.state.data as AgentDetail | undefined;
            if (cached?.companyId && known.companyId && cached.companyId !== known.companyId) return false;
            if (cached?.id && cached.id !== invalidatedRef) return false;
            return Boolean(cached?.id === invalidatedRef);
          }),
        );
        if (targetQueries.size === 0) continue;
        // Evict stale pre-invalidation slug promises from inFlightMap so the fresh UUID
        // refresh does not coalesce onto them and their late resolution cannot overwrite cache.
        if (currentMap && preExisting) {
          for (const [k, promise] of [...currentMap.entries()]) {
            if (preExisting.has(promise)) currentMap.delete(k);
          }
        }
        const pendingEntry: PendingSlugInvalidation = {
          generation,
          uuid: invalidatedRef,
          companyId: known.companyId,
        };
        pendingMap.set(slug, pendingEntry);
        void queryClient
          .refetchQueries(
            { predicate: (query) => targetQueries.has(query) },
            { cancelRefetch: true },
          )
          .finally(() => {
            if (pendingMap.get(slug) === pendingEntry) {
              pendingMap.delete(slug);
            }
          });
      }
    });
  });
}

function inFlightKey(agentRef: string, companyId?: string | null, scope = "") {
  return `${scope}:${companyId ?? ""}:${agentRef}`;
}

function getCachedDetailForCompany(
  queryClient: QueryClient,
  ref: string,
  companyId: string | null | undefined,
): AgentDetail | undefined {
  const scoped = companyId
    ? queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(ref, companyId))
    : undefined;
  if (scoped) return scoped;
  const unscoped = queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(ref, null));
  if (unscoped && (!companyId || unscoped.companyId === companyId)) return unscoped;
  return undefined;
}

function knownSlugOwnerId(
  queryClient: QueryClient,
  slug: string,
  companyId: string | null | undefined,
): string | undefined {
  const aliasMap = agentSlugAliases.get(queryClient);
  if (aliasMap) {
    for (const [knownId, entry] of aliasMap.entries()) {
      if (!entry.slugs.has(slug)) continue;
      if (companyId && entry.companyId && entry.companyId !== companyId) continue;
      return knownId;
    }
  }
  const cached = getCachedDetailForCompany(queryClient, slug, companyId);
  return cached?.id;
}

function matchesRequestedAgentRef(
  data: AgentDetail,
  requestedRef: string,
  expectedCompanyId?: string | null,
): boolean {
  if (expectedCompanyId && data.companyId && data.companyId !== expectedCompanyId) {
    return false;
  }
  if (data.id === requestedRef) return true;
  if (data.status === "terminated") return false;
  if (data.urlKey && data.urlKey.toLowerCase() === requestedRef.toLowerCase()) return true;
  return false;
}

function collectRosterAliasRefs(
  queryClient: QueryClient,
  agentRef: string,
  companyId: string | null | undefined,
  refs: Set<string>,
) {
  if (!companyId) return;
  const rosterState = queryClient.getQueryState<Agent[]>(queryKeys.agents.list(companyId));
  if (!rosterState || rosterState.isInvalidated || !Array.isArray(rosterState.data)) return;
  const cachedForRef = getCachedDetailForCompany(queryClient, agentRef, companyId);
  const slugOwner = !isUuidLike(agentRef) ? knownSlugOwnerId(queryClient, agentRef, companyId) : undefined;
  for (const item of rosterState.data) {
    if (item.companyId !== companyId || item.status === "terminated") continue;
    if (item.id !== agentRef && item.urlKey !== agentRef) continue;
    if (cachedForRef && cachedForRef.id !== item.id) continue;
    if (slugOwner && slugOwner !== item.id) continue;
    if (item.urlKey) {
      const ownerOfItemSlug = knownSlugOwnerId(queryClient, item.urlKey, companyId);
      if (ownerOfItemSlug && ownerOfItemSlug !== item.id) continue;
    }
    if (item.id) refs.add(item.id);
    if (item.urlKey) refs.add(item.urlKey);
  }
}

export function getInFlightAgentDetailFetch(
  queryClient: QueryClient,
  agent: Pick<Agent, "id" | "urlKey" | "companyId">,
  options?: { excludeKey?: string },
): Promise<AgentDetail> | undefined {
  const map = inFlightAgentDetailFetches.get(queryClient);
  if (!map) return undefined;
  const scope = queryOwnerScopeKey(queryClient);
  const candidates = [
    inFlightKey(agent.id, agent.companyId, scope),
    ...(agent.urlKey ? [inFlightKey(agent.urlKey, agent.companyId, scope)] : []),
    inFlightKey(agent.id, null, scope),
    ...(agent.urlKey ? [inFlightKey(agent.urlKey, null, scope)] : []),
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
  const scope = queryOwnerScopeKey(queryClient);
  const allowAlternateSlug = isUuidLike(agentRef);

  const scopedCached = companyId
    ? queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(agentRef, companyId))
    : undefined;
  const nullCached = queryClient.getQueryData<AgentDetail>(agentDetailQueryKey(agentRef, null));
  const cachedAgent =
    scopedCached
    ?? (nullCached && (!companyId || nullCached.companyId === companyId) ? nullCached : undefined);
  if (cachedAgent) {
    const coalesced = getInFlightAgentDetailFetch(
      queryClient,
      allowAlternateSlug || !cachedAgent.urlKey || cachedAgent.urlKey === agentRef
        ? cachedAgent
        : { id: cachedAgent.id, urlKey: "", companyId: cachedAgent.companyId },
      { excludeKey },
    );
    if (coalesced) return coalesced;
  }

  const refs = new Set<string>([agentRef]);
  if (urlKey && (allowAlternateSlug || urlKey === agentRef)) refs.add(urlKey);
  collectRosterAliasRefs(queryClient, agentRef, companyId, refs);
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
    if (!allowAlternateSlug && ref !== agentRef && !isUuidLike(ref)) continue;
    if (companyId) {
      const candidateKeys = isUuidLike(ref)
        ? [inFlightKey(ref, companyId, scope), inFlightKey(ref, null, scope)]
        : [inFlightKey(ref, companyId, scope)];
      for (const candidateKey of candidateKeys) {
        if (candidateKey === excludeKey) continue;
        const pending = map.get(candidateKey);
        if (pending) return pending;
      }
    } else {
      const prefix = `${scope}:`;
      const suffix = `:${ref}`;
      for (const [candidateKey, pending] of map.entries()) {
        if (candidateKey === excludeKey) continue;
        if (candidateKey.startsWith(prefix) && candidateKey.endsWith(suffix)) return pending;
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
  urlKey?: string | null,
): Promise<AgentDetail> | undefined {
  const lifecycleMap = inFlightLifecycleFetches.get(queryClient);
  if (!lifecycleMap || lifecycleMap.size === 0) return undefined;
  const scope = queryOwnerScopeKey(queryClient);
  const allowAlternateSlug = isUuidLike(agentRef);
  const refs = new Set<string>([agentRef]);
  if (urlKey && (allowAlternateSlug || urlKey === agentRef)) refs.add(urlKey);
  collectRosterAliasRefs(queryClient, agentRef, companyId, refs);
  const aliasMap = agentSlugAliases.get(queryClient);
  if (aliasMap) {
    const byId = aliasMap.get(agentRef);
    if (byId && (!companyId || !byId.companyId || byId.companyId === companyId)) {
      for (const slug of byId.slugs) refs.add(slug);
    }
    for (const [knownId, entry] of aliasMap.entries()) {
      if (!entry.slugs.has(agentRef)) continue;
      if (companyId && entry.companyId && entry.companyId !== companyId) continue;
      refs.add(knownId);
      for (const slug of entry.slugs) refs.add(slug);
    }
  }
  for (const ref of refs) {
    if (!allowAlternateSlug && ref !== agentRef && !isUuidLike(ref)) continue;
    const candidates = companyId
      ? [inFlightKey(ref, companyId, scope), inFlightKey(ref, null, scope)]
      : [inFlightKey(ref, null, scope)];
    for (const candidateKey of candidates) {
      const pending = lifecycleMap.get(candidateKey);
      if (pending && pending.generation === generation) {
        return pending.promise;
      }
    }
    if (!companyId) {
      const prefix = `${scope}:`;
      const suffix = `:${ref}`;
      for (const [candidateKey, pending] of lifecycleMap.entries()) {
        if (candidateKey.startsWith(prefix) && candidateKey.endsWith(suffix) && pending.generation === generation) {
          return pending.promise;
        }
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
  const owner = captureQuerySessionOwner(queryClient);
  const scope = queryOwnerScopeKey(queryClient);
  const inFlightMap = getInFlightMap(queryClient);
  const key = inFlightKey(agentRef, companyId, scope);
  const seedDetailCache = options?.seedDetailCache ?? true;

  const pendingInvalidation = pendingSlugInvalidationGen.get(queryClient)?.get(agentRef);
  const matchedPending =
    pendingInvalidation
    && (!companyId || !pendingInvalidation.companyId || companyId === pendingInvalidation.companyId)
      ? pendingInvalidation
      : undefined;
  const fetchRef = matchedPending ? matchedPending.uuid : agentRef;

  const startDirectLifecycleFetch = (generation: number): Promise<AgentDetail> => {
    const lifecycleMap = getInFlightLifecycleMap(queryClient);
    let trackedLifecycle!: Promise<AgentDetail>;
    const lifecycleRequest = agentsApi.get(agentRef, companyId ?? undefined).then((data) => {
      if (isQueryOwnerCurrent(queryClient, owner)) {
        registerAgentSlugAlias(queryClient, data, companyId);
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
  };

  const resolveDetailGen = (): number => {
    let detailGen = matchedPending?.generation ?? getUuidInvalidationGen(queryClient, agentRef);
    if (detailGen === 0) {
      const aliasMap = agentSlugAliases.get(queryClient);
      if (aliasMap) {
        for (const [knownId, entry] of aliasMap.entries()) {
          if (!entry.slugs.has(agentRef)) continue;
          if (companyId && entry.companyId && entry.companyId !== companyId) continue;
          detailGen = Math.max(detailGen, getUuidInvalidationGen(queryClient, knownId));
        }
      }
    }
    return detailGen;
  };

  const startTrackedDetailFetch = (
    baseRequest: Promise<AgentDetail>,
    detailGen: number,
  ): Promise<AgentDetail> => {
    let tracked!: Promise<AgentDetail>;
    const request = baseRequest.then((data) => {
      const superseded = matchedPending && pendingSlugInvalidationGen.get(queryClient)?.get(agentRef) !== matchedPending;
      if (superseded || inFlightMap.get(key) !== tracked || !isQueryOwnerCurrent(queryClient, owner)) {
        return data;
      }
      registerAgentSlugAlias(queryClient, data, companyId);
      const updatedAt = Date.now();
      const companyKey = companyId ?? data.companyId ?? null;
      const requestedCompanyKey = companyId ?? null;
      const seedCompanyKeys = companyKey !== null ? [companyKey, null] : [null];
      const seedRefs = data.status === "terminated" ? [data.id] : [data.id, data.urlKey].filter(Boolean);
      for (const ref of seedRefs) {
        for (const cKey of seedCompanyKeys) {
          if (ref === agentRef && cKey === requestedCompanyKey) continue;
          queryClient.setQueryData(agentDetailQueryKey(ref, cKey), data, { updatedAt });
        }
      }
      if (data.id) {
        queryClient.setQueryData(agentLifecycleQueryKey(data.id, data.companyId), data, { updatedAt });
      }
      return data;
    });

    tracked = request.finally(() => {
      if (inFlightMap.get(key) === tracked) {
        inFlightMap.delete(key);
      }
    });
    inFlightDetailGen.set(tracked, detailGen);
    inFlightMap.set(key, tracked);
    return tracked;
  };

  const coalesced = findAlternateInFlightAgentDetailFetch(
    queryClient,
    agentRef,
    companyId,
    seedDetailCache ? key : undefined,
    options?.urlKey,
  );
  const currentUuidGen = getUuidInvalidationGen(queryClient, agentRef);
  if (coalesced && (seedDetailCache || (inFlightDetailGen.get(coalesced) ?? 0) >= currentUuidGen)) {
    const isSameKeyFetch = inFlightMap.get(key) === coalesced;
    return coalesced.then(
      (data) => {
        if (matchesRequestedAgentRef(data, fetchRef, companyId)) {
          return data;
        }
        if (!seedDetailCache) {
          return startDirectLifecycleFetch(currentUuidGen);
        }
        return startTrackedDetailFetch(agentsApi.get(fetchRef, companyId ?? undefined), resolveDetailGen());
      },
      (err) => {
        if (isSameKeyFetch) {
          throw err;
        }
        if (!seedDetailCache) {
          return startDirectLifecycleFetch(currentUuidGen);
        }
        return startTrackedDetailFetch(agentsApi.get(fetchRef, companyId ?? undefined), resolveDetailGen());
      },
    );
  }

  if (!seedDetailCache) {
    const generation = currentUuidGen;
    const existingLifecycle = findSameGenerationLifecycleFetch(
      queryClient,
      agentRef,
      companyId,
      generation,
      options?.urlKey,
    );
    if (existingLifecycle) {
      const isSameKeyLifecycle = inFlightLifecycleFetches.get(queryClient)?.get(key)?.promise === existingLifecycle;
      return existingLifecycle.then(
        (data) => {
          if (matchesRequestedAgentRef(data, agentRef, companyId)) {
            return data;
          }
          return startDirectLifecycleFetch(generation);
        },
        (err) => {
          if (isSameKeyLifecycle) {
            throw err;
          }
          return startDirectLifecycleFetch(generation);
        },
      );
    }
    return startDirectLifecycleFetch(generation);
  }

  const detailGen = resolveDetailGen();
  const sharedLifecyclePromise = findSameGenerationLifecycleFetch(
    queryClient,
    fetchRef,
    companyId,
    detailGen,
    options?.urlKey,
  );
  const isSameKeyLifecycle =
    sharedLifecyclePromise !== undefined
    && inFlightLifecycleFetches.get(queryClient)?.get(inFlightKey(fetchRef, companyId, scope))?.promise
      === sharedLifecyclePromise;
  const baseRequest = sharedLifecyclePromise
    ? sharedLifecyclePromise.then(
        (data) =>
          matchesRequestedAgentRef(data, fetchRef, companyId)
            ? data
            : agentsApi.get(fetchRef, companyId ?? undefined),
        (err) => {
          if (isSameKeyLifecycle) {
            throw err;
          }
          return agentsApi.get(fetchRef, companyId ?? undefined);
        },
      )
    : agentsApi.get(fetchRef, companyId ?? undefined);
  return startTrackedDetailFetch(baseRequest, detailGen);
}
