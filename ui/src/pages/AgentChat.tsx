import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { agentChatsApi } from "@/api/agentChats";
import { agentsApi } from "@/api/agents";
import { authApi } from "@/api/auth";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useCompany } from "@/context/CompanyContext";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { recordAgentChatVisit } from "@/lib/recent-agent-chats";
import { startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation, useParams } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { TaskDetailSurface } from "./IssueDetail";
import { isUuidLike, type Issue } from "@paperclipai/shared";
import { afterVisibleConversationPaint, OnboardingWelcomeContext, rememberOnboardingWelcome, seenOnboardingWelcome } from "@/lib/onboarding-chat";
import { captureOnboardingStepFailed } from "@/lib/analytics/onboarding-analytics";
import { Button } from "@/components/ui/button";

export function AgentChat() {
  const { agentRef = "" } = useParams<{ agentRef: string }>();
  const { selectedCompanyId } = useCompany();
  const location = useLocation();
  const { enabled, loaded } = useAgentChatEnabled();
  const client = useQueryClient();
  const agents = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const session = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const userId =
    session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const agentsView = useQueryView(agents);
  const rosterAgent = agents.data?.find(
    (item) => item.id === agentRef || agentRouteRef(item) === agentRef,
  );
  const historyAgent = useQuery({
    queryKey: queryKeys.agents.detail(agentRef),
    queryFn: () => agentsApi.get(agentRef, selectedCompanyId!),
    enabled: enabled && !!selectedCompanyId && (agentsView.kind === "ready" || agentsView.kind === "stale")
      && !rosterAgent && isUuidLike(agentRef),
  });
  const agent = rosterAgent ?? (historyAgent.data?.companyId === selectedCompanyId ? historyAgent.data : undefined);
  // Start resolving the chat by route ref immediately in parallel with the
  // agent roster and session reads so cold opens avoid a serial waterfall.
  const prefetchedChat = useQuery({
    queryKey: ["agent-chats", "by-ref", selectedCompanyId, agentRef],
    queryFn: () => agentChatsApi.get(selectedCompanyId!, agentRef),
    enabled: enabled && !!selectedCompanyId && !!agentRef && (!agent || !session.isFetched),
    retry: false,
  });
  const chatKey = queryKeys.agentChats.detail(selectedCompanyId, userId, agent?.id);
  const chat = useQuery({
    queryKey: chatKey,
    queryFn: () => agentChatsApi.get(selectedCompanyId!, agent!.id),
    initialData: () => {
      if (!enabled || !agent || !session.isSuccess) return undefined;
      const listed = client.getQueryData<Issue[]>(queryKeys.agentChats.list(selectedCompanyId, userId))
        ?.find(issue => issue.companyId === selectedCompanyId && issue.conversationAgentId === agent?.id);
      if (listed) return listed;
      const prefetched = prefetchedChat.data;
      if (
        prefetched !== undefined &&
        (prefetched === null ||
          (prefetched.companyId === selectedCompanyId &&
            prefetched.conversationAgentId === agent.id &&
            (!userId || prefetched.conversationUserId === userId)))
      ) {
        return prefetched;
      }
      return undefined;
    },
    initialDataUpdatedAt: () => {
      const listState = client.getQueryState(queryKeys.agentChats.list(selectedCompanyId, userId));
      if (listState?.data !== undefined) {
        return listState.isInvalidated ? 0 : listState.dataUpdatedAt;
      }
      return prefetchedChat.dataUpdatedAt || undefined;
    },
    enabled: enabled && !!agent && session.isFetched,
  });
  // As soon as the conversation issue id is known (even before agents/session
  // settle), start the single chat-bootstrap request so TaskDetailSurface's
  // first-frame reads share it instead of fanning out individually.
  const bootstrapChatIssue = chat.data ?? prefetchedChat.data ?? null;
  if (
    enabled &&
    selectedCompanyId &&
    bootstrapChatIssue?.id &&
    bootstrapChatIssue.companyId === selectedCompanyId
  ) {
    startIssueChatBootstrap(client, selectedCompanyId, bootstrapChatIssue.id, [
      bootstrapChatIssue.id,
      bootstrapChatIssue.identifier,
    ]);
  }
  const sessionView = useQueryView(session);
  const historyView = useQueryView(historyAgent);
  const chatView = useQueryView(chat);
  const creating = useRef<Promise<Issue> | null>(null);
  const [readyIssueId, setReadyIssueId] = useState<string | null>(null);
  const [greetingError, setGreetingError] = useState<string | null>(null);
  const [greetingAttempt, setGreetingAttempt] = useState(0);
  const [welcomeRun, setWelcomeRun] = useState<{ issueId: string; runId: string | null } | null>(null);
  const [revealingChoicesFor, setRevealingChoicesFor] = useState<string | null>(null);
  const welcomeIssueId = chat.data?.originKind === "onboarding_chat" ? chat.data.id : null;
  const completeAnimation = useCallback(() => {
    if (!welcomeIssueId) return;
    rememberOnboardingWelcome(welcomeIssueId);
    setRevealingChoicesFor(welcomeIssueId);
  }, [welcomeIssueId]);
  const completeChoices = useCallback(() => setRevealingChoicesFor(null), []);
  const onReady = useCallback(() => setReadyIssueId(chat.data?.id ?? null), [chat.data?.id]);
  useEffect(() => {
    setGreetingError(null);
    if (!enabled || !agent || !selectedCompanyId || !session.isSuccess
      || readyIssueId !== chat.data?.id || chat.data?.originKind !== "onboarding_chat") return;
    let cancelled = false;
    const cancelPaint = afterVisibleConversationPaint(() => {
      void agentChatsApi.greet(selectedCompanyId, agent.id).then(({ runId }) => {
        if (!cancelled) {
          void client.invalidateQueries({ queryKey: queryKeys.issues.comments(chat.data!.id) });
          void client.invalidateQueries({ queryKey: queryKeys.issues.interactions(chat.data!.id) });
          setWelcomeRun({ issueId: chat.data!.id, runId });
          void client.invalidateQueries({ queryKey: queryKeys.issues.detail(chat.data!.id) });
        }
      }).catch(error => {
        if (!cancelled) {
          captureOnboardingStepFailed({ step: "launch", reason: "greeting_failed" });
          setGreetingError(error instanceof Error ? error.message : "The welcome could not start.");
        }
      });
    });
    return () => { cancelled = true; cancelPaint(); };
  }, [enabled, agent?.id, selectedCompanyId, userId, session.isSuccess, readyIssueId, chat.data?.id, chat.data?.originKind, greetingAttempt, client]);
  useEffect(() => {
    creating.current = null;
  }, [selectedCompanyId, userId, agent?.id]);
  useEffect(() => {
    if (enabled && agent && session.isSuccess && chat.isSuccess)
      recordAgentChatVisit(agent.companyId, userId, agent.id, chat.data?.id ?? null);
  }, [enabled, agent?.id, agent?.companyId, userId, session.isSuccess, chat.isSuccess, chat.data?.id]);
  const ensureIssue = useCallback(async () => {
    if (!agent || !selectedCompanyId) throw new Error("Agent not found");
    if (chat.data) return chat.data;
    const promise = (creating.current ??= agentChatsApi.ensure(
      selectedCompanyId,
      agent.id,
    ));
    try {
      const issue = await promise;
      client.setQueryData(queryKeys.issues.detail(issue.id), issue);
      client.setQueryData(chatKey, issue);
      void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(selectedCompanyId, userId) });
      return issue;
    } catch (error) {
      creating.current = null;
      throw error;
    }
  }, [agent, selectedCompanyId, chat.data, client, userId]);
  // An outage before anything loaded keeps the quiet loading copy; loaded
  // data renders through it.
  const reconnecting = agentsView.kind === "reconnecting" || sessionView.kind === "reconnecting"
    || chatView.kind === "reconnecting" || (!rosterAgent && historyView.kind === "reconnecting");
  if (!loaded || agents.isPending || session.isPending || historyAgent.isFetching && !agent || reconnecting)
    return (
      <p className="text-sm text-muted-foreground">Loading conversation…</p>
    );
  if (!enabled && !chat.data)
    return (
      <p className="text-sm text-muted-foreground">
        Agent Chat is disabled for this instance. An administrator can enable it in{" "}
        <Link className="underline underline-offset-4" to="/company/settings/instance/experimental#experimental-enableAgentChat">Experimental settings</Link>.
        {" "}Your workspace preference does not change Chat availability. Existing history remains available through task links.
      </p>
    );
  const failed = [agentsView, chatView, ...(rosterAgent ? [] : [historyView])].find((view) => view.kind === "error");
  if (failed)
    return (
      <QueryErrorState
        size="page"
        error={failed.error}
        action="load this conversation"
        onRetry={failed.retry}
        retrying={failed.isFetching}
      />
    );
  if (!agent)
    return <p className="text-sm text-destructive">Agent not found.</p>;
  if (chat.isPending)
    return (
      <p className="text-sm text-muted-foreground">Loading conversation…</p>
    );
  return (
    <>
      {greetingError && <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
        <span>{greetingError}</span>
        <Button variant="outline" size="sm" onClick={() => setGreetingAttempt(attempt => attempt + 1)}>Retry welcome</Button>
      </div>}
      <OnboardingWelcomeContext.Provider value={welcomeIssueId ? {
        runId: welcomeRun?.issueId === welcomeIssueId ? welcomeRun.runId : null,
        animate: location.state?.onboardingWelcome === true
          && !seenOnboardingWelcome(welcomeIssueId),
        completeAnimation,
        revealingChoices: revealingChoicesFor === welcomeIssueId,
        completeChoices,
      } : null}>
        <TaskDetailSurface
          key={`${agent.id}:${userId}`}
          conversation={{ agent, issue: chat.data ?? null, ensureIssue, onReady }}
        />
      </OnboardingWelcomeContext.Provider>
    </>
  );
}
