import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { isUuidLike } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";

type CachedIssueAlias = { id?: unknown; identifier?: unknown };
type IndexedIssueAlias = { id: string | null; identifier: string | null };

type AliasIndexState = {
  byRef: Map<string, IndexedIssueAlias>;
  indexedLists: WeakSet<readonly unknown[]>;
};

const aliasIndexes = new WeakMap<QueryClient, AliasIndexState>();

export function refKey(ref: string): string {
  return /^[0-9a-f-]{36}$/i.test(ref) ? ref.toLowerCase() : ref.toUpperCase();
}

function isIssueDetailKey(queryKey: QueryKey): boolean {
  return queryKey.length >= 2 && queryKey[0] === "issues" && queryKey[1] === "detail";
}

function isAgentChatKey(queryKey: QueryKey): boolean {
  return queryKey.length >= 1 && queryKey[0] === "agent-chat";
}

function isAgentChatsKey(queryKey: QueryKey): boolean {
  return queryKey.length >= 1 && queryKey[0] === "agent-chats";
}

function indexSingleIssue(state: AliasIndexState, data: unknown): void {
  if (!data || typeof data !== "object") return;
  const candidate = data as CachedIssueAlias;
  const rawId = candidate.id;
  const rawIdentifier = candidate.identifier;
  const id = typeof rawId === "string" && rawId ? rawId : null;
  const identifier = typeof rawIdentifier === "string" && rawIdentifier ? rawIdentifier : null;
  if (!id && !identifier) return;
  const pair: IndexedIssueAlias = { id, identifier };
  if (id) state.byRef.set(refKey(id), pair);
  if (identifier) state.byRef.set(refKey(identifier), pair);
}

function indexQueryEntry(state: AliasIndexState, queryKey: QueryKey, data: unknown): void {
  if (data === undefined || data === null) return;
  if (isIssueDetailKey(queryKey) || isAgentChatKey(queryKey)) {
    indexSingleIssue(state, data);
    return;
  }
  if (isAgentChatsKey(queryKey) && Array.isArray(data)) {
    if (state.indexedLists.has(data)) return;
    state.indexedLists.add(data);
    for (const item of data) indexSingleIssue(state, item);
  }
}

function getAliasIndex(queryClient: QueryClient): AliasIndexState {
  const existing = aliasIndexes.get(queryClient);
  if (existing) return existing;

  const state: AliasIndexState = {
    byRef: new Map(),
    indexedLists: new WeakSet(),
  };
  aliasIndexes.set(queryClient, state);

  const cache = queryClient.getQueryCache();
  for (const query of cache.getAll()) {
    indexQueryEntry(state, query.queryKey, query.state.data);
  }

  cache.subscribe((event) => {
    if (event.type === "removed") {
      if (cache.getAll().length === 0) {
        state.byRef.clear();
        state.indexedLists = new WeakSet();
      }
      return;
    }
    if (event.type === "added" || event.type === "updated") {
      indexQueryEntry(state, event.query.queryKey, event.query.state.data);
    }
  });

  return state;
}

/**
 * Collect all known aliases (UUID and identifier) for `ref` using caller-supplied
 * aliases, direct `issues.detail` lookups, and a per-QueryClient O(1) index over
 * `issues.detail`, `agent-chat`, and `agent-chats` cache entries.
 */
export function collectKnownBootstrapAliases(
  queryClient: QueryClient,
  ref: string,
  aliases: readonly (string | null | undefined)[],
): string[] {
  const known: string[] = [];
  const seenKeys = new Set<string>();
  const addRef = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const normalized = refKey(trimmed);
    if (seenKeys.has(normalized)) return;
    seenKeys.add(normalized);
    known.push(trimmed);
  };
  addRef(ref);
  for (const alias of aliases) addRef(alias);

  const addCachedAliases = (cached: CachedIssueAlias | undefined) => {
    addRef(cached?.id);
    addRef(cached?.identifier);
  };
  for (const key of [queryKeys.issues.detail(ref), [...queryKeys.issues.detail(ref), "core"]]) {
    addCachedAliases(queryClient.getQueryData<CachedIssueAlias>(key));
  }
  if (known.length === 1) {
    const match = getAliasIndex(queryClient).byRef.get(refKey(ref));
    if (match) addCachedAliases(match);
  }
  return known;
}

/**
 * Resolve an issue reference (such as an identifier like "ACME-12") to its
 * canonical UUID when known in the React Query cache (`issues.detail`,
 * `agent-chat`, or `agent-chats`), returning `ref` unchanged when already a
 * UUID or unknown.
 */
export function resolveCanonicalIssueId(
  queryClient: QueryClient,
  ref: string | null | undefined,
): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (isUuidLike(trimmed)) return trimmed;
  const aliases = collectKnownBootstrapAliases(queryClient, trimmed, []);
  return aliases.find((candidate) => isUuidLike(candidate)) ?? trimmed;
}
