import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useEffect, useMemo, useRef, useState } from "react";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { matchPath, NavLink, useActiveCompanyPrefix, useLocation } from "@/lib/router";
import { applyCompanyPrefix } from "@/lib/company-routes";
import {
  House,
  CircleCheck,
  SquarePen,
  Users,
  MessageCircle,
  Inbox,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useCachedUnreadChatCount } from "@/hooks/useCachedUnreadChatCount";
import { useCompanyHomePath } from "@/hooks/useCompanyHomePath";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { Badge } from "@/components/ui/badge";

interface MobileBottomNavProps {
  visible: boolean;
}

interface MobileNavLinkItem {
  type: "link";
  to: string;
  label: string;
  icon: typeof House;
  badge?: number;
  ariaLabel?: string;
}

interface MobileNavActionItem {
  type: "action";
  label: string;
  icon: typeof SquarePen;
  onClick: () => void;
}

type MobileNavItem = MobileNavLinkItem | MobileNavActionItem;

function chatTab(unread: number): MobileNavLinkItem {
  return {
    type: "link", to: "/chats", label: "Chat", icon: MessageCircle, badge: unread,
    ariaLabel: unread > 0 ? `Chat, ${unread} unread conversation${unread === 1 ? "" : "s"}` : undefined,
  };
}

