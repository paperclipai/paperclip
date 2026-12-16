import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS } from "@paperclipai/shared";
import {
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  scheduleBackgroundIssueChatBootstrap,
} from "@/lib/issue-chat-bootstrap";
import { hasFreshIssueChatFirstFrame } from "@/lib/issueChatBootstrapCache";
import { queryKeys } from "@/lib/queryKeys";
import { useWarmTaskDetailCode } from "./useWarmTaskDetailCode";

export type RecentTaskOpenWarmupTask = { id: string; identifier: string | null };

function countFreshRecentTasks(
  queryClient: QueryClient,
  tasks: readonly RecentTaskOpenWarmupTask[],
  now: number,
) {
  let count = 0;
  for (const task of tasks) {
    const refs = task.identifier ? [task.id, task.identifier] : [task.id];
    if (hasFreshIssueChatFirstFrame(queryClient, refs, now)) {
      count += 1;
    }
  }
  return count;
}

function hasWarmupSeededSince(
  queryClient: QueryClient,
  tasks: readonly RecentTaskOpenWarmupTask[],
  since: number,
) {
  for (const task of tasks) {
    const refs = task.identifier ? [task.id, task.identifier] : [task.id];
    for (const ref of refs) {
      const updatedAt = queryClient.getQueryState([...queryKeys.issues.detail(ref), "core"])?.dataUpdatedAt ?? 0;
      if (updatedAt >= since) return true;
    }
  }
  return false;
}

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
  const topTasks = tasks.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS);
  const topTasksKey = JSON.stringify(topTasks.map(task => [task.id, task.identifier]));
  const scopeKey = `${companyId ?? ""}|${userId ?? ""}|${topTasksKey}`;
  const latestTasks = useRef(tasks);
  latestTasks.current = tasks;
  const scheduledRef = useRef<{
    scopeKey: string;
    queryClient: QueryClient;
    at: number;
    dispatched: boolean;
    allFreshBeforeDispatch: boolean;
    succeeded: boolean;
  } | null>(null);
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
      if (!prev.dispatched || prev.allFreshBeforeDispatch || prev.succeeded) return;
      if (hasWarmupSeededSince(queryClient, latestTasks.current.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS), prev.at)) {
        prev.succeeded = true;
        return;
      }
    }
    cleanupRef.current?.();
    const record = {
      scopeKey,
      queryClient,
      at: now,
      dispatched: false,
      allFreshBeforeDispatch: false,
      succeeded: false,
    };
    scheduledRef.current = record;
    cleanupRef.current = scheduleBackgroundIssueChatBootstrap(queryClient, {
      companyId,
      priority: "sidebar",
      getTargets: () => {
        const currentTargets = latestTasks.current.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS);
        const dispatchNow = Date.now();
        record.dispatched = true;
        record.at = dispatchNow;
        record.allFreshBeforeDispatch =
          countFreshRecentTasks(queryClient, currentTargets, dispatchNow) >= currentTargets.length;
        return currentTargets;
      },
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
