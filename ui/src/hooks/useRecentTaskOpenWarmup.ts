import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS } from "@paperclipai/shared";
import {
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  scheduleBackgroundIssueChatBootstrap,
} from "@/lib/issue-chat-bootstrap";
import { hasFreshIssueChatFirstFrame } from "@/lib/issueChatBootstrapCache";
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
    freshBeforeDispatch: number;
    targetCount: number;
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
      if (!prev.dispatched) return;
      const freshNow = countFreshRecentTasks(queryClient, latestTasks.current.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS), now);
      if (prev.freshBeforeDispatch >= prev.targetCount || freshNow > prev.freshBeforeDispatch) {
        return;
      }
    }
    cleanupRef.current?.();
    const record = {
      scopeKey,
      queryClient,
      at: now,
      dispatched: false,
      freshBeforeDispatch: 0,
      targetCount: 0,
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
        record.targetCount = currentTargets.length;
        record.freshBeforeDispatch = countFreshRecentTasks(queryClient, currentTargets, dispatchNow);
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
