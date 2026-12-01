import {
  MessagesSquare,
  ChartNoAxesColumn,
  CircleCheck,
  Compass,
  FolderOpen,
  Inbox,
  ShieldCheck,
  House,
  MessageCircle,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Repeat,
  Search,
  Users,
} from "lucide-react";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { useSidebarRail } from "@/hooks/useSidebarRail";
import {
  sidebarToggleKeys,
  commandMenuKeys,
  navShortcutKeys,
} from "@/lib/nav-shortcuts";
import { useCompany } from "../context/CompanyContext";
import { useSidebar } from "../context/SidebarContext";
import { useApprovalQueue } from "../hooks/useApprovalQueue";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { cn } from "../lib/utils";
import { HotkeyTooltip } from "./HotkeyTooltip";
import { NewTaskPlusButton } from "./NewTaskPlusButton";
import { NotificationsBell } from "./NotificationsBell";
import { SidebarCompanyMenu } from "./SidebarCompanyMenu";
import { SidebarNavItem } from "./SidebarNavItem";
import { primarySidebarStyles } from "./primary-sidebar-styles";

/** Opens the command palette, which listens for Cmd/Ctrl+K on the document. */
export function openCommandMenu() {
  document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "k",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  }));
}

const railButtonClass =
  "flex size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Folds the sidebar to its icon rail and back. Desktop only: mobile uses the drawer. */
export function SidebarCollapseToggle({ className }: { className?: string }) {
  const { collapsed, toggleCollapsed } = useSidebarRail();
  const { isMobile } = useSidebar();
  if (isMobile) return null;
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <HotkeyTooltip label={label} keys={sidebarToggleKeys()} side={collapsed ? "right" : "bottom"}>
      <button
        type="button"
        onClick={toggleCollapsed}
        aria-label={label}
        aria-expanded={!collapsed}
        className={cn(railButtonClass, collapsed ? "size-10" : "size-8", className)}
      >
        {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
      </button>
    </HotkeyTooltip>
  );
}

/**
 * The collapsed sidebar: a 56px icon rail after the prototype. Every
 * destination keeps its hotkey, shown in the tooltip beside the label.
 */
export function SidebarRail() {
  const { selectedCompanyId } = useCompany();
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const chatNavigation = useAgentChatNavigation();
  const unreadChatCount = chatNavigation.chats.data?.filter((chat) => chat.isUnreadForMe).length ?? 0;
  const { enabled: combinedInboxTasks } = useCombinedInboxTasksEnabled();
  const { enabled: showResponsibilities } = useResponsibilitiesEnabled();
  const inboxBadge = useInboxBadge(selectedCompanyId);
  const pendingApprovals = useApprovalQueue(selectedCompanyId).entries.length;
  const inboxTone = inboxBadge.failedRuns > 0 ? "danger" : "default";

  return (
    <aside
      aria-label="Sidebar"
      data-sidebar-rail=""
      className={cn(
        "flex h-full min-h-0 w-full flex-col items-center",
        streamlinedUiEnabled ? primarySidebarStyles.surface : "border-r border-border bg-background",
      )}
    >
      <div className="flex h-(--sz-60px) shrink-0 items-center justify-center">
        <SidebarCompanyMenu compact />
      </div>

      <nav
        aria-label="Sections"
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto scrollbar-auto-hide pb-2"
      >
        <NewTaskPlusButton variant="disc" side="right" className="size-10" />
        <HotkeyTooltip label="Search" keys={commandMenuKeys()}>
          <button type="button" aria-label="Search" onClick={openCommandMenu} className={railButtonClass}>
            <Search className="size-4" />
          </button>
        </HotkeyTooltip>

        <span className="my-1.5 h-px w-6 shrink-0 bg-border" aria-hidden="true" />

        <SidebarNavItem
          compact
          to="/home"
          label="Home"
          icon={House}
          shortcut={navShortcutKeys("home")}
        />
        {combinedInboxTasks ? null : (
          <SidebarNavItem
            compact
            to="/inbox"
            label="Inbox"
            icon={Inbox}
            badge={inboxBadge.inbox}
            badgeLabel="unread"
            badgeTone={inboxTone}
            alert={inboxBadge.failedRuns > 0}
            shortcut={navShortcutKeys("inbox")}
          />
        )}
        <SidebarNavItem compact to="/approvals" label="Approvals" icon={ShieldCheck} badge={pendingApprovals} badgeLabel="pending approvals" shortcut={navShortcutKeys("approvals")} />
        <SidebarNavItem
          compact
          to="/issues"
          label="Tasks"
          icon={CircleCheck}
          badge={combinedInboxTasks ? inboxBadge.inbox : undefined}
          badgeLabel="unread"
          badgeTone={inboxTone}
          alert={combinedInboxTasks && inboxBadge.failedRuns > 0}
          shortcut={navShortcutKeys("tasks")}
        />
        {agentChatEnabled ? (
          <SidebarNavItem
            compact
            to="/chats"
            label="Agents"
            icon={MessageCircle}
            badge={unreadChatCount}
            badgeLabel="unread chats"
            shortcut={navShortcutKeys("chats")}
          />
        ) : null}
        <SidebarNavItem compact to="/sessions" label="Sessions" icon={MessagesSquare} shortcut={navShortcutKeys("sessions")} />

        <span className="my-1.5 h-px w-6 shrink-0 bg-border" aria-hidden="true" />

        {showResponsibilities ? (
          <SidebarNavItem compact to="/responsibilities" label="Responsibilities" icon={Compass} />
        ) : null}
        <SidebarNavItem compact to="/overview" label="Overview" icon={ChartNoAxesColumn} shortcut={navShortcutKeys("overview")} />

        <span className="my-1.5 h-px w-6 shrink-0 bg-border" aria-hidden="true" />

        <SidebarNavItem compact to="/projects" label="Projects" icon={FolderOpen} shortcut={navShortcutKeys("projects")} />
        <SidebarNavItem compact to="/routines" label="Loops" icon={Repeat} shortcut={navShortcutKeys("loops")} />
        <SidebarNavItem compact to="/artifacts" label="Files" icon={Package} shortcut={navShortcutKeys("files")} />
        <SidebarNavItem compact to="/agents" label="All agents" icon={Users} shortcut={navShortcutKeys("agents")} />
      </nav>

      <div className="flex shrink-0 flex-col items-center gap-1 pb-2">
        <NotificationsBell placement="beside" className="size-10" />
        <SidebarCollapseToggle />
      </div>
    </aside>
  );
}
