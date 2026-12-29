import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, MoreVertical, Settings, Settings2 } from "lucide-react";
import type { Agent, Issue, MinichatPageContextPayload, Project, ProjectChatLane } from "@paperclipai/shared";
import { accountSessionQueryOptions, useAccountIdentity } from "@/api/companies-query";
import { projectsApi } from "@/api/projects";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorProjectTasksPanel";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { ProjectChatPeopleRoom } from "@/components/project-chat/ProjectChatPeopleRoom";
import {
  PROJECT_CHAT_PEOPLE,
  ProjectChatIdentityContext,
  ProjectChatLaneAgentContext,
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
import { useAgentPrewarm } from "@/hooks/useAgentPrewarm";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resourceMembershipState, useResourceMemberships } from "@/hooks/useResourceMemberships";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { loadDraft, saveDraft } from "@/lib/composer-draft";
import { startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isColdIssueChat } from "@/lib/issueDetailCache";
import { setActiveProjectChatLane, setVisibleProjectChatLanes } from "@/lib/project-chat-active-lane";
import {
  isSelectableChatAgent,
  readProjectChatPreference,
  resolveProjectChatAgentId,
  resolveProjectChatSidebarOpen,
  saveProjectChatPreference,
} from "@/lib/project-chat-preferences";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { TaskDetailSurface } from "@/pages/IssueDetail";
import { projectDetailHref } from "./project-settings-navigation";

