import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, MoreVertical, Settings } from "lucide-react";
import type { Agent, MinichatPageContextPayload, Project, ProjectChatLane } from "@paperclipai/shared";
import { accountSessionQueryOptions, useAccountIdentity } from "@/api/companies-query";
import { projectsApi } from "@/api/projects";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorProjectTasksPanel";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { createProjectChatFeed, useProjectChatFeedValue, type ProjectChatFeedLanes } from "@/components/project-chat/project-chat-feed";
import { ProjectChatActivity } from "@/components/project-chat/ProjectChatEntry";
import { ProjectChatFeed } from "@/components/project-chat/ProjectChatFeed";
import { ProjectChatLaneSurface } from "@/components/project-chat/ProjectChatLaneSurface";
import { ProjectChatPeopleComposer } from "@/components/project-chat/ProjectChatPeopleComposer";
import {
  PROJECT_CHAT_PEOPLE,
  ProjectChatIdentityContext,
  ProjectChatRecipientContext,
  ProjectChatTimelineContext,
  projectChatDraftKey,
  type ProjectChatComposerHandle,
  type ProjectChatIdentity,
  type ProjectChatRecipient,
  type ProjectChatRecipientValue,
  type ProjectChatTimeline,
} from "@/components/project-chat/project-chat-room";
import { ProjectTile } from "@/components/ProjectTile";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { usePanel } from "@/context/PanelContext";
import { useSidebar } from "@/context/SidebarContext";
import { TaskPanelPeekContext, type TaskPanelPeek, type TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { bindTaskViewport } from "@/hooks/task-viewport";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resourceMembershipState, useResourceMemberships } from "@/hooks/useResourceMemberships";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { loadDraft, saveDraft } from "@/lib/composer-draft";
import { setVisibleProjectChatLanes } from "@/lib/project-chat-active-lane";
import {
  isSelectableChatAgent,
  readProjectChatPreference,
  resolveProjectChatAgentId,
  resolveProjectChatSidebarOpen,
  saveProjectChatPreference,
} from "@/lib/project-chat-preferences";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation, useSearchParams } from "@/lib/router";
import { projectDetailHref, projectTasksListHref } from "./project-settings-navigation";

const EMPTY_AGENTS: Agent[] = [];
const EMPTY_LANES: ProjectChatLane[] = [];
const OPEN_LANES = 6;
const NEXT_LANE_DELAY_MS = 1_500;
const FOCUS_ATTEMPTS = 180;
const PROJECT_CHAT_STALE_TIME_MS = 30_000;
const AGENT_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

export function buildProjectChatPageContext(
  project: Pick<Project, "id" | "name" | "urlKey">,
  canonicalProjectRef: string,
): MinichatPageContextPayload {
  const title = (project.name.trim() || project.id).slice(0, 160);
  const safeRef = (canonicalProjectRef.trim() || project.id).replace(/[\r\n]+/g, "");
  const pageUrl = `/projects/${encodeURIComponent(safeRef)}`.slice(0, 512);
  const urlKey = project.urlKey?.trim();
  return {
    kind: "project",
    kindLabel: "Project",
    entityTitle: title,
    entityId: project.id.slice(0, 120),
    pageUrl,
    params: [
      { label: "Project", value: title },
      { label: "Project ID", value: project.id.slice(0, 160), mono: true },
      ...(urlKey ? [{ label: "Slug", value: urlKey.slice(0, 160), mono: true }] : []),
    ],
  };
}

export interface ProjectChatViewProps {
  project: Project;
  companyId: string;
  canonicalProjectRef: string;
}

