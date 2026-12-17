import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  CHAT_BOOTSTRAP_PRELOAD_LIMIT,
  scheduleBackgroundIssueChatBootstrap,
  type ChatBootstrapTarget,
} from "@/lib/issue-chat-bootstrap";
import { hasFreshIssueChatFirstFrame } from "@/lib/issueChatBootstrapCache";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Cooldown window per (QueryClient, account, company) for unsolicited task-list
 * background preloads. Prevents unmount/remount view switches (e.g. Tasks All
 * <-> Mine) from immediately firing a fresh `chat-bootstrap` request without
 * the user opening a task.
 */
export const TASK_LIST_PRELOAD_COOLDOWN_MS = 60_000;

const preloadLatchByClient = new WeakMap<QueryClient, Map<string, number>>();

function getPreloadLatchMap(queryClient: QueryClient): Map<string, number> {
  let map = preloadLatchByClient.get(queryClient);
  if (!map) {
    map = new Map<string, number>();
    preloadLatchByClient.set(queryClient, map);
  }
  return map;
}

function sessionAccountKey(queryClient: QueryClient): string {
  const session = queryClient.getQueryState<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session)?.data;
  return typeof session?.user?.id === "string" ? session.user.id : "";
}

function companyCooldownKey(account: string, companyId: string): string {
  return `company:${account}:${companyId}`;
}

function targetLatchKey(account: string, companyId: string, ref: string): string {
  return `target:${account}:${companyId}:${ref.trim().toLowerCase()}`;
}

function targetRefsOf(target: ChatBootstrapTarget): string[] {
  if (typeof target === "string") return target ? [target] : [];
  const refs: string[] = [];
  if (target.id) refs.push(target.id);
  if (target.identifier && target.identifier.trim().toLowerCase() !== target.id.trim().toLowerCase()) {
    refs.push(target.identifier);
  }
  return refs;
}

function isCompanyOnPreloadCooldown(
  queryClient: QueryClient,
  companyId: string,
  now: number,
): boolean {
  const map = preloadLatchByClient.get(queryClient);
  if (!map) return false;
  const account = sessionAccountKey(queryClient);
  const at = map.get(companyCooldownKey(account, companyId));
  return at !== undefined && now - at < TASK_LIST_PRELOAD_COOLDOWN_MS;
}

function filterTargetsNeedingPreload(
  queryClient: QueryClient,
  companyId: string,
  targets: readonly ChatBootstrapTarget[],
  now: number,
): ChatBootstrapTarget[] {
  const map = preloadLatchByClient.get(queryClient);
  const account = sessionAccountKey(queryClient);
  const result: ChatBootstrapTarget[] = [];
  for (const target of targets) {
    const refs = targetRefsOf(target);
    if (refs.length === 0) continue;
    if (hasFreshIssueChatFirstFrame(queryClient, refs, now)) continue;
    if (
      map &&
      refs.some((ref) => {
        const at = map.get(targetLatchKey(account, companyId, ref));
        return at !== undefined && now - at < CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS;
      })
    ) {
      continue;
    }
    result.push(target);
    if (result.length >= CHAT_BOOTSTRAP_PRELOAD_LIMIT) break;
  }
  return result;
}

function recordPreloadLatch(
  queryClient: QueryClient,
  companyId: string,
  targets: readonly ChatBootstrapTarget[],
  now: number,
): void {
  const map = getPreloadLatchMap(queryClient);
  for (const [key, at] of map) {
    const ttl = key.startsWith("company:") ? TASK_LIST_PRELOAD_COOLDOWN_MS : CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS;
    if (now - at >= ttl) map.delete(key);
  }
  const account = sessionAccountKey(queryClient);
  map.set(companyCooldownKey(account, companyId), now);
  for (const target of targets) {
    for (const ref of targetRefsOf(target)) {
      map.set(targetLatchKey(account, companyId, ref), now);
    }
  }
}

/**
 * The id + identifier targets of the first tasks in `items`, in order, up to
 * the preload limit. `taskOf` returns the task an item shows, or null for
 * other items. The walk stops at the limit, whatever the size of the list.
 */
