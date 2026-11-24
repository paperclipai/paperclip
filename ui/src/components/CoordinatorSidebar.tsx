import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Inbox, Boxes, CircleCheck, Compass, Database, Folder, History, LayoutDashboard, MessageCircle, MoreHorizontal, Network, Plus, Repeat, Search, Settings, SquarePen, Target, Unplug, type LucideIcon } from "lucide-react";
import type { Agent, Issue, IssueSummary, Project } from "@paperclipai/shared";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { useChatInitialLoadSettled } from "@/hooks/useChatInitialLoadSettled";
import { useInboxMinePrefetchHandlers } from "@/hooks/useInboxMineIssues";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useRecentTasks } from "@/hooks/useRecentTasks";
import { useRecentTaskOpenWarmup } from "@/hooks/useRecentTaskOpenWarmup";
import { projectPinKey, usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { useSidebar } from "@/context/SidebarContext";
import {
  buildCoordinatorRecents,
  recordProjectRecentVisit,
  type CoordinatorProjectVisits,
} from "@/lib/coordinator-recents";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { Link, useLocation } from "@/lib/router";
import { agentRouteRef, projectRouteRef } from "@/lib/utils";
import { SidebarCompanyMenu } from "./SidebarCompanyMenu";
import { SidebarNavItem } from "./SidebarNavItem";
import { RecentTaskNavItem, recentTaskPathRef } from "./RecentTaskNavItem";
import { SidebarSection } from "./SidebarSection";
import { TruncatedTextMarqueeProvider } from "./TruncatedText";
import { useScrollbarWhileScrolling } from "./side-panel/use-scrollbar-while-scrolling";
import { Flyout, FlyoutContent, FlyoutTrigger, FlyoutAppearanceProvider } from "./ui/flyout";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { StatusIcon } from "./StatusIcon";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { uiRefresh } from "@/lib/ui-refresh";
import { AgentAvatar } from "./AgentAvatar";
import { agentChatPinKey } from "./AgentChatPin";
import { taskPinKey } from "@/lib/navigation-pin-keys";
import { PinnedNavigationList, type PinnedNavigationItem } from "./SortablePinnedDnd";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { NavigationPinButton, type PinControls } from "./NavigationPinButton";
import { SidebarProjectTasks } from "./SidebarProjectTasks";
import { PluginSlotOutlet } from "@/plugins/slots";
import { PluginLauncherOutlet } from "@/plugins/launchers";

const NO_AGENTS: readonly Agent[] = [];
const NO_CHATS: readonly Issue[] = [];
const NO_PROJECTS: readonly Project[] = [];
const NO_RECENT_TASKS: never[] = [];
const TASK_PIN_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const moreDestinations = [
  { label: "Search", to: "/search", icon: Search, group: 0 },
  { label: "Dashboard", to: "/dashboard", icon: LayoutDashboard, group: 0 },
  { label: "Projects", to: "/projects", icon: Folder, group: 0 },
  { label: "Routines", to: "/routines", icon: Repeat, group: 0 },
  { label: "Artifacts", to: "/artifacts", icon: Boxes, group: 0 },
  { label: "Databases", to: "/records", icon: Database, group: 0 },
  { label: "Agents", to: "/agents/all", icon: Network, group: 1 },
  { label: "Skills", to: "/skills", icon: Boxes, group: 1 },
  { label: "Plugins", to: "/apps", icon: Unplug, group: 1 },
  { label: "Audit", to: "/activity", icon: History, group: 2 },
  { label: "Settings", to: "/settings", icon: Settings, group: 2 },
] as const;

export function buildPinnedNavigationItems(
  pins: readonly string[],
  agents: readonly Agent[],
  destinations: readonly { to: string; label: string; icon: LucideIcon }[],
  tasks: readonly IssueSummary[] = [],
  projects: readonly Project[] = [],
): PinnedNavigationItem[] {
  if (!pins.length) return [];
  const keys = new Set(pins);
  const items = new Map<string, PinnedNavigationItem>(destinations.map(item => [item.to, { key: item.to, to: item.to, label: item.label, icon: <item.icon className="size-4" /> }]));
  for (const agent of agents) {
    const key = agentChatPinKey(agent.companyId, agent.id);
    if (keys.has(key)) items.set(key, { key, to: `/chats/${encodeURIComponent(agentRouteRef(agent))}`, label: agent.name, icon: <AgentAvatar agent={agent} size={uiRefresh ? 24 : 16} /> });
  }
  for (const task of tasks) {
    const key = taskPinKey(task.companyId, task.id);
    if (keys.has(key)) items.set(key, { key, to: `/issues/${recentTaskPathRef(task)}`, label: task.title, icon: <StatusIcon {...taskStatusIconProps(task)} />, task });
  }
  for (const project of projects) {
    const key = projectPinKey(project);
    if (keys.has(key)) items.set(key, { key, label: project.name, project });
  }
  return pins.flatMap(key => {
    const item = items.get(key);
    return item ? [item] : [];
  });
}

type RecentTaskLink = Omit<RecentTaskEntry, "recordedAt">;

function RecentPinRow({ pinKey, label, pins, children }: { pinKey: string; label: string; pins: PinControls; children: ReactNode }) {
  if (!pins.canPin) return <>{children}</>;
  return <div className="design-sidebar-pin-target relative min-w-0">
    {children}
    <NavigationPinButton pinKey={pinKey} label={label} pins={pins} className="absolute right-3 top-1/2 size-7 -translate-y-1/2" />
  </div>;
}

function RecentTaskPinRow({ task, pins }: { task: RecentTaskLink; pins: PinControls }) {
  return <RecentPinRow pinKey={taskPinKey(task.companyId, task.id)} label={task.title} pins={pins}>
    <RecentTaskNavItem className="design-sidebar-item" task={task} label={task.title} iconNode={<StatusIcon {...taskStatusIconProps(task)} />} />
  </RecentPinRow>;
}

function SidebarNavigationScrollRegion({
  children,
  hasMore,
  onLoadMore,
}: {
  children: ReactNode;
  hasMore: boolean;
  onLoadMore: () => void;
}) {
  const boundaryRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const handleScroll = useScrollbarWhileScrolling();
  const loadMoreRef = useRef(onLoadMore);
  loadMoreRef.current = onLoadMore;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const boundary = boundaryRef.current;
    if (!viewport || !boundary) return;
    const measure = () => {
      const remaining = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      const overflowTop = String(viewport.scrollTop > 1);
      const overflowBottom = String(remaining > 1);
      if (boundary.dataset.overflowTop !== overflowTop) boundary.dataset.overflowTop = overflowTop;
      if (boundary.dataset.overflowBottom !== overflowBottom) boundary.dataset.overflowBottom = overflowBottom;
      if (hasMoreRef.current && viewport.scrollHeight > viewport.clientHeight && remaining <= 48) {
        loadMoreRef.current();
      }
    };
    measure();
    viewport.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => { viewport.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, []);
  return <div ref={boundaryRef} className="design-sidebar-scroll-frame">
    <div ref={scrollRef} className="design-sidebar-scroll-viewport scrollbar-while-scrolling" onScroll={handleScroll} role="region" aria-label="Sidebar shortcuts and recents" tabIndex={0}>
      <div ref={contentRef} className="design-sidebar-scroll-content">
        {children}
      </div>
    </div>
  </div>;
}

/** The navigation is a view of the existing records; it never creates a chat
 * or task just because someone visits or switches agents. */
export function CoordinatorSidebar({ children }: { children?: ReactNode }) {
  const { companyId, userId, agents, chats, session } = useAgentChatNavigation();
  const unreadChatCount = chats.data?.filter(chat => chat.isUnreadForMe).length ?? 0;
  const pinnedNavigation = usePinnedNavigation(userId);
  const pinnedTaskIds = useMemo(() => {
    if (!companyId || !session.isSuccess) return [];
    const prefix = taskPinKey(companyId, "");
    return pinnedNavigation.pins.flatMap(key => {
      if (!key.startsWith(prefix)) return [];
      const id = key.slice(prefix.length);
      return TASK_PIN_ID_PATTERN.test(id) ? [id] : [];
    });
  }, [companyId, pinnedNavigation.pins, session.isSuccess]);
  // Responsibilities (experimental) is home, named Dashboard, and leads Chat,
  // Tasks and Inbox. The classic dashboard leaves More: one Dashboard at a time.
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const showRecords = experimentalSettings?.enableRecords === true;
  const destinations = useMemo(
    () =>
      moreDestinations.filter((item) => {
        if (responsibilitiesHome && item.to === "/dashboard") return false;
        if (!showRecords && item.to === "/records") return false;
        return true;
      }),
    [responsibilitiesHome, showRecords],
  );
  const { selectedCompany } = useCompany();
  const pluginContext = { companyId, companyPrefix: selectedCompany?.issuePrefix ?? null };
  const [moreOpen, setMoreOpen] = useState(false);
  const [recentsOpen, setRecentsOpen] = useState(true);
  const moreContentRef = useRef<HTMLDivElement>(null);
  const primaryNavRef = useRef<HTMLElement>(null);
  const pendingMoreFocusRef = useRef<{ kind: "more"; to: string } | { kind: "pinned"; label: string } | null>(null);
  const {
    entries: recentTasks,
    pinnedTasks,
    hasMore: hasMoreRecentTasks,
    loadMore: loadMoreRecentTasks,
  } = useRecentTasks({ companyId: session.isSuccess ? companyId : null, userId, pinnedTaskIds });
  const { isMobile, setSidebarOpen } = useSidebar();
  // Warm opens only while the Recents list is on screen. Switching between
  // agent chat threads keeps a stable navigation key so it does not tear down
  // and re-fire a background recent-task warmup.
  const location = useLocation();
  const recentWarmupNavigationKey = useMemo(() => {
    const chatsMatch = location.pathname.match(/^(\/[^/]+)?\/chats(?:\/.*)?$/);
    return chatsMatch ? `${chatsMatch[1] ?? ""}/chats` : location.pathname;
  }, [location.pathname]);
  useRecentTaskOpenWarmup({
    companyId,
    userId,
    tasks: session.isSuccess ? recentTasks : NO_RECENT_TASKS,
    navigationKey: recentWarmupNavigationKey,
  });
  const { openNewIssue } = useDialogActions();
  const tasksPrefetchHandlers = useInboxMinePrefetchHandlers(companyId, { userId, target: "issues" });
  const chatChromeReady = useChatInitialLoadSettled();
  const attentionCount = useCoordinatorAttentionCount(companyId);
  const { data: projects } = useQuery({ ...companyProjectsQuery(companyId!), enabled: !!companyId && chatChromeReady });
  const agentList = agents.data ?? NO_AGENTS;
  const chatList = chats.data ?? NO_CHATS;
  const projectList = projects ?? NO_PROJECTS;
  const orderedPins = useMemo(() => buildPinnedNavigationItems(pinnedNavigation.pins, agentList, destinations,
    pinnedTasks, session.isSuccess ? projectList : undefined), [pinnedNavigation.pins, agentList, destinations, pinnedTasks, projectList, session.isSuccess]);
  const pinnedKeys = useMemo(() => new Set(orderedPins.map(item => item.key)), [orderedPins]);
  const unpinnedDestinations = useMemo(
    () => destinations.filter((item) => !pinnedKeys.has(item.to)),
    [destinations, pinnedKeys],
  );
  const morePinControls = useMemo<PinControls>(() => ({
    ...pinnedNavigation,
    toggle: (key: string) => {
      const index = unpinnedDestinations.findIndex((item) => item.to === key);
      if (index !== -1) {
        const nextItem = unpinnedDestinations[index + 1] ?? unpinnedDestinations[index - 1];
        pendingMoreFocusRef.current = nextItem
          ? { kind: "more", to: nextItem.to }
          : { kind: "pinned", label: unpinnedDestinations[index]!.label };
      }
      pinnedNavigation.toggle(key);
    },
  }), [pinnedNavigation, unpinnedDestinations]);
  useEffect(() => {
    if (unpinnedDestinations.length === 0) setMoreOpen(false);
  }, [unpinnedDestinations.length]);
  useLayoutEffect(() => {
    const pending = pendingMoreFocusRef.current;
    if (!pending) return;
    pendingMoreFocusRef.current = null;
    if (pending.kind === "more") {
      const target = moreContentRef.current
        ? Array.from(moreContentRef.current.querySelectorAll<HTMLElement>("[data-more-destination]"))
            .find((el) => el.dataset.moreDestination === pending.to)
        : null;
      target?.focus();
      return;
    }
    const unpinButton = primaryNavRef.current
      ? Array.from(primaryNavRef.current.querySelectorAll<HTMLButtonElement>("button[aria-label]"))
          .find((el) => el.getAttribute("aria-label") === `Unpin ${pending.label}`)
      : null;
    const pinnedLink = unpinButton?.closest(".design-sidebar-pinned-row")?.querySelector<HTMLAnchorElement>("a")
      ?? primaryNavRef.current?.querySelector<HTMLAnchorElement>("a");
    pinnedLink?.focus();
  }, [unpinnedDestinations, orderedPins]);
  // Only project IDs and activity timestamps are kept in memory. Labels and task lists
  // always come from the authorized API, scoped to the current person/company.
  const scope = `${companyId}:${userId}`;
  const [projectVisits, setProjectVisits] = useState<CoordinatorProjectVisits>({ scope, entries: {} });
  useEffect(() => {
    const ref = location.pathname.match(/\/projects\/([^/]+)/)?.[1];
    const project = projectList.find(item => item.id === ref || projectRouteRef(item) === ref);
    if (!project) return;
    setProjectVisits(previous => recordProjectRecentVisit(previous, scope, project));
  }, [location.pathname, projectList, scope]);
  const recents = useMemo(() => buildCoordinatorRecents({
    agents: agentList,
    chats: chatList,
    recentTasks,
    projects: projectList,
    projectVisits,
    scope,
    pinnedKeys,
  }), [agentList, chatList, recentTasks, projectList, projectVisits, scope, pinnedKeys]);
  const newTaskButton = <Button type="button" variant="ghost" className="design-sidebar-new-task rounded-lg" aria-label="New task" onClick={() => openNewIssue()}>
    <SquarePen aria-hidden />
    <span className="truncate">New task</span>
  </Button>;
  return <FlyoutAppearanceProvider><TruncatedTextMarqueeProvider><aside className="coordinator-sidebar design-sidebar w-full min-w-0">
    <div className="design-sidebar-brand">
      <SidebarCompanyMenu />
      <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" className="design-sidebar-search" aria-label="Global search" onClick={() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }))}><Search aria-hidden /></Button></TooltipTrigger><TooltipContent side="right">Search tasks, agents, projects</TooltipContent></Tooltip>
    </div>
    <nav ref={primaryNavRef} className="design-sidebar-navigation" aria-label="Workspace navigation">
      <div className="design-sidebar-primary design-sidebar-fixed-primary">
        {newTaskButton}
        <div className="design-sidebar-primary mt-2">
          {responsibilitiesHome && <SidebarNavItem className="design-sidebar-item" to="/responsibilities" label="Dashboard" icon={Compass} />}
          <SidebarNavItem className="design-sidebar-item" to="/chats" label="Chat" icon={MessageCircle} badge={unreadChatCount} badgeLabel="unread chats" />
          <div className="group/coordinator-new relative">
            <SidebarNavItem to="/issues" label="Tasks" icon={CircleCheck} className="design-sidebar-item pr-9" linkHandlers={tasksPrefetchHandlers} />
            <button type="button" aria-label="New task" title="New task" onClick={() => openNewIssue()}
              className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity group-hover/coordinator-new:opacity-100 group-focus-within/coordinator-new:opacity-100 pointer-coarse:opacity-100 hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"><Plus className="size-4" /></button>
          </div>
          <SidebarNavItem className="design-sidebar-item" to="/decisions" label="Inbox" icon={Inbox} badge={attentionCount} badgeLabel="decisions" />
          {experimentalSettings?.enableGoalsSidebarLink === true && <SidebarNavItem className="design-sidebar-item" to="/goals" label="Goals" icon={Target} />}
        </div>
      </div>
      <SidebarNavigationScrollRegion
        hasMore={session.isSuccess && recentsOpen && recents.length > 0 && hasMoreRecentTasks}
        onLoadMore={loadMoreRecentTasks}
      >
        <div className="design-sidebar-primary">
          {/* Plugin rows carry their own inset: sidebar pages render SidebarNavItem-style links (`mx-2 px-2`),
              so the slot wrapper uses `design-sidebar-plugin-item` (native height, type and colours) rather than
              `design-sidebar-item`, which would inset them again. Launcher buttons are full width with their own
              padding, so their wrapper also gives the row's outer margin. */}
          <PluginSlotOutlet slotTypes={["sidebar"]} context={pluginContext} className="flex flex-col gap-0.5" itemClassName="design-sidebar-plugin-item" missingBehavior="placeholder" />
          <PluginLauncherOutlet placementZones={["sidebar"]} context={pluginContext} className="flex flex-col gap-0.5" itemClassName="design-sidebar-plugin-item mx-2" />
          {orderedPins.length > 0 && <PinnedNavigationList key={`${companyId}:${userId}`} items={orderedPins} userId={userId} onReorder={pinnedNavigation.reorder} onUnpin={pinnedNavigation.toggle} />}
          {unpinnedDestinations.length > 0 && <Flyout open={moreOpen} onOpenChange={setMoreOpen}>
            <FlyoutTrigger asChild><button type="button" aria-label="More workspace pages" className="design-sidebar-item flex w-auto items-center gap-2.5 rounded-lg py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring"><MoreHorizontal className="size-4 shrink-0" /><span>More</span></button></FlyoutTrigger>
            <FlyoutContent ref={moreContentRef} tabIndex={-1} onOpenAutoFocus={(event) => { event.preventDefault(); moreContentRef.current?.focus(); }} side={isMobile ? "bottom" : "right"} align="start" className="w-56 p-1" aria-label="More workspace pages">
              {unpinnedDestinations.map(({ label, to, icon: Icon, group }, index) => <div key={to}>
                  {index > 0 && unpinnedDestinations[index - 1]!.group !== group ? <div role="separator" className="my-1 border-t border-border" /> : null}
                  <div className="group/navigation-pin relative flex items-center rounded-sm transition-colors hover:bg-accent">
                    <Link to={to} data-more-destination={to} onClick={() => { setMoreOpen(false); if (isMobile) setSidebarOpen(false); }} className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 pr-10 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <Icon className="size-4 shrink-0 text-muted-foreground" />{label}
                    </Link>
                    <NavigationPinButton pinKey={to} label={label} pins={morePinControls} className="absolute right-0.5 top-1/2 size-8 -translate-y-1/2 rounded-sm opacity-0 transition-opacity group-hover/navigation-pin:opacity-100 group-focus-within/navigation-pin:opacity-100 pointer-coarse:opacity-100" />
                  </div>
                </div>)}
            </FlyoutContent>
          </Flyout>}
        </div>
        {pinnedNavigation.error && <p role="alert" className="px-4 py-2 text-xs text-destructive">{pinnedNavigation.error}</p>}
        {session.isSuccess && recents.length > 0 && <div className="design-sidebar-recents"><SidebarSection label="Recents" collapsible={{ open: recentsOpen, onOpenChange: setRecentsOpen }}>
          <div className="design-sidebar-recent-content" role="region" aria-label="Recents">
          {recents.map(item => item.kind === "task"
            ? <RecentTaskPinRow key={`${scope}:${item.id}`} task={item.task} pins={pinnedNavigation} />
            : item.kind === "chat"
              ? <RecentPinRow key={item.id} pinKey={agentChatPinKey(item.agent.companyId, item.agent.id)} label={item.agent.name} pins={pinnedNavigation}>
                  <SidebarNavItem className="design-sidebar-item" to={`/chats/${encodeURIComponent(agentRouteRef(item.agent))}`} label={item.agent.name} iconNode={<AgentAvatar agent={item.agent} size={uiRefresh ? 24 : 16} />} />
                </RecentPinRow>
              : <SidebarProjectTasks key={`${scope}:${item.id}`} project={item.project} userId={userId}
                  renderTask={task => <RecentTaskPinRow task={task} pins={pinnedNavigation} />}
                  renderRow={toggle => <RecentPinRow pinKey={projectPinKey(item.project)} label={item.project.name} pins={pinnedNavigation}>
                    {toggle}
                  </RecentPinRow>} />)}
          {hasMoreRecentTasks && (
            <button
              type="button"
              onClick={loadMoreRecentTasks}
              className="design-sidebar-item w-full text-left text-xs text-muted-foreground hover:text-foreground"
            >
              Show more
            </button>
          )}
          </div>
        </SidebarSection></div>}
        {children}
        <PluginSlotOutlet slotTypes={["sidebarPanel"]} context={pluginContext} className="flex flex-col gap-3 px-3" itemClassName="rounded-lg border border-border p-3" missingBehavior="placeholder" />
      </SidebarNavigationScrollRegion>
    </nav>
  </aside></TruncatedTextMarqueeProvider></FlyoutAppearanceProvider>;
}
