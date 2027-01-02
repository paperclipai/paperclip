import type { ComponentProps } from "react";
import { useIssueNavigationPrefetch } from "@/hooks/useIssueNavigationPrefetch";
import { SidebarNavItem } from "./SidebarNavItem";
import { SidebarShortcutHint } from "./SidebarNumberShortcuts";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { uiRefresh } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";

/** The route reference a Recents link opens: the identifier when the task has one. */
export function recentTaskPathRef(task: { id: string; identifier: string | null }) {
  return task.identifier ?? task.id;
}

/**
 * A sidebar task link (Recents, a project's recent tasks). It warms the task
 * on open intent the same way task lists do, under the reference the task
 * page reads.
 */
export function RecentTaskNavItem({
  task,
  to,
  trailing,
  labelClassName,
  shortcutNumber = null,
  ...props
}: Omit<ComponentProps<typeof SidebarNavItem>, "to" | "linkHandlers"> & {
  task: { id: string; identifier: string | null; isUnreadForMe?: boolean };
  /** Defaults to the board-relative task path. */
  to?: string;
}) {
  const pathRef = recentTaskPathRef(task);
  const linkHandlers = useIssueNavigationPrefetch(pathRef);
  return <SidebarNavItem {...props} to={to ?? `/issues/${pathRef}`} linkHandlers={linkHandlers} shortcutNumber={shortcutNumber}
    labelClassName={cn(uiRefresh ? "font-normal" : task.isUnreadForMe && "font-semibold", ANALYTICS_WORK_CONTENT_CLASS, labelClassName)}
    trailing={<>{trailing}{task.isUnreadForMe ? <span className="relative flex shrink-0 items-center" aria-label="Unread">
      <span className={cn("size-1.5 rounded-full", uiRefresh ? "bg-interactive" : "bg-primary")} aria-hidden="true" /><span className="sr-only">Unread</span>
      {/* Covers the dot while Cmd is held, so the number stays in line with the other rows. */}
      <SidebarShortcutHint number={shortcutNumber} className="absolute right-0 top-1/2 -translate-y-1/2" />
    </span> : <SidebarShortcutHint number={shortcutNumber} />}</>} />;
}
