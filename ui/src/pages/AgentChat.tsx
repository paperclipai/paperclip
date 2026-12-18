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
import { isColdIssueChat } from "@/lib/issueDetailCache";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation, useParams } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { TaskDetailSurface } from "./IssueDetail";
import { isUuidLike, type Issue } from "@paperclipai/shared";
import { afterVisibleConversationPaint, OnboardingWelcomeContext, rememberOnboardingWelcome, seenOnboardingWelcome } from "@/lib/onboarding-chat";
import { captureOnboardingStepFailed } from "@/lib/analytics/onboarding-analytics";
import { Button } from "@/components/ui/button";

const AGENT_CHAT_STALE_TIME_MS = 30_000;
const AGENT_CHAT_BY_REF_GC_TIME_MS = 60_000;

export function AgentChat() {
  const { agentRef = "" } = useParams<{ agentRef: string }>();
  const { selectedCompanyId } = useCompany();
  const location = useLocation();
  const { enabled, loaded } = useAgentChatEnabled();
  const client = useQueryClient();
  const agents = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: ({ signal }) => agentsApi.list(selectedCompanyId!, { signal }),
    enabled: !!selectedCompanyId,
    staleTime: AGENT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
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
    queryFn: ({ signal }) => agentsApi.get(agentRef, selectedCompanyId!, { signal }),
    enabled: enabled && !!selectedCompanyId && (agentsView.kind === "ready" || agentsView.kind === "stale")
      && !rosterAgent && isUuidLike(agentRef),
    refetchOnWindowFocus: false,
  });
  const agent = rosterAgent ?? (historyAgent.data?.companyId === selectedCompanyId ? historyAgent.data : undefined);
  // Start resolving the chat by route ref immediately in parallel with the
  // agent roster and session reads so cold opens avoid a serial waterfall.
  // Keep the in-flight response alive if agent + session settle mid-flight so
  // chatKey reuses it instead of firing a duplicate GET /chats/:agentId.
  const inFlightByRef = useRef<{
    companyId: string;
    agentRef: string;
    promise: Promise<Issue | null>;
  } | null>(null);
  const readyAtStartRef = useRef(false);
  readyAtStartRef.current = Boolean(agent && session.isFetched);
  useEffect(() => {
    if (!enabled || !selectedCompanyId || !agentRef || readyAtStartRef.current) return;
    let cancelled = false;
    const byRefKey = queryKeys.agentChats.byRef(selectedCompanyId, agentRef);
    const promise = client.fetchQuery({
      queryKey: byRefKey,
      queryFn: () => agentChatsApi.get(selectedCompanyId, agentRef),
      staleTime: AGENT_CHAT_STALE_TIME_MS,
      gcTime: AGENT_CHAT_BY_REF_GC_TIME_MS,
    });
    inFlightByRef.current = { companyId: selectedCompanyId, agentRef, promise };
    void promise
      .then((prefetched) => {
        if (inFlightByRef.current?.promise === promise) inFlightByRef.current = null;
        if (cancelled || !prefetched || prefetched.companyId !== selectedCompanyId) return;
        if (prefetched.id && isColdIssueChat(client, [prefetched.id, prefetched.identifier])) {
          startIssueChatBootstrap(client, selectedCompanyId, prefetched.id, [
            prefetched.id,
            prefetched.identifier,
          ]);
        }
        if (prefetched.conversationAgentId) {
          const detailKey = queryKeys.agentChats.detail(
            selectedCompanyId,
            prefetched.conversationUserId ?? null,
            prefetched.conversationAgentId,
          );
          const existingDetail = client.getQueryState(detailKey);
          if (!existingDetail || (existingDetail.data === undefined && !existingDetail.isInvalidated)) {
            client.setQueryData<Issue | null>(detailKey, prefetched);
            client.removeQueries({ queryKey: byRefKey, exact: true });
          }
        }
      })
      .catch(() => {
        if (inFlightByRef.current?.promise === promise) inFlightByRef.current = null;
        // Ignore speculative prefetch errors; the canonical chat query handles
        // error rendering and retries once agent + session settle.
      });
    return () => {
      cancelled = true;
      if (inFlightByRef.current?.promise === promise) inFlightByRef.current = null;
    };
  }, [enabled, selectedCompanyId, agentRef, client]);
  const chatKey = queryKeys.agentChats.detail(selectedCompanyId, userId, agent?.id);
  const chat = useQuery({
    queryKey: chatKey,
    staleTime: AGENT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const existingDetail = client.getQueryState(chatKey);
      const canReuseSpeculativeByRef =
        !existingDetail?.isInvalidated && existingDetail?.data === undefined;
      const pending = inFlightByRef.current;
      if (
        canReuseSpeculativeByRef &&
        pending &&
        pending.companyId === selectedCompanyId &&
        (agent!.id === pending.agentRef || agentRouteRef(agent!) === pending.agentRef)
      ) {
        try {
          const resolved = await pending.promise;
          if (
            resolved === null ||
            (resolved.companyId === selectedCompanyId &&
              resolved.conversationAgentId === agent!.id &&
              (resolved.conversationUserId ?? null) === userId)
          ) {
            client.removeQueries({
              queryKey: queryKeys.agentChats.byRef(selectedCompanyId, pending.agentRef),
              exact: true,
            });
            return resolved;
          }
        } catch {
          // Fall through to canonical detail read on error.
        }
      }
      if (
        selectedCompanyId &&
        agentRef &&
        (agent!.id === agentRef || agentRouteRef(agent!) === agentRef)
      ) {
        const byRefKey = queryKeys.agentChats.byRef(selectedCompanyId, agentRef);
        const byRefState = client.getQueryState<Issue | null>(byRefKey);
        if (byRefState) {
          client.removeQueries({ queryKey: byRefKey, exact: true });
        }
        if (
          canReuseSpeculativeByRef &&
          byRefState &&
          byRefState.status === "success" &&
          !byRefState.isInvalidated &&
          byRefState.dataUpdatedAt > 0 &&
          Date.now() - byRefState.dataUpdatedAt < AGENT_CHAT_STALE_TIME_MS
        ) {
          const cached = byRefState.data;
          if (
            cached === null ||
            (cached !== undefined &&
              cached.companyId === selectedCompanyId &&
              cached.conversationAgentId === agent!.id &&
              (cached.conversationUserId ?? null) === userId)
          ) {
            return cached;
          }
        }
      }
      return agentChatsApi.get(selectedCompanyId!, agent!.id);
    },
    initialData: () => {
      if (!enabled || !agent || !session.isSuccess) return undefined;
      return client.getQueryData<Issue[]>(queryKeys.agentChats.list(selectedCompanyId, userId))
        ?.find(issue => issue.companyId === selectedCompanyId && issue.conversationAgentId === agent?.id);
    },
    initialDataUpdatedAt: () => {
      const listState = client.getQueryState(queryKeys.agentChats.list(selectedCompanyId, userId));
      return listState?.isInvalidated ? 0 : listState?.dataUpdatedAt;
    },
    enabled: enabled && !!agent && session.isFetched,
  });
  // As soon as the conversation issue id is known, start the single
  // chat-bootstrap request once per conversation so TaskDetailSurface's
  // first-frame reads share it without re-triggering on subsequent renders.
  const bootstrappedChatKeyRef = useRef<string | null>(null);
  const bootstrapKey =
    enabled &&
    selectedCompanyId &&
    chat.data?.id &&
    chat.data.companyId === selectedCompanyId
      ? `${selectedCompanyId}:${chat.data.id}`
      : null;
  if (bootstrapKey !== bootstrappedChatKeyRef.current) {
    bootstrappedChatKeyRef.current = bootstrapKey;
    if (
      bootstrapKey &&
      selectedCompanyId &&
      chat.data?.id &&
      isColdIssueChat(client, [chat.data.id, chat.data.identifier])
    ) {
      startIssueChatBootstrap(client, selectedCompanyId, chat.data.id, [
        chat.data.id,
        chat.data.identifier,
      ]);
    }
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
