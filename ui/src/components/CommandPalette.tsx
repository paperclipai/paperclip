import { AgentIdentity } from "@/components/AgentIdentity";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useSidebarRail } from "@/hooks/useSidebarRail";
import { useState, useEffect, useMemo, type ReactNode } from "react";
import { useLocation, useNavigate } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { issuesApi } from "../api/issues";
import { authApi } from "../api/auth";
import { agentsApi } from "../api/agents";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  ChartNoAxesColumn,
  CircleCheck,
  CircleDot,
  Compass,
  Bot,
  FolderOpen,
  Hexagon,
  Target,
  LayoutDashboard,
  Inbox,
  DollarSign,
  History,
  MessageCircle,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Repeat,
  Settings,
  SquarePen,
  FileCode2,
  Plus,
  Search,
  MessageSquareText,
  type LucideIcon,
} from "lucide-react";
import { openFeedbackDialog } from "./FeedbackDialog";
import { agentUrl, projectUrl } from "../lib/utils";
import {
  NEW_TASK_KEYS,
  SIDEBAR_TOGGLE_KEYS,
  modKeyLabel,
  navShortcutKeys,
  resolveNavShortcutPath,
  type NavShortcutId,
} from "../lib/nav-shortcuts";
import {
  SEARCH_OPERATOR_QUICK_FILTERS,
  buildSearchPathFromQuery,
  parseSearchQuery,
  type SearchQueryParserContext,
} from "../lib/search-query-parser";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { Kbd } from "./Kbd";

const SEARCH_ALL_VALUE = "__paperclip-search-all__";

export function buildFullSearchPath(query: string, context: SearchQueryParserContext = {}) {
  return buildSearchPathFromQuery(query, context);
}