export function MobileBottomNav({ visible }: MobileBottomNavProps) {
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const unreadChats = useCachedUnreadChatCount(selectedCompanyId);
  const inboxBadge = useInboxBadge(coordinatorWorkspaceEnabled ? null : selectedCompanyId);
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const attentionCount = useCoordinatorAttentionCount(selectedCompanyId, coordinatorWorkspaceEnabled);
  // Home is the company home (Responsibilities when that experiment is on).
  // Coordinator has no Home tab; it gains one only while Responsibilities is home.
  const { path: homePath } = useCompanyHomePath();
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();

  // PAP-670: with both flags off the bar is the original Home · Tasks · + ·
  // Agents · Inbox. Agent Chat adds Chat in the second slot (Home · Chat · + ·
  // Tasks · Agents). Combined Inbox + Task List drops Inbox as a destination —
  // it is a view inside Tasks, so its unread badge rides on Tasks. The grid
  // tracks the live count, so the bar stays evenly divided in every mix.
  const items = useMemo<MobileNavItem[]>(
    () => coordinatorWorkspaceEnabled ? [
      ...(responsibilitiesHome
        ? [{ type: "link", to: homePath, label: "Home", icon: House } as MobileNavItem]
        : []),
      chatTab(unreadChats),
      { type: "link", to: "/issues", label: "Tasks", icon: CircleCheck },
      { type: "link", to: "/decisions", label: "Inbox", icon: Inbox, badge: attentionCount },
      { type: "action", label: "New task", icon: SquarePen, onClick: () => openNewIssue() },
    ] : !agentChatEnabled && !combinedInboxTasksEnabled ? [
      { type: "link", to: homePath, label: "Home", icon: House },
      { type: "link", to: "/issues", label: "Tasks", icon: CircleCheck },
      { type: "action", label: "New Task", icon: SquarePen, onClick: () => openNewIssue() },
      { type: "link", to: "/agents/all", label: "Agents", icon: Users },
      {
        type: "link",
        to: "/inbox",
        label: "Inbox",
        icon: Inbox,
        badge: inboxBadge.inbox,
      },
    ] : [
      { type: "link", to: homePath, label: "Home", icon: House },
      ...(agentChatEnabled ? [chatTab(unreadChats)] : []),
      { type: "action", label: "New Task", icon: SquarePen, onClick: () => openNewIssue() },
      {
        type: "link",
        to: "/issues",
        label: "Tasks",
        icon: CircleCheck,
        badge: combinedInboxTasksEnabled ? inboxBadge.inbox : undefined,
      },
      { type: "link", to: "/agents/all", label: "Agents", icon: Users },
      ...(!combinedInboxTasksEnabled
        ? [{ type: "link", to: "/inbox", label: "Inbox", icon: Inbox, badge: inboxBadge.inbox } as MobileNavItem]
        : []),
    ],
    [unreadChats, openNewIssue, inboxBadge.inbox, agentChatEnabled, combinedInboxTasksEnabled, coordinatorWorkspaceEnabled, attentionCount, homePath, responsibilitiesHome],
  );

  const companyPrefix = useActiveCompanyPrefix();

  const activeIndex = useMemo(() => {
    return items.findIndex((item) => {
      if (item.type === "action") {
        return /\/issues\/new(?:\/|$)/.test(location.pathname);
      }
      const resolvedPath = applyCompanyPrefix(item.to, companyPrefix);
      return matchPath({ path: resolvedPath, end: false }, location.pathname) != null;
    });
  }, [items, companyPrefix, location.pathname]);

  const [lastActiveIndex, setLastActiveIndex] = useState(() => (activeIndex >= 0 ? activeIndex : 0));
  const [animateIndicator, setAnimateIndicator] = useState(false);
  const [glideGeneration, setGlideGeneration] = useState(0);
  const prevActiveIndexRef = useRef(activeIndex);

  useEffect(() => {
    const prev = prevActiveIndexRef.current;
    prevActiveIndexRef.current = activeIndex;
    if (activeIndex >= 0) {
      setLastActiveIndex(activeIndex);
    }
    if (prev !== activeIndex && prev >= 0 && activeIndex >= 0) {
      setAnimateIndicator(true);
      setGlideGeneration((generation) => generation + 1);
    }
  }, [activeIndex]);

  const indicatorIndex = activeIndex >= 0 ? activeIndex : lastActiveIndex;

  if (!uiRefresh) {
    return (
      <nav
        className="mobile-bottom-nav fixed bottom-0 left-0 right-0 z-30 bg-muted md:hidden pb-(--sz-safe-bottom)"
        data-visible={visible}
        inert={!visible}
        aria-label="Mobile navigation"
      >
        <div
          className="grid h-16 px-1"
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        >
          {items.map((item) => {
            if (item.type === "action") {
              const Icon = item.icon;
              const active = /\/issues\/new(?:\/|$)/.test(location.pathname);
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={item.onClick}
                  className={cn(
                    "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                    active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="h-(--sz-18px) w-(--sz-18px)" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            }

            const Icon = item.icon;
            return (
              <NavLink
                key={item.label}
                to={item.to}
                aria-label={item.ariaLabel}
                state={SIDEBAR_SCROLL_RESET_STATE}
                className={({ isActive }) =>
                  cn(
                    "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                    isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )
                }
              >
                <span className="relative inline-flex items-center justify-center">
                  <Icon className="h-(--sz-18px) w-(--sz-18px)" />
                  {item.badge != null && item.badge > 0 && (
                    <Badge
                      variant="ghost"
                      data-slot="mobile-nav-badge"
                      className="pointer-events-none absolute -top-1.5 left-3 min-w-4 bg-primary px-1 py-0.5 text-(length:--text-nano) leading-none tabular-nums text-primary-foreground"
                    >
                      {item.badge > 99 ? "99+" : item.badge}
                    </Badge>
                  )}
                </span>
                <span className="truncate">{item.label}</span>
              </NavLink>
            );
          })}
        </div>
      </nav>
    );
  }

  return (
    <nav
      className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-30 md:hidden"
      data-visible={visible}
      inert={!visible}
      aria-label="Mobile navigation"
    >
      <div
        data-slot="mobile-nav-pill"
        className="mobile-bottom-nav-pill mx-auto w-full"
      >
        <div
          data-slot="mobile-nav-track"
          className="relative grid h-full w-full items-center"
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        >
          <span
            aria-hidden="true"
            data-slot="mobile-nav-indicator"
            data-active={activeIndex >= 0 ? "true" : "false"}
            data-active-index={activeIndex}
            data-animated={animateIndicator ? "true" : "false"}
            className="mobile-bottom-nav-indicator"
            style={{
              width: `${100 / items.length}%`,
              transform: `translate3d(${indicatorIndex * 100}%, 0, 0)`,
            }}
          >
            <span
              key={glideGeneration}
              data-gliding={glideGeneration > 0 ? "true" : undefined}
              className="mobile-bottom-nav-indicator-lens"
            />
          </span>
          {items.map((item) => {
            if (item.type === "action") {
              const Icon = item.icon;
              const active = /\/issues\/new(?:\/|$)/.test(location.pathname);
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={item.onClick}
                  data-active={active ? "true" : undefined}
                  className={cn(
                    "mobile-bottom-nav-item relative flex h-full min-w-0 flex-col items-center justify-center gap-0.5 px-1 text-(length:--text-nano) font-medium",
                    active
                      ? uiStyle("text-foreground", "text-info")
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className={cn(uiStyle("h-(--sz-18px) w-(--sz-18px)", "size-5"), active && "stroke-(length:--sw-2_3)")} />
                  <span className="truncate leading-tight">{item.label}</span>
                </button>
              );
            }

            const Icon = item.icon;
            return (
              <NavLink
                key={item.label}
                to={item.to}
                aria-label={item.ariaLabel}
                state={SIDEBAR_SCROLL_RESET_STATE}
                className={({ isActive }) =>
                  cn(
                    "mobile-bottom-nav-item relative flex h-full min-w-0 flex-col items-center justify-center gap-0.5 px-1 text-(length:--text-nano) font-medium",
                    isActive
                      ? uiStyle("text-foreground", "text-info")
                      : "text-muted-foreground hover:text-foreground",
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <span className="relative inline-flex items-center justify-center">
                      <Icon className={cn(uiStyle("h-(--sz-18px) w-(--sz-18px)", "size-5"), isActive && "stroke-(length:--sw-2_3)")} />
                      {item.badge != null && item.badge > 0 && (
                        <Badge
                          variant="ghost"
                          data-slot="mobile-nav-badge"
                          className={`pointer-events-none absolute -top-1.5 ${uiStyle("left-3 min-w-4 bg-primary px-1 py-0.5 text-(length:--text-nano) leading-none tabular-nums text-primary-foreground", "left-full count-unread count-compact")}`}
                        >
                          {item.badge > 99 ? "99+" : item.badge}
                        </Badge>
                      )}
                    </span>
                    <span className="truncate leading-tight">{item.label}</span>
                  </>
                )}
              </NavLink>
            );
          })}
        </div>
      </div>
    </nav>
  );
}
