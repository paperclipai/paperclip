import { closePane, openFreshPane, sessionPanesStore } from "@/lib/session-panes";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import {
  MessagesSquare,
  ArrowRight,
  Bot,
  ChartNoAxesColumn,
  CircleCheck,
  Compass,
  Cpu,
  DollarSign,
  Download,
  FileCode2,
  FlaskConical,
  FolderPlus,
  Hexagon,
  History,
  Inbox,
  KeyRound,
  LayoutDashboard,
  Library,
  Link2,
  ScrollText,
  MessageCircle,
  MessageSquareText,
  Moon,
  MonitorCog,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  Plus,
  Puzzle,
  Repeat,
  Search,
  Shield,
  SlidersHorizontal,
  SquarePen,
  Stamp,
  Sun,
  Target,
  Timer,
  Upload,
  UserRoundPen,
  Users,
  UsersRound,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import { AgentAvatar } from "@/components/AgentAvatar";
import { StatusIcon } from "@/components/StatusIcon";
import { recentTaskPathRef } from "@/components/RecentTaskNavItem";
import { openFeedbackDialog } from "@/components/FeedbackDialog";
import { Kbd } from "@/components/Kbd";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useRecentTasks } from "@/hooks/useRecentTasks";
import { useSidebarRail } from "@/hooks/useSidebarRail";
import { useLocation, useNavigate } from "@/lib/router";
import { INSTANCE_SETTINGS_PATH_PREFIX } from "@/lib/instance-settings";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { taskStatusIconProps, taskStatusLabel } from "@/lib/task-status-presentation";
import {
  paletteRecentsKey,
  pushPaletteRecent,
  readPaletteRecents,
  scorePaletteEntry,
  splitByRanges,
  tokenizeQuery,
  type MatchRange,
} from "@/lib/command-palette-search";
import { AGENT_DETAIL_NAVIGATION, agentDetailHref } from "@/pages/agent-detail-navigation";
import { cn } from "@/lib/utils";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { useTheme } from "../context/ThemeContext";
import { useOptionalToastActions } from "../context/ToastContext";
import { issuesApi } from "../api/issues";
import { authApi } from "../api/auth";
import { agentsApi } from "../api/agents";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import { agentRouteRef, agentUrl, projectUrl } from "../lib/utils";
import {
  buildSearchPathFromQuery,
  parseSearchQuery,
  type SearchQueryParserContext,
} from "../lib/search-query-parser";
import {
  NEW_TASK_KEYS,
  sidebarToggleKeys,
  modKeyLabel,
  navShortcutKeys,
  resolveNavShortcutPath,
} from "../lib/nav-shortcuts";

export function buildFullSearchPath(query: string, context: SearchQueryParserContext = {}) {
  return buildSearchPathFromQuery(query, context);
}

