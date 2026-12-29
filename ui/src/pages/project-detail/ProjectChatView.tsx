import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, MoreVertical, Settings, Settings2 } from "lucide-react";
import type { Agent, Issue, MinichatPageContextPayload, Project } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { accountSessionQueryOptions, useAccountIdentity } from "@/api/companies-query";
import { AgentConversationSidebar } from "@/components/AgentConversationSidebar";
import { useAgentChatPins } from "@/components/AgentChatPin";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorConversationTasksPanel";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { ProjectTile } from "@/components/ProjectTile";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DOCUMENT_TITLE_SEPARATOR, useBreadcrumbs } from "@/context/BreadcrumbContext";
import { usePanel } from "@/context/PanelContext";
import { useSidebar } from "@/context/SidebarContext";
import { useAgentPrewarm } from "@/hooks/useAgentPrewarm";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resourceMembershipState, useResourceMemberships } from "@/hooks/useResourceMemberships";
import { AGENT_CHATS_STALE_TIME_MS, agentChatsListQuery } from "@/lib/agent-chats-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isColdIssueChat } from "@/lib/issueDetailCache";
import {
  readProjectChatPreference,
  resolveProjectChatAgentId,
  resolveProjectChatSidebarOpen,
  saveProjectChatPreference,
} from "@/lib/project-chat-preferences";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { TaskDetailSurface } from "@/pages/IssueDetail";
import { projectDetailHref } from "./project-settings-navigation";

const EMPTY_AGENTS: Agent[] = [];
const AGENT_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

