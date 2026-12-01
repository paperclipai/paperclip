import { CoordinatorSidebar } from "./CoordinatorSidebar";
import { isWaitingToStart } from "../lib/agent-queue-wait";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import {
  Inbox,
  ListChecks,
  CircleCheck,
  Target,
  House,
  DollarSign,
  History,
  Search,
  Plus,
  Network,
  Boxes,
  Repeat,
  Layers,
  GitBranch,
  Package,
  Lightbulb,
  Settings,
  FolderOpen,
  Unplug,
  MessagesSquare,
  MessageCircle,
  GanttChartSquare,
  LayoutGrid,
  Users,
  Compass,
  ChartNoAxesColumn,
  Hash,
  UsersRound,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { SidebarSection } from "./SidebarSection";
import { SidebarNavItem } from "./SidebarNavItem";
import { SidebarAgents } from "./SidebarAgents";
import { SidebarProjects } from "./SidebarProjects";
import { SidebarStarredProjects } from "./SidebarStarredProjects";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { SidebarRecentTasks } from "./SidebarRecentTasks";
import { useDialogActions } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { heartbeatsApi } from "../api/heartbeats";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import { useAttentionBadge } from "../hooks/useAttentionViews";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { cn } from "../lib/utils";
import { PluginSlotOutlet } from "@/plugins/slots";
import { PluginLauncherOutlet } from "@/plugins/launchers";
import { NotificationsBell } from "./NotificationsBell";
import { SidebarCompanyMenu } from "./SidebarCompanyMenu";
import { primarySidebarStyles } from "./primary-sidebar-styles";
import { SidebarCollapseToggle, SidebarRail, openCommandMenu } from "./SidebarRail";
import { Kbd } from "./Kbd";
import { useSidebarRail } from "@/hooks/useSidebarRail";
import { useSidebar } from "../context/SidebarContext";
import { QUICK_ADD_KEYS, commandMenuKeys, navShortcutKeys } from "@/lib/nav-shortcuts";

export function Sidebar({ children }: { children?: ReactNode }) {
  const { enabled } = useCoordinatorWorkspaceEnabled();
  const { collapsed } = useSidebarRail();
  const { isMobile } = useSidebar();
  // Collapsed on desktop: the icon rail stands in for either sidebar.
  if (collapsed && !isMobile) return <SidebarRail />;
  return enabled ? <CoordinatorSidebar>{children}</CoordinatorSidebar> : <ClassicSidebar>{children}</ClassicSidebar>;
}

function ClassicSidebar({ children }: { children?: ReactNode }) {
  const { openQuickAdd } = useDialogActions();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const chatNavigation = useAgentChatNavigation();
  const unreadChatCount = chatNavigation.chats.data?.filter(chat => chat.isUnreadForMe).length ?? 0;
  // Every labeled section is collapsible (session-scoped, default open) —
  // one policy across static nav groups and the data-driven sections.
  const [workOpen, setWorkOpen] = useState(true);
  const [organizationOpen, setOrganizationOpen] = useState(true);
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const inboxBadge = useInboxBadge(selectedCompanyId);
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const liveRunsQueryKey = queryKeys.liveRuns(selectedCompanyId!);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!selectedCompanyId,
    // Event-sourced via LiveUpdatesProvider (GitHub issue 9627) + reconnect reconcile — no
    // interval poll needed. Polling here also re-armed React Query's timer on
    // every live-event cache write, a major source of steady-state churn.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  const liveRunCount = (liveRuns ?? []).filter((run) => !isWaitingToStart(run)).length;
  const liveIssueIds = new Set(
    (liveRuns ?? []).flatMap((run) => run.issueId ? [run.issueId] : []),
  );
  const chatRail = agentChatEnabled && streamlinedUiEnabled;
  // The merged Tasks page only exists in the streamlined shell, so the legacy
  // shell keeps its Inbox row even with the flag on.
  const combinedInboxTasks = streamlinedUiEnabled && experimentalSettings?.enableCombinedInboxTasks === true;
  const showWorkspacesLink = experimentalSettings?.enableIsolatedWorkspaces === true;
  const showStatusCards = experimentalSettings?.enableStatusCards === true;
  const goalsLinkPending = experimentalSettings === undefined;
  const showGoalsLink = experimentalSettings?.enableGoalsSidebarLink === true;
  // Decisions (attention home) is an experimental surface (PAP-13481): the nav
  // item is hidden entirely until the flag is enabled (same no-flash pattern as
  // showWorkspacesLink — it defaults hidden, so no placeholder is needed).
  const showDecisions = experimentalSettings?.enableDecisions === true;
  // The shared "For you" badge (PAP-749 Rule 5): same query as the Decisions
  // page and the coordinator navigation, with no midnight reset.
  const { count: attentionCount } = useAttentionBadge(selectedCompanyId, {
    enabled: showDecisions,
    refetchInterval: 60_000,
  });
  const showCases = experimentalSettings?.enableCases === true;
  // Conference Room Chat flag (PAP-136/PAP-137): the Conference Room nav item
  // is a new surface, hidden entirely while the flag is off (same no-flash
  // pattern as showWorkspacesLink above).
  const conferenceRoomChatEnabled = experimentalSettings?.enableConferenceRoomChat === true;
  // Responsibilities (experimental) is home: it leads the primary group with
  // Chat, Tasks and Inbox directly beneath it, and Dashboard moves down into
  // Work. Hidden until the flag is known (no-flash, same as above).
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();

  const chatItem = <SidebarNavItem to="/chats" label="Agents" icon={MessageCircle} badge={unreadChatCount} badgeLabel="unread chats" shortcut={navShortcutKeys("chats")} />;
  // Sessions: work threads with agents (tasks with an agent), Craft-style.
  const sessionsItem = <SidebarNavItem to="/sessions" label="Sessions" icon={MessagesSquare} shortcut={navShortcutKeys("sessions")} />;
  // Combined Inbox + Task List: Inbox is a view inside Tasks, so the
  // unread/failed-run badge rides on Tasks.
  const tasksItem = combinedInboxTasks ? (
    <SidebarNavItem
      to="/issues"
      label="Tasks"
      icon={CircleCheck}
      badge={inboxBadge.inbox}
      badgeLabel="unread"
      badgeTone={inboxBadge.failedRuns > 0 ? "danger" : "default"}
      alert={inboxBadge.failedRuns > 0}
      shortcut={navShortcutKeys("tasks")}
    />
  ) : (
    <SidebarNavItem to="/issues" label="Tasks" icon={CircleCheck} shortcut={navShortcutKeys("tasks")} />
  );
  const inboxItem = !combinedInboxTasks ? (
    <SidebarNavItem
      to="/inbox"
      label="Inbox"
      icon={Inbox}
      badge={inboxBadge.inbox}
      badgeLabel="unread"
      badgeTone={inboxBadge.failedRuns > 0 ? "danger" : "default"}
      alert={inboxBadge.failedRuns > 0}
      shortcut={navShortcutKeys("inbox")}
    />
  ) : null;
  // Home: the greeting and task composer. With Responsibilities as home that page takes the "Dashboard" name and this row is not shown.
  const dashboardItem = <SidebarNavItem to="/home" label="Home" icon={House} shortcut={navShortcutKeys("home")} />;
  // Overview shows what agents are working on, so it carries the live-run count.
  const overviewItem = <SidebarNavItem to="/overview" label="Overview" icon={ChartNoAxesColumn} liveCount={liveRunCount} shortcut={navShortcutKeys("overview")} />;

  const pluginContext = {
    companyId: selectedCompanyId,
    companyPrefix: selectedCompany?.issuePrefix ?? null,
  };

  return (
    <aside
      className={cn(
        "w-full h-full min-h-0 flex flex-col",
        streamlinedUiEnabled
          ? primarySidebarStyles.surface
          : "border-r border-border bg-background",
      )}
    >
      {/* Top bar: company name, aligned with top sections and borderless.
          Search deliberately does NOT live here:
          the header's spare width goes to the workspace/organization name,
          which is the user's orientation anchor and truncates otherwise.
          Search is the first nav item below instead. */}
      <div className="flex h-(--sz-60px) shrink-0 items-center gap-1 px-3">
        <SidebarCompanyMenu />
        <NotificationsBell />
        <SidebarCollapseToggle />
      </div>

      <nav className={primarySidebarStyles.nav}>
        <div className={primarySidebarStyles.group}>
          {/* New task and Search share the nav row rhythm; each shows its hotkey. */}
          <button
            type="button"
            onClick={() => openQuickAdd()}
            aria-keyshortcuts="Q"
            data-slot="icon-button"
            className="flex min-h-8 items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:min-h-10 text-(length:--text-compact) font-medium text-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            {/* Same disc as NewTaskPlusButton in the collapsed rail. */}
            <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground" aria-hidden>
              <Plus className="size-3" />
            </span>
            <span className="min-w-0 flex-1 truncate text-left">New task</span>
            <Kbd keys={QUICK_ADD_KEYS} className="ml-0 pointer-coarse:hidden" />
          </button>
          <button
            type="button"
            onClick={openCommandMenu}
            className="flex min-h-8 items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:min-h-10 text-(length:--text-compact) font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <Search className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">Search</span>
            <Kbd keys={commandMenuKeys()} className="ml-0 pointer-coarse:hidden" />
          </button>
          {responsibilitiesHome ? (
            <>
              <SidebarNavItem to="/responsibilities" label="Dashboard" icon={Compass} shortcut={navShortcutKeys("home")} />
              {overviewItem}
              {agentChatEnabled ? chatItem : null}
              {sessionsItem}
              {tasksItem}
              {inboxItem}
            </>
          ) : (
            <>
              {dashboardItem}
              {overviewItem}
              {inboxItem}
              {agentChatEnabled && !chatRail ? chatItem : null}
              {sessionsItem}
            </>
          )}
          {showDecisions ? (
            <SidebarNavItem
              to="/decisions"
              label="Decisions"
              icon={ListChecks}
              badge={attentionCount}
              badgeLabel="decisions"
            />
          ) : null}
          {showStatusCards ? (
            <SidebarNavItem to="/status" label="Status" icon={LayoutGrid} textBadge="beta" />
          ) : null}
          {conferenceRoomChatEnabled ? (
            <SidebarNavItem to="/board-chat" label="Conference Room" icon={MessagesSquare} />
          ) : null}
          <SidebarNavItem to="/rooms" label="Rooms" icon={UsersRound} />
          <SidebarNavItem to="/channels" label="Channels" icon={Hash} />
        </div>

        <SidebarSection label="Work" collapsible={{ open: workOpen, onOpenChange: setWorkOpen }}>
          {/* Agent Chat: Chat leads the Work group as a single row — the
              agents you talk to live in the Chat surface's own secondary rail
              (ChatContextualSidebar), not in the primary nav. */}
          {responsibilitiesHome ? null : (
            <>
              {chatRail ? chatItem : null}
              {tasksItem}
            </>
          )}
          {streamlinedUiEnabled ? (
            <>
              <SidebarNavItem to="/projects" label="Projects" icon={FolderOpen} shortcut={navShortcutKeys("projects")} />
              <SidebarStarredProjects />
            </>
          ) : null}
          <SidebarNavItem to="/routines" label="Loops" icon={Repeat} shortcut={navShortcutKeys("loops")} />
          <SidebarNavItem to="/artifacts" label="Files" icon={Package} shortcut={navShortcutKeys("files")} />
          <SidebarNavItem to="/ideas" label="Ideas" icon={Lightbulb} />
          {showCases ? (
            <SidebarNavItem to="/cases" label="Cases" icon={Layers} textBadge="beta" />
          ) : null}
          {showGoalsLink ? (
            <SidebarNavItem to="/goals" label="Goals" icon={Target} />
          ) : goalsLinkPending ? (
            <div
              data-testid="sidebar-goals-placeholder"
              className="h-8 pointer-coarse:h-7"
              aria-hidden="true"
            />
          ) : null}
          {showWorkspacesLink ? (
            <SidebarNavItem to="/workspaces" label="Workspaces" icon={GitBranch} />
          ) : null}
          <PluginSlotOutlet
            slotTypes={["sidebar"]}
            context={pluginContext}
            className="flex flex-col gap-0.5"
            itemClassName="text-(length:--text-compact) font-medium"
            missingBehavior="placeholder"
          />
          <PluginLauncherOutlet
            placementZones={["sidebar"]}
            context={pluginContext}
            className="flex flex-col gap-0.5"
            itemClassName="text-(length:--text-compact) font-medium"
          />
        </SidebarSection>

        {streamlinedUiEnabled ? (
          <SidebarSection
            label="Org"
            collapsible={{ open: organizationOpen, onOpenChange: setOrganizationOpen }}
          >
            <SidebarNavItem to="/agents" label="All agents" icon={Users} shortcut={navShortcutKeys("agents")} />
            <SidebarNavItem to="/skills" label="Skills" icon={Boxes} />
            <SidebarNavItem to="/apps" label="Plugins" icon={Unplug} />
            <SidebarNavItem to="/activity" label="Audit" icon={History} />
          </SidebarSection>
        ) : null}

        {children ?? (streamlinedUiEnabled ? <SidebarAgents streamlined /> : null)}

        {streamlinedUiEnabled ? (
          <SidebarRecentTasks companyId={selectedCompanyId} liveIssueIds={liveIssueIds} />
        ) : (
          <>
            <SidebarProjects />
            <SidebarAgents />
            <SidebarSection
              label="Organization"
              collapsible={{ open: organizationOpen, onOpenChange: setOrganizationOpen }}
            >
              <SidebarNavItem to="/org" label="Org" icon={Network} />
              <SidebarNavItem to="/apps" label="Plugins" icon={Unplug} />
              <SidebarNavItem to="/timeline" label="Timeline" icon={GanttChartSquare} />
              <SidebarNavItem to="/costs" label="Costs" icon={DollarSign} />
              <SidebarNavItem to="/activity" label="Activity" icon={History} />
              <SidebarNavItem to="/activity/commentary" label="Commentary" icon={History} />
              <SidebarNavItem to="/company/settings" label="Settings" icon={Settings} shortcut={navShortcutKeys("settings")} />
            </SidebarSection>
          </>
        )}

        <PluginSlotOutlet
          slotTypes={["sidebarPanel"]}
          context={pluginContext}
          className="flex flex-col gap-3"
          itemClassName="rounded-lg border border-border p-3"
          missingBehavior="placeholder"
        />
      </nav>
    </aside>
  );
}