function ProjectChatActionsMenu({
  canonicalProjectRef,
  projectName,
}: {
  canonicalProjectRef: string;
  projectName: string;
}) {
  const [open, setOpen] = useState(false);
  const settingsHref = projectDetailHref(canonicalProjectRef, "general");
  const tasksHref = projectTasksListHref(canonicalProjectRef);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="project-chat-actions-menu"
          aria-label={`More actions for ${projectName}`}
          title={`More actions for ${projectName}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground"
        >
          <MoreVertical aria-hidden="true" className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        <DropdownMenuItem asChild>
          <Link to={settingsHref} data-testid="project-settings-link">
            <Settings aria-hidden="true" className="size-4" />
            <span className="truncate">Project settings</span>
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to={tasksHref} data-testid="project-tasks-link">
            <CircleCheck aria-hidden="true" className="size-4" />
            <span className="truncate">View project tasks</span>
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useProjectChatRoomTimeline(companyId: string, projectId: string, enabled: boolean) {
  const query = useInfiniteQuery({
    queryKey: queryKeys.projectChat.timeline(companyId, projectId),
    queryFn: ({ pageParam, signal }) => projectsApi.listChatTimeline(projectId, pageParam, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    staleTime: PROJECT_CHAT_STALE_TIME_MS,
    enabled,
  });
  const { data, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, error, refetch } = query;
  const lanes = data?.pages[0]?.lanes ?? EMPTY_LANES;
  const content = useMemo(() => {
    const seen = new Set<string>();
    const all = [...(data?.pages ?? [])].reverse().flatMap((page) => page.entries)
      .filter((entry) => !seen.has(entry.id) && seen.add(entry.id));
    return {
      entries: all,
      oldest: all.length > 0 ? Date.parse(all[0]!.createdAt) : null,
    };
  }, [data?.pages]);
  const windowStart = hasNextPage && content.oldest !== null ? content.oldest : -Infinity;
  const timeline = useMemo<Omit<ProjectChatTimeline, "otherLanes" | "shownLanes">>(() => ({
    entries: content.entries,
    windowStart,
    hasOlder: hasNextPage,
    loadingOlder: isFetchingNextPage,
    olderError: isFetchNextPageError,
    loadOlder: fetchNextPage,
    failed: !data && error !== null,
    retry: refetch,
  }), [content.entries, windowStart, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, data, error, refetch]);
  return { timeline, lanes, pending: query.isPending && query.fetchStatus !== "paused" };
}

export function ProjectChatView({
  project,
  companyId,
  canonicalProjectRef,
}: ProjectChatViewProps) {
  const client = useQueryClient();
  const { isMobile } = useSidebar();
  const {
    panelVisible,
    setPanelVisible,
    setPanelVisibilityScope,
    clearPanelVisibilityScope,
    openPanel,
    closePanel,
  } = usePanel();
  const {
    setBreadcrumbs,
    setBreadcrumbToolbarAction,
  } = useBreadcrumbs();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const primary = usePrimaryAgentPresentation(companyId);

  const session = useQuery(accountSessionQueryOptions);
  const { current: sessionCurrent } = useAccountIdentity();
  const [searchParams, setSearchParams] = useSearchParams();
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const agents = useQuery(companyAgentsQuery(companyId));
  const memberships = useResourceMemberships(companyId);

  const roster = agents.data ?? EMPTY_AGENTS;
  const activeRoster = useMemo(
    () => roster.filter((agent) => agent.status !== "terminated"),
    [roster],
  );
  const prefScopeKey = `${companyId}:${userId ?? "__local_board__"}:${project.id}`;
  const linkedAgentId = searchParams.get("chat");
  const [chosenRecipient, setChosenRecipient] = useState<{
    scopeKey: string;
    agentId: string | null;
    peopleOnly: boolean;
  } | null>(null);
  const currentChoice = chosenRecipient?.scopeKey === prefScopeKey ? chosenRecipient : null;
  const savedPreference = useMemo(
    () => readProjectChatPreference(companyId, userId, project.id),
    [companyId, userId, project.id],
  );

  const panelScopeKey = `project-chat:${prefScopeKey}`;
  const setPanelVisibleRef = useRef(setPanelVisible);
  setPanelVisibleRef.current = setPanelVisible;
  const fallbackSidebarSyncRef = useRef<{
    scopeKey: string;
    desiredOpen: boolean;
    synced: boolean;
    lastSaved: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    if (setPanelVisibilityScope) {
      setPanelVisibilityScope({
        key: panelScopeKey,
        read: () => resolveProjectChatSidebarOpen(readProjectChatPreference(companyId, userId, project.id)),
        write: (visible) => {
          saveProjectChatPreference(companyId, userId, project.id, { sidebarOpen: visible });
        },
      });
      return () => {
        clearPanelVisibilityScope?.(panelScopeKey);
      };
    }
    const desiredOpen = resolveProjectChatSidebarOpen(readProjectChatPreference(companyId, userId, project.id));
    fallbackSidebarSyncRef.current = {
      scopeKey: panelScopeKey,
      desiredOpen,
      synced: panelVisible === desiredOpen,
      lastSaved: desiredOpen,
    };
    if (panelVisible !== desiredOpen) {
      setPanelVisibleRef.current(desiredOpen);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelScopeKey, companyId, userId, project.id, setPanelVisibilityScope, clearPanelVisibilityScope]);

  useEffect(() => {
    if (setPanelVisibilityScope) return;
    const sync = fallbackSidebarSyncRef.current;
    if (!sync || sync.scopeKey !== panelScopeKey) return;
    if (!sync.synced) {
      if (panelVisible === sync.desiredOpen) sync.synced = true;
      return;
    }
    if (panelVisible !== sync.lastSaved) {
      sync.lastSaved = panelVisible;
      saveProjectChatPreference(companyId, userId, project.id, { sidebarOpen: panelVisible });
    }
  }, [panelVisible, panelScopeKey, companyId, userId, project.id, setPanelVisibilityScope]);

  const wantedAgentId = currentChoice?.agentId ?? linkedAgentId ?? savedPreference.agentId ?? null;
  const waitingForDefaultAgent = !agents.isFetched || (!wantedAgentId && Boolean(primary?.loading));

  const resolvedAgentId = useMemo(() => waitingForDefaultAgent ? null : resolveProjectChatAgentId({
    agents: activeRoster,
    primaryAgentId: primary?.primaryAgentId ?? null,
    savedAgentId: wantedAgentId,
  }), [waitingForDefaultAgent, activeRoster, primary?.primaryAgentId, wantedAgentId]);
  const peopleOnly = currentChoice ? currentChoice.peopleOnly : !linkedAgentId && savedPreference.peopleOnly === true;

  const activeAgent = useMemo(
    () => (resolvedAgentId ? activeRoster.find((agent) => agent.id === resolvedAgentId) : undefined),
    [activeRoster, resolvedAgentId],
  );

  const sessionReady = session.isFetched && sessionCurrent;
  const { timeline: roomTimeline, lanes, pending: timelinePending } = useProjectChatRoomTimeline(companyId, project.id, sessionReady);
  const [feed] = useState(createProjectChatFeed);
  const [shell, setShell] = useState<HTMLElement | null>(null);
  const [laneIssueIds, setLaneIssueIds] = useState<Readonly<Record<string, string>>>({});
  const handleLaneIssue = useCallback((agentId: string, issueId: string | null) => {
    setLaneIssueIds((current) => {
      if ((current[agentId] ?? null) === issueId) return current;
      const { [agentId]: _previous, ...rest } = current;
      return issueId ? { ...rest, [agentId]: issueId } : rest;
    });
  }, []);

  useLayoutEffect(
    () => setVisibleProjectChatLanes([...lanes.map((lane) => lane.issueId), ...Object.values(laneIssueIds)]),
    [lanes, laneIssueIds],
  );
  const myLaneAgentIds = useMemo(
    () => lanes.flatMap((lane) => (lane.mine ? [lane.agentId] : [])).join("\0"),
    [lanes],
  );
  const orderedAgents = useMemo(() => {
    const mine = new Set(myLaneAgentIds.split("\0"));
    return activeRoster
      .filter((agent) => agent.id === activeAgent?.id || mine.has(agent.id) || (isSelectableChatAgent(agent)
        && (!memberships.isSuccess || resourceMembershipState(memberships.data, "agent", agent.id) !== "left")))
      .sort((left, right) => Number(mine.has(right.id)) - Number(mine.has(left.id))
        || AGENT_NAME_COLLATOR.compare(left.name, right.name));
  }, [activeRoster, activeAgent?.id, myLaneAgentIds, memberships.isSuccess, memberships.data]);
  const agentById = useMemo(() => new Map(roster.map((agent) => [agent.id, agent])), [roster]);

  const recipientValue: ProjectChatRecipientValue = peopleOnly || !activeAgent
    ? PROJECT_CHAT_PEOPLE
    : `agent:${activeAgent.id}`;
  const recipientValueRef = useRef(recipientValue);
  recipientValueRef.current = recipientValue;
  const composers = useRef(new Map<ProjectChatRecipientValue, RefObject<ProjectChatComposerHandle>>());
  const waitingChoice = useRef<{ value: ProjectChatRecipientValue; quote: string } | null>(null);
  const focusNextComposer = useRef(false);
  const draftKeyFor = useCallback(
    (recipient: ProjectChatRecipientValue) => projectChatDraftKey({ companyId, userId, projectId: project.id, recipient }),
    [companyId, userId, project.id],
  );
  useEffect(() => {
    waitingChoice.current = null;
  }, [prefScopeKey]);

  const selectRecipient = useCallback((wanted: ProjectChatRecipientValue, quote = "") => {
    const value = activeRoster.some((agent) => `agent:${agent.id}` === wanted) ? wanted : PROJECT_CHAT_PEOPLE;
    const composer = composers.current.get(recipientValue)?.current;
    if (value === recipientValue) {
      waitingChoice.current = null;
      if (quote) composer?.addText(quote);
      else composer?.focus();
      return true;
    }
    const refusal = composer?.blockedReason();
    if (refusal) {
      composer?.refuse(refusal);
      return false;
    }
    if (composer?.sending()) {
      waitingChoice.current = { value, quote };
      composer.announceWait();
      return true;
    }
    waitingChoice.current = null;
    const next = composers.current.get(value)?.current;
    const text = composer?.takeText() ?? "";
    saveDraft(draftKeyFor(recipientValue), "");
    const nextKey = draftKeyFor(value);
    const moved = quote ? `${quote}${text}` : text;
    if (moved.trim()) {
      const waiting = loadDraft(nextKey);
      const merged = waiting.trim() ? `${waiting.trimEnd()}\n\n${moved}` : moved;
      if (!next) saveDraft(nextKey, merged);
      if (next ? !next.acceptsText() : loadDraft(nextKey) !== merged) {
        composer?.addText(text);
        composer?.refuse("An earlier message there isn't confirmed yet. Clear this text, then switch to check it.");
        return false;
      }
      next?.addText(moved);
    }
    focusNextComposer.current = true;
    const agentId = value === PROJECT_CHAT_PEOPLE ? resolvedAgentId : value.slice("agent:".length);
    setChosenRecipient({ scopeKey: prefScopeKey, agentId, peopleOnly: value === PROJECT_CHAT_PEOPLE });
    saveProjectChatPreference(companyId, userId, project.id, { agentId, peopleOnly: value === PROJECT_CHAT_PEOPLE });
    if (linkedAgentId && agentId && linkedAgentId !== agentId) {
      setSearchParams((current) => {
        const params = new URLSearchParams(current);
        params.set("chat", agentId);
        return params;
      }, { replace: true });
    }
    void client.invalidateQueries({ queryKey: queryKeys.projectChat.timeline(companyId, project.id) }, { cancelRefetch: false });
    return true;
  }, [activeRoster, recipientValue, draftKeyFor, resolvedAgentId, prefScopeKey, companyId, userId, project.id, linkedAgentId, setSearchParams, client]);
  const selectRecipientRef = useRef(selectRecipient);
  selectRecipientRef.current = selectRecipient;
  const select = useCallback<ProjectChatRecipient["select"]>((value, quote) => selectRecipientRef.current(value, quote), []);

  const registerComposer = useCallback((value: ProjectChatRecipientValue, handle: RefObject<ProjectChatComposerHandle>) => {
    composers.current.set(value, handle);
    return () => {
      if (composers.current.get(value) === handle) composers.current.delete(value);
    };
  }, []);
  const focusComposer = useCallback(() => {
    let attempts = FOCUS_ATTEMPTS;
    let frame = 0;
    const focus = () => {
      attempts -= 1;
      if (!composers.current.get(recipientValueRef.current)?.current.focus() && attempts > 0) frame = requestAnimationFrame(focus);
    };
    frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (!focusNextComposer.current) return;
    focusNextComposer.current = false;
    return focusComposer();
  }, [recipientValue, focusComposer]);
  const flushRecipient = useCallback((value: ProjectChatRecipientValue, sent: boolean) => {
    if (value !== recipientValueRef.current) return;
    const waiting = waitingChoice.current;
    if (!sent) waitingChoice.current = null;
    else if (waiting) selectRecipientRef.current(waiting.value, waiting.quote);
  }, []);
  const recipient = useMemo<ProjectChatRecipient>(() => ({
    value: recipientValue,
    label: recipientValue === PROJECT_CHAT_PEOPLE ? "only people" : activeAgent?.name ?? "",
    agents: orderedAgents,
    draftKey: draftKeyFor(recipientValue),
    select,
    registerComposer: (handle) => registerComposer(recipientValue, handle),
    flush: (sent) => flushRecipient(recipientValue, sent),
  }), [recipientValue, activeAgent?.name, orderedAgents, draftKeyFor, select, registerComposer, flushRecipient]);
  const peopleRecipient = useMemo<ProjectChatRecipient>(() => ({
    value: PROJECT_CHAT_PEOPLE,
    label: "only people",
    agents: orderedAgents,
    draftKey: draftKeyFor(PROJECT_CHAT_PEOPLE),
    select,
    registerComposer: (handle) => registerComposer(PROJECT_CHAT_PEOPLE, handle),
    flush: (sent) => flushRecipient(PROJECT_CHAT_PEOPLE, sent),
  }), [orderedAgents, draftKeyFor, select, registerComposer, flushRecipient]);
  const identity = useMemo<ProjectChatIdentity>(
    () => ({ companyId, projectId: project.id, currentUserId: userId, agentById }),
    [companyId, project.id, userId, agentById],
  );

  const agentsView = useQueryView(agents);
  const sessionView = useQueryView(session);
  useLayoutEffect(() => {
    setBreadcrumbs([
      {
        label: project.name,
        leading: <ProjectTile color={project.color ?? null} icon={project.icon ?? null} size="sm" />,
        leadingKey: `${project.id}:${project.color ?? ""}:${project.icon ?? ""}`,
        documentTitle: project.name,
        ...(isMobile ? {
          trailing: (
            <ProjectChatActionsMenu
              canonicalProjectRef={canonicalProjectRef}
              projectName={project.name}
            />
          ),
          trailingKey: `${canonicalProjectRef}:${project.name}`,
        } : {}),
      },
    ]);
  }, [setBreadcrumbs, project.id, project.name, project.color, project.icon, isMobile, canonicalProjectRef]);

  const desktopToolbarActions = useMemo(
    () =>
      isMobile ? null : (
        <ProjectChatActionsMenu
          canonicalProjectRef={canonicalProjectRef}
          projectName={project.name}
        />
      ),
    [isMobile, canonicalProjectRef, project.name],
  );

  useEffect(() => {
    setBreadcrumbToolbarAction(desktopToolbarActions);
    return () => setBreadcrumbToolbarAction(null);
  }, [desktopToolbarActions, setBreadcrumbToolbarAction]);

  const noActiveAgents = !waitingForDefaultAgent && !agents.isPending && !activeAgent && agentsView.kind !== "error";
  useLayoutEffect(() => {
    if (!noActiveAgents || isMobile) return;
    openPanel(
      <div className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Tasks</h2>
        <CoordinatorProjectTasksPanel companyId={companyId} projectId={project.id} />
      </div>,
    );
    return () => closePanel();
  }, [noActiveAgents, isMobile, openPanel, closePanel, companyId, project.id, coordinatorWorkspaceEnabled]);

  const projectPageContext = useMemo(
    () => buildProjectChatPageContext(project, canonicalProjectRef),
    [project.id, project.name, project.urlKey, canonicalProjectRef],
  );

  const activeLane = useProjectChatFeedValue(
    feed,
    useCallback((open: ProjectChatFeedLanes) => activeAgent ? open.get(`agent:${activeAgent.id}`) ?? null : null, [activeAgent?.id]),
  );
  const activeDockReady = recipientValue === PROJECT_CHAT_PEOPLE || Boolean(activeLane?.dock);
  const [revealed, setRevealed] = useState(false);
  const settled = !timelinePending && (peopleOnly || !activeAgent || activeLane?.ready || activeLane?.failed);
  if (settled && !revealed) setRevealed(true);
  const [dockedValue, setDockedValue] = useState(recipientValue);
  if (activeDockReady && dockedValue !== recipientValue) setDockedValue(recipientValue);

  const recentLaneAgentIds = useMemo(() => {
    const byLane = new Map(lanes.flatMap((lane) => (lane.mine ? [[lane.issueId, lane.agentId] as const] : [])));
    const recent = new Set<string>();
    for (let index = roomTimeline.entries.length - 1; index >= 0; index -= 1) {
      const agentId = byLane.get(roomTimeline.entries[index]!.laneId ?? "");
      if (agentId) recent.add(agentId);
    }
    for (const agentId of byLane.values()) recent.add(agentId);
    return [...recent];
  }, [lanes, roomTimeline.entries]);
  const [openAgentIds, setOpenAgentIds] = useState<readonly string[]>([]);
  if (activeAgent && !openAgentIds.includes(activeAgent.id)) setOpenAgentIds([...openAgentIds, activeAgent.id]);
  const activeAgentById = useMemo(() => new Map(activeRoster.map((agent) => [agent.id, agent])), [activeRoster]);
  const nextLaneAgentId = revealed && openAgentIds.length < OPEN_LANES
    ? recentLaneAgentIds.find((id) => activeAgentById.has(id) && !openAgentIds.includes(id))
    : undefined;
  const openLanesReady = useProjectChatFeedValue(
    feed,
    useCallback((open: ProjectChatFeedLanes) => openAgentIds.every((id) => open.get(`agent:${id}`)?.ready), [openAgentIds]),
  );
  useEffect(() => {
    if (!nextLaneAgentId) return;
    const timer = window.setTimeout(
      () => setOpenAgentIds((current) => current.includes(nextLaneAgentId) ? current : [...current, nextLaneAgentId]),
      openLanesReady ? 0 : NEXT_LANE_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [nextLaneAgentId, openLanesReady]);

  const location = useLocation();
  const [pageAgentId, setPageAgentId] = useState<string | null>(null);
  const pageAgentOpen = pageAgentId !== null && activeAgentById.has(pageAgentId) && openAgentIds.includes(pageAgentId);
  const pageMayMove = !pageAgentOpen || (!panelVisible && !location.hash);
  if (activeAgent && pageMayMove && pageAgentId !== activeAgent.id) setPageAgentId(activeAgent.id);

  const laneTaskOpeners = useRef(new Map<string, (target: TaskPanelPeekTarget) => void>());
  const [taskPeekCount, setTaskPeekCount] = useState(0);
  const registerLaneTaskPeek = useCallback((agentId: string, open: ((target: TaskPanelPeekTarget) => void) | null) => {
    if (open) laneTaskOpeners.current.set(agentId, open);
    else laneTaskOpeners.current.delete(agentId);
    setTaskPeekCount(laneTaskOpeners.current.size);
  }, []);
  const pageAgentIdRef = useRef(pageAgentId);
  pageAgentIdRef.current = pageAgentId;
  const activeAgentIdRef = useRef(activeAgent?.id ?? null);
  activeAgentIdRef.current = activeAgent?.id ?? null;
  const openProjectTaskInPanel = useCallback((target: TaskPanelPeekTarget) => {
    const preferredAgentId = pageAgentIdRef.current ?? activeAgentIdRef.current;
    const opener = (preferredAgentId ? laneTaskOpeners.current.get(preferredAgentId) : undefined)
      ?? (activeAgentIdRef.current ? laneTaskOpeners.current.get(activeAgentIdRef.current) : undefined)
      ?? laneTaskOpeners.current.values().next().value;
    opener?.(target);
  }, []);
  const projectTaskPeek = useMemo<TaskPanelPeek | null>(() => (
    taskPeekCount > 0
      ? {
          open: openProjectTaskInPanel,
          isOpen: () => false,
          opensOnClick: true,
          currentTaskRefs: [...new Set([...lanes.map((lane) => lane.issueId), ...Object.values(laneIssueIds)])],
        }
      : null
  ), [taskPeekCount, openProjectTaskInPanel, lanes, laneIssueIds]);

  const laneUses = useRef(new Map<string, number>());
  useEffect(() => {
    if (activeAgent) laneUses.current.set(activeAgent.id, Date.now());
  }, [activeAgent?.id]);
  useEffect(() => {
    if (openAgentIds.length <= OPEN_LANES || dockedValue !== recipientValue) return;
    let closing: string | null = null;
    for (const id of openAgentIds) {
      if (id === activeAgent?.id || id === pageAgentId) continue;
      const composer = composers.current.get(`agent:${id}`)?.current;
      if (composer?.sending() || composer?.blockedReason()) continue;
      if (closing === null || (laneUses.current.get(id) ?? 0) <= (laneUses.current.get(closing) ?? 0)) closing = id;
    }
    if (closing !== null) setOpenAgentIds((current) => current.filter((id) => id !== closing));
  }, [openAgentIds, dockedValue, recipientValue, activeAgent?.id, pageAgentId]);

  const shownLaneIds = useProjectChatFeedValue(
    feed,
    useCallback((open: ProjectChatFeedLanes) => [...open.values()].flatMap((lane) => (lane.ready && lane.issueId ? [lane.issueId] : [])).join("\0"), []),
  );
  const activeIssueId = activeLane?.issueId ?? null;
  const timeline = useMemo<ProjectChatTimeline>(() => ({
    ...roomTimeline,
    otherLanes: peopleOnly || !activeIssueId ? lanes : lanes.filter((lane) => lane.issueId !== activeIssueId),
    shownLanes: new Set(shownLaneIds.split("\0")),
  }), [roomTimeline, lanes, activeIssueId, peopleOnly, shownLaneIds]);

  if (agents.isPending || session.isPending || waitingForDefaultAgent
    || agentsView.kind === "reconnecting" || sessionView.kind === "reconnecting") {
    return (
      <p className="py-4 text-sm text-muted-foreground">Loading project chat…</p>
    );
  }

  const failed = [agentsView, sessionView].find((view) => view.kind === "error");
  if (failed) {
    return (
      <QueryErrorState
        size="page"
        error={failed.error}
        action="load this project chat"
        onRetry={failed.retry}
        retrying={failed.isFetching}
      />
    );
  }

  return (
    <ProjectChatIdentityContext.Provider value={identity}>
      <ProjectChatRecipientContext.Provider value={recipient}>
        <ProjectChatTimelineContext.Provider value={timeline}>
          <div
            ref={bindTaskViewport}
            data-task-chat-shell=""
            className="flex h-full min-h-0 w-full flex-col"
          >
            {openAgentIds.map((id) => {
              const agent = activeAgentById.get(id);
              const value: ProjectChatRecipientValue = `agent:${id}`;
              return agent ? (
                <ProjectChatLaneSurface
                  key={`${project.id}:${id}:${userId}`}
                  feed={feed}
                  shell={shell}
                  companyId={companyId}
                  projectId={project.id}
                  userId={userId}
                  agent={agent}
                  agents={orderedAgents}
                  draftKey={draftKeyFor(value)}
                  enabled={sessionReady}
                  active={value === recipientValue}
                  docked={value === dockedValue}
                  dockReady={value === recipientValue && activeDockReady}
                  ownsPage={id === pageAgentId}
                  pageContext={projectPageContext}
                  onTakePage={setPageAgentId}
                  onFocusComposer={focusComposer}
                  onIssue={handleLaneIssue}
                  onRegisterTaskPeek={registerLaneTaskPeek}
                  select={select}
                  registerComposer={registerComposer}
                  flush={flushRecipient}
                />
              ) : null;
            })}
            <TaskPanelPeekContext.Provider value={projectTaskPeek}>
              <ProjectChatFeed
                feed={feed}
                revealed={revealed}
                mobile={isMobile}
                coordinator={coordinatorWorkspaceEnabled}
                focusBlocked={!revealed}
                shellRef={setShell}
                notice={activeAgent ? null : (
                  <>
                    <p className="text-sm font-medium text-foreground">No active agents available for this project.</p>
                    <p className="text-sm text-muted-foreground">
                      You can still write to the people here. Create or resume an agent to work in {project.name}.
                    </p>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" asChild>
                        <Link to="/agents/all">Browse agents</Link>
                      </Button>
                      <Button variant="ghost" size="sm" asChild>
                        <Link to={projectDetailHref(canonicalProjectRef, "general")}>Project settings</Link>
                      </Button>
                    </div>
                  </>
                )}
              >
                {dockedValue === PROJECT_CHAT_PEOPLE ? (
                  <ProjectChatRecipientContext.Provider value={peopleRecipient}>
                    <TaskChatComposerDock mobile={isMobile} streamlined concealed={!revealed} waiting={recipientValue !== PROJECT_CHAT_PEOPLE}>
                      <div className="relative isolate flex flex-col" data-testid="task-chat-composer-stack">
                        <ProjectChatActivity />
                        <ProjectChatPeopleComposer mobile={isMobile} />
                      </div>
                    </TaskChatComposerDock>
                  </ProjectChatRecipientContext.Provider>
                ) : null}
              </ProjectChatFeed>
            </TaskPanelPeekContext.Provider>
          </div>
        </ProjectChatTimelineContext.Provider>
      </ProjectChatRecipientContext.Provider>
    </ProjectChatIdentityContext.Provider>
  );
}
