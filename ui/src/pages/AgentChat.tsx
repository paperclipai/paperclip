import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { agentChatsApi } from "@/api/agentChats";
import { agentsApi } from "@/api/agents";
import { accountSessionQueryOptions } from "@/api/companies-query";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { DOCUMENT_TITLE_SEPARATOR, useOptionalBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useAgentPrewarm } from "@/hooks/useAgentPrewarm";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { recordAgentChatVisit } from "@/lib/recent-agent-chats";
import {
  awaitEarlyAgentChatBootstrap,
  CHAT_BOOTSTRAP_SHARE_DEADLINE_MS,
  getAdoptedEarlyAgentChatBootstrap,
  registerEarlyAgentChatBootstrapAliases,
  startIssueChatBootstrap,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";
import { isColdIssueChat } from "@/lib/issueDetailCache";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useParams } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { TaskDetailSurface } from "./IssueDetail";
import { isUuidLike, type Issue } from "@paperclipai/shared";
import { afterVisibleConversationPaint, OnboardingWelcomeContext, rememberOnboardingWelcome, seenOnboardingWelcome } from "@/lib/onboarding-chat";
import { captureOnboardingStepFailed } from "@/lib/analytics/onboarding-analytics";
import { Button } from "@/components/ui/button";

const AGENT_CHAT_STALE_TIME_MS = 30_000;
const AGENT_CHAT_BY_REF_GC_TIME_MS = 60_000;

