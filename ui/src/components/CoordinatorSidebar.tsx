import { rollUpWorkStatus, useWorkStatus } from "@/context/WorkStatusContext";
import { WorkStatusIndicator } from "./WorkStatusIndicator";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Inbox, BookOpen, Boxes, ChartNoAxesColumn, CircleCheck, Compass, Folder, History, House, MessageCircle, MessagesSquare, MoreHorizontal, Network, Plus, Repeat, RotateCcw, Search, Settings, ShieldCheck, SquarePen, Unplug, UsersRound, type LucideIcon } from "lucide-react";
import type { Agent, IssueSummary, Project } from "@paperclipai/shared";
import { useApprovalQueue } from "@/hooks/useApprovalQueue";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useRecentTasks } from "@/hooks/useRecentTasks";
import { useRecentTaskOpenWarmup } from "@/hooks/useRecentTaskOpenWarmup";
import { projectPinKey, usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { useNewSession } from "@/hooks/useNewSession";
import { useDialogActions } from "@/context/DialogContext";
import { useSidebar } from "@/context/SidebarContext";
import { queryKeys } from "@/lib/queryKeys";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { Link, useLocation } from "@/lib/router";
import { agentRouteRef, projectRouteRef } from "@/lib/utils";
import { SidebarCompanyMenu } from "./SidebarCompanyMenu";
import { Kbd } from "./Kbd";
import { HotkeyTooltip } from "./HotkeyTooltip";
import { commandMenuKeys, navShortcutKeys, NEW_SESSION_ARIA_SHORTCUT, newSessionKeys } from "@/lib/nav-shortcuts";
import { openCommandMenu } from "./SidebarRail";
import { SidebarNavItem } from "./SidebarNavItem";
import { useRetroPendingCount } from "./RetrosNavItem";
import { RecentTaskNavItem, recentTaskPathRef } from "./RecentTaskNavItem";
import { SidebarSection } from "./SidebarSection";
import { TruncatedTextMarqueeProvider } from "./TruncatedText";
import { useScrollbarWhileScrolling } from "./side-panel/use-scrollbar-while-scrolling";
import { Flyout, FlyoutContent, FlyoutTrigger, FlyoutAppearanceProvider } from "./ui/flyout";
import { Button } from "./ui/button";
import { StatusIcon } from "./StatusIcon";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { AgentAvatar } from "./AgentAvatar";
import { agentChatPinKey } from "./AgentChatPin";
import { PinnedNavigationList, type PinnedNavigationItem } from "./PinnedNavigationList";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { NavigationPinButton, type PinControls } from "./NavigationPinButton";
import { SidebarProjectTasks } from "./SidebarProjectTasks";
import { SidebarCustomization, useSidebarCustomization, type SidebarDestination } from "./SidebarCustomization";
import { sidebarPlacement } from "@/lib/sidebar-visibility";

const NO_RECENT_TASKS: never[] = [];
const TASK_PIN_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const taskPinKey = (companyId: string, id: string) => `task:${companyId}:${id}`;

/** The More menu, in groups: the work itself, the agent team, then admin. */
const moreDestinations: readonly SidebarDestination[] = [
  { label: "Search", to: "/search", icon: Search, group: "work" },
  { label: "Projects", to: "/projects", icon: Folder, group: "work", shortcut: "projects" },
  { label: "Rooms", to: "/rooms", icon: UsersRound, group: "work" },
  { label: "Loops", to: "/routines", icon: Repeat, group: "work", shortcut: "loops" },
  { label: "Files", to: "/artifacts", icon: Boxes, group: "work", shortcut: "files" },
  { label: "Retros", to: "/retros", icon: RotateCcw, group: "work" },
  { label: "All agents", to: "/agents/all", icon: Network, group: "org", shortcut: "agents" },
  { label: "Skills", to: "/skills", icon: Boxes, group: "org" },
  { label: "Plugins", to: "/apps", icon: Unplug, group: "org" },
  { label: "Audit", to: "/activity", icon: History, group: "admin" },
  { label: "Settings", to: "/settings", icon: Settings, group: "admin" },
];

const casesDestination: SidebarDestination = { label: "Cases", to: "/cases", icon: Boxes, group: "work" };

/** Cases (experimental) joins the work group, after Files. */
function withCases(destinations: readonly SidebarDestination[]): SidebarDestination[] {
  const lastWork = destinations.map(item => item.group).lastIndexOf("work");
  return [...destinations.slice(0, lastWork + 1), casesDestination, ...destinations.slice(lastWork + 1)];
}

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
    if (keys.has(key)) items.set(key, { key, to: `/chats/${encodeURIComponent(agentRouteRef(agent))}`, label: agent.name, icon: <AgentAvatar agent={agent} size={16} /> });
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
  const { forIssue } = useWorkStatus();
  return <RecentPinRow pinKey={taskPinKey(task.companyId, task.id)} label={task.title} pins={pins}>
    <RecentTaskNavItem className="design-sidebar-item" task={task} label={task.title} status={forIssue(task)} iconNode={<StatusIcon {...taskStatusIconProps(task)} />} />
  </RecentPinRow>;
}

