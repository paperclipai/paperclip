import { AgentIdentity } from "@/components/AgentIdentity";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import { INSTANCE_SETTINGS_PATH_PREFIX } from "@/lib/instance-settings";
import { useState, useEffect, useMemo, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "@/lib/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { accountSessionQueryOptions, experimentalSettingsQueryOptions } from "../api/companies-query";
import { queryKeys } from "../lib/queryKeys";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  BookOpen,
  Bot,
  Boxes,
  Building2,
  CircleCheck,
  CircleDot,
  Compass,
  Cpu,
  Database,
  DollarSign,
  Download,
  FileCode2,
  FlaskConical,
  FolderGit2,
  GanttChartSquare,
  GitBranch,
  Hexagon,
  History,
  Inbox,
  KeyRound,
  LayoutDashboard,
  Link2,
  MessageCircle,
  MessageSquareText,
  MessagesSquare,
  MonitorCog,
  Package,
  PencilRuler,
  Play,
  Plus,
  Puzzle,
  Repeat,
  Scale,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  SquarePen,
  Target,
  Unplug,
  Upload,
  UserRoundPen,
  Users,
  UsersRound,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { agentChatUrl, cn, projectUrl } from "../lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import {
  SEARCH_OPERATOR_QUICK_FILTERS,
  buildSearchPathFromQuery,
  parseSearchQuery,
  type SearchQueryParserContext,
} from "../lib/search-query-parser";
import { companyLabelsQuery } from "@/lib/company-labels-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";

const SEARCH_ALL_VALUE = "__paperclip-search-all__";

export function buildFullSearchPath(query: string, context: SearchQueryParserContext = {}) {
  return buildSearchPathFromQuery(query, context);
}

