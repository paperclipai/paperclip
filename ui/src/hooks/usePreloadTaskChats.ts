import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  CHAT_BOOTSTRAP_PRELOAD_LIMIT,
  scheduleBackgroundIssueChatBootstrap,
  type ChatBootstrapTarget,
} from "@/lib/issue-chat-bootstrap";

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

/**
 * After a task list has painted and its own reads have settled, load what the
 * chat of each of its top rows needs before its first frame, so opening one
 * of them renders from cache. Tasks already cached, loading or preloaded
 * recently are skipped, so a reorder or a revisit sends nothing new. A change
 * of rows or company, or unmount, stops requests not yet sent.
 */
export function usePreloadTaskChats(
  companyId: string | null | undefined,
  targets: readonly ChatBootstrapTarget[],
  ready: boolean,
) {
  const queryClient = useQueryClient();
  const targetsKey = targets
    .slice(0, CHAT_BOOTSTRAP_PRELOAD_LIMIT)
    .map((target) => (typeof target === "string" ? target : `${target.id}:${target.identifier ?? ""}`))
    .join(",");
  const latestTargets = useRef(targets);
  latestTargets.current = targets;
  useEffect(() => {
    if (!ready || !companyId || !targetsKey || typeof window.requestAnimationFrame !== "function") return;
    return scheduleBackgroundIssueChatBootstrap(queryClient, {
      companyId,
      priority: "page",
      getTargets: () => latestTargets.current.slice(0, CHAT_BOOTSTRAP_PRELOAD_LIMIT),
    });
  }, [companyId, queryClient, ready, targetsKey]);
}
