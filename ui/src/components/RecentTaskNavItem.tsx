import type { WorkStatus } from "@/context/WorkStatusContext";
import { WorkStatusIndicator } from "./WorkStatusIndicator";
import type { ComponentProps } from "react";
import { useIssueNavigationPrefetch } from "@/hooks/useIssueNavigationPrefetch";
import { SidebarNavItem } from "./SidebarNavItem";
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
  status,
  labelClassName,
  ...props
}: Omit<ComponentProps<typeof SidebarNavItem>, "to" | "linkHandlers"> & {
  task: { id: string; identifier: string | null; isUnreadForMe?: boolean };
  /** Defaults to the board-relative task path. */
  to?: string;
  status?: WorkStatus;
}) {
  const pathRef = recentTaskPathRef(task);
  const linkHandlers = useIssueNavigationPrefetch(pathRef);
  return <SidebarNavItem {...props} to={to ?? `/issues/${pathRef}`} linkHandlers={linkHandlers}
    labelClassName={cn(task.isUnreadForMe && "font-semibold", labelClassName)}
    trailing={<>{trailing}{status ? <WorkStatusIndicator status={status} /> : task.isUnreadForMe && <span className="flex shrink-0 items-center" aria-label="Unread">
      <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" /><span className="sr-only">Unread</span>
    </span>}</>} />;
}
