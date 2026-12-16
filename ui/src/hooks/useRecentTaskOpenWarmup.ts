import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS } from "@paperclipai/shared";
import {
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  scheduleBackgroundIssueChatBootstrap,
} from "@/lib/issue-chat-bootstrap";
import { useWarmTaskDetailCode } from "./useWarmTaskDetailCode";

export type RecentTaskOpenWarmupTask = { id: string; identifier: string | null };

/**
 * Make opening a recent task from the sidebar nearly instant.
 *
 * Once Recents has painted, warm the task-detail code as task lists do. Then,
 * once the page is idle, read the chat's first frame for the most recent tasks
 * in one `chat-bootstrap` request and seed it into the task page's caches.
 *
 * The sidebar stays mounted for the whole session. Within the five-minute
 * repeat window, route/tab hops (`navigationKey`) do not re-schedule the
 * warmup when `(companyId, userId, topTasksKey)` have not changed. After five
 * minutes — when unread cache entries may have been dropped — a later
 * navigation warms Recents again.
 */
export function useRecentTaskOpenWarmup({
  companyId,
  userId,
  tasks,
  navigationKey,
}: {
  companyId: string | null | undefined;
  userId: string | null | undefined;
  tasks: readonly RecentTaskOpenWarmupTask[];
  navigationKey?: string;
}) {
  const queryClient = useQueryClient();
  const hasTasks = tasks.length > 0;
  useWarmTaskDetailCode(hasTasks);
  const topTasksKey = JSON.stringify(tasks.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS).map(task => [task.id, task.identifier]));
  const scopeKey = `${companyId ?? ""}|${userId ?? ""}|${topTasksKey}`;
  // Read when the preload starts. A reorder must not cancel a request in flight.
  const latestTasks = useRef(tasks);
  latestTasks.current = tasks;
  const scheduledRef = useRef<{ scopeKey: string; queryClient: QueryClient; at: number } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!companyId || !hasTasks || typeof window.requestAnimationFrame !== "function") {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
      return;
    }
    const now = Date.now();
    const prev = scheduledRef.current;
    if (
      prev &&
      prev.queryClient === queryClient &&
      prev.scopeKey === scopeKey &&
      now - prev.at < CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS
    ) {
      return;
    }
    cleanupRef.current?.();
    scheduledRef.current = { scopeKey, queryClient, at: now };
    cleanupRef.current = scheduleBackgroundIssueChatBootstrap(queryClient, {
      companyId,
      priority: "sidebar",
      getTargets: () => latestTasks.current.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS),
    });
  }, [companyId, hasTasks, queryClient, scopeKey, navigationKey]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    };
  }, []);
}