const ISSUE_DETAIL_PATH_RE = /\/issues\/[^/?#]+(?:$|\?|#|\/)/;

function isOnIssueDetail(pathname: string): boolean {
  return ISSUE_DETAIL_PATH_RE.test(pathname);
}

type GroupKey = "recent" | "actions" | "goto" | "agents" | "agentPages" | "projects" | "tasks";

const GROUP_LABEL: Record<GroupKey, string> = {
  recent: "Recent",
  actions: "Actions",
  goto: "Go to",
  agents: "Agents",
  agentPages: "Agent pages",
  projects: "Projects",
  tasks: "Tasks",
};

/** How many rows each group may show while searching. */
const SEARCH_GROUP_CAP: Record<GroupKey, number> = {
  recent: 0,
  actions: 4,
  goto: 6,
  agents: 5,
  agentPages: 6,
  projects: 4,
  tasks: 7,
};

/** Tie-breakers between groups: a page named like the query beats a task that mentions it. */
const GROUP_BOOST: Record<GroupKey, number> = {
  recent: 0,
  actions: 4,
  goto: 8,
  agents: 6,
  agentPages: 0,
  projects: 2,
  tasks: 0,
};

const SEARCH_ALL_VALUE = "search-all";
const TASK_SEARCH_LIMIT = 12;

interface PaletteFact {
  label: string;
  value: string;
}

interface PaletteEntry {
  id: string;
  group: GroupKey;
  title: string;
  /** Muted "where" text: the agent for an agent page, the area for a setting. */
  context?: string;
  /** Show the context before the title ("Chief of Staff › Runs") instead of after it. */
  contextFirst?: boolean;
  keywords?: string[];
  icon?: LucideIcon;
  leading?: ReactNode;
  /** Hotkey shown as keycaps, e.g. ["G", "I"]. */
  keys?: readonly string[];
  /** Small label on the right of the row, such as "Paused". */
  badge?: string;
  kind: string;
  description?: string;
  facts?: PaletteFact[];
  /** Only offered once the person types, so the empty palette stays short. */
  searchOnly?: boolean;
  /** Remembered in Recent when picked. */
  remember?: boolean;
  /** Fixed score for rows the server matched on text we can't see (task descriptions). */
  fallbackScore?: number;
  run: () => void;
}

type PaletteTask = Parameters<typeof taskStatusIconProps>[0] & {
  id: string;
  title: string;
  identifier: string | null;
  assigneeAgentId?: string | null;
};

interface RankedEntry {
  entry: PaletteEntry;
  score: number;
  titleRanges: MatchRange[];
  contextRanges: MatchRange[];
}

interface RankedGroup {
  key: GroupKey;
  rows: RankedEntry[];
}

function unranked(entry: PaletteEntry): RankedEntry {
  return { entry, score: 0, titleRanges: [], contextRanges: [] };
}

function humanize(value: string | null | undefined) {
  if (!value) return null;
  return value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function Highlight({
  text,
  ranges,
  className,
  matchClassName = "font-semibold text-foreground",
}: {
  text: string;
  ranges: MatchRange[];
  className?: string;
  matchClassName?: string;
}) {
  return (
    <span className={className}>
      {splitByRanges(text, ranges).map((part, index) =>
        part.match ? (
          <span key={index} className={matchClassName}>
            {part.text}
          </span>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  );
}

function Keycap({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border px-1 font-mono text-(length:--text-micro) font-medium leading-none text-(--rf-ink-3)",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const toast = useOptionalToastActions();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { openNewIssue, openNewAgent, openNewProject } = useDialogActions();
  const { isMobile, setSidebarOpen } = useSidebar();
  const { collapsed: sidebarCollapsed, toggleCollapsed: toggleSidebarCollapsed } = useSidebarRail();
  const { theme, toggleTheme } = useTheme();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const isCloud = Boolean(useCloudInstance());
  const searchQuery = query.trim();
  const searching = searchQuery.length > 0;
  const onIssueDetail = isOnIssueDetail(location.pathname);
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const { enabled: responsibilitiesEnabled } = useResponsibilitiesEnabled();
  const fileViewerEnabled = experimentalSettings?.enableExperimentalFileViewer === true;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((current) => !current);
        if (isMobile) setSidebarOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isMobile, setSidebarOpen]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const { data: agents = [] } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: projects = [] } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: labels = [] } = useQuery({
    queryKey: queryKeys.issues.labels(selectedCompanyId!),
    queryFn: () => issuesApi.listLabels(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: open,
  });

  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;
  const recentsKey = selectedCompanyId ? paletteRecentsKey(selectedCompanyId, currentUserId) : null;
  const { entries: recentTasks } = useRecentTasks({ companyId: selectedCompanyId, userId: currentUserId });

  useEffect(() => {
    if (open && recentsKey) setRecentIds(readPaletteRecents(recentsKey));
  }, [open, recentsKey]);

  const parserContext = useMemo<SearchQueryParserContext>(() => ({
    currentUserId,
    agents,
    projects,
    labels,
  }), [agents, currentUserId, labels, projects]);
  const parsedQuery = useMemo(() => parseSearchQuery(query, parserContext), [parserContext, query]);
  const taskSearchText = parsedQuery.query.trim();

  // Wait for a short pause in typing before asking the server for tasks; the
  // pages, settings and agents above rank instantly on the client meanwhile.
  const [debouncedTaskSearch, setDebouncedTaskSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedTaskSearch(taskSearchText), 120);
    return () => window.clearTimeout(timer);
  }, [taskSearchText]);

  const { data: searchedIssues = [] } = useQuery({
    queryKey: queryKeys.issues.search(selectedCompanyId!, debouncedTaskSearch, undefined, TASK_SEARCH_LIMIT),
    queryFn: () =>
      issuesApi.list(selectedCompanyId!, { q: debouncedTaskSearch, limit: TASK_SEARCH_LIMIT, includeRoutineExecutions: true }),
    enabled: !!selectedCompanyId && open && debouncedTaskSearch.length > 0,
    placeholderData: keepPreviousData,
  });

  const close = useCallback(() => setOpen(false), []);

  const go = useCallback((path: string) => {
    setOpen(false);
    navigate(path);
  }, [navigate]);

  const goFullSearch = useCallback(() => {
    go(buildFullSearchPath(searchQuery, parserContext));
  }, [go, parserContext, searchQuery]);

  const pauseResume = useMutation({
    mutationFn: ({ agent, action }: { agent: Agent; action: "pause" | "resume" }) =>
      action === "pause"
        ? agentsApi.pause(agent.id, selectedCompanyId ?? undefined)
        : agentsApi.resume(agent.id, selectedCompanyId ?? undefined),
    onSuccess: async (_result, { agent, action }) => {
      if (selectedCompanyId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId) });
      }
      toast?.pushToast({ title: action === "pause" ? `${agent.name} is paused` : `${agent.name} is running again`, tone: "success" });
    },
    onError: (_error, { agent, action }) => {
      toast?.pushToast({ title: `Couldn't ${action} ${agent.name}`, tone: "error" });
    },
  });

  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const staticEntries = useMemo<PaletteEntry[]>(() => {
    const entries: PaletteEntry[] = [];
    const page = (
      id: string,
      title: string,
      path: string,
      icon: LucideIcon,
      options: Partial<PaletteEntry> = {},
    ) => {
      entries.push({
        id: `page:${id}`,
        group: "goto",
        title,
        icon,
        kind: "Page",
        remember: true,
        facts: [{ label: "Opens", value: path }],
        run: () => go(path),
        ...options,
      });
    };
    const setting = (
      id: string,
      title: string,
      path: string,
      icon: LucideIcon,
      keywords: string[],
      description: string,
      options: Partial<PaletteEntry> = {},
    ) => {
      entries.push({
        id: `setting:${id}`,
        group: "goto",
        title,
        context: "Settings",
        keywords: ["settings", "preferences", ...keywords],
        icon,
        kind: "Setting",
        description,
        remember: true,
        searchOnly: true,
        facts: [{ label: "Opens", value: path }],
        run: () => go(path),
        ...options,
      });
    };
    const showSetting = (key: string) => !hiddenSettings.has(key);

    // Actions
    entries.push({
      id: "action:new-task",
      group: "actions",
      title: "New task",
      keywords: ["create task", "add issue", "new issue", "todo", "ticket"],
      icon: SquarePen,
      keys: NEW_TASK_KEYS,
      kind: "Action",
      description: "Opens the new task form.",
      run: () => {
        close();
        openNewIssue();
      },
    });
    if (onIssueDetail && fileViewerEnabled) {
      entries.push({
        id: "action:open-file",
        group: "actions",
        title: "Open a file in this task",
        keywords: ["file viewer", "code", "attachment"],
        icon: FileCode2,
        keys: ["G", "F"],
        kind: "Action",
        description: "Opens the file viewer for the task on screen.",
        run: () => {
          close();
          window.dispatchEvent(new CustomEvent("paperclip:open-file-viewer"));
        },
      });
    }
    entries.push({
      id: "action:new-agent",
      group: "actions",
      title: "New agent",
      keywords: ["hire", "create agent", "add agent", "employee", "bot"],
      icon: Plus,
      kind: "Action",
      description: "Opens the form to hire a new agent.",
      run: () => {
        close();
        openNewAgent();
      },
    });
    entries.push({
      id: "action:new-project",
      group: "actions",
      title: "New project",
      keywords: ["create project", "add project"],
      icon: FolderPlus,
      kind: "Action",
      description: "Opens the new project form.",
      run: () => {
        close();
        openNewProject();
      },
    });
    entries.push({
      id: "action:toggle-theme",
      group: "actions",
      title: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      keywords: ["theme", "dark mode", "light mode", "appearance", "colors"],
      icon: theme === "dark" ? Sun : Moon,
      kind: "Action",
      description: "Changes the theme on this device. Pick it again to switch back.",
      run: () => {
        close();
        toggleTheme();
      },
    });
    entries.push({
      id: "action:send-feedback",
      group: "actions",
      title: "Send feedback",
      keywords: ["feedback", "bug", "report", "linear", "issue"],
      icon: MessageSquareText,
      keys: [modKeyLabel(), "⇧", "F"],
      kind: "Action",
      description: "Opens the feedback box. It files a Linear issue with this page's link.",
      run: () => {
        close();
        openFeedbackDialog();
      },
    });
    if (!isMobile) {
      entries.push({
        id: "action:new-session-pane",
        group: "actions",
        title: "New session pane",
        keywords: ["sessions", "pane", "split", "tile", "new chat"],
        icon: MessagesSquare,
        keys: [modKeyLabel(), "T"],
        kind: "Action",
        description: "Opens a blank session beside the ones you have open.",
        run: () => {
          close();
          sessionPanesStore.update(openFreshPane);
          go("/sessions");
        },
      });
      if (sessionPanesStore.get().panes.length > 1) entries.push({
        id: "action:close-session-pane",
        group: "actions",
        title: "Close session pane",
        keywords: ["sessions", "pane", "close"],
        icon: MessagesSquare,
        keys: [modKeyLabel(), "W"],
        kind: "Action",
        description: "Closes the focused session pane.",
        searchOnly: true,
        run: () => {
          close();
          sessionPanesStore.update((state) => closePane(state));
          const next = sessionPanesStore.get();
          const ref = next.panes.find((pane) => pane.id === next.focusedId)?.ref;
          go(ref ? `/sessions/${encodeURIComponent(ref)}` : "/sessions");
        },
      });
      entries.push({
        id: "action:toggle-sidebar",
        group: "actions",
        title: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
        keywords: ["sidebar", "rail", "navigation", "collapse", "expand"],
        icon: sidebarCollapsed ? PanelLeftOpen : PanelLeftClose,
        keys: sidebarToggleKeys(),
        kind: "Action",
        description: "Shrinks the sidebar to an icon rail, or opens it again.",
        searchOnly: true,
        run: () => {
          close();
          toggleSidebarCollapsed();
        },
      });
    }

    // Pages
    if (responsibilitiesEnabled) {
      page("dashboard", "Dashboard", "/responsibilities", Compass, { keywords: ["home", "responsibilities"], keys: navShortcutKeys("home") });
    } else {
      page("dashboard", "Dashboard", resolveNavShortcutPath("home"), LayoutDashboard, { keywords: ["home"], keys: navShortcutKeys("home") });
    }
    page("inbox", "Inbox", "/decisions", Inbox, {
      keywords: ["decisions", "approvals", "needs me", "attention", "notifications"],
      description: "What's waiting on you: decisions, approvals and questions from agents.",
      keys: navShortcutKeys("inbox"),
    });
    if (combinedInboxTasksEnabled) {
      page("my-work", "My work", "/issues?view=mine", Inbox, { keywords: ["assigned to me", "mine"] });
    }
    page("chat", "Agents", "/chats", MessageCircle, { keywords: ["chat", "messages", "conversations", "dm", "talk"], keys: navShortcutKeys("chats") });
    page("sessions", "Sessions", "/sessions", MessagesSquare, { keywords: ["threads", "work", "conversations", "craft"], keys: navShortcutKeys("sessions") });
    page("rooms", "Rooms", "/rooms", UsersRound, { keywords: ["group chat", "multi-agent", "channels"], searchOnly: true });
    page("tasks", "Tasks", "/issues", CircleCheck, { keywords: ["issues", "tickets", "todo", "board"], keys: navShortcutKeys("tasks") });
    page("projects", "Projects", "/projects", Hexagon, { keywords: ["bets", "cycles"], keys: navShortcutKeys("projects") });
    page("overview", "Overview", resolveNavShortcutPath("overview"), ChartNoAxesColumn, { keywords: ["summary", "status", "health"], keys: navShortcutKeys("overview") });
    page("goals", "Goals", "/goals", Target, { keywords: ["objectives", "okrs"], searchOnly: true });
    page("agents", "All agents", "/agents/all", Bot, { keywords: ["team", "org chart", "employees", "bots"], keys: navShortcutKeys("agents") });
    page("routines", "Loops", "/routines", Repeat, { keywords: ["routines", "schedules", "recurring", "cron"], keys: navShortcutKeys("loops") });
    page("artifacts", "Files", "/artifacts", Package, { keywords: ["artifacts", "documents", "outputs", "deliverables"], keys: navShortcutKeys("files") });
    page("skills", "Skills", "/skills", Library, { keywords: ["abilities", "playbooks"], searchOnly: true });
    page("plugins", "Plugins", "/apps", Puzzle, { keywords: ["apps", "integrations", "connections", "tools"], searchOnly: true });
    page("approvals", "Approvals", "/approvals/pending", Stamp, { keywords: ["pending", "review", "sign off"], searchOnly: true });
    page("audit", "Audit", "/activity", History, { keywords: ["activity", "log", "history", "events"], searchOnly: true });
    page("runs", "Runs", "/activity/runs", Timer, { context: "Audit", keywords: ["executions", "heartbeats", "jobs"], searchOnly: true });
    page("costs", "Costs", "/activity/costs", DollarSign, { context: "Audit", keywords: ["spend", "money", "usage", "billing", "tokens"], searchOnly: true });
    page("budgets", "Budgets", "/activity/budgets", Wallet, { context: "Audit", keywords: ["limits", "spend cap"], searchOnly: true });
    page("search", "Search", "/search", Search, { keywords: ["find"], searchOnly: true });

    // Settings, as the settings sidebar shows them.
    setting("general", "Settings", "/company/settings", SlidersHorizontal, ["general", "config", "options", "company"], "Company-wide settings.", {
      context: "General",
      searchOnly: false,
      keys: navShortcutKeys("settings"),
      keywords: ["preferences", "general", "config", "configuration", "options", "company settings"],
    });
    if (showSetting("instance.profile")) {
      setting("profile", "Profile", `${INSTANCE_SETTINGS_PATH_PREFIX}/profile`, UserRoundPen, ["my profile", "account", "name", "avatar"], "Your own name and picture.");
    }
    if (showSetting("company.members")) {
      setting("members", "Members", "/company/settings/members", Users, ["people", "team", "invite", "users", "seats"], "Who's in this workspace, and invites.");
    }
    if (showSetting("company.secrets")) {
      setting("secrets", "Secrets", "/company/settings/secrets", KeyRound, ["keys", "api keys", "env", "credentials", "tokens", "variables"], "Credentials agents can use.");
    }
    if (showSetting("instance.environments")) {
      setting("environments", "Environments", `${INSTANCE_SETTINGS_PATH_PREFIX}/environments`, MonitorCog, ["sandbox", "machines", "runtime", "workspaces"], "Where agents run.");
    }
    setting("instructions", "Instructions", "/company/settings/instructions", ScrollText, ["global instructions", "agents.md", "system prompt", "adhd", "prompt", "rules"], "What every agent reads first, on every run.");
    setting("ai-accounts", "AI accounts", "/company/settings/ai-accounts", Bot, ["openai", "anthropic", "claude", "chatgpt", "openrouter", "model", "subscription", "api key", "llm"], "Model accounts your agents run on.");
    setting("connections", "Connections", "/company/settings/connections", Link2, ["integrations", "oauth", "accounts", "apps"], "Accounts connected to this workspace.");
    if (showSetting("instance.access")) {
      setting("access", "Access", `${INSTANCE_SETTINGS_PATH_PREFIX}/access`, Shield, ["permissions", "sign in", "auth", "security", "roles"], "Who can sign in, and how.");
    }
    if (showSetting("company.export")) {
      setting("export", "Export", "/company/export", Download, ["backup", "download"], "Download this workspace.");
    }
    if (!isCloud && showSetting("company.import")) {
      setting("import", "Import", "/company/import", Upload, ["restore", "upload"], "Bring a workspace in from an export.");
    }
    if (showSetting("instance.experimental")) {
      setting("experimental", "Experimental", `${INSTANCE_SETTINGS_PATH_PREFIX}/experimental`, FlaskConical, ["labs", "beta", "feature flags", "flags"], "Features that are still being tried out.");
    }
    if (showSetting("instance.plugins")) {
      setting("system-plugins", "System plugins", `${INSTANCE_SETTINGS_PATH_PREFIX}/plugins`, Puzzle, ["extensions", "installed plugins"], "Plugins installed on this instance.");
    }
    if (showSetting("instance.adapters")) {
      setting("adapters", "Adapters", `${INSTANCE_SETTINGS_PATH_PREFIX}/adapters`, Cpu, ["models", "providers", "harness", "llm"], "The model providers agents can run on.");
    }

    // Agents, their pages and quick actions on them.
    for (const agent of agents) {
      const ref = agentRouteRef(agent);
      const role = humanize(agent.title) ?? humanize(agent.role);
      const status = humanize(agent.status);
      const paused = agent.status === "paused";
      const avatar = <AgentAvatar agent={agent} size={20} />;
      entries.push({
        id: `agent:${agent.id}`,
        group: "agents",
        title: agent.name,
        context: role ?? undefined,
        keywords: [agent.role ?? "", agent.title ?? "", agent.urlKey ?? "", "agent"].filter(Boolean),
        leading: avatar,
        badge: paused ? "Paused" : undefined,
        kind: "Agent",
        remember: true,
        facts: [
          ...(role ? [{ label: "Role", value: role }] : []),
          ...(status ? [{ label: "Status", value: status }] : []),
          ...(agent.adapterType ? [{ label: "Runs on", value: humanize(agent.adapterType) ?? agent.adapterType }] : []),
        ],
        run: () => go(agentUrl(agent)),
      });
      for (const section of AGENT_DETAIL_NAVIGATION) {
        for (const item of section.items) {
          if (item.value === "overview") continue;
          const path = agentDetailHref(ref, item.value);
          entries.push({
            id: `agent-page:${agent.id}:${item.value}`,
            group: "agentPages",
            title: item.label,
            context: agent.name,
            contextFirst: true,
            keywords: [section.label.toLowerCase(), "agent settings", ...(item.value === "runtime" ? ["model", "adapter", "config"] : [])],
            leading: avatar,
            kind: `${section.label} page`,
            searchOnly: true,
            remember: true,
            facts: [
              { label: "Agent", value: agent.name },
              { label: "Opens", value: path },
            ],
            run: () => go(path),
          });
        }
      }
      entries.push({
        id: `action:chat:${agent.id}`,
        group: "actions",
        title: `Chat with ${agent.name}`,
        keywords: ["message", "talk", "dm", "ask"],
        icon: MessageCircle,
        kind: "Action",
        description: `Opens your chat with ${agent.name}.`,
        searchOnly: true,
        remember: true,
        run: () => go(`/chats/${encodeURIComponent(ref)}`),
      });
      if (agent.status !== "pending_approval") {
        entries.push({
          id: `action:${paused ? "resume" : "pause"}:${agent.id}`,
          group: "actions",
          title: paused ? `Resume ${agent.name}` : `Pause ${agent.name}`,
          keywords: paused ? ["unpause", "start", "wake"] : ["stop", "halt", "hold"],
          icon: paused ? Play : Pause,
          kind: "Action",
          description: paused
            ? `${agent.name} picks work up again.`
            : `${agent.name} stops picking up work until you resume it.`,
          searchOnly: true,
          run: () => {
            close();
            pauseResume.mutate({ agent, action: paused ? "resume" : "pause" });
          },
        });
      }
    }

    for (const project of projects) {
      const path = projectUrl(project);
      entries.push({
        id: `project:${project.id}`,
        group: "projects",
        title: project.name,
        keywords: project.description ? [project.description] : [],
        icon: Hexagon,
        kind: "Project",
        description: project.description ?? undefined,
        searchOnly: true,
        remember: true,
        facts: [{ label: "Opens", value: path }],
        run: () => go(path),
      });
    }

    return entries;
    // pauseResume.mutate is stable; leaving the mutation object out keeps this list from rebuilding on every run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    agents,
    close,
    combinedInboxTasksEnabled,
    fileViewerEnabled,
    go,
    hiddenSettings,
    isCloud,
    isMobile,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    onIssueDetail,
    openNewAgent,
    openNewIssue,
    openNewProject,
    projects,
    responsibilitiesEnabled,
    theme,
    toggleTheme,
  ]);

  const taskEntry = useCallback((task: PaletteTask, fallbackScore?: number): PaletteEntry => {
    const path = `/issues/${recentTaskPathRef(task)}`;
    const assignee = task.assigneeAgentId ? agentById.get(task.assigneeAgentId) : undefined;
    return {
      id: `task:${task.id}`,
      group: "tasks",
      title: task.title,
      context: task.identifier ?? undefined,
      contextFirst: true,
      leading: <StatusIcon {...taskStatusIconProps(task)} />,
      kind: "Task",
      remember: false,
      fallbackScore,
      facts: [
        { label: "Status", value: taskStatusLabel(task.displayStatus ?? task.status) },
        ...(assignee ? [{ label: "Assignee", value: assignee.name }] : []),
        { label: "Opens", value: path },
      ],
      run: () => go(path),
    };
  }, [agentById, go]);

  const groups = useMemo<RankedGroup[]>(() => {
    if (!searching) {
      const byId = new Map(staticEntries.map((entry) => [entry.id, entry]));
      const recentRows: RankedEntry[] = [];
      for (const id of recentIds) {
        const entry = byId.get(id);
        if (entry) recentRows.push(unranked({ ...entry, id: `recent:${entry.id}`, group: "recent" }));
        if (recentRows.length >= 3) break;
      }
      for (const task of recentTasks) {
        if (recentRows.length >= 6) break;
        const entry = taskEntry(task);
        recentRows.push(unranked({ ...entry, id: `recent:${entry.id}`, group: "recent" }));
      }
      const pick = (group: GroupKey, cap: number) =>
        staticEntries.filter((entry) => entry.group === group && !entry.searchOnly).slice(0, cap).map(unranked);
      return [
        { key: "recent", rows: recentRows },
        { key: "actions", rows: pick("actions", 5) },
        { key: "goto", rows: pick("goto", 10) },
        { key: "agents", rows: pick("agents", 8) },
      ] satisfies RankedGroup[];
    }

    const tokens = tokenizeQuery(searchQuery);
    const ranked: RankedEntry[] = [];
    const consider = (entry: PaletteEntry) => {
      const match = scorePaletteEntry(tokens, { title: entry.title, context: entry.context, keywords: entry.keywords });
      if (!match && entry.fallbackScore === undefined) return;
      // An agent's pages show up when the query names the agent or the page,
      // not for every agent whenever a keyword like "settings" matches.
      if (entry.group === "agentPages" && match && match.titleRanges.length === 0 && match.contextRanges.length === 0) return;
      const base = match?.score ?? entry.fallbackScore ?? 0;
      const recentBoost = entry.remember && recentIds.includes(entry.id) ? 4 : 0;
      ranked.push({
        entry,
        score: base + GROUP_BOOST[entry.group] + recentBoost,
        titleRanges: match?.titleRanges ?? [],
        contextRanges: match?.contextRanges ?? [],
      });
    };
    staticEntries.forEach(consider);
    // Server matches stay even when the text that matched (a description or comment) isn't shown.
    if (debouncedTaskSearch.length > 0) {
      const needle = searchQuery.toLowerCase();
      for (const issue of searchedIssues) {
        const exactId = issue.identifier?.toLowerCase() === needle;
        const entry = taskEntry(issue, exactId ? 140 : 30);
        if (exactId) {
          ranked.push({ entry, score: 140, titleRanges: [], contextRanges: [[0, issue.identifier!.length]] });
        } else {
          consider(entry);
        }
      }
    }

    const byGroup = new Map<GroupKey, RankedEntry[]>();
    for (const row of ranked) {
      const rows = byGroup.get(row.entry.group) ?? [];
      rows.push(row);
      byGroup.set(row.entry.group, rows);
    }
    return [...byGroup.entries()]
      .map(([key, rows]) => ({
        key,
        rows: rows.sort((a, b) => b.score - a.score).slice(0, SEARCH_GROUP_CAP[key]),
      }))
      .filter((group) => group.rows.length > 0)
      .sort((a, b) => b.rows[0]!.score - a.rows[0]!.score);
  }, [debouncedTaskSearch, recentIds, recentTasks, searchQuery, searchedIssues, searching, staticEntries, taskEntry]);

  const visibleRows = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const firstValue = visibleRows[0]?.entry.id ?? (searching ? SEARCH_ALL_VALUE : "");

  // Keep the highlight on the best match as results change; arrow keys move it from there.
  useEffect(() => {
    setSelected(firstValue);
  }, [firstValue, searchQuery]);

  const selectedRow =
    visibleRows.find((row) => row.entry.id === selected) ??
    (searching && selected === SEARCH_ALL_VALUE
      ? unranked({
          id: SEARCH_ALL_VALUE,
          group: "actions",
          title: `Search everything for “${searchQuery}”`,
          icon: Search,
          kind: "Search",
          description: "Looks inside task titles, descriptions, comments and documents.",
          keys: [modKeyLabel(), "↵"],
          run: goFullSearch,
        })
      : null);

  function choose(entry: PaletteEntry) {
    if (entry.remember && recentsKey) {
      setRecentIds(pushPaletteRecent(recentsKey, entry.id.replace(/^recent:/, "")));
    }
    entry.run();
  }

  const nothingMatched = searching && visibleRows.length === 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && isMobile) setSidebarOpen(false);
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden rounded-xl border-border bg-(--rf-raised) p-0 shadow-(--rf-overlay-shadow) sm:max-w-3xl md:top-1/6 md:translate-y-0"
        data-testid="command-palette"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to any page, setting, agent, project or task, or run an action.
        </DialogDescription>
        <Command
          shouldFilter={false}
          loop
          value={selected}
          onValueChange={setSelected}
          className="bg-transparent text-foreground **:data-[slot=command-input-wrapper]:h-12 **:data-[slot=command-input-wrapper]:px-4 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-(--rf-ink-3) [&_[cmdk-group]]:px-2"
        >
          <div className="relative">
            <CommandInput
              placeholder="Search or jump to…"
              value={query}
              onValueChange={setQuery}
              className="h-12 pr-14 text-base"
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && searching) {
                  event.preventDefault();
                  goFullSearch();
                }
              }}
            />
            <Keycap className="pointer-events-none absolute top-1/2 right-4 hidden -translate-y-1/2 sm:inline-flex">esc</Keycap>
          </div>
          <div className="flex min-h-0">
            <CommandList className="max-h-(--sz-420px) min-w-0 flex-1 scroll-py-2 overscroll-contain py-1">
              {nothingMatched ? (
                <div className="px-4 pt-6 pb-2 text-sm text-muted-foreground">
                  Nothing here is called &ldquo;{searchQuery}&rdquo;. Search everything to look inside tasks, comments and documents.
                </div>
              ) : null}
              {groups.map((group, index) =>
                group.rows.length === 0 ? null : (
                  <CommandGroup key={group.key} heading={GROUP_LABEL[group.key]} className={index > 0 ? "pt-1" : undefined}>
                    {group.rows.map((row) => (
                      <PaletteRow
                        key={`${group.key}:${row.entry.id}`}
                        row={row}
                        selected={row.entry.id === selected}
                        onSelect={() => choose(row.entry)}
                      />
                    ))}
                  </CommandGroup>
                ),
              )}
              {searching ? (
                <>
                  {visibleRows.length > 0 ? <CommandSeparator className="my-1" /> : null}
                  <CommandGroup>
                    <CommandItem
                      value={SEARCH_ALL_VALUE}
                      onSelect={goFullSearch}
                      className="h-9 gap-3 rounded-lg px-2.5 data-[selected=true]:bg-(--rf-hover) data-[selected=true]:text-foreground"
                      data-testid="command-search-all"
                    >
                      <span className="flex size-6 items-center justify-center">
                        <Search className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        Search everything for <span className="font-medium text-foreground">&ldquo;{searchQuery}&rdquo;</span>
                      </span>
                      <span className="hidden items-center gap-1 sm:inline-flex">
                        <Keycap>⌘</Keycap>
                        <Keycap>↵</Keycap>
                      </span>
                    </CommandItem>
                  </CommandGroup>
                </>
              ) : null}
            </CommandList>
            <PalettePreview row={selectedRow} />
          </div>
          <div className="hidden h-10 items-center gap-4 border-t border-border px-4 text-xs text-muted-foreground sm:flex">
            <span className="inline-flex items-center gap-1.5"><Keycap>↑</Keycap><Keycap>↓</Keycap> Move</span>
            <span className="inline-flex items-center gap-1.5"><Keycap>↵</Keycap> Open</span>
            <span className="inline-flex items-center gap-1.5"><Keycap>⌘</Keycap><Keycap>↵</Keycap> Search everything</span>
            <span className="ml-auto inline-flex items-center gap-1.5">
              {selectedCompany?.name ? <span className="truncate">{selectedCompany.name}</span> : null}
            </span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function PaletteRow({ row, selected, onSelect }: { row: RankedEntry; selected: boolean; onSelect: () => void }) {
  const { entry } = row;
  const Icon = entry.icon;
  const context = entry.context ? (
    <Highlight text={entry.context} ranges={row.contextRanges} className="shrink-0 text-muted-foreground" />
  ) : null;
  return (
    <CommandItem
      value={entry.id}
      onSelect={onSelect}
      className="h-9 gap-3 rounded-lg px-2.5 text-sm transition-colors duration-150 data-[selected=true]:bg-(--rf-hover) data-[selected=true]:text-foreground"
      data-testid={`command-row-${entry.group}`}
    >
      <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
        {entry.leading ?? (Icon ? <Icon className="size-4" /> : null)}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2 truncate">
        {entry.contextFirst && context ? (
          <>
            {entry.group === "tasks" || entry.kind === "Task" ? (
              <Highlight text={entry.context!} ranges={row.contextRanges} className="shrink-0 font-mono text-xs text-muted-foreground" />
            ) : (
              <>
                {context}
                <span className="text-muted-foreground/60">›</span>
              </>
            )}
          </>
        ) : null}
        <Highlight text={entry.title} ranges={row.titleRanges} className="min-w-0 truncate text-foreground/90" />
        {!entry.contextFirst && entry.context ? (
          <Highlight
            text={entry.context}
            ranges={row.contextRanges}
            className="truncate text-xs text-muted-foreground"
            matchClassName="text-foreground/70"
          />
        ) : null}
      </span>
      {entry.badge ? (
        <span className="shrink-0 rounded-full border border-(--rf-held)/40 bg-(--rf-held-bg) px-2 py-0.5 text-xs text-(--rf-held)">
          {entry.badge}
        </span>
      ) : null}
      {entry.keys && entry.keys.length > 0 && !selected ? <Kbd keys={entry.keys} className="ml-0" /> : null}
      {selected ? <Keycap className="hidden shrink-0 sm:inline-flex">↵</Keycap> : null}
    </CommandItem>
  );
}