const ISSUE_DETAIL_PATH_RE = /\/issues\/[^/?#]+(?:$|\?|#|\/)/;

function isOnIssueDetail(pathname: string): boolean {
  return ISSUE_DETAIL_PATH_RE.test(pathname);
}

/** Max promoted project matches kept when typing in the palette. */
const MAX_MATCHED_PROJECTS = 5;
/** Task cap when projects are also promoted, so Tasks can't crowd them out. */
const TASK_LIMIT_WITH_PROJECTS = 6;
const TASK_LIMIT = 10;

/** True when every char of `needle` appears in `haystack` in order (fuzzy). */
function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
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

/** One dense row: icon, label, then a quiet hint (hotkey or context) on the right. */
const ROW_CLASS =
  "h-9 gap-3 rounded-lg px-3 py-0 text-sm text-foreground data-[selected=true]:bg-(--rf-hover) data-[selected=true]:text-foreground";
const GROUP_CLASS =
  "p-0 pb-1 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-(--rf-ink-3)";

function RowIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function PaletteRow({
  icon,
  label,
  hint,
  keys,
  value,
  onSelect,
  testId,
}: {
  icon: LucideIcon;
  label: ReactNode;
  hint?: ReactNode;
  keys?: readonly string[];
  value?: string;
  onSelect: () => void;
  testId?: string;
}) {
  return (
    <CommandItem value={value} onSelect={onSelect} className={ROW_CLASS} data-testid={testId}>
      <RowIcon icon={icon} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint ? <span className="shrink-0 truncate text-xs text-(--rf-ink-3)">{hint}</span> : null}
      {keys && keys.length > 0 ? <Kbd keys={keys} className="ml-0" /> : null}
    </CommandItem>
  );
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue, openNewAgent } = useDialogActions();
  const { isMobile, setSidebarOpen } = useSidebar();
  const { collapsed: sidebarCollapsed, toggleCollapsed: toggleSidebarCollapsed } = useSidebarRail();
  const searchQuery = query.trim();
  const onIssueDetail = isOnIssueDetail(location.pathname);
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const { enabled: responsibilitiesEnabled } = useResponsibilitiesEnabled();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const fileViewerEnabled = experimentalSettings?.enableExperimentalFileViewer === true;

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
  });

  const { data: allProjects = [] } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });
  const projects = useMemo(
    () => allProjects,
    [allProjects],
  );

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
  const parserContext = useMemo<SearchQueryParserContext>(() => ({
    currentUserId,
    agents,
    projects,
    labels,
  }), [agents, currentUserId, labels, projects]);
  const parsedQuery = useMemo(() => parseSearchQuery(query, parserContext), [parserContext, query]);
  const quickSearchQuery = parsedQuery.query.trim();

  const { data: issues = [] } = useQuery({
    queryKey: queryKeys.issues.list(selectedCompanyId!),
    queryFn: () => issuesApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && open && searchQuery.length === 0,
  });

  const { data: searchedIssues = [] } = useQuery({
    queryKey: queryKeys.issues.search(selectedCompanyId!, quickSearchQuery, undefined, 10),
    queryFn: () => issuesApi.list(selectedCompanyId!, { q: quickSearchQuery, limit: 10, includeRoutineExecutions: true }),
    enabled: !!selectedCompanyId && open && quickSearchQuery.length > 0,
  });

  function go(path: string) {
    setOpen(false);
    navigate(path);
  }

  function goFullSearch() {
    go(buildFullSearchPath(searchQuery, parserContext));
  }

  const agentName = (id: string | null) => {
    if (!id) return null;
    return agents.find((a) => a.id === id)?.name ?? null;
  };

  const visibleIssues = useMemo(
    () => (quickSearchQuery.length > 0 ? searchedIssues : issues),
    [issues, searchedIssues, quickSearchQuery],
  );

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

  const showSearchAll = searchQuery.length > 0;
  const showPromotedProjects = showSearchAll && matchedProjects.length > 0;
  const taskLimit = showPromotedProjects ? TASK_LIMIT_WITH_PROJECTS : TASK_LIMIT;
  const showEmptyHint =
    showSearchAll && visibleIssues.length === 0 && matchedProjects.length === 0;

  // Go to: the nav destinations, each with the same G-letter hotkey as the sidebar.
  const goToRows: { id: NavShortcutId; label: string; icon: LucideIcon; path?: string }[] = [
    {
      id: "home",
      label: "Dashboard",
      icon: responsibilitiesEnabled ? Compass : LayoutDashboard,
    },
    combinedInboxTasksEnabled
      ? { id: "inbox", label: "My work", icon: Inbox, path: "/issues?view=mine" }
      : { id: "inbox", label: "Inbox", icon: Inbox },
    { id: "tasks", label: "Tasks", icon: CircleCheck },
    ...(agentChatEnabled ? [{ id: "chats" as const, label: "Chat", icon: MessageCircle }] : []),
    { id: "projects", label: "Projects", icon: FolderOpen },
    { id: "loops", label: "Loops", icon: Repeat },
    { id: "overview", label: "Overview", icon: ChartNoAxesColumn },
    { id: "files", label: "Files", icon: Package },
    { id: "agents", label: "Agents", icon: Bot },
    { id: "settings", label: "Settings", icon: Settings },
  ];

  return (
    <Dialog open={open} onOpenChange={(v) => {
        setOpen(v);
        if (v && isMobile) setSidebarOpen(false);
      }}>
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden rounded-xl border-border bg-(--rf-raised) p-0 shadow-(--rf-overlay-shadow) sm:max-w-2xl md:top-1/6 md:translate-y-0"
      >
        <DialogTitle className="sr-only">Command menu</DialogTitle>
        <DialogDescription className="sr-only">Search tasks, agents and projects, or run a command.</DialogDescription>
        <Command className="rounded-none bg-transparent **:data-[slot=command-input-wrapper]:h-14 **:data-[slot=command-input-wrapper]:gap-3 **:data-[slot=command-input-wrapper]:border-border **:data-[slot=command-input-wrapper]:pl-5 **:data-[slot=command-input-wrapper]:pr-16 **:data-[slot=command-input]:text-base">
          <div className="relative">
            <CommandInput
              placeholder="Search tasks, agents, projects or type a command"
              value={query}
              onValueChange={setQuery}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  goFullSearch();
                  return;
                }
                if (event.key === "Enter" && showEmptyHint) {
                  event.preventDefault();
                  goFullSearch();
                }
              }}
            />
            <Kbd keys={["esc"]} className="absolute right-4 top-1/2 -translate-y-1/2" />
          </div>
          <CommandList className="max-h-(--sz-420px) overscroll-contain p-1.5">
            <CommandEmpty className="px-3 py-6 text-center text-sm text-muted-foreground">
              {showSearchAll ? (
                <span className="inline-flex flex-wrap items-center justify-center gap-1">
                  No quick matches. Press <Kbd keys={["↵"]} className="ml-0" /> to search everything.
                </span>
              ) : (
                "Nothing matches."
              )}
            </CommandEmpty>

            {showSearchAll ? (
              <CommandGroup heading="Search" className={GROUP_CLASS}>
                <CommandItem
                  value={`${SEARCH_ALL_VALUE} ${searchQuery}`}
                  onSelect={goFullSearch}
                  className={ROW_CLASS}
                  data-testid="command-search-all"
                >
                  <RowIcon icon={Search} />
                  <span className="min-w-0 flex-1 truncate">
                    Search everything for <span className="font-semibold">&ldquo;{searchQuery}&rdquo;</span>
                  </span>
                  <Kbd keys={[modKeyLabel(), "↵"]} className="ml-0" />
                </CommandItem>
              </CommandGroup>
            ) : null}

            {showPromotedProjects && (
              <CommandGroup heading="Projects" className={GROUP_CLASS}>
                {matchedProjects.map((project) => (
                  <CommandItem
                    key={project.id}
                    value={`${searchQuery} ${project.name}`}
                    onSelect={() => go(projectUrl(project))}
                    className={ROW_CLASS}
                    data-testid="command-project-match"
                  >
                    <RowIcon icon={Hexagon} />
                    <span className="min-w-0 truncate">{project.name}</span>
                    {project.description ? (
                      <span className="hidden min-w-0 flex-1 truncate text-xs text-(--rf-ink-3) sm:inline">
                        {project.description}
                      </span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            <CommandGroup heading="Go to" className={GROUP_CLASS}>
              {goToRows.map((row) => (
                <PaletteRow
                  key={row.id}
                  icon={row.icon}
                  label={row.label}
                  value={`go to ${row.label}`}
                  keys={navShortcutKeys(row.id)}
                  onSelect={() => go(row.path ?? resolveNavShortcutPath(row.id, { responsibilitiesHome: responsibilitiesEnabled }))}
                />
              ))}
              <PaletteRow icon={Target} label="Goals" value="go to goals" onSelect={() => go("/goals")} />
              <PaletteRow icon={DollarSign} label="Costs" value="go to costs" onSelect={() => go("/costs")} />
              <PaletteRow icon={History} label="Activity" value="go to activity" onSelect={() => go("/activity")} />
            </CommandGroup>

            <CommandGroup heading="Actions" className={GROUP_CLASS}>
              <PaletteRow
                icon={SquarePen}
                label="New task"
                keys={NEW_TASK_KEYS}
                onSelect={() => {
                  setOpen(false);
                  openNewIssue();
                }}
              />
              {onIssueDetail && fileViewerEnabled && (
                <PaletteRow
                  icon={FileCode2}
                  label="Open file in this task"
                  keys={["G", "F"]}
                  onSelect={() => {
                    setOpen(false);
                    window.dispatchEvent(new CustomEvent("paperclip:open-file-viewer"));
                  }}
                />
              )}
              <PaletteRow
                icon={Plus}
                label="New agent"
                onSelect={() => {
                  setOpen(false);
                  openNewAgent();
                }}
              />
              <PaletteRow icon={Plus} label="New project" onSelect={() => go("/projects")} />
              <PaletteRow
                icon={MessageSquareText}
                label="Send feedback"
                keys={[modKeyLabel(), "⇧", "F"]}
                onSelect={() => {
                  setOpen(false);
                  openFeedbackDialog();
                }}
              />
              {!isMobile ? (
                <PaletteRow
                  icon={sidebarCollapsed ? PanelLeftOpen : PanelLeftClose}
                  label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                  keys={SIDEBAR_TOGGLE_KEYS}
                  onSelect={() => {
                    setOpen(false);
                    toggleSidebarCollapsed();
                  }}
                />
              ) : null}
            </CommandGroup>

            {visibleIssues.length > 0 && (
              <CommandGroup heading="Tasks" className={GROUP_CLASS}>
                {visibleIssues.slice(0, taskLimit).map((issue) => (
                  <CommandItem
                    key={issue.id}
                    value={
                      searchQuery.length > 0
                        ? `${searchQuery} ${issue.identifier ?? ""} ${issue.title}`
                        : undefined
                    }
                    onSelect={() => go(`/issues/${issue.identifier ?? issue.id}`)}
                    className={ROW_CLASS}
                  >
                    <RowIcon icon={CircleDot} />
                    <span className="shrink-0 font-mono text-xs text-(--rf-ink-3)">
                      {issue.identifier ?? issue.id.slice(0, 8)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                    {issue.assigneeAgentId && (() => {
                      const name = agentName(issue.assigneeAgentId);
                      return name ? <AgentIdentity agent={agents?.find((agent) => agent.id === issue.assigneeAgentId) ?? { id: issue.assigneeAgentId, name }} size="sm" className="ml-2 hidden sm:inline-flex" /> : null;
                    })()}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {agents.length > 0 && (
              <CommandGroup heading="Agents" className={GROUP_CLASS}>
                {agents.slice(0, 10).map((agent) => (
                  <PaletteRow
                    key={agent.id}
                    icon={Bot}
                    label={agent.name}
                    value={`agent ${agent.name} ${agent.id}`}
                    hint={agent.role}
                    onSelect={() => go(agentUrl(agent))}
                  />
                ))}
              </CommandGroup>
            )}

            {projects.length > 0 && !showSearchAll && (
              <CommandGroup heading="Projects" className={GROUP_CLASS}>
                {projects.slice(0, 10).map((project) => (
                  <PaletteRow
                    key={project.id}
                    icon={Hexagon}
                    label={project.name}
                    value={`project ${project.name} ${project.id}`}
                    onSelect={() => go(projectUrl(project))}
                  />
                ))}
              </CommandGroup>
            )}

            <CommandGroup heading="Filters" className={GROUP_CLASS}>
              {SEARCH_OPERATOR_QUICK_FILTERS.map((chip) => (
                <CommandItem
                  key={chip}
                  value={`quick-filter ${chip}`}
                  onSelect={() => setQuery((current) => current.trim() ? `${current.trim()} ${chip}` : chip)}
                  className={ROW_CLASS}
                  data-testid="command-filter-chip"
                >
                  <RowIcon icon={Search} />
                  <span className="font-mono text-xs">{chip}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