export function AgentChat() {
  const { agentRef = "", companyPrefix } = useParams<{ agentRef: string; companyPrefix?: string }>();
  const { selectedCompanyId, companies } = useCompany();
  const routeCompanyId = companyPrefix
    ? companies.find((company) => company.issuePrefix.toLowerCase() === companyPrefix.toLowerCase())?.id ?? null
    : null;
  const resolvedCompanyId = routeCompanyId ?? selectedCompanyId;
  const location = useLocation();
  const { enabled, loaded } = useAgentChatEnabled();
  const client = useQueryClient();
  const earlyRouteKey = `${companyPrefix?.toUpperCase() ?? ""}:${agentRef.toLowerCase()}`;
  const earlyHandle = enabled ? getAdoptedEarlyAgentChatBootstrap(client, companyPrefix, agentRef) : null;
  const [earlyState, setEarlyState] = useState<{
    routeKey: string;
    payload: EarlyAgentChatBootstrapPayload | null;
    settled: boolean;
  } | null>(() =>
    earlyHandle
      ? { routeKey: earlyRouteKey, payload: earlyHandle.payload, settled: earlyHandle.settled }
      : null,
  );
  useEffect(() => {
    if (!earlyHandle) {
      setEarlyState((current) => (current?.routeKey === earlyRouteKey ? current : null));
      return;
    }
    if (earlyHandle.settled) {
      setEarlyState({ routeKey: earlyRouteKey, payload: earlyHandle.payload, settled: true });
      return;
    }
    let cancelled = false;
    setEarlyState({ routeKey: earlyRouteKey, payload: earlyHandle.payload, settled: false });
    const deadline = window.setTimeout(() => {
      if (!cancelled) {
        setEarlyState({ routeKey: earlyRouteKey, payload: null, settled: true });
      }
    }, CHAT_BOOTSTRAP_SHARE_DEADLINE_MS);
    void earlyHandle.promise.then((payload) => {
      window.clearTimeout(deadline);
      if (!cancelled) {
        setEarlyState({ routeKey: earlyRouteKey, payload, settled: true });
      }
    });
    return () => {
      cancelled = true;
      window.clearTimeout(deadline);
    };
  }, [earlyHandle?.promise, earlyHandle?.settled, earlyRouteKey]);
  const agents = useQuery({
    queryKey: queryKeys.agents.list(resolvedCompanyId!),
    queryFn: ({ signal }) => agentsApi.list(resolvedCompanyId!, { signal }),
    enabled: !!resolvedCompanyId,
    staleTime: AGENT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const session = useQuery(accountSessionQueryOptions);
  const userId =
    session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const rawEarlyPayload =
    earlyHandle?.payload ?? (earlyState?.routeKey === earlyRouteKey ? earlyState.payload : null);
  const validEarlyPayload =
    rawEarlyPayload &&
    (!resolvedCompanyId || rawEarlyPayload.companyId === resolvedCompanyId) &&
    (!session.isFetched || rawEarlyPayload.userId === userId)
      ? rawEarlyPayload
      : null;
  const earlyInFlight = Boolean(
    earlyHandle &&
    !earlyHandle.settled &&
    !(earlyState?.routeKey === earlyRouteKey && earlyState.settled),
  );
  const agentsView = useQueryView(agents);
  const rosterAgent = agents.data?.find(
    (item) => item.id === agentRef || agentRouteRef(item) === agentRef,
  );
  const historyAgent = useQuery({
    queryKey: queryKeys.agents.detail(agentRef),
    queryFn: ({ signal }) => agentsApi.get(agentRef, resolvedCompanyId!, { signal }),
    enabled: enabled && !!resolvedCompanyId && (agentsView.kind === "ready" || agentsView.kind === "stale")
      && !rosterAgent && isUuidLike(agentRef),
    refetchOnWindowFocus: false,
  });
  const agent = rosterAgent ?? (historyAgent.data?.companyId === resolvedCompanyId ? historyAgent.data : undefined);
  const effectiveCompanyId = resolvedCompanyId ?? validEarlyPayload?.companyId ?? null;
  const effectiveUserId = session.isFetched ? userId : (validEarlyPayload?.userId ?? userId);
  const effectiveAgent = agent ?? validEarlyPayload?.agent;
  const breadcrumbs = useOptionalBreadcrumbs();
  const setBreadcrumbs = breadcrumbs?.setBreadcrumbs;
  const effectiveAgentName = effectiveAgent?.name?.trim();
  useEffect(() => {
    setBreadcrumbs?.([
      {
        label: "Chat",
        documentTitle: effectiveAgentName
          ? `${effectiveAgentName}${DOCUMENT_TITLE_SEPARATOR}Chat`
          : undefined,
      },
    ]);
  }, [effectiveAgentName, setBreadcrumbs]);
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
  readyAtStartRef.current = Boolean((agent && session.isFetched) || validEarlyPayload || earlyInFlight);
  useEffect(() => {
    if (!enabled || !resolvedCompanyId || !agentRef || readyAtStartRef.current) return;
    let cancelled = false;
    const byRefKey = queryKeys.agentChats.byRef(resolvedCompanyId, agentRef);
    const promise = client.fetchQuery({
      queryKey: byRefKey,
      queryFn: () => agentChatsApi.get(resolvedCompanyId, agentRef),
      staleTime: AGENT_CHAT_STALE_TIME_MS,
      gcTime: AGENT_CHAT_BY_REF_GC_TIME_MS,
    });
    inFlightByRef.current = { companyId: resolvedCompanyId, agentRef, promise };
    void promise
      .then((prefetched) => {
        if (inFlightByRef.current?.promise === promise) inFlightByRef.current = null;
        if (cancelled || !prefetched || prefetched.companyId !== resolvedCompanyId) return;
        if (prefetched.id && isColdIssueChat(client, [prefetched.id, prefetched.identifier])) {
          startIssueChatBootstrap(client, resolvedCompanyId, prefetched.id, [
            prefetched.id,
            prefetched.identifier,
          ]);
        }
        if (prefetched.conversationAgentId) {
          const detailKey = queryKeys.agentChats.detail(
            resolvedCompanyId,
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
  }, [enabled, resolvedCompanyId, agentRef, client, earlyInFlight, Boolean(validEarlyPayload)]);
  const chatKey = queryKeys.agentChats.detail(effectiveCompanyId, effectiveUserId, effectiveAgent?.id);
  const chat = useQuery({
    queryKey: chatKey,
    staleTime: AGENT_CHAT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const existingDetail = client.getQueryState(chatKey);
      const canReuseSpeculativeByRef =
        !existingDetail?.isInvalidated && existingDetail?.data === undefined;
      const canReuseEarlyHandle =
        canReuseSpeculativeByRef || isRestoredSavedRead(client, chatKey);
      if (canReuseEarlyHandle && earlyHandle) {
        const resolvedEarly = await awaitEarlyAgentChatBootstrap(
          earlyHandle.promise,
          CHAT_BOOTSTRAP_SHARE_DEADLINE_MS,
          signal,
        );
        if (
          resolvedEarly &&
          resolvedEarly !== "stalled" &&
          resolvedEarly.companyId === resolvedCompanyId &&
          resolvedEarly.agent.id === agent!.id &&
          resolvedEarly.userId === userId
        ) {
          return resolvedEarly.chat;
        }
      }
      const pending = inFlightByRef.current;
      if (
        canReuseSpeculativeByRef &&
        pending &&
        pending.companyId === resolvedCompanyId &&
        (agent!.id === pending.agentRef || agentRouteRef(agent!) === pending.agentRef)
      ) {
        try {
          const resolved = await pending.promise;
          if (
            resolved === null ||
            (resolved.companyId === resolvedCompanyId &&
              resolved.conversationAgentId === agent!.id &&
              (resolved.conversationUserId ?? null) === userId)
          ) {
            client.removeQueries({
              queryKey: queryKeys.agentChats.byRef(resolvedCompanyId, pending.agentRef),
              exact: true,
            });
            return resolved;
          }
        } catch {
          // Fall through to canonical detail read on error.
        }
      }
      if (
        resolvedCompanyId &&
        agentRef &&
        (agent!.id === agentRef || agentRouteRef(agent!) === agentRef)
      ) {
        const byRefKey = queryKeys.agentChats.byRef(resolvedCompanyId, agentRef);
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
              cached.companyId === resolvedCompanyId &&
              cached.conversationAgentId === agent!.id &&
              (cached.conversationUserId ?? null) === userId)
          ) {
            return cached;
          }
        }
      }
      return agentChatsApi.get(resolvedCompanyId!, agent!.id);
    },
    initialData: () => {
      if (!enabled || !agent || !session.isSuccess) return undefined;
      return client.getQueryData<Issue[]>(queryKeys.agentChats.list(resolvedCompanyId, userId))
        ?.find(issue => issue.companyId === resolvedCompanyId && issue.conversationAgentId === agent?.id);
    },
    initialDataUpdatedAt: () => {
      const listState = client.getQueryState(queryKeys.agentChats.list(resolvedCompanyId, userId));
      return listState?.isInvalidated ? 0 : listState?.dataUpdatedAt;
    },
    enabled: enabled && !!agent && session.isFetched,
  });
  const effectiveChat = chat.data !== undefined ? chat.data : (validEarlyPayload ? validEarlyPayload.chat : undefined);
  // As soon as the conversation issue id is known, start the single
  // chat-bootstrap request once per conversation so TaskDetailSurface's
  // first-frame reads share it without re-triggering on subsequent renders.
  const bootstrappedChatKeyRef = useRef<string | null>(null);
  if (enabled && earlyInFlight && effectiveChat?.id) {
    registerEarlyAgentChatBootstrapAliases(
      client,
      [effectiveChat.id, effectiveChat.identifier],
      {
        companyPrefix,
        agentRefs: [agentRef, effectiveAgent?.id, effectiveAgent ? agentRouteRef(effectiveAgent) : null],
      },
    );
  }
  const bootstrapKey =
    enabled &&
    !earlyInFlight &&
    effectiveCompanyId &&
    effectiveChat?.id &&
    effectiveChat.companyId === effectiveCompanyId
      ? `${effectiveCompanyId}:${effectiveChat.id}`
      : null;
  if (bootstrapKey !== bootstrappedChatKeyRef.current) {
    bootstrappedChatKeyRef.current = bootstrapKey;
    if (
      bootstrapKey &&
      effectiveCompanyId &&
      effectiveChat?.id &&
      isColdIssueChat(client, [effectiveChat.id, effectiveChat.identifier])
    ) {
      startIssueChatBootstrap(client, effectiveCompanyId, effectiveChat.id, [
        effectiveChat.id,
        effectiveChat.identifier,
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
  const welcomeIssueId = effectiveChat?.originKind === "onboarding_chat" ? effectiveChat.id : null;
  const completeAnimation = useCallback(() => {
    if (!welcomeIssueId) return;
    rememberOnboardingWelcome(welcomeIssueId);
    setRevealingChoicesFor(welcomeIssueId);
  }, [welcomeIssueId]);
  const completeChoices = useCallback(() => setRevealingChoicesFor(null), []);
  const onReady = useCallback(() => setReadyIssueId(effectiveChat?.id ?? null), [effectiveChat?.id]);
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
  const chatTargetKey = effectiveAgent?.id
    ? `${effectiveCompanyId ?? ""}:${effectiveUserId ?? ""}:${effectiveAgent.id}`
    : null;
  const [engagedChatKey, setEngagedChatKey] = useState<string | null>(null);
  useEffect(() => {
    setEngagedChatKey((current) => (current === chatTargetKey ? current : null));
  }, [chatTargetKey]);
  const composerEngaged = chatTargetKey !== null && engagedChatKey === chatTargetKey;
  const handleComposerEngage = useCallback((event: SyntheticEvent) => {
    if (!chatTargetKey || engagedChatKey === chatTargetKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (
      target.matches("textarea, [contenteditable='true'], [role='textbox']") ||
      Boolean(target.closest("[contenteditable='true'], [role='textbox']"))
    ) {
      setEngagedChatKey(chatTargetKey);
    }
  }, [chatTargetKey, engagedChatKey]);
  useAgentPrewarm({
    agentId: effectiveAgent?.id,
    companyId: effectiveCompanyId,
    projectId: effectiveChat?.projectId ?? null,
    issueId: effectiveChat?.id ?? null,
    source: "composer",
    mode: composerEngaged ? "full" : "memory_only",
    enabled: enabled && Boolean(effectiveAgent?.id),
  });
  useEffect(() => {
    creating.current = null;
  }, [effectiveCompanyId, effectiveUserId, effectiveAgent?.id]);
  useEffect(() => {
    if (enabled && agent && session.isSuccess && chat.isSuccess)
      recordAgentChatVisit(agent.companyId, userId, agent.id, chat.data?.id ?? null);
  }, [enabled, agent?.id, agent?.companyId, userId, session.isSuccess, chat.isSuccess, chat.data?.id]);
  const ensureIssue = useCallback(async () => {
    if (!effectiveAgent || !effectiveCompanyId) throw new Error("Agent not found");
    if (effectiveChat) return effectiveChat;
    const promise = (creating.current ??= agentChatsApi.ensure(
      effectiveCompanyId,
      effectiveAgent.id,
    ));
    try {
      const issue = await promise;
      client.setQueryData(queryKeys.issues.detail(issue.id), issue);
      client.setQueryData(queryKeys.agentChats.detail(effectiveCompanyId, effectiveUserId, effectiveAgent.id), issue);
      void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(effectiveCompanyId, effectiveUserId) });
      return issue;
    } catch (error) {
      creating.current = null;
      throw error;
    }
  }, [effectiveAgent, effectiveCompanyId, effectiveChat, client, effectiveUserId]);
  // An outage before anything loaded keeps the quiet loading copy; loaded
  // data renders through it.
  const canRenderEarly = Boolean(enabled && validEarlyPayload && effectiveAgent && effectiveCompanyId);
  const reconnecting = agentsView.kind === "reconnecting" || sessionView.kind === "reconnecting"
    || chatView.kind === "reconnecting" || (!rosterAgent && historyView.kind === "reconnecting");
  const waitingForInitialContext = !canRenderEarly && (!loaded || agents.isPending || session.isPending || (historyAgent.isFetching && !agent) || reconnecting);
  const failed = [agentsView, chatView, ...(rosterAgent ? [] : [historyView])].find((view) => view.kind === "error");
  const waitingForChat = !canRenderEarly && chat.isPending;
  const holdingPreSurfaceGate = waitingForInitialContext || (!failed && Boolean(effectiveAgent) && waitingForChat);
  const rendersSurface = !waitingForInitialContext && !failed && Boolean(effectiveAgent) && !waitingForChat;
  const surfaceOwnsReadinessGate = rendersSurface && Boolean(effectiveChat?.id);
  const readinessScopeKey = `${companyPrefix ? companyPrefix.toLowerCase() : (selectedCompanyId ?? "")}:${agentRef}`;
  usePageContentReady(!holdingPreSurfaceGate, null, {
    enabled: !surfaceOwnsReadinessGate,
    scopeKey: readinessScopeKey,
  });
  if (waitingForInitialContext)
    return (
      <p className="text-sm text-muted-foreground">Loading conversation…</p>
    );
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
  if (!effectiveAgent)
    return <p className="text-sm text-destructive">Agent not found.</p>;
  if (waitingForChat)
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
        <div
          className="contents"
          onFocusCapture={handleComposerEngage}
          onKeyDownCapture={handleComposerEngage}
        >
          <TaskDetailSurface
            key={`${effectiveAgent.id}:${effectiveUserId}`}
            conversation={{
              agent: effectiveAgent,
              issue: effectiveChat ?? null,
              userId: effectiveUserId,
              ensureIssue,
              onReady,
            }}
          />
        </div>
      </OnboardingWelcomeContext.Provider>
    </>
  );
}
