import { useContext, useEffect, useRef } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS } from "@paperclipai/shared";
import {
  CHAT_BACKGROUND_WARMUP_DEFER_MS,
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  scheduleBackgroundIssueChatBootstrap,
} from "@/lib/issue-chat-bootstrap";
import { hasFreshIssueChatFirstFrame } from "@/lib/issueChatBootstrapCache";
import { extractCompanyPrefixFromPath } from "@/lib/company-routes";
import { queryKeys } from "@/lib/queryKeys";
import { isAgentChatRoute } from "./useChatInitialLoadSettled";
import { useWarmTaskDetailCode } from "./useWarmTaskDetailCode";

const TASK_FOCUSED_WARMUP_ROUTE_ROOTS = new Set([
  "issues",
  "tasks",
  "inbox",
  "chats",
]);

/**
 * Automatic background warming of Recent Tasks should only run on task-focused
 * surfaces. Non-task destinations (decisions, agents, skills, settings,
 * records, activity, costs, artifacts, apps, routines, org) still warm
 * individual tasks on hover or focus via `RecentTaskNavItem`.
 */
function routeRootFromPath(pathname: string): string | undefined {
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  const segments = cleanPath.split("/").filter(Boolean);
  if (segments.length === 0) return undefined;
  const hasCompanyPrefix = extractCompanyPrefixFromPath(cleanPath) !== null;
  return (hasCompanyPrefix ? segments[1] : segments[0])?.toLowerCase();
}

export function isTaskFocusedWarmupRoute(pathname: string): boolean {
  const routeRoot = routeRootFromPath(pathname);
  return routeRoot ? TASK_FOCUSED_WARMUP_ROUTE_ROOTS.has(routeRoot) : false;
}

function isChatsWarmupRoute(pathname: string | undefined): boolean {
  return pathname !== undefined && routeRootFromPath(pathname) === "chats";
}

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
  enabled,
}: {
  companyId: string | null | undefined;
  userId: string | null | undefined;
  tasks: readonly RecentTaskOpenWarmupTask[];
  navigationKey?: string;
  enabled?: boolean;
}) {
  const locationContext = useContext(UNSAFE_LocationContext);
  const pathname = locationContext?.location?.pathname
    ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const waitForAgentChatPaint = isAgentChatRoute(pathname);
  const effectiveEnabled =
    enabled ?? (navigationKey !== undefined ? isTaskFocusedWarmupRoute(navigationKey) : true);
  const queryClient = useQueryClient();
  const hasTasks = tasks.length > 0;
  useWarmTaskDetailCode(effectiveEnabled && hasTasks);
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
    if (!effectiveEnabled || !companyId || !hasTasks || typeof window.requestAnimationFrame !== "function") {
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
      deferMs: isChatsWarmupRoute(navigationKey) ? CHAT_BACKGROUND_WARMUP_DEFER_MS : 0,
      waitForAgentChatPaint,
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
  }, [companyId, effectiveEnabled, hasTasks, queryClient, scopeKey, navigationKey, waitForAgentChatPaint]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      scheduledRef.current = null;
    };
  }, []);
}