const ISSUE_DETAIL_PATH_RE = /\/issues\/[^/?#]+(?:$|\?|#|\/)/;

function isOnIssueDetail(pathname: string): boolean {
  return ISSUE_DETAIL_PATH_RE.test(pathname);
}

/** Max promoted agent matches kept when typing in the palette. */
const MAX_MATCHED_AGENTS = 8;
/** Max promoted project matches kept when typing in the palette. */
const MAX_MATCHED_PROJECTS = 5;
/** Task cap when projects are also promoted, so Tasks can't crowd them out. */
const TASK_LIMIT_WITH_PROJECTS = 6;
const TASK_LIMIT = 10;
const QUICK_SEARCH_DEBOUNCE_MS = 160;
const PALETTE_QUERY_STALE_TIME_MS = 30_000;
const LABEL_OPERATOR_RE = /(?:^|\s)label:/i;
const EMPTY_LABELS: Awaited<ReturnType<typeof issuesApi.listLabels>> = [];

/** True when every char of `needle` appears in `haystack` in order (fuzzy). */
function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

/**
 * Score an agent against a lowercased query. Higher is a better match;
 * `null` means no match. Prefers name/urlKey hits (exact > prefix > substring)
 * over title/role hits, with fuzzy subsequence as a last resort.
 */
function scoreAgentMatch(
  name: string,
  urlKey: string,
  title: string,
  role: string,
  q: string,
): number | null {
  if (name === q || (urlKey.length > 0 && urlKey === q)) return 1000;
  if (name.startsWith(q)) return Math.max(700, 900 - name.length);
  if (urlKey.length > 0 && urlKey.startsWith(q)) return Math.max(680, 880 - urlKey.length);
  const nameIdx = name.indexOf(q);
  if (nameIdx >= 0) return Math.max(500, 680 - nameIdx);
  if (urlKey.length > 0) {
    const urlKeyIdx = urlKey.indexOf(q);
    if (urlKeyIdx >= 0) return Math.max(450, 660 - urlKeyIdx);
  }
  if (title.length > 0 && title.includes(q)) return 400;
  if (role.length > 0 && role.includes(q)) return 350;
  if (isSubsequence(q, name)) return 200;
  return null;
}

/**
 * Score a project against a lowercased query. Higher is a better match;
 * `null` means no match. Prefers name hits (exact > prefix > substring) over
 * description hits, with fuzzy subsequence as a last resort.
 */
function scoreProjectMatch(name: string, description: string, q: string): number | null {
  if (name === q) return 1000;
  // Shorter names rank first, but clamp the length penalty so a prefix match can
  // never sink below the substring band (max 699) for unusually long names —
  // keeps the prefix > substring > description > fuzzy ordering invariant.
  if (name.startsWith(q)) return Math.max(700, 900 - name.length);
  const nameIdx = name.indexOf(q);
  if (nameIdx >= 0) return 700 - nameIdx;
  if (description.includes(q)) return 400;
  if (isSubsequence(q, name)) return 200;
  return null;
}

interface CommandPageItem {
  label: string;
  path: string;
  icon: LucideIcon;
  keywords?: string[];
}

export function CommandPalette({
  initialOpen = false,
  onMounted,
}: {
  initialOpen?: boolean;
  onMounted?: () => void;
} = {}) {
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();
  const { openNewIssue, openNewAgent } = useDialogActions();
  const { isMobile, setSidebarOpen } = useSidebar();
  const searchQuery = query.trim();
  const onIssueDetail = isOnIssueDetail(location.pathname);
  const { data: experimentalSettings } = useQuery(experimentalSettingsQueryOptions);
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const { enabled: responsibilitiesEnabled } = useResponsibilitiesEnabled();
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const { hidden: hiddenSettings, loaded: hiddenSettingsLoaded } = useHiddenSettings();
  const fileViewerEnabled = experimentalSettings?.enableExperimentalFileViewer === true;
  const recordsEnabled = experimentalSettings?.enableRecords === true;
  const isolatedWorkspacesEnabled = experimentalSettings?.enableIsolatedWorkspaces === true;
  const conferenceRoomChatEnabled = experimentalSettings?.enableConferenceRoomChat === true;

  useEffect(() => {
    onMounted?.();
  }, [onMounted]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen(true);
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
    staleTime: PALETTE_QUERY_STALE_TIME_MS,
  });

  const { data: allProjects = [] } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });
  const projects = useMemo(
    () => allProjects,
    [allProjects],
  );

  const hasLabelOperator = LABEL_OPERATOR_RE.test(query);
  const labelsQuery = useQuery({
    ...companyLabelsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId && open && hasLabelOperator,
  });
  const labels = labelsQuery.data ?? EMPTY_LABELS;
  const waitingForLabels = hasLabelOperator && labelsQuery.isLoading;

  const { data: session } = useQuery({
    ...accountSessionQueryOptions,
    enabled: open,
  });

  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;
  const parserContext = useMemo<SearchQueryParserContext>(() => ({
    currentUserId,
    agents,
    projects,
    labels,
  }), [agents, currentUserId, labels, projects]);
  const parsedQuery = useMemo(() => parseSearchQuery(query, parserContext), [parserContext, query]);
  const quickSearchQuery = parsedQuery.query.trim();
  const [debouncedQuickSearchQuery, setDebouncedQuickSearchQuery] = useState("");

  useEffect(() => {
    if (!open || waitingForLabels || quickSearchQuery.length === 0) {
      setDebouncedQuickSearchQuery("");
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedQuickSearchQuery(quickSearchQuery);
    }, QUICK_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, waitingForLabels, quickSearchQuery]);

  const { data: issues = [] } = useQuery({
    queryKey: [...queryKeys.issues.list(selectedCompanyId!), "command-palette", TASK_LIMIT],
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        selectedCompanyId!,
        { projection: "index", limit: TASK_LIMIT },
        { signal },
      ),
    enabled: !!selectedCompanyId && open && searchQuery.length === 0,
    staleTime: PALETTE_QUERY_STALE_TIME_MS,
  });

  const quickSearchActive =
    !!selectedCompanyId
    && open
    && !waitingForLabels
    && debouncedQuickSearchQuery.length > 0
    && debouncedQuickSearchQuery === quickSearchQuery;

  useEffect(() => {
    if (!quickSearchActive || !selectedCompanyId) return;
    const activeKey = queryKeys.issues.search(
      selectedCompanyId,
      debouncedQuickSearchQuery,
      undefined,
      TASK_LIMIT,
    );
    return () => {
      void queryClient.cancelQueries({ queryKey: activeKey, exact: true });
    };
  }, [queryClient, quickSearchActive, selectedCompanyId, debouncedQuickSearchQuery]);

  const { data: searchedIssues = [] } = useQuery({
    queryKey: queryKeys.issues.search(selectedCompanyId!, debouncedQuickSearchQuery, undefined, TASK_LIMIT),
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        selectedCompanyId!,
        {
          q: debouncedQuickSearchQuery,
          limit: TASK_LIMIT,
          projection: "index",
          includeRoutineExecutions: true,
        },
        { signal },
      ),
    enabled: quickSearchActive,
    staleTime: PALETTE_QUERY_STALE_TIME_MS,
  });

  function go(path: string) {
    setOpen(false);
    navigate(path);
  }

  function handleLinkClick(event: MouseEvent<HTMLAnchorElement>) {
    event.stopPropagation();
    if (
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      setOpen(false);
    }
  }

  function goFullSearch() {
    go(buildFullSearchPath(searchQuery, parserContext));
  }

  const agentName = (id: string | null) => {
    if (!id) return null;
    return agents.find((a) => a.id === id)?.name ?? null;
  };

  const visibleIssues = useMemo(
    () => (quickSearchQuery.length > 0 ? (debouncedQuickSearchQuery === quickSearchQuery ? searchedIssues : []) : issues),
    [issues, searchedIssues, quickSearchQuery, debouncedQuickSearchQuery],
  );

  const activeAgents = useMemo(
    () => agents.filter((agent) => agent.status !== "terminated"),
    [agents],
  );

  const searchableAgents = useMemo(
    () =>
      activeAgents.map((agent) => ({
        agent,
        name: agent.name.toLowerCase(),
        urlKey: (agent.urlKey ?? "").toLowerCase(),
        title: (agent.title ?? "").toLowerCase(),
        role: (agent.role ?? "").toLowerCase(),
      })),
    [activeAgents],
  );

  // Client-side typeahead ranking over all active agents so typing an agent's
  // name (even beyond the first 10) promotes them and jumps straight to chat.
  const matchedAgents = useMemo(() => {
    if (quickSearchQuery.length === 0) return [];
    const q = quickSearchQuery.toLowerCase();
    const topMatches: Array<{ agent: (typeof activeAgents)[number]; score: number }> = [];
    for (const entry of searchableAgents) {
      const score = scoreAgentMatch(entry.name, entry.urlKey, entry.title, entry.role, q);
      if (score === null) continue;
      if (topMatches.length < MAX_MATCHED_AGENTS) {
        topMatches.push({ agent: entry.agent, score });
        topMatches.sort((a, b) => b.score - a.score);
      } else if (score > topMatches[topMatches.length - 1]!.score) {
        topMatches[topMatches.length - 1] = { agent: entry.agent, score };
        topMatches.sort((a, b) => b.score - a.score);
      }
    }
    return topMatches.map((entry) => entry.agent);
  }, [searchableAgents, quickSearchQuery]);

  // Client-side typeahead ranking over the already-loaded projects. cmdk ranks
  // items by their `value` (which defaults to the rendered name) and would bury
  // or drop description-only matches, so we rank in JS and force-match below.
  const matchedProjects = useMemo(() => {
    if (quickSearchQuery.length === 0) return [];
    const q = quickSearchQuery.toLowerCase();
    return projects
      .map((project) => ({
        project,
        score: scoreProjectMatch(
          project.name.toLowerCase(),
          (project.description ?? "").toLowerCase(),
          q,
        ),
      }))
      .filter((entry): entry is { project: (typeof projects)[number]; score: number } => entry.score !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_MATCHED_PROJECTS)
      .map((entry) => entry.project);
  }, [projects, quickSearchQuery]);

  const pageItems = useMemo<CommandPageItem[]>(() => {
    const items: CommandPageItem[] = [
      // One Dashboard: the Responsibilities home while that experiment is on, the classic one otherwise.
      responsibilitiesEnabled
        ? { label: "Dashboard", path: "/responsibilities", icon: Compass, keywords: ["responsibilities", "home", "overview"] }
        : { label: "Dashboard", path: "/dashboard", icon: LayoutDashboard, keywords: ["home", "overview"] },
      { label: "Chat", path: "/chats", icon: MessageCircle, keywords: ["chats", "messages", "conversations", "agent chat"] },
      ...(combinedInboxTasksEnabled
        ? [
            { label: "Inbox", path: "/decisions", icon: Inbox, keywords: ["decisions", "needs me", "what needs me", "attention"] },
            { label: "My work", path: "/issues?view=mine", icon: CircleCheck, keywords: ["mine", "my tasks", "assigned"] },
          ]
        : [
            { label: "Inbox", path: "/inbox", icon: Inbox, keywords: ["notifications", "unread"] },
            { label: "Decisions", path: "/decisions", icon: Scale, keywords: ["needs me", "what needs me", "attention"] },
          ]),
      { label: "Tasks", path: "/issues", icon: CircleDot, keywords: ["issues", "tickets", "work"] },
      { label: "Projects", path: "/projects", icon: Hexagon, keywords: ["repos", "repositories"] },
      { label: "Routines", path: "/routines", icon: Repeat, keywords: ["schedules", "cron", "recurring", "automation"] },
      { label: "Routines Directory", path: "/routines/directory", icon: BookOpen, keywords: ["routine templates", "templates", "catalog"] },
      { label: "Artifacts", path: "/artifacts", icon: Package, keywords: ["files", "deliverables", "outputs"] },
    ];
    if (recordsEnabled) {
      items.push({ label: "Databases", path: "/records", icon: Database, keywords: ["records", "tables", "data"] });
    }
    items.push({ label: "Goals", path: "/goals", icon: Target, keywords: ["okrs", "objectives", "mission"] });
    if (isolatedWorkspacesEnabled) {
      items.push({ label: "Workspaces", path: "/workspaces", icon: GitBranch, keywords: ["execution workspaces", "isolated workspaces", "worktrees"] });
    }
    if (conferenceRoomChatEnabled) {
      items.push({ label: "Conference Room", path: "/board-chat", icon: MessagesSquare, keywords: ["board chat", "group chat"] });
    }
    items.push(
      { label: "Agents", path: "/agents", icon: Bot, keywords: ["org", "organization", "workforce"] },
      { label: "Skills", path: "/skills", icon: Boxes, keywords: ["skill library", "capabilities"] },
      { label: "Skill Sources", path: "/skills/sources", icon: FolderGit2, keywords: ["skills", "github", "repositories"] },
      { label: "My Skills", path: "/skills/studio", icon: PencilRuler, keywords: ["skill studio", "author skills", "custom skills"] },
      { label: "Plugins", path: "/apps", icon: Unplug, keywords: ["apps", "integrations", "connectors", "marketplace", "tools"] },
      { label: "Approvals", path: "/approvals/pending", icon: ShieldCheck, keywords: ["pending approvals", "reviews", "gates"] },
      { label: "Activity", path: "/activity", icon: History, keywords: ["audit", "log", "events"] },
      { label: "Runs", path: "/activity/runs", icon: Play, keywords: ["heartbeats", "executions", "audit"] },
      { label: "Commentary", path: "/activity/commentary", icon: MessageSquareText, keywords: ["agent commentary", "audit"] },
      { label: "Costs", path: "/activity/costs", icon: DollarSign, keywords: ["spend", "billing", "usage", "tokens", "audit"] },
      { label: "Budgets", path: "/activity/budgets", icon: Wallet, keywords: ["limits", "spend", "caps", "audit"] },
      { label: "Timeline", path: "/activity/timeline", icon: GanttChartSquare, keywords: ["schedule", "gantt", "audit"] },
      { label: "Search", path: "/search", icon: Search, keywords: ["find", "full search"] },
      { label: "Companies", path: "/companies", icon: Building2, keywords: ["organizations", "orgs"] },
    );
    return items;
  }, [
    combinedInboxTasksEnabled,
    conferenceRoomChatEnabled,
    isolatedWorkspacesEnabled,
    recordsEnabled,
    responsibilitiesEnabled,
  ]);

  const settingsItems = useMemo<CommandPageItem[]>(() => {
    const showPage = (pageKey: string) => hiddenSettingsLoaded && !hiddenSettings.has(pageKey);
    const items: CommandPageItem[] = [
      { label: "Settings", path: "/company/settings", icon: Settings, keywords: ["company settings", "general", "preferences", "organization"] },
    ];
    if (showPage("instance.profile")) {
      items.push({ label: "Profile", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/profile`, icon: UserRoundPen, keywords: ["account", "me", "user", "preferences"] });
    }
    if (showPage("company.members")) {
      items.push({ label: "Members", path: "/company/settings/members", icon: Users, keywords: ["people", "users", "invites", "join requests", "roles"] });
    }
    if (teamsEnabled) {
      items.push({ label: "Teams", path: "/company/settings/teams", icon: UsersRound, keywords: ["groups", "departments", "org"] });
    }
    if (showPage("company.secrets")) {
      items.push({ label: "Secrets", path: "/company/settings/secrets", icon: KeyRound, keywords: ["env", "api keys", "credentials", "tokens"] });
    }
    if (showPage("instance.environments")) {
      items.push({ label: "Environments", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/environments`, icon: MonitorCog, keywords: ["sandboxes", "runtimes", "machines"] });
    }
    items.push({ label: "Connections", path: "/company/settings/connections", icon: Link2, keywords: ["oauth", "credentials", "integrations"] });
    if (showPage("instance.access")) {
      items.push({ label: "Access", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/access`, icon: Shield, keywords: ["instance access", "permissions", "security", "admins"] });
    }
    if (showPage("company.export")) {
      items.push({ label: "Export", path: "/company/export", icon: Download, keywords: ["backup", "export company", "download"] });
    }
    if (showPage("company.import")) {
      items.push({ label: "Import", path: "/company/import", icon: Upload, keywords: ["restore", "import company", "upload"] });
    }
    if (showPage("instance.experimental")) {
      items.push({ label: "Experimental", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/experimental`, icon: FlaskConical, keywords: ["feature flags", "flags", "beta", "labs"] });
    }
    if (showPage("instance.plugins")) {
      items.push({ label: "System plugins", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/plugins`, icon: Puzzle, keywords: ["installed plugins", "plugin manager"] });
    }
    if (showPage("instance.adapters")) {
      items.push({ label: "Adapters", path: `${INSTANCE_SETTINGS_PATH_PREFIX}/adapters`, icon: Cpu, keywords: ["agent adapters", "models", "providers", "harnesses"] });
    }
    return items;
  }, [hiddenSettings, hiddenSettingsLoaded, teamsEnabled]);

  const showSearchAll = searchQuery.length > 0;
  const showPromotedAgents = showSearchAll && matchedAgents.length > 0;
  const showPromotedProjects = showSearchAll && matchedProjects.length > 0;
  const taskLimit = showPromotedProjects || showPromotedAgents ? TASK_LIMIT_WITH_PROJECTS : TASK_LIMIT;

  function renderAgentItem(agent: (typeof activeAgents)[number], options?: { promoted?: boolean }) {
    const chatPath = agentChatUrl(agent);
    const subtitle = agent.title || agent.role;
    return (
      <CommandItem
        key={agent.id}
        value={options?.promoted ? `${searchQuery} ${agent.name} ${agent.id}` : `${agent.name} ${agent.id}`}
        keywords={options?.promoted ? undefined : [agent.urlKey ?? "", agent.title ?? "", agent.role ?? "", "chat"].filter(Boolean)}
        onSelect={() => go(chatPath)}
        className="p-0!"
        data-testid={options?.promoted ? "command-agent-match" : undefined}
      >
        <Link
          to={chatPath}
          tabIndex={-1}
          onClick={handleLinkClick}
          className="flex flex-1 items-center px-2 py-3 text-inherit no-underline"
        >
          <Bot className="mr-2 h-4 w-4 shrink-0" />
          <span className="min-w-0 truncate">{agent.name}</span>
          {subtitle ? (
            <span className="ml-2 hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">
              {subtitle}
            </span>
          ) : null}
          <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">Chat</span>
        </Link>
      </CommandItem>
    );
  }

  return (
    <CommandDialog open={open} onOpenChange={(v) => {
        setOpen(v);
        if (v && isMobile) setSidebarOpen(false);
      }}>
      <CommandInput
        placeholder="Search tasks, agents, projects..."
        value={query}
        onValueChange={setQuery}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            goFullSearch();
          }
        }}
      />
      <CommandList className="h-(--sz-300px) max-h-(--sz-60vh)">
        <CommandEmpty>
          {showSearchAll ? (
            <span>
              No quick task matches. Press{" "}
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 text-(length:--text-nano)">↵</kbd>{" "}
              to <span className="font-medium">search all</span> or keep typing to refine.
            </span>
          ) : (
            "No results found."
          )}
        </CommandEmpty>

        {showPromotedAgents && (
          <>
            <CommandGroup heading="Agents">
              {matchedAgents.map((agent) => renderAgentItem(agent, { promoted: true }))}
            </CommandGroup>
            <CommandSeparator />
          </>
        )}

        {showSearchAll ? (
          <CommandGroup heading="Search">
            <CommandItem
              value={`${SEARCH_ALL_VALUE} ${searchQuery}`}
              onSelect={goFullSearch}
              className="bg-accent/40 border border-accent data-[selected=true]:bg-accent/60"
              data-testid="command-search-all"
            >
              <Search className="mr-2 h-4 w-4" />
              <span className="flex-1 truncate">
                Search all for <span className="font-semibold">&ldquo;{searchQuery}&rdquo;</span>
              </span>
              <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
                <span>open full search</span>
                <kbd className="rounded border border-border bg-background px-1 py-0.5 text-(length:--text-nano)">↵</kbd>
              </span>
            </CommandItem>
          </CommandGroup>
        ) : null}

        {showSearchAll ? <CommandSeparator /> : null}

        <CommandGroup heading="Quick filters">
          {SEARCH_OPERATOR_QUICK_FILTERS.map((chip) => (
            <CommandItem
              key={chip}
              value={`quick-filter ${chip}`}
              onSelect={() => setQuery((current) => current.trim() ? `${current.trim()} ${chip}` : chip)}
              data-testid="command-filter-chip"
            >
              <Search className="mr-2 h-4 w-4" />
              <span className="font-mono text-xs">{chip}</span>
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandSeparator />

        {showPromotedProjects && (
          <>
            <CommandGroup heading="Projects">
              {matchedProjects.map((project) => (
                <CommandItem
                  key={project.id}
                  value={`${searchQuery} ${project.name}`}
                  onSelect={() => go(projectUrl(project))}
                  data-testid="command-project-match"
                >
                  <Hexagon className="mr-2 h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate">{project.name}</span>
                  {project.description ? (
                    <span className="ml-2 hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">
                      {project.description}
                    </span>
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandSeparator />
          </>
        )}

        <CommandGroup heading="Actions">
          <CommandItem
            onSelect={() => {
              setOpen(false);
              openNewIssue();
            }}
          >
            <SquarePen className="mr-2 h-4 w-4" />
            Create new task
            <span className="ml-auto text-xs text-muted-foreground">C</span>
          </CommandItem>
          {onIssueDetail && fileViewerEnabled && (
            <CommandItem
              onSelect={() => {
                setOpen(false);
                window.dispatchEvent(new CustomEvent("paperclip:open-file-viewer"));
              }}
            >
              <FileCode2 className="mr-2 h-4 w-4" />
              Open file in this issue...
              <span className="ml-auto text-xs text-muted-foreground">g f</span>
            </CommandItem>
          )}
          <CommandItem
            onSelect={() => {
              setOpen(false);
              openNewAgent();
            }}
          >
            <Plus className="mr-2 h-4 w-4" />
            Create new agent
          </CommandItem>
          <CommandItem onSelect={() => go("/projects")}>
            <Plus className="mr-2 h-4 w-4" />
            Create new project
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="Pages">
          {pageItems.map(({ label, path, icon: Icon, keywords }) => (
            <CommandItem
              key={path}
              value={label}
              keywords={keywords}
              onSelect={() => go(path)}
              className="p-0!"
            >
              <Link
                to={path}
                tabIndex={-1}
                onClick={handleLinkClick}
                className="flex flex-1 items-center px-2 py-3 text-inherit no-underline"
              >
                <Icon className="mr-2 h-4 w-4 shrink-0" />
                {label}
              </Link>
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="Settings">
          {settingsItems.map(({ label, path, icon: Icon, keywords }) => (
            <CommandItem
              key={path}
              value={label}
              keywords={keywords}
              onSelect={() => go(path)}
              className="p-0!"
            >
              <Link
                to={path}
                tabIndex={-1}
                onClick={handleLinkClick}
                className="flex flex-1 items-center px-2 py-3 text-inherit no-underline"
              >
                <Icon className="mr-2 h-4 w-4 shrink-0" />
                {label}
              </Link>
            </CommandItem>
          ))}
        </CommandGroup>

        {visibleIssues.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Tasks">
              {visibleIssues.slice(0, taskLimit).map((issue) => (
                <CommandItem
                  key={issue.id}
                  value={
                    searchQuery.length > 0
                      ? `${searchQuery} ${issue.identifier ?? ""} ${issue.title}`
                      : undefined
                  }
                  onSelect={() => go(`/issues/${issue.identifier ?? issue.id}`)}
                >
                  <CircleDot className="mr-2 h-4 w-4" />
                  <span className="text-muted-foreground mr-2 font-mono text-xs">
                    {issue.identifier ?? issue.id.slice(0, 8)}
                  </span>
                  <span className={cn("flex-1 truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{issue.title}</span>
                  {issue.assigneeAgentId && (() => {
                    const name = agentName(issue.assigneeAgentId);
                    return name ? <AgentIdentity agent={agents?.find((agent) => agent.id === issue.assigneeAgentId) ?? { id: issue.assigneeAgentId, name }} size="sm" className="ml-2 hidden sm:inline-flex" /> : null;
                  })()}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {activeAgents.length > 0 && !showSearchAll && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Agents">
              {activeAgents.slice(0, 10).map((agent) => renderAgentItem(agent))}
            </CommandGroup>
          </>
        )}

        {projects.length > 0 && !showSearchAll && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Projects">
              {projects.slice(0, 10).map((project) => (
                <CommandItem key={project.id} onSelect={() => go(projectUrl(project))}>
                  <Hexagon className="mr-2 h-4 w-4" />
                  {project.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