export function topTaskTargets<T>(items: Iterable<T>, taskOf: (item: T) => { id: string; identifier: string | null } | null) {
  const targets: { id: string; identifier: string | null }[] = [];
  for (const item of items) {
    const task = taskOf(item);
    if (!task) continue;
    targets.push({ id: task.id, identifier: task.identifier });
    if (targets.length >= CHAT_BOOTSTRAP_PRELOAD_LIMIT) break;
  }
  return targets;
}

/**
 * The route refs of the first tasks in `items`, in order, up to the preload
 * limit. `taskOf` returns the task an item shows, or null for other items.
 * The walk stops at the limit, whatever the size of the list.
 */
export function topTaskRefs<T>(items: Iterable<T>, taskOf: (item: T) => { id: string; identifier: string | null } | null) {
  return topTaskTargets(items, taskOf).map((task) => task.identifier ?? task.id);
}

/**
 * The id + identifier targets of the first rendered task rows of a list's
 * flattened display order, up to the preload limit. Rows past the render
 * budget are skipped; the walk stops at the limit.
 */
export function topRenderedNavEntryTargets(
  entries: readonly ({ type: "issue"; issue: { id: string; identifier: string | null }; budgetOrdinal: number } | { type: string })[],
  renderedRowLimit: number,
) {
  const targets: { id: string; identifier: string | null }[] = [];
  for (const entry of entries) {
    if (entry.type !== "issue" || !("issue" in entry) || entry.budgetOrdinal > renderedRowLimit) continue;
    targets.push({ id: entry.issue.id, identifier: entry.issue.identifier });
    if (targets.length >= CHAT_BOOTSTRAP_PRELOAD_LIMIT) break;
  }
  return targets;
}

/**
 * The route refs of the first rendered task rows of a list's flattened
 * display order, up to the preload limit. Rows past the render budget are
 * skipped; the walk stops at the limit.
 */
export function topRenderedNavEntryRefs(
  entries: readonly ({ type: "issue"; issue: { id: string; identifier: string | null }; budgetOrdinal: number } | { type: string })[],
  renderedRowLimit: number,
) {
  return topRenderedNavEntryTargets(entries, renderedRowLimit).map((task) => task.identifier ?? task.id);
}

export function usePreloadTaskChats(
  companyId: string | null | undefined,
  targets: readonly ChatBootstrapTarget[],
  ready: boolean,
) {
  const queryClient = useQueryClient();
  const hasTargets = targets.length > 0;
  const latestTargets = useRef(targets);
  latestTargets.current = targets;
  const scheduledRef = useRef<{ companyId: string; queryClient: QueryClient } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const prev = scheduledRef.current;
    if (prev && (prev.companyId !== (companyId ?? null) || prev.queryClient !== queryClient)) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    }
    if (!ready || !companyId || !hasTargets || typeof window.requestAnimationFrame !== "function") return;
    if (scheduledRef.current?.companyId === companyId && scheduledRef.current?.queryClient === queryClient) {
      return;
    }
    const now = Date.now();
    if (isCompanyOnPreloadCooldown(queryClient, companyId, now)) {
      scheduledRef.current = { companyId, queryClient };
      return;
    }
    if (filterTargetsNeedingPreload(queryClient, companyId, latestTargets.current, now).length === 0) {
      scheduledRef.current = { companyId, queryClient };
      return;
    }
    scheduledRef.current = { companyId, queryClient };
    cleanupRef.current = scheduleBackgroundIssueChatBootstrap(queryClient, {
      companyId,
      priority: "page",
      getTargets: () => {
        const settleNow = Date.now();
        if (isCompanyOnPreloadCooldown(queryClient, companyId, settleNow)) {
          return [];
        }
        const needed = filterTargetsNeedingPreload(
          queryClient,
          companyId,
          latestTargets.current,
          settleNow,
        );
        if (needed.length > 0) {
          recordPreloadLatch(queryClient, companyId, needed, settleNow);
        }
        return needed;
      },
    });
  }, [companyId, hasTargets, queryClient, ready]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    };
  }, []);
}