function RecentNavigationList({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const handleScroll = useScrollbarWhileScrolling();
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const measure = () => {
      viewport.dataset.overflowTop = String(viewport.scrollTop > 1);
      viewport.dataset.overflowBottom = String(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 1);
    };
    measure();
    viewport.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => { viewport.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, []);
  return <div ref={scrollRef} className="design-sidebar-recent-list scrollbar-while-scrolling" onScroll={handleScroll} role="region" aria-label="Recents" tabIndex={0}>
    <div ref={contentRef} className="design-sidebar-recent-content">{children}</div>
  </div>;
}

/** The navigation is a view of the existing records; it never creates a chat
 * or task just because someone visits or switches agents. */
export function CoordinatorSidebar({ children }: { children?: ReactNode }) {
  const { companyId, userId, agents, chats, session } = useAgentChatNavigation();
  const work = useWorkStatus();
  const pendingApprovals = useApprovalQueue(companyId).entries.length;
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
  const { data: experimental } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  // Responsibilities (experimental) is its own page beside Overview; Home is
  // always the task composer.
  const { enabled: showResponsibilities } = useResponsibilitiesEnabled();
  const destinations = useMemo(
    () => (experimental?.enableCases ? withCases(moreDestinations) : moreDestinations),
    [experimental?.enableCases],
  );
  const pendingRetros = useRetroPendingCount();
  const [moreOpen, setMoreOpen] = useState(false);
  const [customizationOpen, setCustomizationOpen] = useState(false);
  const customization = useSidebarCustomization();
  const [recentsOpen, setRecentsOpen] = useState(true);
  const moreContentRef = useRef<HTMLDivElement>(null);
  const { entries: recentTasks, pinnedTasks } = useRecentTasks({ companyId, userId, pinnedTaskIds });
  const { isMobile, setSidebarOpen } = useSidebar();
  // Warm opens only while the Recents list is on screen.
  const location = useLocation();
  useRecentTaskOpenWarmup({ companyId, userId, tasks: session.isSuccess ? recentTasks : NO_RECENT_TASKS, navigationKey: location.pathname });
  const { openNewIssue } = useDialogActions();
  const openNewSession = useNewSession();
  const attentionCount = useCoordinatorAttentionCount(companyId);
  const { data: projects } = useQuery({ ...companyProjectsQuery(companyId!), enabled: !!companyId });
  const orderedPins = useMemo(() => buildPinnedNavigationItems(pinnedNavigation.pins, agents.data ?? [], destinations,
    pinnedTasks, session.isSuccess ? projects : undefined), [pinnedNavigation.pins, agents.data, destinations, pinnedTasks, projects, session.isSuccess]);
  // Only project IDs and visit times are kept in memory. Labels and task lists
  // always come from the authorized API, scoped to the current person/company.
  const scope = `${companyId}:${userId}`;
  const [projectVisits, setProjectVisits] = useState<{ scope: string; entries: Record<string, number> }>({ scope, entries: {} });
  useEffect(() => {
    const ref = location.pathname.match(/\/projects\/([^/]+)/)?.[1];
    const project = projects?.find(item => item.id === ref || projectRouteRef(item) === ref);
    if (!project) return;
    setProjectVisits(previous => ({ scope, entries: { ...(previous.scope === scope ? previous.entries : {}), [project.id]: Date.now() } }));
  }, [location.pathname, projects, scope]);
  const recents = useMemo(() => {
    const roster = new Map((agents.data ?? []).map(agent => [agent.id, agent]));
    const taskRows = recentTasks.map(task => ({ kind: "task" as const, id: task.id, time: task.recordedAt, task }));
    const chatRows = (chats.data ?? []).flatMap(chat => {
      const agent = chat.conversationAgentId ? roster.get(chat.conversationAgentId) : null;
      return agent ? [{ kind: "chat" as const, id: chat.id, time: new Date(chat.updatedAt).getTime(), agent }] : [];
    });
    const projectRows = (projects ?? []).flatMap(project => projectVisits.scope === scope && projectVisits.entries[project.id]
      ? [{ kind: "project" as const, id: project.id, time: projectVisits.entries[project.id]!, project }] : []);
    return [...taskRows, ...chatRows, ...projectRows].sort((a, b) => b.time - a.time);
  }, [agents.data, chats.data, recentTasks, projects, projectVisits, scope]);
  const recentStatus = useMemo(() => rollUpWorkStatus(recents.map(item => {
    if (item.kind === "task") return work.forIssue(item.task);
    // Count the chat itself here. Its agent row also summarizes other sessions.
    if (item.kind === "chat") return work.forIssue({ id: item.id });
    return work.forProject(item.id);
  })), [recents, work]);
  const navItems: SidebarDestination[] = [
    { to: "/home", label: "Home", shortcut: "home", icon: House, group: "main" },
    { to: "/inbox/mine", label: "Inbox", shortcut: "inbox", icon: Inbox, group: "main", badge: attentionCount, badgeLabel: "decisions" },
    { to: "/approvals", label: "Approvals", shortcut: "approvals", icon: ShieldCheck, group: "main", badge: pendingApprovals, badgeLabel: "pending approvals" },
    { to: "/issues", label: "Tasks", shortcut: "tasks", icon: CircleCheck, group: "main" },
    { to: "/chats", label: "Agents", shortcut: "chats", icon: MessageCircle, group: "main", badge: work.agentTotal.needsAttention, badgeLabel: "need attention" },
    { to: "/sessions", label: "Sessions", shortcut: "sessions", icon: MessagesSquare, group: "main", badge: work.sessionTotal.needsAttention, badgeLabel: "need attention" },
    ...(showResponsibilities ? [{ to: "/responsibilities", label: "Responsibilities", icon: Compass, group: "main" as const }] : []),
    { to: "/wiki", label: "Wiki", icon: BookOpen, group: "main" },
    { to: "/overview", label: "Overview", shortcut: "overview", icon: ChartNoAxesColumn, group: "main" },
    ...destinations.map(item => item.to === "/retros" ? { ...item, badge: pendingRetros, badgeLabel: "to review" } : item),
  ];
  const { badgeStyle, visibility } = customization.preferences;
  const placement = (item: SidebarDestination) => sidebarPlacement(item.group === "main" ? "always" : "more", visibility[item.to], item.badge);
  const navStatus = (to: string) => to === "/chats" ? work.agentTotal : to === "/sessions" ? work.sessionTotal : undefined;
  const visibleItems = navItems.filter(item => placement(item) === "sidebar");
  const overflowItems = navItems.filter(item => placement(item) === "more");
  const newSessionButton = <Button type="button" variant="ghost" className="design-sidebar-new-task rounded-lg" aria-keyshortcuts={NEW_SESSION_ARIA_SHORTCUT} onClick={openNewSession}>
    <SquarePen aria-hidden />
    <span className="truncate">New session</span>
    <Kbd reveal keys={newSessionKeys()} />
  </Button>;
  return <FlyoutAppearanceProvider><TruncatedTextMarqueeProvider><aside className="coordinator-sidebar design-sidebar w-full">
    <div className="design-sidebar-brand">
      <SidebarCompanyMenu showChevron={false} />
      <HotkeyTooltip label="Search tasks, agents, projects" keys={commandMenuKeys()}><Button variant="ghost" size="icon-sm" className="design-sidebar-search" aria-label="Global search" onClick={openCommandMenu}><Search aria-hidden /></Button></HotkeyTooltip>
    </div>
    <nav className="design-sidebar-navigation" aria-label="Workspace navigation">
      <div className="design-sidebar-primary">
        {newSessionButton}
        <div className="design-sidebar-primary my-2">
          {visibleItems.map(({ to, label, icon, shortcut, badge, badgeLabel }) => {
            const status = navStatus(to);
            const row = <SidebarNavItem key={to} to={to} label={label} icon={icon}
              className={to === "/issues" ? "design-sidebar-item pr-9" : "design-sidebar-item"}
              active={to === "/inbox/mine" ? /\/inbox(\/|$)/.test(location.pathname) : undefined}
              shortcut={shortcut ? navShortcutKeys(shortcut) : undefined} badge={status ? undefined : badge} badgeLabel={badgeLabel} badgeStyle={badgeStyle}
              statusIndicator={status && <WorkStatusIndicator status={status} dot={badgeStyle === "dot"} />} />;
            if (to !== "/issues") return row;
            return <div key={to} className="group/coordinator-new relative">
              {row}
              <button type="button" aria-label="New task" title="New task" onClick={() => openNewIssue()}
                className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity group-hover/coordinator-new:opacity-100 group-focus-within/coordinator-new:opacity-100 pointer-coarse:opacity-100 hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"><Plus className="size-4" /></button>
            </div>;
          })}
          {orderedPins.length > 0 && <PinnedNavigationList key={`${companyId}:${userId}`} items={orderedPins} userId={userId} onReorder={pinnedNavigation.reorder} onUnpin={pinnedNavigation.toggle} />}
        </div>
        <Flyout open={moreOpen} onOpenChange={setMoreOpen}>
          <FlyoutTrigger asChild><button type="button" aria-label="More workspace pages" className="design-sidebar-item flex w-auto items-center gap-2.5 rounded-lg py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring"><MoreHorizontal className="size-4 shrink-0" /><span>More</span></button></FlyoutTrigger>
          <FlyoutContent ref={moreContentRef} tabIndex={-1} onOpenAutoFocus={(event) => { event.preventDefault(); moreContentRef.current?.focus(); }} side={isMobile ? "bottom" : "right"} align="start" className="w-56 p-1" aria-label="More workspace pages">
            {overflowItems.map(({ label, to, icon: Icon, group, shortcut, badge, badgeLabel }, index) => <div key={to}>
                {index > 0 && overflowItems[index - 1]!.group !== group ? <div role="separator" className="my-1 border-t border-border" /> : null}
                <div className="group/navigation-pin relative flex items-center rounded-sm transition-colors hover:bg-accent">
                  <Link to={to} onClick={() => { setMoreOpen(false); if (isMobile) setSidebarOpen(false); }} className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 pr-10 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Icon className="size-4 shrink-0 text-muted-foreground" />{label}
                    {shortcut && <Kbd reveal keys={navShortcutKeys(shortcut)} />}
                    {navStatus(to) ? <WorkStatusIndicator status={navStatus(to)!} dot={badgeStyle === "dot"} /> : !!badge && <span className="ml-auto whitespace-nowrap text-xs text-muted-foreground" aria-label={`${badge} ${badgeLabel}`}>
                      {badgeStyle === "dot" ? <span className="block size-1.5 rounded-full bg-current" aria-hidden />
                        : to === "/retros" ? `${badge} to review` : badge}
                    </span>}
                  </Link>
                  <NavigationPinButton pinKey={to} label={label} pins={pinnedNavigation} className="absolute right-0.5 top-1/2 size-8 -translate-y-1/2 rounded-sm opacity-0 transition-opacity group-hover/navigation-pin:opacity-100 group-focus-within/navigation-pin:opacity-100 pointer-coarse:opacity-100" />
                </div>
              </div>)}
            {overflowItems.length > 0 && <div role="separator" className="my-1 border-t border-border" />}
            <button type="button" onClick={() => { setMoreOpen(false); setCustomizationOpen(true); }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
              <Settings className="size-4 text-muted-foreground" aria-hidden />Customize sidebar...
            </button>
          </FlyoutContent>
        </Flyout>
      </div>
      <SidebarCustomization open={customizationOpen} onOpenChange={setCustomizationOpen} destinations={navItems} {...customization} />
      {pinnedNavigation.error && <p role="alert" className="px-4 py-2 text-xs text-destructive">{pinnedNavigation.error}</p>}
      {session.isSuccess && recents.length > 0 && <div className="design-sidebar-recents"><SidebarSection label="Recents" status={<WorkStatusIndicator status={recentStatus} dot={badgeStyle === "dot"} />} collapsible={{ open: recentsOpen, onOpenChange: setRecentsOpen }}>
        <RecentNavigationList>
        {recents.map(item => item.kind === "task"
          ? <RecentTaskPinRow key={`${scope}:${item.id}`} task={item.task} pins={pinnedNavigation} />
          : item.kind === "chat"
            ? <RecentPinRow key={item.id} pinKey={agentChatPinKey(item.agent.companyId, item.agent.id)} label={item.agent.name} pins={pinnedNavigation}>
                <SidebarNavItem className="design-sidebar-item" to={`/chats/${encodeURIComponent(agentRouteRef(item.agent))}`} label={item.agent.name} iconNode={<AgentAvatar agent={item.agent} size={16} />}
                  statusIndicator={<WorkStatusIndicator status={work.forAgent(item.agent)} dot={badgeStyle === "dot"} />} />
              </RecentPinRow>
            : <SidebarProjectTasks key={`${scope}:${item.id}`} project={item.project} userId={userId}
                renderTask={task => <RecentTaskPinRow task={task} pins={pinnedNavigation} />}
                renderRow={toggle => <RecentPinRow pinKey={projectPinKey(item.project)} label={item.project.name} pins={pinnedNavigation}>
                  {toggle}
                </RecentPinRow>} />)}
        </RecentNavigationList>
      </SidebarSection></div>}
      {children}
    </nav>
  </aside></TruncatedTextMarqueeProvider></FlyoutAppearanceProvider>;
}
