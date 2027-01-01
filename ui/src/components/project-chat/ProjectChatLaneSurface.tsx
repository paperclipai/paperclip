import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, Issue, MinichatPageContextPayload } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import type { TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { useAgentPrewarm } from "@/hooks/useAgentPrewarm";
import { startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isColdIssueChat } from "@/lib/issueDetailCache";
import { setActiveProjectChatLane } from "@/lib/project-chat-active-lane";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { TaskDetailSurface } from "@/pages/IssueDetail";
import { ProjectChatLaneSlotContext, type ProjectChatFeed, type ProjectChatLaneSlot } from "./project-chat-feed";
import {
  ProjectChatLaneAgentContext,
  ProjectChatRecipientContext,
  type ProjectChatComposerHandle,
  type ProjectChatRecipient,
  type ProjectChatRecipientValue,
} from "./project-chat-room";

const PROJECT_CHAT_STALE_TIME_MS = 30_000;
const LANE_FALLBACK_DELAY_MS = 4_000;

export interface ProjectChatLaneSurfaceProps {
  feed: ProjectChatFeed;
  shell: HTMLElement | null;
  companyId: string;
  projectId: string;
  userId: string | null;
  agent: Agent;
  agents: readonly Agent[];
  draftKey: string;
  enabled: boolean;
  active: boolean;
  docked: boolean;
  dockReady: boolean;
  ownsPage: boolean;
  pageContext: MinichatPageContextPayload;
  onTakePage: (agentId: string) => void;
  onFocusComposer: () => void;
  onIssue: (agentId: string, issueId: string | null) => void;
  onRegisterTaskPeek: (agentId: string, open: ((target: TaskPanelPeekTarget) => void) | null) => void;
  select: ProjectChatRecipient["select"];
  registerComposer: (value: ProjectChatRecipientValue, handle: RefObject<ProjectChatComposerHandle>) => () => void;
  flush: (value: ProjectChatRecipientValue, sent: boolean) => void;
}

export const ProjectChatLaneSurface = memo(function ProjectChatLaneSurface({
  feed, shell, companyId, projectId, userId, agent, agents, draftKey, enabled, active, docked, dockReady, ownsPage,
  pageContext, onTakePage, onFocusComposer, onIssue, onRegisterTaskPeek, select, registerComposer, flush,
}: ProjectChatLaneSurfaceProps) {
  const client = useQueryClient();
  const agentId = agent.id;
  const value: ProjectChatRecipientValue = `agent:${agentId}`;
  const laneKey = queryKeys.projectChat.lane(companyId, projectId, userId, agentId);
  const chat = useQuery({
    queryKey: laneKey,
    staleTime: PROJECT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => projectsApi.getChat(projectId, agentId, { signal }),
    enabled,
  });
  const chatView = useQueryView(chat);
  const issue = chat.data ?? null;
  const issueId = issue?.id ?? null;

  useLayoutEffect(() => {
    feed.publish(value, { issueId });
    onIssue(agentId, issueId);
  }, [feed, value, issueId, onIssue, agentId]);
  useEffect(() => () => {
    feed.remove(value);
    onIssue(agentId, null);
  }, [feed, value, onIssue, agentId]);
  useLayoutEffect(() => (active && issueId ? setActiveProjectChatLane(issueId) : undefined), [active, issueId]);

  const bootstrappedChatKeyRef = useRef<string | null>(null);
  const bootstrapKey = issue && issue.companyId === companyId ? `${companyId}:${issue.id}` : null;
  if (bootstrapKey !== bootstrappedChatKeyRef.current) {
    bootstrappedChatKeyRef.current = bootstrapKey;
    if (bootstrapKey && issue && isColdIssueChat(client, [issue.id, issue.identifier])) {
      startIssueChatBootstrap(client, companyId, issue.id, [issue.id, issue.identifier]);
    }
  }

  const [engaged, setEngaged] = useState(false);
  useEffect(() => {
    if (!active) setEngaged(false);
  }, [active]);
  const handleComposerEngage = (event: SyntheticEvent) => {
    if (active && !engaged && event.target instanceof HTMLElement
      && event.target.closest("textarea, [contenteditable='true'], [role='textbox']")) setEngaged(true);
  };
  useAgentPrewarm({
    agentId,
    companyId,
    projectId,
    issueId,
    source: "composer",
    mode: engaged ? "full" : "memory_only",
    enabled: active,
  });

  const creating = useRef<Promise<Issue> | null>(null);
  const ensureIssue = useCallback(async () => {
    if (issue) return issue;
    const promise = (creating.current ??= projectsApi.ensureChat(projectId, agentId));
    try {
      const created = await promise;
      client.setQueryData(queryKeys.issues.detail(created.id), created);
      client.setQueryData(queryKeys.projectChat.lane(companyId, projectId, userId, agentId), created);
      return created;
    } catch (error) {
      creating.current = null;
      throw error;
    }
  }, [issue, agentId, companyId, client, userId, projectId]);

  const takePage = useCallback(() => onTakePage(agentId), [onTakePage, agentId]);
  const registerTaskPeek = useCallback(
    (open: ((target: TaskPanelPeekTarget) => void) | null) => onRegisterTaskPeek(agentId, open),
    [onRegisterTaskPeek, agentId],
  );
  const conversation = useMemo(() => ({
    agent,
    issue,
    userId,
    ensureIssue,
    projectId,
    pageContext,
    suppressBreadcrumbs: true as const,
    lane: value,
    ownsPage,
    onTakePage: takePage,
    onFocusComposer,
    onRegisterTaskPeek: registerTaskPeek,
  }), [agent, issue, userId, ensureIssue, projectId, pageContext, value, ownsPage, takePage, onFocusComposer, registerTaskPeek]);

  const recipient = useMemo<ProjectChatRecipient>(() => ({
    value,
    label: agent.name,
    agents,
    draftKey,
    select,
    registerComposer: (handle) => registerComposer(value, handle),
    flush: (sent) => flush(value, sent),
  }), [value, agent.name, agents, draftKey, select, registerComposer, flush]);
  const slot = useMemo<ProjectChatLaneSlot>(
    () => ({ feed, lane: value, shell, active, docked }),
    [feed, value, shell, active, docked],
  );

  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (!active || dockReady) {
      setOverdue(false);
      return;
    }
    const timer = window.setTimeout(() => setOverdue(true), LANE_FALLBACK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, dockReady]);

  const failed = active && (overdue || chatView.kind === "error");
  useLayoutEffect(() => feed.publish(value, { failed }), [feed, value, failed]);

  if (chatView.kind === "error") {
    return active ? (
      <QueryErrorState error={chatView.error} action={`load your messages to ${agent.name}`}
        onRetry={chatView.retry} retrying={chatView.isFetching} />
    ) : null;
  }
  if (chat.isPending) return null;
  return (
    <ProjectChatRecipientContext.Provider value={recipient}>
      <ProjectChatLaneAgentContext.Provider value={agent.name}>
        <ProjectChatLaneSlotContext.Provider value={slot}>
          <div
            className={cn("min-w-0 shrink-0", !active || (!dockReady && !overdue) ? "hidden" : !dockReady && "max-h-1/2 overflow-y-auto")}
            data-testid="project-chat-lane-surface"
            data-project-chat-lane={value}
            onFocusCapture={handleComposerEngage}
            onKeyDownCapture={handleComposerEngage}
          >
            <TaskDetailSurface conversation={conversation} />
          </div>
        </ProjectChatLaneSlotContext.Provider>
      </ProjectChatLaneAgentContext.Provider>
    </ProjectChatRecipientContext.Provider>
  );
});
