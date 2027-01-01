import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  SIDEBAR_PINNED_AGENTS_MAX,
  capAgentChatPins,
  countAgentChatPins,
  isAgentChatPinKey,
  isSidebarPinKeyForCompany,
  parseAgentChatPinKey,
  type SidebarPinnedNavigationPreference,
} from "@paperclipai/shared";
import { sidebarPreferencesApi } from "@/api/sidebarPreferences";
import { useQueryView } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";
import { bindAccount } from "@/lib/account-scope";
import { useAccountBoundMutation } from "./useAccountBoundMutation";
export { projectPinKey } from "@/lib/navigation-pin-keys";

/** Shown until the person first saves pins in a company. */
export const DEFAULT_PINNED_NAVIGATION: readonly string[] = ["/apps"];
const NO_PINS: readonly string[] = [];
const SAVE_FAILED = "Couldn’t save pinned items. Try again.";
const LOAD_FAILED = "Couldn’t load pinned items.";
const MIGRATION_FAILED = "Couldn’t save this browser’s pinned items, so your other devices don’t show them yet.";

/** The server's pins, or a browser's local pins that the server has not saved yet. */
type CachedPinnedNavigation = SidebarPinnedNavigationPreference & { unsaved?: true };

/** Browsers kept pins for every company under one user key before the server did. */
export function legacyPinnedNavigationStorageKey(userId: string) {
  return `paperclip.coordinator.pinned-nav.v1:${encodeURIComponent(userId)}`;
}

/** This company's pins from a browser that kept them locally, or null when it kept none. */
export function readLegacyPinnedNavigation(companyId: string, userId: string): string[] | null {
  let raw: string | null;
  try { raw = localStorage.getItem(legacyPinnedNavigationStorageKey(userId)); }
  catch { return null; }
  if (raw === null) return null;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return null;
    return capAgentChatPins([...new Set(entries.filter((entry): entry is string =>
      typeof entry === "string" && isSidebarPinKeyForCompany(entry, companyId)))]);
  } catch { return null; }
}

/** Pin writes for one person in one company, in the order they started. */
const writeQueues = new Map<string, Promise<unknown>>();

/** Runs `write` after every earlier pin write in `scope` has finished. */
function inOrder<T>(scope: string, write: () => Promise<T>): Promise<T> {
  const next = (writeQueues.get(scope) ?? Promise.resolve()).catch(() => undefined).then(write);
  writeQueues.set(scope, next);
  next.catch(() => undefined).finally(() => {
    if (writeQueues.get(scope) === next) writeQueues.delete(scope);
  });
  return next;
}

/** True when the server has confirmed that the signed-in account is `userId`. */
function isSignedInAs(client: QueryClient, account: ReturnType<typeof bindAccount>, userId: string) {
  const session = client.getQueryData<{ user?: { id?: string }; session?: { userId?: string } } | null>(queryKeys.auth.session);
  return account.isCurrentAccount() && (session?.user?.id ?? session?.session?.userId) === userId;
}

async function loadPinnedNavigation(
  client: QueryClient,
  companyId: string,
  userId: string,
  scope: string,
  signal: AbortSignal,
): Promise<CachedPinnedNavigation> {
  const saved = await sidebarPreferencesApi.getPinnedNavigation(companyId);
  if (saved.pins !== null) return saved;
  // A browser that kept pins locally saves them once, so every client sees them.
  const legacy = readLegacyPinnedNavigation(companyId, userId);
  if (legacy === null) return saved;
  // The server saves for the session's account, so only save this person's browser
  // pins once the server has confirmed that this person is signed in.
  const account = bindAccount(client);
  await account.whenAccountReady();
  if (!isSignedInAs(client, account, userId)) return saved;
  // Queue this write with the person's pin changes, so it cannot land after a newer one.
  return inOrder(scope, async () => {
    // A pin change cancels this read; its list wins.
    if (signal.aborted || !isSignedInAs(client, account, userId)) return saved;
    // A pin change here or on another client may have saved pins since the read above.
    const latest = await sidebarPreferencesApi.getPinnedNavigation(companyId);
    if (latest.pins !== null || signal.aborted || !isSignedInAs(client, account, userId)) return latest;
    try {
      return await sidebarPreferencesApi.updatePinnedNavigation(companyId, { pins: legacy });
    } catch {
      // Keep showing this browser's pins, and tell the person the save failed.
      return { pins: legacy, updatedAt: null, unsaved: true };
    }
  });
}

const LEGACY_PIN_ROUTE_ALIASES: Record<string, string> = {
  // Temporary alias while /records redirects to /databases; remove if /records
  // is ever repurposed or the redirect is retired.
  "/records": "/databases",
};

const normalizedPinListCache = new WeakMap<readonly string[], readonly string[]>();

function normalizePinList(rawPins: readonly string[]): readonly string[] {
  const cached = normalizedPinListCache.get(rawPins);
  if (cached) return cached;
  let hasLegacy = false;
  for (const pin of rawPins) {
    if (pin in LEGACY_PIN_ROUTE_ALIASES) {
      hasLegacy = true;
      break;
    }
  }
  if (!hasLegacy) {
    normalizedPinListCache.set(rawPins, rawPins);
    return rawPins;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const pin of rawPins) {
    const mapped = LEGACY_PIN_ROUTE_ALIASES[pin] ?? pin;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      normalized.push(mapped);
    }
  }
  normalizedPinListCache.set(rawPins, normalized);
  return normalized;
}

function pinsOf(preference: SidebarPinnedNavigationPreference | undefined): readonly string[] {
  if (!preference) return NO_PINS;
  return normalizePinList(preference.pins ?? DEFAULT_PINNED_NAVIGATION);
}