const EMPTY_AGENTS: Agent[] = [];
const EMPTY_LANES: ProjectChatLane[] = [];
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
  activeAgent,
}: {
  canonicalProjectRef: string;
  projectName: string;
  activeAgent?: Agent;
}) {
  const [open, setOpen] = useState(false);
  const settingsHref = projectDetailHref(canonicalProjectRef, "general");
  const agentRoute = activeAgent
    ? encodeURIComponent(activeAgent.status === "terminated" ? activeAgent.id : agentRouteRef(activeAgent))
    : null;
  const configureHref = agentRoute ? agentDetailHref(agentRoute, "runtime") : null;
  const tasksHref = activeAgent
    ? `/issues?participantAgentId=${encodeURIComponent(activeAgent.id)}&view=all`
    : null;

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
        {activeAgent && configureHref ? (
          <DropdownMenuItem asChild>
            <Link to={configureHref}>
              <Settings2 aria-hidden="true" className="size-4" />
              <span className="truncate">Configure {activeAgent.name}</span>
            </Link>
          </DropdownMenuItem>
        ) : null}
        {activeAgent && tasksHref ? (
          <DropdownMenuItem asChild>
            <Link to={tasksHref}>
              <CircleCheck aria-hidden="true" className="size-4" />
              <span className="truncate">View {activeAgent.name}&apos;s Tasks</span>
            </Link>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useProjectChatRoomTimeline(companyId: string, projectId: string, laneId: string | null, enabled: boolean) {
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
      entries: all.filter((entry) => entry.laneId === null || entry.laneId !== laneId),
      oldest: all.length > 0 ? Date.parse(all[0]!.createdAt) : null,
    };
  }, [data?.pages, laneId]);
  const otherLanes = useMemo(() => lanes.filter((lane) => lane.issueId !== laneId), [lanes, laneId]);
  const windowStart = hasNextPage && content.oldest !== null ? content.oldest : -Infinity;
  const timeline = useMemo<ProjectChatTimeline>(() => ({
    entries: content.entries,
    otherLanes,
    windowStart,
    hasOlder: hasNextPage,
    loadingOlder: isFetchingNextPage,
    olderError: isFetchNextPageError,
    loadOlder: fetchNextPage,
    failed: !data && error !== null,
    retry: refetch,
  }), [content.entries, otherLanes, windowStart, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, data, error, refetch]);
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

  const laneKey = queryKeys.projectChat.lane(companyId, project.id, userId, activeAgent?.id);
  const chat = useQuery({
    queryKey: laneKey,
    staleTime: PROJECT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => projectsApi.getChat(project.id, activeAgent!.id, { signal }),
    enabled: Boolean(activeAgent && session.isFetched && sessionCurrent),
  });
  const effectiveChat = chat.data ?? null;
  const laneId = effectiveChat?.id ?? null;
  useLayoutEffect(() => laneId ? setActiveProjectChatLane(laneId) : undefined, [laneId]);
  const { timeline, lanes, pending: timelinePending } = useProjectChatRoomTimeline(
    companyId, project.id, laneId, session.isFetched && sessionCurrent,
  );

  useLayoutEffect(
    () => setVisibleProjectChatLanes([...lanes.map((lane) => lane.issueId), ...(laneId ? [laneId] : [])]),
    [lanes, laneId],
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
  const composerRef = useRef<RefObject<ProjectChatComposerHandle> | null>(null);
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
    const composer = composerRef.current?.current;
    if (value === recipientValue) {
      waitingChoice.current = null;
      if (quote) composer?.addText(quote);
      else composer?.focus();
      return;
    }
    const refusal = composer?.blockedReason();
    if (refusal) {
      composer?.refuse(refusal);
      return;
    }
    if (composer?.sending()) {
      waitingChoice.current = { value, quote };
      composer.announceWait();
      return;
    }
    waitingChoice.current = null;
    const text = composer?.takeText() ?? "";
    saveDraft(draftKeyFor(recipientValue), "");
    const nextKey = draftKeyFor(value);
    const moved = quote ? `${quote}${text}` : text;
    if (moved.trim()) {
      const waiting = loadDraft(nextKey);
      const merged = waiting.trim() ? `${waiting.trimEnd()}\n\n${moved}` : moved;
      saveDraft(nextKey, merged);
      if (loadDraft(nextKey) !== merged) {
        composer?.addText(text);
        composer?.refuse("An earlier message there isn't confirmed yet. Clear this text, then switch to check it.");
        return;
      }
    }
    focusNextComposer.current = true;
    const agentId = value === PROJECT_CHAT_PEOPLE ? resolvedAgentId : value.slice("agent:".length);
    setChosenRecipient({ scopeKey: prefScopeKey, agentId, peopleOnly: value === PROJECT_CHAT_PEOPLE });
    saveProjectChatPreference(companyId, userId, project.id, { agentId, peopleOnly: value === PROJECT_CHAT_PEOPLE });
    if (linkedAgentId && agentId && linkedAgentId !== agentId) {
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        next.set("chat", agentId);
        return next;
      }, { replace: true });
    }
    void client.invalidateQueries({ queryKey: queryKeys.projectChat.timeline(companyId, project.id) }, { cancelRefetch: false });
  }, [activeRoster, recipientValue, draftKeyFor, resolvedAgentId, prefScopeKey, companyId, userId, project.id, linkedAgentId, setSearchParams, client]);

  const registerComposer = useCallback((handle: RefObject<ProjectChatComposerHandle>) => {
    composerRef.current = handle;
    let frame: number | null = null;
    let attempts = focusNextComposer.current ? 60 : 0;
    const focus = () => {
      attempts -= 1;
      frame = !handle.current.focus() && attempts > 0 ? requestAnimationFrame(focus) : null;
    };
    if (attempts > 0) {
      focusNextComposer.current = false;
      frame = requestAnimationFrame(focus);
    }
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      if (composerRef.current === handle) composerRef.current = null;
    };
  }, []);
  const flushRecipient = useCallback((sent: boolean) => {
    const waiting = waitingChoice.current;
    if (!sent) waitingChoice.current = null;
    else if (waiting) selectRecipient(waiting.value, waiting.quote);
  }, [selectRecipient]);
  const recipient = useMemo<ProjectChatRecipient>(() => ({
    value: recipientValue,
    label: recipientValue === PROJECT_CHAT_PEOPLE ? "only people" : activeAgent?.name ?? "",
    agents: orderedAgents,
    draftKey: draftKeyFor(recipientValue),
    select: selectRecipient,
    registerComposer,
    flush: flushRecipient,
  }), [recipientValue, activeAgent?.name, orderedAgents, draftKeyFor, selectRecipient, registerComposer, flushRecipient]);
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
              activeAgent={activeAgent}
            />
          ),
          trailingKey: `${canonicalProjectRef}:${activeAgent?.id ?? ""}`,
        } : {}),
      },
    ]);
  }, [setBreadcrumbs, project.id, project.name, project.color, project.icon, isMobile, canonicalProjectRef, activeAgent]);

  const desktopToolbarActions = useMemo(
    () =>
      isMobile ? null : (
        <ProjectChatActionsMenu
          canonicalProjectRef={canonicalProjectRef}
          projectName={project.name}
          activeAgent={activeAgent}
        />
      ),
    [isMobile, canonicalProjectRef, project.name, activeAgent],
  );

  useEffect(() => {
    setBreadcrumbToolbarAction(desktopToolbarActions);
    return () => setBreadcrumbToolbarAction(null);
  }, [desktopToolbarActions, setBreadcrumbToolbarAction]);

  const chatView = useQueryView(chat);

  const bootstrappedChatKeyRef = useRef<string | null>(null);
  const bootstrapKey =
    effectiveChat?.id && effectiveChat.companyId === companyId
      ? `${companyId}:${effectiveChat.id}`
      : null;
  if (bootstrapKey !== bootstrappedChatKeyRef.current) {
    bootstrappedChatKeyRef.current = bootstrapKey;
    if (bootstrapKey && effectiveChat?.id && isColdIssueChat(client, [effectiveChat.id, effectiveChat.identifier])) {
      startIssueChatBootstrap(client, companyId, effectiveChat.id, [
        effectiveChat.id,
        effectiveChat.identifier,
      ]);
    }
  }

  const chatTargetKey = activeAgent?.id && !peopleOnly
    ? `${companyId}:${userId ?? ""}:${project.id}:${activeAgent.id}`
    : null;
  const [engagedChatKey, setEngagedChatKey] = useState<string | null>(null);
  useEffect(() => {
    setEngagedChatKey((current) => (current === chatTargetKey ? current : null));
  }, [chatTargetKey]);
  const composerEngaged = chatTargetKey !== null && engagedChatKey === chatTargetKey;
  const handleComposerEngage = useCallback(
    (event: SyntheticEvent) => {
      if (!chatTargetKey || engagedChatKey === chatTargetKey) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (
        target.matches("textarea, [contenteditable='true'], [role='textbox']") ||
        Boolean(target.closest("[contenteditable='true'], [role='textbox']"))
      ) {
        setEngagedChatKey(chatTargetKey);
      }
    },
    [chatTargetKey, engagedChatKey],
  );

  useAgentPrewarm({
    agentId: activeAgent?.id,
    companyId,
    projectId: project.id,
    issueId: effectiveChat?.id ?? null,
    source: "composer",
    mode: composerEngaged ? "full" : "memory_only",
    enabled: Boolean(activeAgent?.id) && !peopleOnly,
  });

  const creating = useRef<Promise<Issue> | null>(null);
  useEffect(() => {
    creating.current = null;
  }, [companyId, userId, project.id, activeAgent?.id]);

  const ensureIssue = useCallback(async () => {
    if (!activeAgent) throw new Error("Agent not found");
    if (effectiveChat) return effectiveChat;
    const promise = (creating.current ??= projectsApi.ensureChat(project.id, activeAgent.id));
    try {
      const issue = await promise;
      client.setQueryData(queryKeys.issues.detail(issue.id), issue);
      client.setQueryData(queryKeys.projectChat.lane(companyId, project.id, userId, activeAgent.id), issue);
      return issue;
    } catch (error) {
      creating.current = null;
      throw error;
    }
  }, [activeAgent, effectiveChat, companyId, client, userId, project.id]);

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

  const conversationProp = useMemo(
    () =>
      activeAgent
        ? {
            agent: activeAgent,
            issue: effectiveChat,
            userId,
            ensureIssue,
            projectId: project.id,
            pageContext: projectPageContext,
            suppressBreadcrumbs: true as const,
          }
        : null,
    [activeAgent, effectiveChat, userId, ensureIssue, project.id, projectPageContext],
  );

  const reconnecting =
    agentsView.kind === "reconnecting" ||
    sessionView.kind === "reconnecting" ||
    chatView.kind === "reconnecting";

  if (agents.isPending || session.isPending || waitingForDefaultAgent || reconnecting) {
    return (
      <p className="py-4 text-sm text-muted-foreground">Loading project chat…</p>
    );
  }

  const failed = [agentsView, sessionView, chatView].find((view) => view.kind === "error");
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

  if ((activeAgent && chat.isPending) || timelinePending) {
    return (
      <p className="py-4 text-sm text-muted-foreground">Loading conversation…</p>
    );
  }

  if (!activeAgent) {
    return (
      <ProjectChatRoom identity={identity} timeline={timeline} recipient={recipient} laneAgentName="">
        <ProjectChatPeopleRoom mobile={isMobile}>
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
        </ProjectChatPeopleRoom>
      </ProjectChatRoom>
    );
  }

  return (
    <ProjectChatRoom identity={identity} timeline={timeline} recipient={recipient} laneAgentName={activeAgent.name}>
      <div
        className="contents"
        onFocusCapture={handleComposerEngage}
        onKeyDownCapture={handleComposerEngage}
      >
        <TaskDetailSurface
          key={`${project.id}:${activeAgent.id}:${userId}`}
          conversation={conversationProp!}
        />
      </div>
    </ProjectChatRoom>
  );
}

function ProjectChatRoom({ identity, timeline, recipient, laneAgentName, children }: {
  identity: ProjectChatIdentity;
  timeline: ProjectChatTimeline;
  recipient: ProjectChatRecipient;
  laneAgentName: string;
  children: ReactNode;
}) {
  return (
    <ProjectChatIdentityContext.Provider value={identity}>
      <ProjectChatRecipientContext.Provider value={recipient}>
        <ProjectChatLaneAgentContext.Provider value={laneAgentName}>
          <ProjectChatTimelineContext.Provider value={timeline}>{children}</ProjectChatTimelineContext.Provider>
        </ProjectChatLaneAgentContext.Provider>
      </ProjectChatRecipientContext.Provider>
    </ProjectChatIdentityContext.Provider>
  );
}