function PalettePreview({ row }: { row: RankedEntry | null }) {
  if (!row) {
    return <aside className="hidden w-64 shrink-0 border-l border-border sm:block" aria-hidden />;
  }
  const { entry } = row;
  const Icon = entry.icon;
  return (
    <aside
      className="hidden w-64 shrink-0 flex-col gap-3 border-l border-border p-4 sm:flex"
      aria-live="polite"
      data-testid="command-preview"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-(--rf-hover) text-muted-foreground">
        {entry.leading ?? (Icon ? <Icon className="size-5" /> : <ArrowRight className="size-5" />)}
      </div>
      <div className="min-w-0 space-y-1">
        <div className="text-xs text-muted-foreground">{entry.kind}</div>
        <div className="text-sm font-medium leading-snug break-words text-foreground">
          {entry.contextFirst && entry.context && entry.kind !== "Task" ? `${entry.context} › ` : null}
          {entry.title}
        </div>
        {entry.description ? <p className="text-xs leading-relaxed text-muted-foreground">{entry.description}</p> : null}
      </div>
      {entry.facts && entry.facts.length > 0 ? (
        <dl className="mt-auto space-y-1.5 border-t border-border pt-3 text-xs">
          {entry.facts.map((fact) => (
            <div key={fact.label} className="flex gap-2">
              <dt className="w-16 shrink-0 text-muted-foreground">{fact.label}</dt>
              <dd
                className={cn("min-w-0 truncate text-foreground/80", fact.label === "Opens" && "font-mono text-(length:--text-micro)")}
                title={fact.value}
              >
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {entry.keys && entry.keys.length > 0 ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Shortcut <Kbd keys={entry.keys} className="ml-0" />
        </div>
      ) : null}
    </aside>
  );
}
