import { useContext, useEffect, useRef } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  CHAT_BACKGROUND_WARMUP_DEFER_MS,
  CHAT_BOOTSTRAP_PRELOAD_LIMIT,
  hasBackgroundChatBootstrapWork,
  scheduleBackgroundIssueChatBootstrap,
  type ChatBootstrapTarget,
} from "@/lib/issue-chat-bootstrap";
import { queryKeys } from "@/lib/queryKeys";
import { isAgentChatRoute } from "./useChatInitialLoadSettled";

export const TASK_LIST_PRELOAD_COOLDOWN_MS = 60_000;
const DEFAULT_PRELOAD_COOLDOWN_SCOPE = "task-list";

const companyCooldownByClient = new WeakMap<QueryClient, Map<string, number>>();

function getCompanyCooldownMap(queryClient: QueryClient): Map<string, number> {
  let map = companyCooldownByClient.get(queryClient);
  if (!map) {
    map = new Map<string, number>();
    companyCooldownByClient.set(queryClient, map);
  }
  return map;
}

function sessionAccountKey(queryClient: QueryClient): string {
  const session = queryClient.getQueryState<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session)?.data;
  return typeof session?.user?.id === "string" ? session.user.id : "";
}

function companyCooldownKey(account: string, companyId: string, scope: string): string {
  return `${account}:${companyId}:${scope}`;
}

function isCompanyOnPreloadCooldown(
  queryClient: QueryClient,
  companyId: string,
  scope: string,
  now: number,
): boolean {
  const map = companyCooldownByClient.get(queryClient);
  if (!map) return false;
  const account = sessionAccountKey(queryClient);
  const at = map.get(companyCooldownKey(account, companyId, scope));
  return at !== undefined && now - at < TASK_LIST_PRELOAD_COOLDOWN_MS;
}

function recordCompanyPreloadCooldown(
  queryClient: QueryClient,
  companyId: string,
  scope: string,
  now: number,
): void {
  const map = getCompanyCooldownMap(queryClient);
  for (const [key, at] of map) {
    if (now - at >= TASK_LIST_PRELOAD_COOLDOWN_MS) map.delete(key);
  }
  map.set(companyCooldownKey(sessionAccountKey(queryClient), companyId, scope), now);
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
  options?: { cooldownScope?: string; deferMs?: number },
) {
  const queryClient = useQueryClient();
  const locationContext = useContext(UNSAFE_LocationContext);
  const pathname = locationContext?.location?.pathname
    ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const waitForAgentChatPaint = isAgentChatRoute(pathname);
  const cooldownScope = options?.cooldownScope ?? DEFAULT_PRELOAD_COOLDOWN_SCOPE;
  const deferMs = options?.deferMs ?? (cooldownScope === "agent-conversations" ? CHAT_BACKGROUND_WARMUP_DEFER_MS : 0);
  const hasTargets = targets.length > 0;
  const latestTargets = useRef(targets);
  latestTargets.current = targets;
  const scheduledRef = useRef<{ companyId: string; queryClient: QueryClient; cooldownScope: string } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const prev = scheduledRef.current;
    if (
      prev &&
      (prev.companyId !== (companyId ?? null) ||
        prev.queryClient !== queryClient ||
        prev.cooldownScope !== cooldownScope)
    ) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    }
    if (!ready || !companyId || !hasTargets || typeof window.requestAnimationFrame !== "function") return;
    if (
      scheduledRef.current?.companyId === companyId &&
      scheduledRef.current?.queryClient === queryClient &&
      scheduledRef.current?.cooldownScope === cooldownScope
    ) {
      return;
    }
    const now = Date.now();
    if (isCompanyOnPreloadCooldown(queryClient, companyId, cooldownScope, now)) {
      scheduledRef.current = { companyId, queryClient, cooldownScope };
      return;
    }
    const initialSlice = latestTargets.current.slice(0, CHAT_BOOTSTRAP_PRELOAD_LIMIT);
    if (!hasBackgroundChatBootstrapWork(queryClient, initialSlice)) {
      scheduledRef.current = { companyId, queryClient, cooldownScope };
      return;
    }
    scheduledRef.current = { companyId, queryClient, cooldownScope };
    cleanupRef.current = scheduleBackgroundIssueChatBootstrap(queryClient, {
      companyId,
      priority: "page",
      deferMs,
      waitForAgentChatPaint,
      getTargets: () => {
        const settleNow = Date.now();
        if (isCompanyOnPreloadCooldown(queryClient, companyId, cooldownScope, settleNow)) {
          return [];
        }
        const candidates = latestTargets.current.slice(0, CHAT_BOOTSTRAP_PRELOAD_LIMIT);
        if (!hasBackgroundChatBootstrapWork(queryClient, candidates)) {
          return [];
        }
        recordCompanyPreloadCooldown(queryClient, companyId, cooldownScope, settleNow);
        return candidates;
      },
    });
  }, [companyId, cooldownScope, hasTargets, queryClient, ready, waitForAgentChatPaint]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    };
  }, []);
}