/**
 * Build the structured `pageContext` attached to chat messages sent from a
 * project chat view so the agent receives the active project identity even
 * though the underlying per-agent conversation issue is shared across projects.
 */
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
    setBreadcrumbTitleAddon,
    setBreadcrumbToolbarAction,
  } = useBreadcrumbs();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const primary = usePrimaryAgentPresentation(companyId);
  const agentChatPins = useAgentChatPins();

  const session = useQuery(accountSessionQueryOptions);
  const { current: sessionCurrent } = useAccountIdentity();
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const agents = useQuery(companyAgentsQuery(companyId));
  const chats = useQuery({
    ...agentChatsListQuery(companyId, userId),
    enabled: sessionCurrent,
  });
  const memberships = useResourceMemberships(companyId);

  const roster = agents.data ?? EMPTY_AGENTS;
  const activeRoster = useMemo(
    () => roster.filter((agent) => agent.status !== "terminated"),
    [roster],
  );
  const chatByAgentId = useMemo(
    () =>
      new Map(
        (chats.data ?? []).flatMap((chat) =>
          chat.conversationAgentId ? [[chat.conversationAgentId, chat] as const] : [],
        ),
      ),
    [chats.data],
  );
  const pinnedKeysSignature = agentChatPins.orderedKeys.join("\0");
  const pinnedAgentIds = useMemo(() => {
    const prefix = `agent-chat:${companyId}:`;
    return pinnedKeysSignature
      ? pinnedKeysSignature
          .split("\0")
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length))
      : [];
  }, [companyId, pinnedKeysSignature]);

  const prefScopeKey = `${companyId}:${userId ?? "__local_board__"}:${project.id}`;
  const [selectedAgentOverride, setSelectedAgentOverride] = useState<{
    scopeKey: string;
    agentId: string;
  } | null>(null);
  const savedPreference = useMemo(
    () => readProjectChatPreference(companyId, userId, project.id),
    [companyId, userId, project.id],
  );

  // Bind a per-project PanelVisibilityScope (defaulting to open when unset) so
  // PanelContext restores and persists this project's right sidebar state without
  // clobbering global or per-agent chat panel preferences.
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

  const waitingForDefaultAgent =
    !agents.isFetched || (!selectedAgentOverride && !savedPreference.agentId && Boolean(primary?.loading));

  const resolvedAgentId = useMemo(() => {
    if (waitingForDefaultAgent) return null;
    const overrideId =
      selectedAgentOverride?.scopeKey === prefScopeKey ? selectedAgentOverride.agentId : null;
    return resolveProjectChatAgentId({
      agents: activeRoster,
      primaryAgentId: primary?.primaryAgentId ?? null,
      savedAgentId: overrideId ?? savedPreference.agentId ?? null,
    });
  }, [
    waitingForDefaultAgent,
    selectedAgentOverride,
    prefScopeKey,
    activeRoster,
    primary?.primaryAgentId,
    savedPreference.agentId,
  ]);

  const activeAgent = useMemo(
    () => (resolvedAgentId ? activeRoster.find((agent) => agent.id === resolvedAgentId) : undefined),
    [activeRoster, resolvedAgentId],
  );

  const orderedAgents = useMemo(() => {
    const byId = new Map(activeRoster.map((agent) => [agent.id, agent]));
    const conversations = (chats.data ?? []).flatMap((chat) => {
      const agent = chat.conversationAgentId ? byId.get(chat.conversationAgentId) : undefined;
      return agent ? [agent] : [];
    });
    const listedIds = new Set(conversations.map((agent) => agent.id));
    if (activeAgent && !listedIds.has(activeAgent.id)) {
      conversations.unshift(activeAgent);
      listedIds.add(activeAgent.id);
    }
    const teammates = activeRoster
      .filter(
        (agent) =>
          !listedIds.has(agent.id) &&
          (!memberships.isSuccess || resourceMembershipState(memberships.data, "agent", agent.id) !== "left"),
      )
      .sort((left, right) => AGENT_NAME_COLLATOR.compare(left.name, right.name));
    return [...conversations, ...teammates];
  }, [activeRoster, chats.data, activeAgent, memberships.isSuccess, memberships.data]);

  const visibleAgentIds = useMemo(
    () => new Set(orderedAgents.map((agent) => agent.id)),
    [orderedAgents],
  );
  const unreadMessageCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const chat of chats.data ?? []) {
      if (chat.conversationAgentId && chat.unreadMessageCount && visibleAgentIds.has(chat.conversationAgentId)) {
        counts.set(chat.conversationAgentId, chat.unreadMessageCount);
      }
    }
    return counts;
  }, [chats.data, visibleAgentIds]);
  const unreadAgentIds = useMemo(
    () =>
      (chats.data ?? []).flatMap((chat) =>
        chat.isUnreadForMe && chat.conversationAgentId ? [chat.conversationAgentId] : [],
      ),
    [chats.data],
  );
  const existingChatAgentIds = useMemo(() => {
    const ids = (chats.data ?? []).flatMap((chat) =>
      chat.conversationAgentId ? [chat.conversationAgentId] : [],
    );
    if (activeAgent && !chatByAgentId.has(activeAgent.id)) ids.unshift(activeAgent.id);
    return ids;
  }, [chats.data, chatByAgentId, activeAgent]);

  const handleSelectAgent = useCallback(
    (agent: Agent) => {
      setSelectedAgentOverride({ scopeKey: prefScopeKey, agentId: agent.id });
      saveProjectChatPreference(companyId, userId, project.id, { agentId: agent.id });
      const existing = chatByAgentId.get(agent.id);
      if (existing?.id && isColdIssueChat(client, [existing.id, existing.identifier])) {
        void startIssueChatBootstrap(client, companyId, existing.id, [existing.id, existing.identifier]);
      }
    },
    [prefScopeKey, companyId, userId, project.id, chatByAgentId, client],
  );

  const refetchAgents = agents.refetch;
  const refetchChats = chats.refetch;
  const refetchSession = session.refetch;
  const handleRetryAgents = useCallback(() => {
    void refetchAgents();
    void refetchChats();
    void refetchSession();
  }, [refetchAgents, refetchChats, refetchSession]);

  const agentsView = useQueryView(agents);
  const sessionView = useQueryView(session);
  const pickerError = agentsView.kind === "error" ? agents.error : null;

  useLayoutEffect(() => {
    const activeAgentName = activeAgent?.name?.trim();
    setBreadcrumbs([
      {
        label: project.name,
        leading: <ProjectTile color={project.color ?? null} icon={project.icon ?? null} size="sm" />,
        leadingKey: `${project.id}:${project.color ?? ""}:${project.icon ?? ""}`,
        documentTitle: activeAgentName
          ? `${activeAgentName}${DOCUMENT_TITLE_SEPARATOR}${project.name}`
          : project.name,
      },
    ]);
  }, [setBreadcrumbs, project.id, project.name, project.color, project.icon, activeAgent?.name]);

  const desktopAgentSwitcher = useMemo(
    () =>
      isMobile ? null : (
        <AgentConversationSidebar
          topNavSwitcher
          agents={orderedAgents}
          availableAgents={activeRoster}
          existingChatAgentIds={existingChatAgentIds}
          activeId={activeAgent?.id}
          activeAgent={activeAgent}
          unreadAgentIds={unreadAgentIds}
          unreadMessageCounts={unreadMessageCounts}
          pinnedAgentIds={pinnedAgentIds}
          loading={agents.isPending || waitingForDefaultAgent}
          error={pickerError}
          onRetry={handleRetryAgents}
          onSelect={handleSelectAgent}
        />
      ),
    [
      isMobile,
      orderedAgents,
      activeRoster,
      existingChatAgentIds,
      activeAgent,
      unreadAgentIds,
      unreadMessageCounts,
      pinnedAgentIds,
      agents.isPending,
      waitingForDefaultAgent,
      pickerError,
      handleRetryAgents,
      handleSelectAgent,
    ],
  );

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
    setBreadcrumbTitleAddon(desktopAgentSwitcher);
    return () => setBreadcrumbTitleAddon(null);
  }, [desktopAgentSwitcher, setBreadcrumbTitleAddon]);

  useEffect(() => {
    setBreadcrumbToolbarAction(desktopToolbarActions);
    return () => setBreadcrumbToolbarAction(null);
  }, [desktopToolbarActions, setBreadcrumbToolbarAction]);

  const chatKey = queryKeys.agentChats.detail(companyId, userId, activeAgent?.id);
  const chat = useQuery({
    queryKey: chatKey,
    staleTime: AGENT_CHATS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: () => agentChatsApi.get(companyId, activeAgent!.id),
    initialData: () => {
      if (!activeAgent || !session.isSuccess) return undefined;
      return client
        .getQueryData<Issue[]>(queryKeys.agentChats.list(companyId, userId))
        ?.find((issue) => issue.companyId === companyId && issue.conversationAgentId === activeAgent.id);
    },
    initialDataUpdatedAt: () => {
      const listState = client.getQueryState(queryKeys.agentChats.list(companyId, userId));
      return listState?.isInvalidated ? 0 : listState?.dataUpdatedAt;
    },
    enabled: Boolean(activeAgent && session.isFetched),
  });
  const chatView = useQueryView(chat);
  const effectiveChat = chat.data;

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

  const chatTargetKey = activeAgent?.id
    ? `${companyId}:${userId ?? ""}:${activeAgent.id}`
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
    enabled: Boolean(activeAgent?.id),
  });

  const creating = useRef<Promise<Issue> | null>(null);
  useEffect(() => {
    creating.current = null;
  }, [companyId, userId, activeAgent?.id]);

  const ensureIssue = useCallback(async () => {
    if (!activeAgent) throw new Error("Agent not found");
    if (effectiveChat) return effectiveChat;
    const promise = (creating.current ??= agentChatsApi.ensure(companyId, activeAgent.id));
    try {
      const issue = await promise;
      client.setQueryData(queryKeys.issues.detail(issue.id), issue);
      client.setQueryData(queryKeys.agentChats.detail(companyId, userId, activeAgent.id), issue);
      void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) });
      return issue;
    } catch (error) {
      creating.current = null;
      throw error;
    }
  }, [activeAgent, effectiveChat, companyId, client, userId]);

  // When a project has no selectable agents yet, still populate the right tasks sidebar.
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

  const mobileSwitcher = isMobile ? (
    <div className="-mx-(--main-content-gutter) -mt-(--main-content-gutter) mb-3 flex items-center gap-1 border-b border-border bg-background pr-2">
      <div className="min-w-0 flex-1 [&>div]:border-b-0">
        <AgentConversationSidebar
          mobileSwitcher
          agents={orderedAgents}
          availableAgents={activeRoster}
          existingChatAgentIds={existingChatAgentIds}
          activeId={activeAgent?.id}
          activeAgent={activeAgent}
          unreadAgentIds={unreadAgentIds}
          unreadMessageCounts={unreadMessageCounts}
          pinnedAgentIds={pinnedAgentIds}
          loading={agents.isPending || waitingForDefaultAgent}
          error={pickerError}
          onRetry={handleRetryAgents}
          onSelect={handleSelectAgent}
        />
      </div>
      <ProjectChatActionsMenu
        canonicalProjectRef={canonicalProjectRef}
        projectName={project.name}
        activeAgent={activeAgent}
      />
    </div>
  ) : null;

  const projectPageContext = useMemo(
    () => buildProjectChatPageContext(project, canonicalProjectRef),
    [project.id, project.name, project.urlKey, canonicalProjectRef],
  );

  const conversationProp = useMemo(
    () =>
      activeAgent
        ? {
            agent: activeAgent,
            issue: effectiveChat ?? null,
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
      <>
        {mobileSwitcher}
        <p className="py-4 text-sm text-muted-foreground">Loading project chat…</p>
      </>
    );
  }

  const failed = [agentsView, sessionView, chatView].find((view) => view.kind === "error");
  if (failed) {
    return (
      <>
        {mobileSwitcher}
        <QueryErrorState
          size="page"
          error={failed.error}
          action="load this project chat"
          onRetry={failed.retry}
          retrying={failed.isFetching}
        />
      </>
    );
  }

  if (!activeAgent) {
    return (
      <>
        {mobileSwitcher}
        <div className="mx-auto flex max-w-md flex-col items-start gap-3 py-12">
          <p className="text-sm font-medium text-foreground">No active agents available for this project.</p>
          <p className="text-sm text-muted-foreground">
            Create or resume an agent to start chatting in {project.name}.
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link to="/agents/all">Browse agents</Link>
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <Link to={projectDetailHref(canonicalProjectRef, "general")}>Project settings</Link>
            </Button>
          </div>
        </div>
      </>
    );
  }

  if (chat.isPending) {
    return (
      <>
        {mobileSwitcher}
        <p className="py-4 text-sm text-muted-foreground">Loading conversation…</p>
      </>
    );
  }

  return (
    <>
      {mobileSwitcher}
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
    </>
  );
}