export interface UsePinnedNavigationOptions {
  /** Active (non-terminated) agent IDs for this company; when a pinned agent is absent, triggers an authoritative server refetch rather than destructively pruning on the client. */
  activeAgentIds?: ReadonlySet<string> | null;
}

/**
 * The person's ordered sidebar pins in one company. The server keeps them, so
 * every client (browser, mobile, desktop) shows the same pins. Stores route
 * names and record keys, never work data.
 */
export function usePinnedNavigation(
  companyId: string | null | undefined,
  userId: string | null | undefined,
  options?: UsePinnedNavigationOptions,
) {
  const activeAgentIds = options?.activeAgentIds ?? null;
  const queryClient = useQueryClient();
  const enabled = Boolean(companyId && userId);
  const queryKey = useMemo(
    () => queryKeys.sidebarPreferences.pinnedNavigation(companyId ?? "__none__", userId ?? "__anon__"),
    [companyId, userId],
  );
  const scopeId = queryKey.join(":");
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => loadPinnedNavigation(queryClient, companyId!, userId!, scopeId, signal),
    enabled,
    staleTime: 30_000,
  });
  const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);

  const mutation = useAccountBoundMutation({
    mutationKey: queryKey,
    // Saves run one at a time, in order, so the last change wins.
    scope: { id: scopeId },
    mutationFn: (pins: string[]) => inOrder(scopeId, () => sidebarPreferencesApi.updatePinnedNavigation(companyId!, { pins })),
    onMutate: () => setFailure(null),
    onError: () => setFailure({ scope: scopeId, message: SAVE_FAILED }),
    // After the last queued save, read the server's list. This repairs a failed
    // save and picks up a change that another client made while saves ran here.
    onSettled: () => {
      const pending = queryClient.getMutationCache().findAll({ mutationKey: queryKey, status: "pending" }).length;
      if (pending <= 1) void queryClient.invalidateQueries({ queryKey });
    },
  });

  const pins = enabled ? pinsOf(query.data) : NO_PINS;
  const keys = useMemo(() => new Set(pins), [pins]);
  const canPin = enabled && query.data !== undefined;
  const pinnedAgentCount = useMemo(() => countAgentChatPins(pins), [pins]);
  const canPinAgent = canPin && pinnedAgentCount < SIDEBAR_PINNED_AGENTS_MAX;

  // If a pinned agent is no longer in the active roster (e.g. deleted or terminated),
  // ask the server for the authoritative pruned pin list instead of destructively
  // dropping keys from a potentially stale client cache.
  const lastReconciledSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !activeAgentIds || query.data === undefined || query.isFetching || mutation.isPending) return;
    const pendingSaves = queryClient.getMutationCache().findAll({ mutationKey: queryKey, status: "pending" }).length;
    if (pendingSaves > 0) return;
    const missingAgentKeys: string[] = [];
    for (const pin of pins) {
      const parsed = parseAgentChatPinKey(pin);
      if (parsed && !activeAgentIds.has(parsed.agentId)) {
        missingAgentKeys.push(pin);
      }
    }
    if (missingAgentKeys.length === 0) {
      lastReconciledSignatureRef.current = null;
      return;
    }
    const signature = `${scopeId}:${missingAgentKeys.join(",")}`;
    if (lastReconciledSignatureRef.current === signature) return;
    lastReconciledSignatureRef.current = signature;
    void queryClient.invalidateQueries({ queryKey });
  }, [activeAgentIds, enabled, mutation.isPending, pins, query.data, query.isFetching, queryClient, queryKey, scopeId]);

  const save = useCallback((next: string[]) => {
    // A read already in flight would replace this change with the old list.
    void queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData<CachedPinnedNavigation>(queryKey, current => ({
      pins: next,
      updatedAt: current?.updatedAt ?? null,
    }));
    mutation.mutate(next);
  }, [mutation, queryClient, queryKey]);

  // Read the cache, not the render's pins, so quick changes build on each other.
  const current = useCallback(() => {
    const cached = queryClient.getQueryData<SidebarPinnedNavigationPreference>(queryKey);
    return cached ? [...pinsOf(cached)] : null;
  }, [queryClient, queryKey]);

  const toggle = useCallback((to: string) => {
    if (!enabled) return;
    const list = current();
    if (!list) return;
    if (list.includes(to)) {
      save(list.filter(entry => entry !== to));
      return;
    }
    if (isAgentChatPinKey(to) && countAgentChatPins(list) >= SIDEBAR_PINNED_AGENTS_MAX) {
      return;
    }
    save([...list, to]);
  }, [current, enabled, save]);

  const reorder = useCallback((visibleOrder: string[]) => {
    if (!enabled) return;
    const list = current();
    if (!list) return;
    const currentKeys = new Set(list);
    const ordered = [...new Set(visibleOrder)].filter(entry => currentKeys.has(entry));
    const visible = new Set(ordered);
    let index = 0;
    // Pins that are not on screen (a deleted agent, a hidden page) keep their slots.
    save(list.map(entry => visible.has(entry) ? ordered[index++]! : entry));
  }, [current, enabled, save]);

  // While the server is unreachable the app's connection banner explains it,
  // so a failed read only shows here when nothing else does.
  const view = useQueryView(query);
  const saveError = failure?.scope === scopeId ? failure.message : null;
  const readError = !enabled ? null
    : query.data === undefined && view.kind === "error" ? LOAD_FAILED
      : query.data?.unsaved ? MIGRATION_FAILED
        : null;

  return {
    pins: pins as string[],
    keys,
    toggle,
    reorder,
    canPin,
    canPinAgent,
    pinnedAgentCount,
    error: saveError ?? readError,
    /** Reads the pins again (and retries saving this browser's pins). Null when there is nothing to retry. */
    retry: saveError === null && readError !== null ? view.retry : null,
  };
}
