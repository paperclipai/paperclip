import { LiveTranscriptInterests, DISCONNECTED_TRANSCRIPT_STREAM } from "../lib/live-transcript-interests";
import { withLocalOperatorSocketToken } from "../lib/local-operator";
import { RUN_STARTUP_STAGES, resolveAgentAppearance, TASK_IDENTITY_CHANGED_FIELD, issueActivityChangesTaskIdentity, type RunStartupStage } from "@paperclipai/shared";
import { getPageVisibility, usePageVisibility } from "../lib/page-visibility";
import { createLiveQueryRecovery } from "../lib/live-query-recovery";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "../lib/issueChatBootstrapCache";
import { invalidateCommentInputFacts, recentIssueRunWindowQueryKey } from "../lib/issue-chat-history-queries";
import { isLiveReconciledQuery, isVisibilityReconciledQuery } from "../lib/live-reconcile";
import { isRestoredSavedRead } from "../lib/persisted-query-cache";
import {
  applyAgentStatusToList,
  classifyDecisionProjectionActivity,
  classifyInboxMineActivityRefresh,
  classifyInboxMineHeartbeatRefresh,
  invalidateVisibleRowDetails,
  isAmbientCompanyQueryKey,
  isAttentionSurfaceLocation,
  isDirectAttentionLiveEvent,
  isInboxMineLocation,
  isInboxMineQueryKey,
  issueListBroadcastExclusions,
  isVisibleRowDetailDirectAction,
  isVisibleRowDetailRelationAction,
  readRecord,
  readString,
  resolveTargetChatIdsForDecisionPanels,
  shouldReconcileOnInitialHealthyOpen,
  shouldRefreshAgentsListForHeartbeat,
  shouldRefreshAttentionForHeartbeatRun,
  shouldRefreshInboxMineForHeartbeat,
  shouldRefreshOnboardingFirstTask,
  shouldRefreshStarPromptDone,
  TERMINAL_OR_RETRY_RUN_STATUSES,
  type InboxMineRefreshUrgency,
} from "../lib/live-invalidation-policy";
import {
  createLiveInvalidationBatcher,
  resolveInboxMineEventUrgency,
} from "../lib/live-invalidation-batcher";
import { refreshPendingTaskBrowserReads, refreshTaskBrowsers } from "../lib/task-browsers-refresh";
import { refreshRecentTaskSummaries } from "../lib/recent-task-summary-refresh";
import { consumeOwnRecentTaskMutationEcho } from "../lib/recent-tasks";
import { invalidateInteractionRecordViews } from "../lib/attention-record-views";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import {
  AMBIENT_INVALIDATION_SPACING_MS,
  excludingQueryKeys,
} from "../lib/query-invalidation-batcher";
import {
  patchRunStatusInList,
  removeRunFromList,
} from "../lib/live-runs-cache";
import type {
  Agent,
  HeartbeatRun,
  Issue,
  IssueComment,
  IssueRecentComments,
  LiveEvent,
  ProjectChatTaskPage,
  ProjectChatTimelinePage,
} from "@paperclipai/shared";
import type { RunForIssue } from "../api/activity";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";
import type { CompanyUserDirectoryResponse } from "../api/access";
import { issuesApi } from "../api/issues";
import { authApi } from "../api/auth";
import type { CompanyListResult } from "../api/companies-query";
import { healthApi } from "../api/health";
import { useCompany } from "./CompanyContext";
import { useOptionalOnboardingDialogState } from "./DialogContext";
import { prepareToastMarkdown } from "../lib/toast-markdown";
import type { ToastActor, ToastInput } from "./ToastContext";
import { useToastActions } from "./ToastContext";
import { isOnboardingOverlayVisible, isOnboardingPath } from "../lib/onboarding-route";
import { upsertIssueCommentInPages } from "../lib/optimistic-issue-comments";
import {
  clearIssueExecutionRun,
  removeLiveRunById,
} from "../lib/optimistic-issue-runs";
import { useConnectivityStore } from "../lib/connectivity";
import { activeProjectChatLane, isVisibleProjectChatLane } from "../lib/project-chat-active-lane";
import { queryKeys } from "../lib/queryKeys";
import { directChatPath } from "../lib/direct-chat-path";
import { applyCompanyPrefix, extractCompanyPrefixFromPath, toCompanyRelativePath } from "../lib/company-routes";
import { useLocation } from "../lib/router";
import { agentRouteRef } from "../lib/utils";
import { buildSameOriginWebSocketUrl } from "../lib/websocket-url";
import { tryCreateWebSocket } from "../lib/websocket";

const TOAST_COOLDOWN_WINDOW_MS = 10_000;
const TOAST_COOLDOWN_MAX = 3;
const RECONNECT_SUPPRESS_MS = 2000;
const RUN_TOAST_MAX_AGE_MS = 5 * 60_000;
const MAX_OBSERVED_RUN_OUTCOMES = 2000;
const DISCONNECTED_POLL_INTERVAL_MS = 15_000;
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const TERMINAL_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);

type LiveUpdatesSocketLike = {
  readyState: number;
  onopen: ((this: WebSocket, ev: Event) => unknown) | null;
  onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null;
  onerror: ((this: WebSocket, ev: Event) => unknown) | null;
  onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null;
  close: (code?: number, reason?: string) => void;
};

export type CompanyLiveEventHandler = (event: LiveEvent) => void;

interface LiveEventSubscription {
  companyId?: string | null;
  transcripts?: LiveTranscriptInterests;
  subscribe: (handler: CompanyLiveEventHandler) => () => void;
}

const LiveEventSubscriptionContext =
  createContext<LiveEventSubscription | null>(null);

const CompanyLiveConnectionContext = createContext<string | null>(null);

export function useHasCompanyLiveConnection(companyId: string | null | undefined): boolean {
  const connectedCompanyId = useContext(CompanyLiveConnectionContext);
  return Boolean(companyId && connectedCompanyId === companyId);
}

function dispatchLiveEventToSubscribers(
  subscribers: Set<CompanyLiveEventHandler>,
  expectedCompanyId: string,
  event: LiveEvent,
) {
  if (event.companyId !== expectedCompanyId) return;
  // Snapshot so a handler that (un)subscribes mid-dispatch can't mutate the set
  // we're iterating.
  for (const handler of Array.from(subscribers)) {
    try {
      handler(event);
    } catch {
      // A misbehaving subscriber must never break the shared socket pipeline
      // or the toast/invalidation handling that runs alongside it.
    }
  }
}

/**
 * Subscribe to live company events off the single shared LiveUpdates socket.
 * Components can react to `heartbeat.run.progress`, `activity.logged`, etc.
 * without opening a WebSocket per mount. Events are already filtered to the
 * active company. No-ops when rendered outside a LiveUpdatesProvider (e.g. in
 * isolated tests), so callers get graceful degradation for free.
 */
export function useCompanyLiveEvent(handler: CompanyLiveEventHandler): void {
  const subscription = useContext(LiveEventSubscriptionContext);
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });
  useEffect(() => {
    if (!subscription) return;
    return subscription.subscribe((event) => {
      handlerRef.current(event);
    });
  }, [subscription]);
}

export function useTaskRunLiveUpdates(scope: {
  companyId: string | null | undefined;
  issueId: string | null | undefined;
  issueQueryRef: string;
  assigneeAgentId: string | null | undefined;
  reconcileOnFirstConnect?: boolean;
}): boolean {
  const connected = useHasCompanyLiveConnection(scope.companyId);
  const queryClient = useQueryClient();
  const location = useLocation();
  const refreshOwner = useRef<{ active: boolean } | null>(null);
  const refreshRuns = useCallback((coveredByVisibleRoute = false) => {
    const owner = refreshOwner.current;
    if (!owner?.active) return;
    for (const queryKey of [queryKeys.issues.liveRuns(scope.issueQueryRef), queryKeys.issues.activeRun(scope.issueQueryRef)]) {
      const query = queryClient.getQueryCache().find({ queryKey });
      if (query?.state.fetchStatus === "fetching") {
        void (query.promise ?? queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }))
          .catch(() => undefined).then(() => {
            if (owner.active) return queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
          });
      } else if (!coveredByVisibleRoute) {
        void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
      }
    }
  }, [queryClient, scope.issueQueryRef]);
  const wasConnectedRef = useRef(connected);
  const prevScopeCompanyIdRef = useRef(scope.companyId);
  const hadConnectedForCompanyRef = useRef<string | null>(
    connected && scope.companyId ? scope.companyId : null,
  );
  useEffect(() => {
    const owner = { active: true };
    refreshOwner.current = owner;
    const sameCompanyScope = prevScopeCompanyIdRef.current === scope.companyId;
    const transitionedToConnected =
      sameCompanyScope && Boolean(scope.companyId) && !wasConnectedRef.current && connected;
    const reconnectedAfterDisconnect =
      transitionedToConnected && hadConnectedForCompanyRef.current === scope.companyId;
    prevScopeCompanyIdRef.current = scope.companyId;
    wasConnectedRef.current = connected;
    if (!scope.companyId) {
      hadConnectedForCompanyRef.current = null;
    } else if (connected) {
      hadConnectedForCompanyRef.current = scope.companyId;
    }
    if (connected && scope.issueId && scope.assigneeAgentId) {
      const hasCompanyLiveRunMismatch = (issueDataUpdatedAt: number) => {
        if (!scope.companyId) return false;
        const companyRunsKey = queryKeys.liveRuns(scope.companyId);
        const companyRunsState = queryClient.getQueryState(companyRunsKey);
        if (!companyRunsState || companyRunsState.dataUpdatedAt <= issueDataUpdatedAt) {
          return false;
        }
        const companyRuns = companyRunsState.data as LiveRunForIssue[] | undefined;
        if (!Array.isArray(companyRuns)) return false;
        const expectedIds = new Set(
          companyRuns
            .filter((run) => run.issueId === scope.issueId || run.issueId === scope.issueQueryRef)
            .map((run) => run.id),
        );
        const cachedIssueRuns = queryClient.getQueryData<LiveRunForIssue[]>(
          queryKeys.issues.liveRuns(scope.issueQueryRef),
        );
        if (!Array.isArray(cachedIssueRuns)) return expectedIds.size > 0;
        const cachedIds = new Set(cachedIssueRuns.map((run) => run.id));
        if (cachedIds.size !== expectedIds.size) return true;
        for (const id of expectedIds) {
          if (!cachedIds.has(id)) return true;
        }
        return false;
      };
      const hasFreshRunData = (queryKey: readonly unknown[]) => {
        const state = queryClient.getQueryState(queryKey);
        if (!state || state.data === undefined || state.isInvalidated) return false;
        if (isRestoredSavedRead(queryClient, queryKey)) return false;
        if (hasCompanyLiveRunMismatch(state.dataUpdatedAt)) return false;
        return Date.now() - state.dataUpdatedAt < ISSUE_CHAT_BOOTSTRAP_FRESH_MS;
      };
      if (reconnectedAfterDisconnect || (transitionedToConnected && scope.reconcileOnFirstConnect)) {
        refreshRuns();
      } else if (transitionedToConnected) {
        for (const queryKey of [queryKeys.issues.liveRuns(scope.issueQueryRef), queryKeys.issues.activeRun(scope.issueQueryRef)]) {
          const query = queryClient.getQueryCache().find({ queryKey });
          if (!query) continue;
          if (query.state.fetchStatus === "fetching") {
            void (query.promise ?? queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }))
              .catch(() => undefined)
              .then(() => {
                if (owner.active) return queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
              });
          } else if (!hasFreshRunData(queryKey) && query.getObserversCount() > 0) {
            void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
          }
        }
      } else {
        // When navigating within an already-connected SPA session, live events
        // are already streaming. Avoid queuing a redundant second HTTP refetch
        // while a read is already in flight or freshly bootstrapped, while still
        // catching up older caches in case a run started while this task was not visible.
        for (const queryKey of [queryKeys.issues.liveRuns(scope.issueQueryRef), queryKeys.issues.activeRun(scope.issueQueryRef)]) {
          const query = queryClient.getQueryCache().find({ queryKey });
          if (!query || query.state.fetchStatus === "fetching" || hasFreshRunData(queryKey)) continue;
          void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
        }
      }
    }
    return () => { owner.active = false; };
  }, [connected, queryClient, refreshRuns, scope.companyId, scope.issueId, scope.issueQueryRef, scope.assigneeAgentId, scope.reconcileOnFirstConnect]);
  useCompanyLiveEvent((event) => {
    if (event.companyId !== scope.companyId || !scope.issueId ||
      (event.type !== "heartbeat.run.queued" && event.type !== "heartbeat.run.status")) return;
    const issueId = readString(event.payload.issueId);
    const matches = issueId
      ? issueId === scope.issueId || issueId === scope.issueQueryRef
      : true;
    if (!matches) {
      if (event.type !== "heartbeat.run.status" || !scope.assigneeAgentId ||
        readString(event.payload.agentId) !== scope.assigneeAgentId ||
        !TERMINAL_RUN_STATUSES.has(readString(event.payload.status) ?? "")) return;
      const owner = refreshOwner.current;
      const queryKey = queryKeys.issues.liveRuns(scope.issueQueryRef);
      const refreshWaitingPickup = () => {
        if (!owner?.active) return;
        const runs = queryClient.getQueryData<LiveRunForIssue[]>(queryKey);
        if (runs?.some(run => run.agentId === scope.assigneeAgentId && run.status === "queued" &&
          run.execution?.manualPickup && run.execution.agentQueue)) refreshRuns();
      };
      const query = queryClient.getQueryCache().find({ queryKey });
      if (query?.state.fetchStatus === "fetching" && query.promise) {
        void query.promise.catch(() => undefined).then(refreshWaitingPickup);
      } else {
        refreshWaitingPickup();
      }
      return;
    }
    const visible = resolveVisibleIssueRouteContext(queryClient, location.pathname);
    refreshRuns(Boolean(visible?.issueRefs.has(scope.issueQueryRef) && runEventMatchesVisibleIssue(visible, event.payload)));
  });
  return connected && Boolean(scope.issueId && scope.assigneeAgentId);
}

const subscribeNoop = () => () => {};
const disconnectedSnapshot = () => DISCONNECTED_TRANSCRIPT_STREAM;

export function useTranscriptLiveStream(runIds: readonly string[], options: { companyId?: string | null; enabled?: boolean }, handler: CompanyLiveEventHandler) {
  const subscription = useContext(LiveEventSubscriptionContext);
  const { visible } = usePageVisibility();
  useCompanyLiveEvent(event => {
    if (visible && options.enabled !== false && (options.companyId === undefined || event.companyId === options.companyId)) handler(event);
  });
  const key = [...new Set(runIds)].sort().join(",");
  const active = visible && options.enabled !== false && subscription?.transcripts !== undefined
    && (options.companyId === undefined || subscription.companyId === options.companyId);
  const state = useSyncExternalStore(subscription?.transcripts?.subscribe ?? subscribeNoop,
    subscription?.transcripts?.snapshot ?? disconnectedSnapshot, disconnectedSnapshot);
  useEffect(() => {
    if (!active || !subscription?.transcripts) return;
    return subscription.transcripts.acquire(key ? key.split(",") : []);
  }, [active, subscription, key]);
  return active ? {
    healthy: state.healthy && (key === "" || key.split(",").every(id => state.subscribedRunIds.has(id))),
    epoch: state.epoch,
  } : DISCONNECTED_TRANSCRIPT_STREAM;
}

function shortId(value: string) {
  return value.slice(0, 8);
}

function resolveAgentName(
  queryClient: QueryClient,
  companyId: string,
  agentId: string,
): string | null {
  const agents = queryClient.getQueryData<Agent[]>(
    queryKeys.agents.list(companyId),
  );
  const listedAgent = agents?.find((a) => a.id === agentId);
  if (listedAgent?.name) return listedAgent.name;
  return (
    queryClient.getQueryData<Agent>(queryKeys.agents.detail(agentId))?.name ??
    null
  );
}

function resolveUserName(
  queryClient: QueryClient,
  companyId: string,
  userId: string,
): string | null {
  const directory = queryClient.getQueryData<CompanyUserDirectoryResponse>(
    queryKeys.access.companyUserDirectory(companyId),
  );
  if (!directory) return null;
  const entry = directory.users.find((u) => u.principalId === userId);
  return entry?.user?.name?.trim() || entry?.user?.email?.trim() || null;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "\u2026";
}

function resolveActorLabel(
  queryClient: QueryClient,
  companyId: string,
  actorType: string | null,
  actorId: string | null,
): string {
  if (actorType === "agent" && actorId) {
    return (
      resolveAgentName(queryClient, companyId, actorId) ??
      `Agent ${shortId(actorId)}`
    );
  }
  if (actorType === "system") return "System";
  if (actorType === "user" && actorId) {
    return resolveUserName(queryClient, companyId, actorId) ??
      (actorId === "board" || actorId === "local-board" ? "User" : `User ${shortId(actorId)}`);
  }
  return actorType === "plugin" ? "Plugin" : "Unknown actor";
}

interface IssueToastContext {
  ref: string;
  title: string | null;
  label: string;
  href: string;
}

interface VisibleRouteOptions {
  isForegrounded?: boolean;
}

interface VisibleIssueRouteContext {
  conversation: boolean;
  routeIssueRef: string;
  issueRefs: Set<string>;
  assigneeAgentId: string | null;
  runIds: Set<string>;
  subtreeIssueRefs: Set<string>;
  subtreeAgentIds: Set<string>;
  subtreeRunIds: Set<string>;
}

function resolveIssueQueryRefs(
  queryClient: QueryClient,
  companyId: string,
  issueId: string,
  details: Record<string, unknown> | null,
): string[] {
  const refs = new Set<string>([issueId]);
  const detailIssue =
    queryClient.getQueryData<Issue>(queryKeys.issues.detail(issueId)) ??
    queryClient.getQueryData<Issue>([...queryKeys.issues.detail(issueId), "core"]);
  const listIssues = queryClient.getQueryData<Issue[]>(queryKeys.issues.list(companyId))
    ?? queryClient.getQueryData<Issue[]>(queryKeys.issues.listIndex(companyId));
  const detailsIdentifier =
    readString(details?.identifier) ?? readString(details?.issueIdentifier);

  if (detailsIdentifier) refs.add(detailsIdentifier);

  if (detailIssue?.id) refs.add(detailIssue.id);
  if (detailIssue?.identifier) refs.add(detailIssue.identifier);

  // Detail routes normally key on the human identifier (e.g. DEM-1), while
  // activity and headless board events carry the canonical UUID (and
  // authenticated events omit `details`). Scan cached detail queries so an
  // open or unfocused issue page resolves even without a loaded issue list.
  if (typeof queryClient.getQueriesData === "function") {
    for (const [key, cached] of queryClient.getQueriesData<Issue>({
      queryKey: ["issues", "detail"],
    })) {
      if (!cached) continue;
      if (
        cached.id === issueId ||
        (cached.identifier && cached.identifier === issueId) ||
        (detailsIdentifier && cached.identifier === detailsIdentifier)
      ) {
        if (cached.id) refs.add(cached.id);
        if (cached.identifier) refs.add(cached.identifier);
        const keyRef = readString(key[2]);
        if (keyRef) refs.add(keyRef);
      }
    }
  }

  const listIssue = listIssues?.find((issue) => {
    if (issue.id === issueId) return true;
    if (issue.identifier && issue.identifier === issueId) return true;
    if (detailsIdentifier && issue.identifier === detailsIdentifier)
      return true;
    return false;
  });
  if (listIssue?.id) refs.add(listIssue.id);
  if (listIssue?.identifier) refs.add(listIssue.identifier);

  if (refs.size < 2 && typeof queryClient.getQueriesData === "function") {
    for (const [, chats] of queryClient.getQueriesData<Issue[]>({
      queryKey: ["agent-chats", companyId],
    })) {
      const matched = Array.isArray(chats)
        ? chats.find(
            (chat) =>
              chat.id === issueId ||
              (chat.identifier && chat.identifier === issueId) ||
              (detailsIdentifier && chat.identifier === detailsIdentifier),
          )
        : undefined;
      if (matched?.id) refs.add(matched.id);
      if (matched?.identifier) refs.add(matched.identifier);
    }
    for (const [, chat] of queryClient.getQueriesData<Issue | null>({
      queryKey: ["agent-chat", companyId],
    })) {
      if (
        chat &&
        (chat.id === issueId ||
          (chat.identifier && chat.identifier === issueId) ||
          (detailsIdentifier && chat.identifier === detailsIdentifier))
      ) {
        if (chat.id) refs.add(chat.id);
        if (chat.identifier) refs.add(chat.identifier);
      }
    }
  }

  return Array.from(refs);
}

function resolveIssueActivityQueryRefs(
  queryClient: QueryClient,
  companyId: string,
  entityId: string,
  details: Record<string, unknown> | null,
  options?: { pathname?: string; isForegrounded?: boolean },
): string[] {
  const refs = resolveIssueQueryRefs(queryClient, companyId, entityId, details);
  const visible = options?.pathname
    ? resolveVisibleIssueRouteContext(queryClient, options.pathname, {
        isForegrounded: options.isForegrounded,
      })
    : null;
  if (visible && overlaps(visible.issueRefs, buildIssueRefsForPayload(entityId, details))
    && !refs.includes(visible.routeIssueRef)) {
    // Authenticated events can omit the identifier used by the visible route.
    refs.push(visible.routeIssueRef);
  }
  return refs;
}

function resolveIssueToastContext(
  queryClient: QueryClient,
  companyId: string,
  issueId: string,
  details: Record<string, unknown> | null,
): IssueToastContext {
  const issueRefs = resolveIssueQueryRefs(
    queryClient,
    companyId,
    issueId,
    details,
  );
  const detailIssue = issueRefs
    .map((ref) => queryClient.getQueryData<Issue>(queryKeys.issues.detail(ref)))
    .find((issue): issue is Issue => !!issue);
  const listIssue = (queryClient.getQueryData<Issue[]>(queryKeys.issues.list(companyId))
    ?? queryClient.getQueryData<Issue[]>(queryKeys.issues.listIndex(companyId)))
    ?.find((issue) =>
      issueRefs.some((ref) => issue.id === ref || issue.identifier === ref),
    );
  const cachedIssue = detailIssue ?? listIssue ?? null;
  const identifier =
    readString(details?.identifier) ??
    readString(details?.issueIdentifier) ??
    cachedIssue?.identifier;
  const ref = identifier ?? "Task";
  const title =
    readString(details?.title) ??
    readString(details?.issueTitle) ??
    cachedIssue?.title ??
    null;
  return {
    ref,
    title,
    label: title ? `${ref} - ${truncate(title, 72)}` : ref,
    href: `/issues/${identifier ?? issueId}`,
  };
}

function isPageForegrounded(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return false;
  if (typeof document.hasFocus === "function" && !document.hasFocus())
    return false;
  return true;
}

function resolveVisibleIssueRouteContext(
  queryClient: QueryClient,
  pathname: string,
  options?: VisibleRouteOptions,
): VisibleIssueRouteContext | null {
  const isForegrounded = options?.isForegrounded ?? isPageForegrounded();
  if (!isForegrounded) return null;

  const relativePath = toCompanyRelativePath(pathname);
  const segments = relativePath.split("/").filter(Boolean);
  const projectChatLaneId = segments[0] === "projects" ? activeProjectChatLane() : null;
  if ((!["issues", "chats"].includes(segments[0]) && !projectChatLaneId) || !segments[1]) return null;

  let issueRef = projectChatLaneId ?? decodeURIComponent(segments[1]);
  if (segments[0] === "chats") {
    const session = queryClient.getQueryData<Awaited<ReturnType<typeof authApi.getSession>>>(queryKeys.auth.session);
    const userId = session?.user?.id ?? session?.session?.userId ?? null;
    const companyPrefix = extractCompanyPrefixFromPath(pathname);
    const company = queryClient.getQueryData<CompanyListResult>(queryKeys.companies.list(userId))
      ?.companies.find(item => item.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase());
    if (!company) return null;
    const agent = queryClient.getQueryData<Agent[]>(queryKeys.agents.list(company.id))
      ?.find(item => item.id === issueRef || agentRouteRef(item) === issueRef);
    if (!agent) return null;
    const conversation = queryClient.getQueryData<Issue | null>(queryKeys.agentChats.detail(company.id, userId, agent.id));
    if (!conversation) return null;
    issueRef = conversation.id;
  }
  const issue =
    queryClient.getQueryData<Issue>(queryKeys.issues.detail(issueRef)) ??
    queryClient.getQueryData<Issue>([...queryKeys.issues.detail(issueRef), "core"]) ??
    null;
  const issueRefs = new Set<string>([issueRef]);
  if (issue?.id) issueRefs.add(issue.id);
  if (issue?.identifier) issueRefs.add(issue.identifier);

  function collectCachedIssueRunIds(ref: string, target: Set<string>) {
    const activeRun = queryClient.getQueryData<ActiveRunForIssue | null>(
      queryKeys.issues.activeRun(ref),
    );
    const liveRuns =
      queryClient.getQueryData<LiveRunForIssue[]>(
        queryKeys.issues.liveRuns(ref),
      ) ?? [];
    const linkedRuns =
      queryClient.getQueryData<RunForIssue[]>(queryKeys.issues.runs(ref)) ?? [];

    if (activeRun?.id) target.add(activeRun.id);
    for (const run of liveRuns) {
      if (run.id) target.add(run.id);
    }
    for (const run of linkedRuns) {
      if (run.runId) target.add(run.runId);
    }
  }

  // The route may use an identifier while the conversation loads canonical
  // UUID-keyed history. A retryable terminal event can omit issueId after its
  // first delivery has already removed the run from the company live cache.
  const runIds = new Set<string>();
  for (const ref of issueRefs) collectCachedIssueRunIds(ref, runIds);

  // Notifications about descendants belong to the subtree already on screen.
  // Keep these separate from issueRefs, which also drives cache invalidation.
  const subtreeIssueRefs = new Set(issueRefs);
  const subtreeAgentIds = new Set<string>();
  const subtreeRunIds = new Set(runIds);
  if (issue?.companyId && issue.id) {
    const descendants =
      queryClient.getQueryData<Issue[]>(
        queryKeys.issues.listByDescendantRoot(issue.companyId, issue.id),
      ) ?? [];
    for (const descendant of descendants) {
      subtreeIssueRefs.add(descendant.id);
      if (descendant.identifier) subtreeIssueRefs.add(descendant.identifier);
      if (descendant.assigneeAgentId)
        subtreeAgentIds.add(descendant.assigneeAgentId);
      if (descendant.executionRunId)
        subtreeRunIds.add(descendant.executionRunId);
      // Only current descendants contribute history. Keep their run IDs out
      // of runIds, which also drives invalidation of the root conversation.
      collectCachedIssueRunIds(descendant.id, subtreeRunIds);
      if (descendant.identifier)
        collectCachedIssueRunIds(descendant.identifier, subtreeRunIds);
    }
  }

  if (issue?.companyId) {
    const companyRuns =
      queryClient.getQueryData<LiveRunForIssue[]>(
        queryKeys.liveRuns(issue.companyId),
      ) ?? [];
    for (const run of companyRuns) {
      if (run.issueId && subtreeIssueRefs.has(run.issueId))
        subtreeRunIds.add(run.id);
    }
  }
  return {
    conversation: segments[0] === "chats" || Boolean(issue?.conversationAgentId),
    routeIssueRef: issueRef,
    issueRefs,
    assigneeAgentId: issue?.assigneeAgentId ?? null,
    runIds,
    subtreeIssueRefs,
    subtreeAgentIds,
    subtreeRunIds,
  };
}

function buildIssueRefsForPayload(
  entityId: string,
  details: Record<string, unknown> | null,
): Set<string> {
  const refs = new Set<string>([entityId]);
  const identifier =
    readString(details?.identifier) ?? readString(details?.issueIdentifier);
  if (identifier) refs.add(identifier);
  return refs;
}

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

function isInVisibleProjectChat(pathname: string, issueId: string | null, options?: VisibleRouteOptions): boolean {
  return issueId !== null
    && isVisibleProjectChatLane(issueId)
    && (options?.isForegrounded ?? isPageForegrounded())
    && toCompanyRelativePath(pathname).startsWith("/projects/");
}

function shouldSuppressActivityToastForVisibleIssue(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  if (entityType !== "issue" || !entityId) return false;
  if (isInVisibleProjectChat(pathname, entityId, options)) return true;

  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  return overlaps(
    context.subtreeIssueRefs,
    buildIssueRefsForPayload(entityId, readRecord(payload.details)),
  );
}

function shouldSuppressRunStatusToastForVisibleIssue(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  if (!(options?.isForegrounded ?? isPageForegrounded())) return false;
  const visibleRunId = toCompanyRelativePath(pathname).match(
    /^\/agents\/[^/]+\/runs\/([^/]+)/,
  )?.[1];
  if (
    visibleRunId &&
    decodeURIComponent(visibleRunId) === readString(payload.runId)
  )
    return true;
  const issueId = readString(payload.issueId);
  if (isInVisibleProjectChat(pathname, issueId, options)) return true;
  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  if (issueId) return context.subtreeIssueRefs.has(issueId);
  const runId = readString(payload.runId);
  if (runId) return context.subtreeRunIds.has(runId);

  const agentId = readString(payload.agentId);
  return (
    !!agentId &&
    (agentId === context.assigneeAgentId ||
      context.subtreeAgentIds.has(agentId))
  );
}

function runEventMatchesVisibleIssue(context: VisibleIssueRouteContext, payload: Record<string, unknown>): boolean {
  const issueId = readString(payload.issueId) ?? readString(payload.taskId);
  if (issueId) return context.issueRefs.has(issueId);
  const runId = readString(payload.runId);
  const agentId = readString(payload.agentId);
  return (runId !== null && context.runIds.has(runId)) ||
    Boolean(agentId && context.assigneeAgentId && agentId === context.assigneeAgentId);
}

function clearSettledIssueRunCache(queryClient: QueryClient, issueRef: string, runId: string) {
  const liveKey = queryKeys.issues.liveRuns(issueRef);
  const activeKey = queryKeys.issues.activeRun(issueRef);
  const detailKey = queryKeys.issues.detail(issueRef);
  const liveRuns = queryClient.getQueryData<LiveRunForIssue[]>(liveKey);
  const activeRun = queryClient.getQueryData<ActiveRunForIssue | null>(activeKey);
  const issue = queryClient.getQueryData<Issue>(detailKey);
  const nextLive = removeLiveRunById(liveRuns, runId);
  const nextActive = activeRun?.id === runId ? null : activeRun;
  const nextIssue = clearIssueExecutionRun(issue, runId);
  if (nextLive === liveRuns && nextActive === activeRun && nextIssue === issue) return;

  const liveFetching = queryClient.getQueryState(liveKey)?.fetchStatus === "fetching";
  const activeFetching = queryClient.getQueryState(activeKey)?.fetchStatus === "fetching";
  if (liveFetching) void queryClient.cancelQueries({ queryKey: liveKey, exact: true });
  if (activeFetching) void queryClient.cancelQueries({ queryKey: activeKey, exact: true });
  if (nextIssue !== issue && queryClient.getQueryState(detailKey)?.fetchStatus === "fetching") {
    void queryClient.cancelQueries({ queryKey: detailKey, exact: true });
  }
  if (nextLive !== liveRuns || (liveFetching && nextLive === undefined)) {
    queryClient.setQueryData(liveKey, nextLive ?? []);
  }
  if (nextActive !== activeRun || (activeFetching && nextActive === undefined)) {
    queryClient.setQueryData(activeKey, nextActive ?? null);
  }
  if (nextIssue !== issue) queryClient.setQueryData(detailKey, nextIssue);
}

function invalidateVisibleIssueRunQueries(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  const runId = readString(payload.runId);
  if (!runEventMatchesVisibleIssue(context, payload)) return false;

  const status = readString(payload.status);
  if (runId && status && TERMINAL_RUN_STATUSES.has(status)) {
    for (const issueRef of context.issueRefs) {
      // Finalization may commit the selected reply without comment_added.
      // Fetch the canonical comment before handing off the live transcript;
      // progress/queued events must not refetch the whole conversation.
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.comments(issueRef),
      });
      clearSettledIssueRunCache(queryClient, issueRef, runId);
    }
  }

  for (const issueRef of context.issueRefs) {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueRef) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(issueRef) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(issueRef) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(issueRef) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(issueRef) });
    if (status && TERMINAL_RUN_STATUSES.has(status)) {
      // A final comment can race the last in-flight history fetch. Reconcile
      // persisted messages after the turn settles.
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(issueRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.workProducts(issueRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.workProductPullRequestRefresh(issueRef) });
      queryClient.invalidateQueries({ queryKey: ["issues", "tree-control-state", issueRef] });
    }
  }
  return true;
}

function refreshUnfocusedChatOnRunEnd(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
) {
  const { visible, focused } = getPageVisibility();
  if (!visible || focused || !toCompanyRelativePath(pathname).startsWith("/chats/")) return;
  const chat = resolveVisibleIssueRouteContext(queryClient, pathname, { isForegrounded: true });
  if (!chat) return;
  const issueId = readString(payload.issueId) ?? readString(payload.taskId);
  const runId = readString(payload.runId);
  const matches = issueId ? chat.issueRefs.has(issueId) : runId && chat.runIds.has(runId);
  if (!matches) return;
  if (runId) {
    for (const issueRef of chat.issueRefs) clearSettledIssueRunCache(queryClient, issueRef, runId);
  }
  void queryClient.invalidateQueries({ queryKey: recentIssueRunWindowQueryKey(chat.routeIssueRef), exact: true });
  void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(chat.routeIssueRef), exact: true });
}

function invalidateCachedQueriesOnly(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
) {
  const existing = queryClient.getQueryCache?.()?.findAll?.({ queryKey }) ?? [];
  for (const query of existing) {
    query.invalidate?.();
  }
}

function markNonVisibleIssueRunQueriesStale(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  excludedRefs?: ReadonlySet<string>,
) {
  const issueId = readString(payload.issueId) ?? readString(payload.taskId);
  const runId = readString(payload.runId);
  const agentId = readString(payload.agentId);
  const status = readString(payload.status);
  const refs = new Set<string>();

  if (issueId) {
    for (const ref of resolveIssueQueryRefs(
      queryClient,
      companyId,
      issueId,
      readRecord(payload.details),
    )) {
      if (!excludedRefs?.has(ref)) refs.add(ref);
    }
  } else if (typeof queryClient.getQueriesData === "function") {
    for (const [key, cached] of queryClient.getQueriesData<Issue>({
      queryKey: ["issues", "detail"],
    })) {
      if (!cached) continue;
      const matchesRun = Boolean(runId && cached.executionRunId === runId);
      const matchesAgent = Boolean(
        agentId &&
          (cached.assigneeAgentId === agentId ||
            cached.conversationAgentId === agentId),
      );
      if (matchesRun || matchesAgent) {
        if (cached.id && !excludedRefs?.has(cached.id)) refs.add(cached.id);
        if (cached.identifier && !excludedRefs?.has(cached.identifier)) refs.add(cached.identifier);
        const keyRef = readString(key[2]);
        if (keyRef && !excludedRefs?.has(keyRef)) refs.add(keyRef);
      }
    }
    if (agentId) {
      for (const [, chats] of queryClient.getQueriesData<Issue[]>({
        queryKey: ["agent-chats", companyId],
      })) {
        if (!Array.isArray(chats)) continue;
        for (const chat of chats) {
          if (chat.conversationAgentId === agentId) {
            if (chat.id && !excludedRefs?.has(chat.id)) refs.add(chat.id);
            if (chat.identifier && !excludedRefs?.has(chat.identifier)) refs.add(chat.identifier);
          }
        }
      }
    }
    if (runId) {
      for (const [key, liveRuns] of queryClient.getQueriesData<LiveRunForIssue[]>({
        queryKey: ["issues", "live-runs"],
      })) {
        if (Array.isArray(liveRuns) && liveRuns.some((run) => run.id === runId)) {
          const keyRef = readString(key[2]);
          if (keyRef && !excludedRefs?.has(keyRef)) refs.add(keyRef);
        }
      }
      for (const [key, activeRun] of queryClient.getQueriesData<ActiveRunForIssue | null>({
        queryKey: ["issues", "active-run"],
      })) {
        if (activeRun?.id === runId) {
          const keyRef = readString(key[2]);
          if (keyRef && !excludedRefs?.has(keyRef)) refs.add(keyRef);
        }
      }
    }
  }

  for (const issueRef of refs) {
    invalidateCachedQueriesOnly(queryClient, queryKeys.issues.detail(issueRef));
    invalidateCachedQueriesOnly(queryClient, queryKeys.issues.runs(issueRef));
    invalidateCachedQueriesOnly(queryClient, queryKeys.issues.liveRuns(issueRef));
    invalidateCachedQueriesOnly(queryClient, queryKeys.issues.activeRun(issueRef));
    if (status && TERMINAL_RUN_STATUSES.has(status)) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueRef) });
      invalidateCachedQueriesOnly(queryClient, queryKeys.issues.activity(issueRef));
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(issueRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.workProducts(issueRef) });
      invalidateCachedQueriesOnly(queryClient, ["issues", "tree-control-state", issueRef]);
    }
  }
}

interface RunLiveStatusPatch {
  runId: string;
  agentId: string | null;
  issueId: string | null;
  message?: string | null;
  updatedAt?: string | null;
  currentToolName?: string | null;
  lastAssistantSnippet?: string | null;
  lastEventAt?: string | null;
  startupStage?: RunStartupStage | null;
  startupSessionResumed?: boolean;
}

function hasPatchKey<K extends keyof RunLiveStatusPatch>(
  patch: RunLiveStatusPatch,
  key: K,
): patch is RunLiveStatusPatch & Required<Pick<RunLiveStatusPatch, K>> {
  return Object.prototype.hasOwnProperty.call(patch, key);
}

const RUN_ACTIVITY_TIME_RESOLUTION_MS = 5_000;

function isRecentTimestampOnlyPatch(
  run: ActiveRunForIssue | LiveRunForIssue,
  patch: RunLiveStatusPatch,
): boolean {
  if (
    (hasPatchKey(patch, "message") && patch.message !== run.currentStatusMessage) ||
    (hasPatchKey(patch, "currentToolName") && patch.currentToolName !== run.currentToolName) ||
    (hasPatchKey(patch, "lastAssistantSnippet") && patch.lastAssistantSnippet !== run.lastAssistantSnippet) ||
    (hasPatchKey(patch, "startupStage") && patch.startupStage !== run.startupStage) ||
    (hasPatchKey(patch, "startupSessionResumed") && patch.startupSessionResumed !== run.startupSessionResumed)
  ) {
    return false;
  }
  if (!hasPatchKey(patch, "lastEventAt")) return !hasPatchKey(patch, "updatedAt");
  if (!run.lastEventAt || !patch.lastEventAt) return run.lastEventAt === patch.lastEventAt;
  const elapsed = new Date(patch.lastEventAt).getTime() - new Date(run.lastEventAt).getTime();
  return elapsed < RUN_ACTIVITY_TIME_RESOLUTION_MS;
}

function applyRunLiveStatusPatch<T extends ActiveRunForIssue | LiveRunForIssue>(
  run: T,
  patch: RunLiveStatusPatch,
): T {
  if (run.id !== patch.runId) return run;
  if (isRecentTimestampOnlyPatch(run, patch)) return run;
  return {
    ...run,
    ...(hasPatchKey(patch, "message")
      ? { currentStatusMessage: patch.message }
      : {}),
    ...(hasPatchKey(patch, "updatedAt")
      ? { currentStatusUpdatedAt: patch.updatedAt }
      : {}),
    ...(hasPatchKey(patch, "currentToolName")
      ? { currentToolName: patch.currentToolName }
      : {}),
    ...(hasPatchKey(patch, "lastAssistantSnippet")
      ? { lastAssistantSnippet: patch.lastAssistantSnippet }
      : {}),
    ...(hasPatchKey(patch, "lastEventAt")
      ? { lastEventAt: patch.lastEventAt }
      : {}),
    ...(hasPatchKey(patch, "startupStage")
      ? { startupStage: patch.startupStage }
      : {}),
    ...(hasPatchKey(patch, "startupSessionResumed")
      ? { startupSessionResumed: patch.startupSessionResumed }
      : {}),
  };
}

function applyRunLiveStatusPatchToArray<T extends LiveRunForIssue>(
  runs: T[] | undefined,
  patch: RunLiveStatusPatch,
): T[] | undefined {
  if (!runs) return runs;
  let changed = false;
  const nextRuns = runs.map((run) => {
    const next = applyRunLiveStatusPatch(run, patch);
    if (next !== run) changed = true;
    return next;
  });
  return changed ? nextRuns : runs;
}

function readRunLiveStatusPatchFromPayload(
  payload: Record<string, unknown>,
  eventCreatedAt: string,
  eventType: string,
): RunLiveStatusPatch | null {
  const runId = readString(payload.runId);
  if (!runId) return null;

  const patch: RunLiveStatusPatch = {
    runId,
    agentId: readString(payload.agentId),
    issueId: readString(payload.issueId),
  };

  if (eventType === "heartbeat.run.progress") {
    patch.message = readString(payload.message);
    patch.updatedAt = readString(payload.updatedAt) ?? eventCreatedAt;
    patch.currentToolName = readString(payload.currentToolName);
    patch.lastAssistantSnippet = readString(payload.lastAssistantSnippet);
    patch.lastEventAt = readString(payload.lastEventAt) ?? patch.updatedAt;
    return patch;
  }

  if (eventType === "heartbeat.run.startup_stage") {
    const stage = readString(payload.stage);
    patch.startupStage = stage && (RUN_STARTUP_STAGES as readonly string[]).includes(stage)
      ? stage as RunStartupStage
      : null;
    patch.startupSessionResumed = payload.sessionResumed === true;
    return patch;
  }

  if (eventType === "heartbeat.run.log" || eventType === "heartbeat.run.activity") {
    patch.lastEventAt = readString(payload.ts) ?? eventCreatedAt;
    return patch;
  }

  if (eventType === "heartbeat.run.event") {
    const message = readString(payload.message);
    if (message) patch.message = message;
    patch.updatedAt = readString(payload.updatedAt) ?? eventCreatedAt;
    const currentToolName = readString(payload.currentToolName);
    if (currentToolName) patch.currentToolName = currentToolName;
    const lastAssistantSnippet = readString(payload.lastAssistantSnippet);
    if (lastAssistantSnippet) patch.lastAssistantSnippet = lastAssistantSnippet;
    patch.lastEventAt = readString(payload.lastEventAt) ?? eventCreatedAt;
    return patch;
  }

  return null;
}

function applyRunLiveStatusPatchToCaches(
  queryClient: QueryClient,
  companyId: string,
  pathname: string,
  patch: RunLiveStatusPatch,
  options?: VisibleRouteOptions,
): boolean {
  let tracked = false;
  const patchRuns = (queryKey: QueryKey) => {
    const current = queryClient.getQueryData<LiveRunForIssue[]>(queryKey);
    if (!current?.some((run) => run.id === patch.runId)) return;
    tracked = true;
    const next = applyRunLiveStatusPatchToArray(current, patch);
    if (next !== current) queryClient.setQueryData(queryKey, next);
  };
  patchRuns(queryKeys.liveRuns(companyId));

  const issueRefs = new Set<string>();
  if (patch.issueId) {
    for (const ref of resolveIssueQueryRefs(
      queryClient,
      companyId,
      patch.issueId,
      null,
    )) {
      issueRefs.add(ref);
    }
  }

  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (
    context &&
    (context.runIds.has(patch.runId) ||
      (!!patch.issueId && context.issueRefs.has(patch.issueId)) ||
      (!!patch.agentId &&
        !!context.assigneeAgentId &&
        patch.agentId === context.assigneeAgentId))
  ) {
    for (const ref of context.issueRefs) issueRefs.add(ref);
  }

  for (const issueRef of issueRefs) {
    const activeRunKey = queryKeys.issues.activeRun(issueRef);
    const activeRun = queryClient.getQueryData<ActiveRunForIssue | null>(activeRunKey);
    if (activeRun?.id === patch.runId) {
      tracked = true;
      const next = applyRunLiveStatusPatch(activeRun, patch);
      if (next !== activeRun) queryClient.setQueryData(activeRunKey, next);
    }
    patchRuns(queryKeys.issues.liveRuns(issueRef));
  }

  return tracked;
}

function shouldSuppressAgentStatusToastForVisibleIssue(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  const agentId = readString(payload.agentId);
  return (
    !!agentId &&
    (agentId === context.assigneeAgentId ||
      context.subtreeAgentIds.has(agentId))
  );
}

function shouldDeferIssueRefetchForVisibleAgentActivity(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const actorType = readString(payload.actorType);
  const action = readString(payload.action);
  const details = readRecord(payload.details);

  if (entityType !== "issue" || !entityId) return false;
  if (actorType !== "agent" && actorType !== "system") return false;
  if (action !== "issue.updated") return false;
  if (readString(details?.source) === "comment") return false;

  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  return overlaps(
    context.issueRefs,
    buildIssueRefsForPayload(entityId, details),
  );
}

function shouldDeferVisibleIssueCommentActivity(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
): boolean {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const details = readRecord(payload.details);

  if (entityType !== "issue" || !entityId) return false;
  if (action !== "issue.comment_added") return false;
  // Authenticated events omit comment details. Only defer a refetch when
  // the event contains the ID needed to hydrate the new comment separately.
  if (!readString(details?.commentId)) return false;

  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  return overlaps(
    context.issueRefs,
    buildIssueRefsForPayload(entityId, details),
  );
}

async function hydrateVisibleIssueComment(
  queryClient: QueryClient,
  pathname: string,
  payload: Record<string, unknown>,
  options?: VisibleRouteOptions,
) {
  const entityType = readString(payload.entityType);
  const action = readString(payload.action);
  const details = readRecord(payload.details);
  const commentId = readString(details?.commentId);

  if (entityType !== "issue" || action !== "issue.comment_added" || !commentId)
    return false;

  const context = resolveVisibleIssueRouteContext(
    queryClient,
    pathname,
    options,
  );
  if (!context) return false;

  const entityId = readString(payload.entityId);
  if (
    !entityId ||
    !overlaps(context.issueRefs, buildIssueRefsForPayload(entityId, details))
  ) {
    return false;
  }

  try {
    const comment = await issuesApi.getComment(
      context.routeIssueRef,
      commentId,
    );
    if (context.conversation) {
      for (const ref of context.issueRefs) {
        queryClient.setQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref), current =>
          [...new Map([...(current ?? []), comment].map(row => [row.id, row])).values()],
        );
        void queryClient.invalidateQueries({ queryKey: [...queryKeys.issues.comments(ref), "recent"] });
      }
      return true;
    }
    queryClient.setQueryData<
      InfiniteData<IssueComment[], string | null> | undefined
    >(queryKeys.issues.comments(context.routeIssueRef), (current) => {
      if (!current) {
        return {
          pages: [[comment]],
          pageParams: [null],
        };
      }

      return {
        ...current,
        pages: upsertIssueCommentInPages(current.pages, comment),
      };
    });
    return true;
  } catch {
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.comments(context.routeIssueRef),
    });
    return false;
  }
}

const ISSUE_TOAST_ACTIONS = new Set([
  "issue.created",
  "issue.updated",
  "issue.comment_added",
]);
/**
 * The `@task` mention pool is the 100 most recently updated tasks (one large
 * response) and only backs a client-side picker. A chat turn emits many task
 * events, and refetching the pool for each one re-downloads that list again
 * and again. The pool is kept fresh this way instead:
 *
 * - A created, deleted, hidden, unhidden or renamed task changes what the
 *   picker can offer, so the pool schedules a throttled refresh within
 *   `MENTION_POOL_REFRESH_WINDOW_MS` instead of refetching per event.
 *   Authenticated sockets send no `details`; the server sends the closed
 *   `taskIdentityChanged` boolean instead, and full-detail events are
 *   classified the same way.
 * - Any other event on a task already in the pool moves it to the front in
 *   place. No request is needed: its title and identifier have not changed.
 * - Any other event on a task outside the pool may lift it into the top 100.
 *   The pool refetches at most once per `MENTION_POOL_REFRESH_WINDOW_MS`,
 *   trailing, so the picker catches up within that window without a refetch
 *   per event. Until then a task that just entered the top 100 may be missing.
 */
const MENTION_POOL_REFRESH_WINDOW_MS = 30_000;
const mentionPoolRefreshes = new WeakMap<
  object,
  Map<string, { lastRequestedAt: number; timer: ReturnType<typeof setTimeout> | null }>
>();

function activityChangesTaskIdentity(
  payload: Record<string, unknown>,
  action: string | null,
  details: Record<string, unknown> | null,
): boolean {
  const flag = payload[TASK_IDENTITY_CHANGED_FIELD];
  if (typeof flag === "boolean") return flag;
  return issueActivityChangesTaskIdentity(action, details);
}

function refreshSingleMentionPoolKey(
  queryClient: QueryClient,
  companyId: string,
  queryKey: readonly unknown[],
  refreshKey: string,
  entityId: string | null,
  identityChanged: boolean,
) {
  const pool = queryClient.getQueryData<Array<Pick<Issue, "id" | "identifier">>>(queryKey);
  if (!pool) return;
  const cache = queryClient.getQueryCache();
  const query = cache.find({ queryKey, exact: true });
  if (!query) return;
  // A pending invalidation (for example a rename while the picker was closed)
  // must survive: writing data would clear it and make the old list look fresh.
  if (query.state.isInvalidated) return;
  const index = !identityChanged && entityId
    ? pool.findIndex((issue) => issue.id === entityId || issue.identifier === entityId)
    : -1;
  if (query.getObserversCount() === 0) {
    // Nobody shows the picker. A task outside the pool or with an identity change
    // refetches on the next mount; a reorder alone can wait for that mount too.
    if (identityChanged || index < 0) queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    return;
  }
  if (index >= 0) {
    if (index > 0) {
      // Keep the freshness clock: a reorder is not a fetch.
      queryClient.setQueryData(
        queryKey,
        [pool[index], ...pool.slice(0, index), ...pool.slice(index + 1)],
        { updatedAt: query.state.dataUpdatedAt },
      );
    }
    return;
  }
  let refresh = mentionPoolRefreshes.get(cache);
  if (!refresh) {
    refresh = new Map();
    mentionPoolRefreshes.set(cache, refresh);
  }
  const state = refresh.get(refreshKey) ?? { lastRequestedAt: 0, timer: null };
  refresh.set(refreshKey, state);
  if (state.timer !== null) return;
  // Count both the last completed fetch and the last one requested here, so a
  // burst that arrives before the refetch finishes cannot start another.
  const lastRefresh = Math.max(query.state.dataUpdatedAt, state.lastRequestedAt);
  const wait = Math.max(0, lastRefresh + MENTION_POOL_REFRESH_WINDOW_MS - Date.now());
  state.timer = setTimeout(() => {
    state.timer = null;
    state.lastRequestedAt = Date.now();
    queryClient.invalidateQueries({ queryKey, exact: true });
  }, wait);
}

function refreshMentionPoolForActivity(
  queryClient: QueryClient,
  companyId: string,
  entityId: string | null,
  identityChanged: boolean,
) {
  const baseKey = queryKeys.issues.mentionPool(companyId);
  refreshSingleMentionPoolKey(queryClient, companyId, baseKey, companyId, entityId, identityChanged);
  refreshSingleMentionPoolKey(queryClient, companyId, [...baseKey, "index"], `${companyId}:index`, entityId, identityChanged);
}

const TASK_INDEX_REFRESH_WINDOW_MS = 30_000;
const PROJECT_ISSUE_LIST_AMBIGUOUS_WINDOW_MS = 30_000;
const PROJECT_ISSUE_LIST_MEMBERSHIP_ACTIONS = new Set([
  "issue.created",
  "issue.deleted",
  "issue.updated",
  "issue.restored",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
]);
const taskIndexRefreshes = new WeakMap<
  object,
  Map<string, { lastRequestedAt: number; timer: ReturnType<typeof setTimeout> | null }>
>();
const projectIssueListRefreshes = new WeakMap<
  object,
  Map<string, { lastRequestedAt: number; timer: ReturnType<typeof setTimeout> | null }>
>();

function issueItemsContainEntity(items: unknown[], entityId: string): boolean {
  return items.some((entry) => {
    const record = readRecord(entry);
    if (!record) return false;
    return readString(record.id) === entityId || readString(record.identifier) === entityId;
  });
}

function cachedProjectIssuesContainEntity(data: unknown, entityId: string): boolean {
  if (Array.isArray(data)) return issueItemsContainEntity(data, entityId);
  const record = readRecord(data);
  if (!record) return false;
  if (Array.isArray(record.items) && issueItemsContainEntity(record.items, entityId)) return true;
  if (Array.isArray(record.pages)) {
    return record.pages.some((page) => {
      if (Array.isArray(page)) return issueItemsContainEntity(page, entityId);
      const pageRecord = readRecord(page);
      return Boolean(pageRecord && Array.isArray(pageRecord.items) && issueItemsContainEntity(pageRecord.items, entityId));
    });
  }
  return false;
}

function refreshProjectIssueListsForActivity(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  ownActivity: boolean,
) {
  const cache = typeof queryClient.getQueryCache === "function" ? queryClient.getQueryCache() : null;
  if (!cache || typeof cache.findAll !== "function") return;
  const projectQueries = cache.findAll({ queryKey: [...queryKeys.issues.list(companyId), "project"] });
  if (projectQueries.length === 0) return;

  const action = readString(payload.action);
  const entityId = readString(payload.entityId);
  const details = readRecord(payload.details);
  const previous = readRecord(details?._previous);

  const targetProjectIds = new Set<string>();
  for (const candidate of [
    readString(payload.projectId),
    readString(payload.conversationProjectId),
    readString(details?.projectId),
    readString(previous?.projectId),
    readString(details?.previousProjectId),
  ]) {
    if (candidate) targetProjectIds.add(candidate);
  }

  const hasExplicitProjectScope =
    targetProjectIds.size > 0 ||
    (details !== null && ("projectId" in details || "previousProjectId" in details)) ||
    (previous !== null && "projectId" in previous);

  const canAffectMembership = action !== null && PROJECT_ISSUE_LIST_MEMBERSHIP_ACTIONS.has(action);

  let refreshMap = projectIssueListRefreshes.get(cache);
  if (!refreshMap) {
    refreshMap = new Map();
    projectIssueListRefreshes.set(cache, refreshMap);
  }

  for (const query of projectQueries) {
    const projectId = readString(query.queryKey[3]);
    if (!projectId) continue;

    // Key per cached query (queryHash) so invalidating one query for a project
    // (e.g. an inactive unfiltered cache hit) never cancels a pending calm
    // refresh scheduled for another active query (e.g. a search view).
    const refreshKey = query.queryHash;
    const directMatch =
      targetProjectIds.has(projectId) ||
      (entityId !== null && cachedProjectIssuesContainEntity(query.state.data, entityId));

    if (directMatch) {
      const existing = refreshMap.get(refreshKey);
      if (existing) {
        if (existing.timer !== null) {
          clearTimeout(existing.timer);
          existing.timer = null;
        }
        existing.lastRequestedAt = Date.now();
      }
      queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }

    if (hasExplicitProjectScope || !canAffectMembership) continue;

    if (ownActivity) {
      const existing = refreshMap.get(refreshKey);
      if (existing) {
        if (existing.timer !== null) {
          clearTimeout(existing.timer);
          existing.timer = null;
        }
        existing.lastRequestedAt = Date.now();
      }
      queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }

    if (query.getObserversCount() === 0) {
      queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "none" });
      continue;
    }

    const state = refreshMap.get(refreshKey) ?? { lastRequestedAt: 0, timer: null };
    refreshMap.set(refreshKey, state);
    if (state.timer !== null) continue;
    const lastRefresh = Math.max(query.state.dataUpdatedAt, state.lastRequestedAt);
    const wait = Math.max(0, lastRefresh + PROJECT_ISSUE_LIST_AMBIGUOUS_WINDOW_MS - Date.now());
    const targetQueryKey = query.queryKey;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.lastRequestedAt = Date.now();
      queryClient.invalidateQueries({ queryKey: targetQueryKey, exact: true });
    }, wait);
  }
}

function refreshTaskIndexForActivity(queryClient: QueryClient, companyId: string, ownActivity: boolean) {
  const queryKey = queryKeys.issues.listIndex(companyId);
  if (queryClient.getQueryData(queryKey) === undefined) return;
  if (ownActivity) {
    queryClient.invalidateQueries({ queryKey, exact: true });
    return;
  }
  const cache = queryClient.getQueryCache();
  const query = cache.find({ queryKey, exact: true });
  if (!query) return;
  if (query.getObserversCount() === 0) {
    queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    return;
  }
  let refresh = taskIndexRefreshes.get(cache);
  if (!refresh) {
    refresh = new Map();
    taskIndexRefreshes.set(cache, refresh);
  }
  const state = refresh.get(companyId) ?? { lastRequestedAt: 0, timer: null };
  refresh.set(companyId, state);
  if (state.timer !== null) return;
  const lastRefresh = Math.max(query.state.dataUpdatedAt, state.lastRequestedAt);
  const wait = Math.max(0, lastRefresh + TASK_INDEX_REFRESH_WINDOW_MS - Date.now());
  state.timer = setTimeout(() => {
    state.timer = null;
    state.lastRequestedAt = Date.now();
    queryClient.invalidateQueries({ queryKey, exact: true });
  }, wait);
}

const COSTS_INVALIDATION_THROTTLE_MS = 5_000;
const ATTENTION_INVALIDATION_THROTTLE_MS = 5_000;

type ThrottledCompanyState<TFlag> = {
  lastInvalidatedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  pendingClient: ReturnType<typeof useQueryClient> | null;
  pendingFlag: TFlag;
  settleFlag: TFlag;
  awaitingSettle: boolean;
  generation: number;
};

function getQueryClientStoreKey(queryClient: ReturnType<typeof useQueryClient>): object {
  if (typeof queryClient.getQueryCache === "function") {
    const first = queryClient.getQueryCache();
    const second = queryClient.getQueryCache();
    if (first && first === second) return first;
  }
  return queryClient;
}

function createThrottledCompanyInvalidator<TFlag>(config: {
  throttleMs: number;
  initialFlag: TFlag;
  mergeFlag: (a: TFlag, b: TFlag) => TFlag;
  queryKeyForCompany: (companyId: string) => readonly unknown[];
  includeQuery?: (query: { queryKey: readonly unknown[] }, flag: TFlag) => boolean;
  requireObserversForUpdatedAt?: boolean;
  invalidate: (client: ReturnType<typeof useQueryClient>, companyId: string, flag: TFlag) => void;
}) {
  const store = new WeakMap<object, Map<string, ThrottledCompanyState<TFlag>>>();

  const getOrCreateState = (queryClient: ReturnType<typeof useQueryClient>, companyId: string) => {
    const storeKey = getQueryClientStoreKey(queryClient);
    let byCompany = store.get(storeKey);
    if (!byCompany) {
      byCompany = new Map();
      store.set(storeKey, byCompany);
    }
    let state = byCompany.get(companyId);
    if (!state) {
      state = {
        lastInvalidatedAt: 0,
        timer: null,
        pendingClient: null,
        pendingFlag: config.initialFlag,
        settleFlag: config.initialFlag,
        awaitingSettle: false,
        generation: 0,
      };
      byCompany.set(companyId, state);
    }
    return { byCompany, state };
  };

  const inspect = (
    queryClient: ReturnType<typeof useQueryClient>,
    companyId: string,
    flag: TFlag,
  ): {
    hasFetching: boolean;
    fetchingPromises: Array<Promise<unknown>>;
    fetchingQueries: Array<{ queryKey: readonly unknown[] }>;
    latestUpdatedAt: number;
  } => {
    if (typeof queryClient.getQueryCache !== "function") {
      return { hasFetching: false, fetchingPromises: [], fetchingQueries: [], latestUpdatedAt: 0 };
    }
    const cache = queryClient.getQueryCache();
    if (!cache || typeof cache.findAll !== "function") {
      return { hasFetching: false, fetchingPromises: [], fetchingQueries: [], latestUpdatedAt: 0 };
    }
    let hasFetching = false;
    const fetchingPromises: Array<Promise<unknown>> = [];
    const fetchingQueries: Array<{ queryKey: readonly unknown[] }> = [];
    let latestUpdatedAt = 0;
    for (const query of cache.findAll({ queryKey: config.queryKeyForCompany(companyId) })) {
      if (config.includeQuery && !config.includeQuery(query, flag)) continue;
      if (query.state.fetchStatus === "fetching") {
        hasFetching = true;
        if (query.promise) {
          fetchingPromises.push(query.promise);
          fetchingQueries.push(query);
        }
      }
      const countsUpdatedAt =
        !config.requireObserversForUpdatedAt ||
        typeof query.getObserversCount !== "function" ||
        query.getObserversCount() > 0;
      if (countsUpdatedAt && query.state.dataUpdatedAt > latestUpdatedAt) {
        latestUpdatedAt = query.state.dataUpdatedAt;
      }
    }
    return { hasFetching, fetchingPromises, fetchingQueries, latestUpdatedAt };
  };

  const flushOrAwaitSettle = (
    byCompany: Map<string, ThrottledCompanyState<TFlag>>,
    state: ThrottledCompanyState<TFlag>,
    fallbackClient: ReturnType<typeof useQueryClient>,
    companyId: string,
  ) => {
    const clientToInvalidate = state.pendingClient ?? fallbackClient;
    const flagOnFlush = state.pendingFlag;
    const { fetchingPromises } = inspect(clientToInvalidate, companyId, flagOnFlush);
    if (fetchingPromises.length > 0) {
      // Keep the refresh pending until the in-flight request settles so slow
      // reads are neither cancelled nor allowed to hide newer events.
      state.awaitingSettle = true;
      const gen = state.generation;
      void Promise.allSettled(fetchingPromises).then(() => {
        if (byCompany.get(companyId) !== state || state.generation !== gen) return;
        state.awaitingSettle = false;
        const settledClient = state.pendingClient ?? clientToInvalidate;
        const settledFlag = state.pendingFlag;
        state.pendingClient = null;
        state.pendingFlag = config.initialFlag;
        state.lastInvalidatedAt = Date.now();
        config.invalidate(settledClient, companyId, settledFlag);
      });
      return;
    }
    state.pendingClient = null;
    state.pendingFlag = config.initialFlag;
    state.lastInvalidatedAt = Date.now();
    config.invalidate(clientToInvalidate, companyId, flagOnFlush);
  };

  const schedule = (
    queryClient: ReturnType<typeof useQueryClient>,
    companyId: string,
    flag: TFlag = config.initialFlag,
  ) => {
    const { byCompany, state } = getOrCreateState(queryClient, companyId);
    const now = Date.now();
    const mergedFlag = config.mergeFlag(state.pendingFlag, flag);
    const { hasFetching, latestUpdatedAt } = inspect(queryClient, companyId, mergedFlag);
    const lastRefresh = Math.max(latestUpdatedAt, state.lastInvalidatedAt);
    const remainingMs = hasFetching
      ? config.throttleMs
      : Math.max(0, lastRefresh + config.throttleMs - now);

    if (remainingMs === 0 && state.timer === null && !state.awaitingSettle) {
      state.pendingFlag = config.initialFlag;
      state.lastInvalidatedAt = now;
      config.invalidate(queryClient, companyId, mergedFlag);
      return;
    }

    state.pendingClient = queryClient;
    state.pendingFlag = mergedFlag;
    if (state.timer !== null || state.awaitingSettle) return;

    state.timer = setTimeout(() => {
      state.timer = null;
      flushOrAwaitSettle(byCompany, state, queryClient, companyId);
    }, remainingMs);
  };

  const invalidateImmediate = (
    queryClient: ReturnType<typeof useQueryClient>,
    companyId: string,
    flag: TFlag = config.initialFlag,
  ) => {
    const { byCompany, state } = getOrCreateState(queryClient, companyId);
    const mergedFlag = config.mergeFlag(config.mergeFlag(state.pendingFlag, state.settleFlag), flag);
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    // Capture which queries were already fetching BEFORE refreshing idle
    // queries immediately, so an unrelated slow read (e.g. attention/history)
    // never blocks an idle Decisions feed from refreshing right away.
    const { fetchingPromises, fetchingQueries } = inspect(queryClient, companyId, mergedFlag);
    state.generation += 1;
    state.awaitingSettle = false;
    state.pendingClient = null;
    state.pendingFlag = config.initialFlag;
    state.settleFlag = fetchingPromises.length > 0 ? mergedFlag : config.initialFlag;
    state.lastInvalidatedAt = Date.now();
    config.invalidate(queryClient, companyId, mergedFlag);

    if (fetchingPromises.length > 0) {
      state.awaitingSettle = true;
      const gen = state.generation;
      void Promise.allSettled(fetchingPromises).then(() => {
        if (byCompany.get(companyId) !== state || state.generation !== gen) return;
        state.awaitingSettle = false;
        const subsequentClient = state.pendingClient;
        const subsequentFlag = state.pendingFlag;
        state.pendingClient = null;
        state.pendingFlag = config.initialFlag;
        state.settleFlag = config.initialFlag;
        state.lastInvalidatedAt = Date.now();
        if (subsequentClient) {
          config.invalidate(subsequentClient, companyId, config.mergeFlag(mergedFlag, subsequentFlag));
          return;
        }
        for (const query of fetchingQueries) {
          void queryClient.invalidateQueries(
            { queryKey: query.queryKey, exact: true },
            { cancelRefetch: false },
          );
        }
      });
    }
  };

  const clear = (queryClient: ReturnType<typeof useQueryClient>, companyId?: string | null) => {
    const byCompany = store.get(getQueryClientStoreKey(queryClient));
    if (!byCompany) return;
    const reset = (state: ThrottledCompanyState<TFlag>) => {
      state.generation += 1;
      state.awaitingSettle = false;
      state.pendingFlag = config.initialFlag;
      state.settleFlag = config.initialFlag;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pendingClient = null;
    };
    if (companyId) {
      const state = byCompany.get(companyId);
      if (!state) return;
      reset(state);
      byCompany.delete(companyId);
      return;
    }
    for (const state of byCompany.values()) reset(state);
    byCompany.clear();
  };

  return { schedule, invalidateImmediate, clear };
}

function isNonHistoryAttentionQuery(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[2] !== "history";
}

const costsInvalidator = createThrottledCompanyInvalidator<boolean>({
  throttleMs: COSTS_INVALIDATION_THROTTLE_MS,
  initialFlag: false,
  mergeFlag: (a, b) => a || b,
  queryKeyForCompany: (companyId) => ["costs", companyId],
  invalidate: (client, companyId) => {
    client.invalidateQueries({ queryKey: ["costs", companyId] }, { cancelRefetch: false });
  },
});

const attentionInvalidator = createThrottledCompanyInvalidator<boolean>({
  throttleMs: ATTENTION_INVALIDATION_THROTTLE_MS,
  initialFlag: false,
  mergeFlag: (a, b) => a || b,
  queryKeyForCompany: (companyId) => queryKeys.attention(companyId),
  includeQuery: (query, includeHistory) => includeHistory || isNonHistoryAttentionQuery(query),
  requireObserversForUpdatedAt: true,
  invalidate: (client, companyId, includeHistory) => {
    if (includeHistory) {
      void client.invalidateQueries(
        { queryKey: queryKeys.attention(companyId) },
        { cancelRefetch: false },
      );
      return;
    }
    void client.invalidateQueries(
      {
        queryKey: queryKeys.attention(companyId),
        predicate: isNonHistoryAttentionQuery,
      },
      { cancelRefetch: false },
    );
  },
});

function scheduleCostsInvalidation(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
) {
  costsInvalidator.schedule(queryClient, companyId, false);
}

function clearPendingCostsInvalidations(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId?: string | null,
) {
  costsInvalidator.clear(queryClient, companyId);
}

function invalidateAttentionImmediate(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  includeHistory: boolean,
) {
  attentionInvalidator.invalidateImmediate(queryClient, companyId, includeHistory);
}

function scheduleAttentionInvalidation(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  options?: { includeHistory?: boolean },
) {
  attentionInvalidator.schedule(queryClient, companyId, options?.includeHistory === true);
}

function clearPendingAttentionInvalidations(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId?: string | null,
) {
  attentionInvalidator.clear(queryClient, companyId);
}

const CHAT_DECISION_PANEL_PREFIXES = [
  ["issues", "decision-receipts"],
  ["issues", "chat-handoffs"],
  ["issues", "pending-questions"],
] as const;

const CHAT_DECISION_PANEL_UNSCOPED_FRESH_MS = 2_000;

const UNSCOPED_DECISION_PANEL_ISSUE_ACTIONS = new Set([
  "issue.thread_interaction_created",
  "issue.thread_interaction_accepted",
  "issue.thread_interaction_answered",
  "issue.thread_interaction_rejected",
  "issue.thread_interaction_withdrawn",
  "issue.thread_interaction_item_verdicts_submitted",
  "inbox.dismissed",
  "inbox.snoozed",
  "inbox.restored",
  "attention.claimed",
  "attention.transferred",
  "attention.closed",
]);

const chatDecisionPanelUnscopedInvalidator = createThrottledCompanyInvalidator<boolean>({
  throttleMs: CHAT_DECISION_PANEL_UNSCOPED_FRESH_MS,
  initialFlag: false,
  mergeFlag: (a, b) => a || b,
  queryKeyForCompany: () => ["issues"],
  includeQuery: (query) =>
    query.queryKey[0] === "issues" &&
    (query.queryKey[1] === "decision-receipts" ||
      query.queryKey[1] === "chat-handoffs" ||
      query.queryKey[1] === "pending-questions"),
  requireObserversForUpdatedAt: true,
  invalidate: (client) => {
    for (const queryKey of CHAT_DECISION_PANEL_PREFIXES) {
      client.invalidateQueries({ queryKey }, { cancelRefetch: false });
    }
  },
});

const pendingScopedPanelSettles = new WeakMap<QueryClient, Set<string>>();

function clearPendingChatDecisionPanelInvalidations(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId?: string | null,
) {
  chatDecisionPanelUnscopedInvalidator.clear(queryClient, companyId);
  pendingScopedPanelSettles.delete(queryClient);
}

function isProjectChatTasksQueryKey(queryKey: readonly unknown[], companyId: string): boolean {
  return (
    queryKey[0] === "issues" &&
    queryKey[1] === companyId &&
    queryKey[2] === "project" &&
    queryKey[4] === "chat-tasks"
  );
}

function invalidateProjectChatTasks(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  payload?: Record<string, unknown>,
) {
  const projectId = readString(payload?.projectId);
  const issueId = readString(payload?.issueId);
  const filters = {
    queryKey: ["issues", companyId, "project"] as const,
    predicate: ({ queryKey, state }: { queryKey: readonly unknown[]; state: { data?: unknown } }) => {
      if (!isProjectChatTasksQueryKey(queryKey, companyId)) return false;
      if (!projectId || queryKey[3] === projectId) return true;
      const pages = (state.data as InfiniteData<ProjectChatTaskPage> | undefined)?.pages ?? [];
      return Boolean(issueId) && pages.some((page) => page.items.some((task) => task.issueId === issueId));
    },
  };
  const cache = typeof queryClient.getQueryCache === "function" ? queryClient.getQueryCache() : null;
  const fetchingPromises: Array<Promise<unknown>> = [];
  if (cache && typeof cache.findAll === "function") {
    for (const query of cache.findAll(filters)) {
      if (query.state.fetchStatus === "fetching" && query.promise) {
        fetchingPromises.push(query.promise);
      }
    }
  }
  queryClient.invalidateQueries(filters, { cancelRefetch: false });
  if (fetchingPromises.length > 0) {
    void Promise.allSettled(fetchingPromises).then(() => {
      queryClient.invalidateQueries(filters, { cancelRefetch: false });
    });
  }
}

function invalidateProjectChatTimelines(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  payload: Record<string, unknown>,
) {
  if (typeof queryClient.getQueryCache !== "function") return;
  const entityId = readString(payload.entityId);
  const issueId = readString(payload.issueId) ?? (readString(payload.entityType) === "issue" ? entityId : null);
  const projectId = readString(payload.entityType) === "project" ? entityId : readString(payload.conversationProjectId);
  const queries = queryClient.getQueryCache().findAll({
    queryKey: queryKeys.projectChat.all(companyId),
    predicate: ({ queryKey, state }) => {
      if (queryKey[3] !== "timeline") return false;
      if (projectId && queryKey[2] === projectId) return true;
      const pages = (state.data as InfiniteData<ProjectChatTimelinePage> | undefined)?.pages ?? [];
      return Boolean(issueId) && pages.some((page) => page.lanes.some((lane) => lane.issueId === issueId));
    },
  });
  for (const query of queries) {
    const refresh = () => queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
    if (query.state.fetchStatus === "fetching" && query.promise) void query.promise.then(refresh, refresh);
    else void refresh();
  }
}

function invalidateChatDecisionPanels(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  payload: Record<string, unknown>,
  subtaskParents?: string[],
) {
  const action = readString(payload.action);
  const entityType = readString(payload.entityType);
  const { scoped, chatIds } = resolveTargetChatIdsForDecisionPanels(
    queryClient,
    payload,
    subtaskParents,
  );
  const predicate = scoped
    ? (query: { queryKey: readonly unknown[] }) =>
        typeof query.queryKey[2] === "string" && chatIds.has(query.queryKey[2])
    : undefined;

  // Session reset must cancel/restart any in-flight panel read from the old
  // session so stale rows cannot overwrite the newly reset session.
  if (action === "issue.conversation_session_started") {
    for (const queryKey of CHAT_DECISION_PANEL_PREFIXES) {
      const filters = predicate ? { queryKey, predicate } : { queryKey };
      void queryClient.cancelQueries(filters);
      queryClient.invalidateQueries(filters);
    }
    return;
  }

  // Unscoped issue events belong to unrelated tasks in the company (events
  // affecting a visible chat or its tracked subtasks/handoffs resolve to
  // `scoped: true`). Never blindly invalidate all mounted chat decision panels
  // on unrelated background task chatter.
  if (!scoped) {
    if (entityType === "issue" && (!action || !UNSCOPED_DECISION_PANEL_ISSUE_ACTIONS.has(action))) {
      return;
    }
    chatDecisionPanelUnscopedInvalidator.schedule(queryClient, companyId, false);
    return;
  }

  // For scoped non-reset updates targeting a visible chat or its subtasks,
  // avoid aborting in-flight reads while still ensuring a single coalesced
  // follow-up refetch runs if any matching panel read is currently in flight.
  const cache = typeof queryClient.getQueryCache === "function" ? queryClient.getQueryCache() : null;
  const fetchingPromises: Array<Promise<unknown>> = [];
  const settlingChatIds: string[] = [];
  if (cache && typeof cache.findAll === "function") {
    let settledSet = pendingScopedPanelSettles.get(queryClient);
    for (const queryKey of CHAT_DECISION_PANEL_PREFIXES) {
      for (const query of cache.findAll({ queryKey })) {
        if (predicate && !predicate(query)) continue;
        if (query.state.fetchStatus === "fetching" && query.promise) {
          const chatId = typeof query.queryKey[2] === "string" ? query.queryKey[2] : "";
          const settleKey = `${String(query.queryKey[1])}:${chatId}`;
          if (!settledSet?.has(settleKey)) {
            if (!settledSet) {
              settledSet = new Set();
              pendingScopedPanelSettles.set(queryClient, settledSet);
            }
            settledSet.add(settleKey);
            settlingChatIds.push(settleKey);
            fetchingPromises.push(query.promise);
          }
        }
      }
    }
  }

  const runInvalidate = () => {
    for (const queryKey of CHAT_DECISION_PANEL_PREFIXES) {
      queryClient.invalidateQueries(
        predicate ? { queryKey, predicate } : { queryKey },
        { cancelRefetch: false },
      );
    }
  };
  runInvalidate();
  if (fetchingPromises.length > 0) {
    void Promise.allSettled(fetchingPromises).then(() => {
      const settledSet = pendingScopedPanelSettles.get(queryClient);
      if (settledSet) {
        for (const settleKey of settlingChatIds) settledSet.delete(settleKey);
      }
      runInvalidate();
    });
  }
}

const ISSUE_DOCUMENT_ACTIVITY_ACTIONS = new Set([
  "issue.document_created",
  "issue.document_updated",
  "issue.document_restored",
  "issue.document_deleted",
  "issue.document_locked",
  "issue.document_unlocked",
]);
const ISSUE_DOCUMENT_ANNOTATION_ACTIVITY_ACTIONS = new Set([
  "issue.document_annotation_thread_created",
  "issue.document_annotation_comment_added",
  "issue.document_annotation_comment_reaction_added",
  "issue.document_annotation_comment_reaction_removed",
  "issue.document_annotation_thread_resolved",
  "issue.document_annotation_thread_reopened",
  "issue.document_annotation_remapped",
  "issue.document_suggestion_updated",
]);
const ROUTINE_DOCUMENT_ANNOTATION_ACTIVITY_ACTIONS = new Set([
  "routine.document_annotation_thread_created",
  "routine.document_annotation_comment_added",
  "routine.document_annotation_comment_reaction_added",
  "routine.document_annotation_comment_reaction_removed",
  "routine.document_annotation_thread_resolved",
  "routine.document_annotation_thread_reopened",
  "routine.document_annotation_remapped",
]);
const AGENT_TOAST_STATUSES = new Set(["error"]);
const RUN_TOAST_STATUSES = new Set(["failed", "timed_out", "cancelled"]);

function describeIssueUpdate(
  details: Record<string, unknown> | null,
): string | null {
  if (!details) return null;
  const changes: string[] = [];
  const statusLabel = (status: string) => status === "todo" ? "to do" : status.replace(/_/g, " ");
  if (details.reopened === true) {
    const from = readString(details.reopenedFrom) ?? readString(details.statusFrom);
    const to = readString(details.status);
    changes.push(`reopened${from ? ` from ${statusLabel(from)}` : " the task"}${to ? ` to ${statusLabel(to)}` : ""}`);
  } else if (typeof details.status === "string") {
    changes.push(typeof details.statusFrom === "string"
      ? `changed status from ${statusLabel(details.statusFrom)} to ${statusLabel(details.status)}`
      : `changed status to ${statusLabel(details.status)}`);
  }
  if (typeof details.priority === "string") changes.push(`set priority to ${details.priority}`);
  if (details.assignment === "reassigned" || typeof details.assigneeAgentId === "string" || typeof details.assigneeUserId === "string") {
    changes.push("reassigned the task");
  } else if (details.assignment === "unassigned" || details.assigneeAgentId === null || details.assigneeUserId === null) {
    changes.push("unassigned the task");
  }
  if (details.descriptionChanged === true || typeof details.description === "string") changes.push("changed the description");
  return changes.length > 0 ? changes.join(", ") : null;
}

function buildActivityToast(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  currentActor: { userId: string | null; agentId: string | null },
): ToastInput | null {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const activityDetails = readRecord(payload.details);
  const details = readRecord(payload.notificationDetails) ?? activityDetails;
  const actorId = readString(payload.actorId);
  const actorType = readString(payload.actorType);

  if (
    entityType !== "issue" ||
    !entityId ||
    !action ||
    !ISSUE_TOAST_ACTIONS.has(action)
  ) {
    return null;
  }

  const issue = resolveIssueToastContext(
    queryClient,
    companyId,
    entityId,
    {
      ...activityDetails,
      title: readString(payload.issueTitle) ?? readString(activityDetails?.title),
      identifier: readString(payload.issueIdentifier) ?? readString(activityDetails?.identifier),
    },
  );
  const actor = readString(readString(payload.actorName)?.trim()) ?? resolveActorLabel(queryClient, companyId, actorType, actorId);
  const cachedAgent = actorType === "agent" && actorId
    ? queryClient.getQueryData<Agent[]>(queryKeys.agents.list(companyId))?.find((a) => a.id === actorId)
      ?? queryClient.getQueryData<Agent>(queryKeys.agents.detail(actorId))
    : undefined;
  const cachedUser = actorType === "user" && actorId
    ? queryClient.getQueryData<CompanyUserDirectoryResponse>(queryKeys.access.companyUserDirectory(companyId))
      ?.users.find((u) => u.principalId === actorId)?.user
    : undefined;
  const toastActor: ToastActor | undefined = actorId && (actorType === "user" || actorType === "agent")
    ? { type: actorType, id: actorId, name: actor,
      image: payload.actorImage !== undefined ? readString(payload.actorImage) : cachedUser?.image,
      appearance: actorType === "agent"
        ? resolveAgentAppearance(payload.actorAppearance !== undefined ? payload.actorAppearance : cachedAgent?.appearance, actorId) : undefined }
    : undefined;
  const isSelfActivity =
    (actorType === "user" &&
      !!currentActor.userId &&
      actorId === currentActor.userId) ||
    (actorType === "agent" &&
      !!currentActor.agentId &&
      actorId === currentActor.agentId);
  if (isSelfActivity) return null;

  const title = truncate((issue.title?.trim() || issue.ref).replace(/\s+/g, " "), 120);
  const actionLink = { label: "View task", href: issue.href };
  if (action === "issue.created") {
    return {
      actor: toastActor,
      title,
      body: truncate(`${actor} created the task`, 240),
      tone: "success",
      action: actionLink,
      dedupeKey: `activity:${action}:${entityId}`,
    };
  }

  const changeDesc = describeIssueUpdate(details);
  if (action === "issue.updated") {
    if (details?.source === "comment" || !changeDesc) return null;
    return {
      actor: toastActor,
      title,
      body: truncate(`${actor} ${changeDesc}`, 240),
      tone: "info",
      action: actionLink,
      dedupeKey: `activity:${action}:${entityId}`,
    };
  }

  const commentId = readString(details?.commentId);
  const isFastResponse = readString(details?.origin) === "fast_response";
  const rawBodySnippet = readString(details?.bodySnippet) ?? "";
  const rawSnippet = rawBodySnippet.trim();
  const change = changeDesc ? changeDesc.charAt(0).toUpperCase() + changeDesc.slice(1) : null;
  const taskTitle = issue.title?.trim() ? title : null;
  const fallback = change ?? (taskTitle ? `Commented on ${taskTitle}` : "Added a comment");
  const body = rawSnippet
    ? prepareToastMarkdown(change ? `${change}: ${rawBodySnippet.trimStart()}` : rawBodySnippet, 240)
    : truncate(fallback, 240);
  return {
    actor: toastActor,
    ...(isFastResponse && toastActor ? { actorPosition: "top-right" as const } : {}),
    title: truncate(actor.replace(/\s+/g, " "), 120),
    body,
    ...(rawSnippet ? { bodyFormat: "markdown" as const } : {}),
    tone: "info",
    action: actionLink,
    dedupeKey: `activity:${action}:${entityId}:${commentId ?? "na"}`,
  };
}

function buildJoinRequestToast(
  payload: Record<string, unknown>,
): ToastInput | null {
  const entityType = readString(payload.entityType);
  const action = readString(payload.action);
  const entityId = readString(payload.entityId);
  const details = readRecord(payload.details);

  if (entityType !== "join_request" || !action || !entityId) return null;
  if (action !== "join.requested" && action !== "join.request_replayed")
    return null;

  const requestType = readString(details?.requestType);
  const label = requestType === "agent" ? "Agent" : "Someone";

  return {
    title: `${label} wants to join`,
    body: "A new join request is waiting for approval.",
    tone: "info",
    action: { label: "View inbox", href: "/inbox/mine" },
    dedupeKey: `join-request:${entityId}`,
  };
}

/** The name the company directory holds for a person, from the cache; a plain word when it is not loaded. */
function cachedPersonName(queryClient: QueryClient, companyId: string, userId: string): string {
  const directory = queryClient.getQueryData<{ users: Array<{ principalId: string; user?: { name?: string | null; email?: string | null } | null }> }>(
    queryKeys.access.companyUserDirectory(companyId),
  );
  const person = directory?.users.find((entry) => entry.principalId === userId)?.user;
  return person?.name?.trim() || person?.email?.trim() || "A teammate";
}

/**
 * A text message or a share from a person. The event names who sent it and
 * nothing of the content, so the toast says who it is from and links to the
 * conversation, opened at the share when there is one. The sender's own tabs
 * get no toast, nor does a tab that has that conversation open.
 */
function buildDirectChatToast(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  currentActor: { userId: string | null; agentId: string | null },
  pathname: string,
): ToastInput | null {
  const action = readString(payload.action);
  const isShare = action === "chat_share.created";
  if (!isShare && action !== "direct_chat.message_created") return null;
  const authorId = readString(payload.actorId);
  if (readString(payload.actorType) !== "user" || !authorId || authorId === currentActor.userId) return null;
  if (pathname.endsWith(directChatPath(authorId))) return null;
  const name = cachedPersonName(queryClient, companyId, authorId);
  const shareId = isShare ? readString(payload.entityId) : null;
  return {
    title: isShare ? `${name} shared messages with you` : `New message from ${name}`,
    tone: "info",
    // The link names the company the message or share arrived in, so it
    // still opens that conversation after the viewer switches company.
    action: {
      label: "Open chat",
      href: applyCompanyPrefix(directChatPath(authorId, shareId ?? undefined), extractCompanyPrefixFromPath(pathname)),
    },
    dedupeKey: shareId ? `chat-share:${shareId}` : `direct-chat:${companyId}:${authorId}`,
  };
}

function buildAgentStatusToast(
  payload: Record<string, unknown>,
  nameOf: (id: string) => string | null,
  queryClient: QueryClient,
  companyId: string,
): ToastInput | null {
  const agentId = readString(payload.agentId);
  const status = readString(payload.status);
  if (!agentId || !status || !AGENT_TOAST_STATUSES.has(status)) return null;

  const tone = status === "error" ? "error" : "info";
  const name = nameOf(agentId) ?? `Agent ${shortId(agentId)}`;
  const title = status === "running" ? `${name} started` : `${name} errored`;

  const agents = queryClient.getQueryData<Agent[]>(
    queryKeys.agents.list(companyId),
  );
  const agent = agents?.find((a) => a.id === agentId);
  const body = agent?.title ?? undefined;

  return {
    title,
    body,
    tone,
    action: { label: "View agent", href: `/agents/${agentId}` },
    dedupeKey: `agent-status:${agentId}:${status}`,
  };
}

function buildRunStatusToast(
  payload: Record<string, unknown>,
  nameOf: (id: string) => string | null,
): ToastInput | null {
  const runId = readString(payload.runId);
  const agentId = readString(payload.agentId);
  const status = readString(payload.status);
  if (!runId || !agentId || !status || !RUN_TOAST_STATUSES.has(status))
    return null;

  const error = readString(payload.error);
  const errorCode = readString(payload.errorCode);
  if (
    payload.autoRetryScheduled === true &&
    (status === "failed" || status === "timed_out")
  ) {
    return null;
  }
  // Interrupt is an intentional conversation control. Its caller gives
  // feedback; the terminal event must not announce a cancelled/failed run.
  if (errorCode === "operator_interrupted") return null;
  if (status === "cancelled" && errorCode === "provider_limit_wait") return null;
  if (
    errorCode === "workspace_busy" ||
    errorCode === "agent_directory_busy" ||
    errorCode === "workspace_runtime_updating" ||
    errorCode === "workspace_runtime_capacity_unavailable" ||
    errorCode === "runner_revision_mismatch"
  ) {
    return null;
  }
  const contextSource = readString(payload.contextSource);
  const triggerDetail = readString(payload.triggerDetail);
  const name = nameOf(agentId) ?? "Agent";
  if (
    status === "failed" &&
    errorCode === "low_trust_isolation_unavailable" &&
    contextSource?.startsWith("chat:")
  ) {
    return {
      title: `${name} couldn't start this chat`,
      body: "This external chat identity isn't linked, and isolated guest workspaces are disabled. Link the identity in Connectors or enable isolated workspaces, then start a new task.",
      tone: "warn",
      ttlMs: 10_000,
      action: { label: "Open chat connections", href: "/apps" },
      dedupeKey: `run-status:${runId}:${status}`,
    };
  }
  const tone =
    status === "succeeded"
      ? "success"
      : status === "cancelled"
        ? "info"
        : "error";
  const statusLabel =
    status === "succeeded"
      ? "succeeded"
      : status === "failed"
        ? "failed"
        : status === "timed_out"
          ? "timed out"
          : "cancelled";
  const title = `${name} run ${statusLabel}`;

  let body: string | undefined;
  if (error) {
    body = truncate(error, 100);
  } else if (triggerDetail) {
    body = `Trigger: ${triggerDetail}`;
  }

  return {
    title,
    body,
    tone,
    ttlMs: status === "succeeded" ? 5000 : 7000,
    action: { label: "View run", href: `/agents/${agentId}/runs/${runId}` },
    dedupeKey: `run-status:${runId}:${status}`,
  };
}

/**
 * Event-source the company live-runs list from run-lifecycle events instead of
 * invalidating + refetching it. Returns whether the cache handled the event
 * without needing a full `/live-runs` refetch, and whether an active run's
 * status actually changed (so redundant status ticks or coalesced wakeups do
 * not cascade into company-wide refetches).
 */
function applyRunLifecycleWithTransition(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  eventType: "heartbeat.run.queued" | "heartbeat.run.status" = "heartbeat.run.status",
): { patched: boolean; unchangedActiveStatus: boolean } {
  const runId = readString(payload.runId);
  const status = readString(payload.status) ?? (eventType === "heartbeat.run.queued" ? "queued" : null);
  if (!runId || !status) return { patched: false, unchangedActiveStatus: false };

  queryClient.setQueryData(
    queryKeys.runDetail(runId),
    (current: HeartbeatRun | undefined) => {
      if (!current) return current;
      const has = (key: string) =>
        Object.prototype.hasOwnProperty.call(payload, key);
      const nextStatus = eventType === "heartbeat.run.queued" && current.status !== "queued"
        ? current.status
        : (status as HeartbeatRun["status"]);
      return {
        ...current,
        status: nextStatus,
        ...(has("invocationSource")
          ? {
              invocationSource:
                readString(payload.invocationSource) ??
                current.invocationSource,
            }
          : {}),
        ...(has("triggerDetail")
          ? { triggerDetail: readString(payload.triggerDetail) }
          : {}),
        ...(has("error") ? { error: readString(payload.error) } : {}),
        ...(has("errorCode")
          ? { errorCode: readString(payload.errorCode) }
          : {}),
        ...(has("startedAt")
          ? { startedAt: readString(payload.startedAt) }
          : {}),
        ...(has("finishedAt")
          ? { finishedAt: readString(payload.finishedAt) }
          : {}),
      };
    },
  );

  if (TERMINAL_RUN_STATUSES.has(status)) {
    queryClient.setQueryData(
      queryKeys.liveRuns(companyId),
      (current: LiveRunForIssue[] | undefined) =>
        removeRunFromList(current, runId),
    );
    // Always "handled": a terminal run must never be in the live list, so if it
    // wasn't present there is deliberately nothing to refetch (removeRunFromList
    // was a no-op and we must not re-add it).
    return { patched: true, unchangedActiveStatus: false };
  }

  let present = false;
  let changed = false;
  queryClient.setQueryData(
    queryKeys.liveRuns(companyId),
    (current: LiveRunForIssue[] | undefined) => {
      if (eventType === "heartbeat.run.queued") {
        // Coalesced wakeups for a run already tracked in liveRuns (queued or
        // running) need no status downgrade and no `/live-runs` refetch.
        present = Array.isArray(current) && current.some((run) => run.id === runId);
        return current;
      }
      const result = patchRunStatusInList(current, runId, status);
      present = result.present;
      changed = result.next !== current;
      return result.next;
    },
  );
  return { patched: present, unchangedActiveStatus: present && !changed };
}

function applyRunLifecycleToCompanyLiveRuns(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
  eventType: "heartbeat.run.queued" | "heartbeat.run.status" = "heartbeat.run.status",
): boolean {
  return applyRunLifecycleWithTransition(queryClient, companyId, payload, eventType).patched;
}

function invalidateHeartbeatQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  payload: Record<string, unknown>,
  options?: {
    pathname?: string;
    eventType?: "heartbeat.run.queued" | "heartbeat.run.status";
    toastEligible?: boolean;
    inboxMineUrgency?: InboxMineRefreshUrgency;
  },
) {
  const parentIds = Array.isArray(payload.recentSubtaskParentIds)
    ? payload.recentSubtaskParentIds.filter((id): id is string => typeof id === "string") : undefined;
  const issueId = readString(payload.issueId);
  refreshRecentTaskSummaries(queryClient, companyId, issueId, parentIds);
  // Note: liveRuns(companyId) is intentionally NOT invalidated here — it is
  // event-sourced via applyRunLifecycleToCompanyLiveRuns in the caller.
  queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(companyId) });
  const inboxMineUrgency =
    options?.inboxMineUrgency ??
    classifyInboxMineHeartbeatRefresh(queryClient, companyId, payload, options?.eventType, {
      toastEligible: options?.toastEligible,
    });
  if (inboxMineUrgency !== "none") {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.listMineByMe(companyId) });
  }
  if (shouldRefreshAgentsListForHeartbeat(queryClient, companyId, payload, options?.pathname)) {
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
  }
  queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
  const runStatus = readString(payload.status);
  if (
    options?.eventType !== "heartbeat.run.queued" &&
    runStatus !== null &&
    TERMINAL_RUN_STATUSES.has(runStatus)
  ) {
    scheduleCostsInvalidation(queryClient, companyId);
  }
  queryClient.invalidateQueries({
    queryKey: queryKeys.sidebarBadges(companyId),
  });

  const agentId = readString(payload.agentId);
  if (agentId) {
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.detail(agentId),
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.heartbeats(companyId, agentId),
    });
    // Provider rate limits reported during the run live in runtime state.
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.runtimeState(agentId),
    });
  }
  const runId = readString(payload.runId);
  if (runId) {
    queryClient.invalidateQueries({ queryKey: queryKeys.runDetail(runId) });
  }
}

function invalidateHeartbeatProgressQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  _companyId: string,
  payload: Record<string, unknown>,
) {
  const agentId = readString(payload.agentId);
  if (agentId) {
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.detail(agentId),
    });
  }
}

// Actions that can change the status, retry or recovery fields that related
// tasks embed in their `blockedBy`/`blocks` summaries.
const ISSUE_RELATION_SUMMARY_ACTIVITY_ACTIONS = new Set([
  "issue.updated",
  "issue.deleted",
  "issue.status_decision_recorded",
  "issue.checked_out",
  "issue.released",
  "issue.recovery_action_resolved",
  "issue.recovery_generation_replaced",
  "issue.retry_requested",
  "issue.scheduled_retry_retry_now",
  "board.task.ready",
  "board.task.dependencies_changed",
  "board.task.completed",
  "board.task.failed",
  "board.task.blocked",
  "board.task.unblocked",
  "board.task.cancelled",
  "board.task.reopened",
  "board.task.claimed",
  "board.task.lease_released",
  "board.task.lease_expired_requeued",
  "board.task.lease_poison_blocked",
  "board.task.assigned",
  "board.task.handed_off",
]);

const BOARD_DECISION_PROJECTION_ACTIONS = new Set([
  "board.task.created",
  "board.task.ready",
  "board.task.claimed",
  "board.task.lease_released",
  "board.task.lease_expired_requeued",
  "board.task.lease_poison_blocked",
  "board.task.completed",
  "board.task.failed",
  "board.task.blocked",
  "board.task.unblocked",
  "board.task.assigned",
  "board.task.handed_off",
  "board.task.cancelled",
  "board.task.reopened",
  "board.task.dependencies_changed",
]);

// Headless board actions that can persist a comment on the issue without
// emitting a separate `issue.comment_added` event.
const BOARD_COMMENT_PRODUCING_ACTIONS = new Set([
  "board.comment.posted",
  "board.task.lease_released",
  "board.task.completed",
  "board.task.failed",
  "board.task.assigned",
  "board.task.handed_off",
  "board.task.cancelled",
  "board.task.reopened",
  "board.task.dependencies_changed",
  "issue.thread_interaction_created",
  "issue.thread_interaction_resolved",
]);

/**
 * A task detail embeds summaries of its blockers and the tasks it blocks. When
 * one of those changes, refresh every cached detail that embeds it so the
 * dependent page does not keep showing the old blocker status.
 */
function invalidateIssueDetailsEmbeddingRelation(queryClient: QueryClient, refs: Iterable<string>) {
  const changed = new Set(refs);
  if (changed.size === 0) return;
  const embeds = (summaries: unknown) =>
    Array.isArray(summaries) &&
    summaries.some((summary) => {
      const record = readRecord(summary);
      return !!record && (changed.has(readString(record.id) ?? "") || changed.has(readString(record.identifier) ?? ""));
    });
  queryClient.invalidateQueries({
    queryKey: ["issues", "detail"],
    predicate: (query) => {
      const cached = readRecord(query.state.data);
      return !!cached && !changed.has(readString(cached.id) ?? "") && (embeds(cached.blockedBy) || embeds(cached.blocks));
    },
  });
}

function invalidateActivityQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
  payload: Record<string, unknown>,
  currentActor: { userId: string | null; agentId: string | null },
  options?: {
    pathname?: string;
    isForegrounded?: boolean;
    calmAttention?: boolean;
    toastEligible?: boolean;
    inboxMineUrgency?: InboxMineRefreshUrgency;
  },
) {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const actorType = readString(payload.actorType);
  const actorId = readString(payload.actorId);
  const details = readRecord(payload.details);
  const subtaskParents = Array.isArray(payload.recentSubtaskParentIds)
    ? payload.recentSubtaskParentIds.filter((id): id is string => typeof id === "string") : undefined;
  if (action?.startsWith("recent_tasks.")) {
    const ownerId = readString(details?.userId);
    const clientMutationId = readString(payload.clientMutationId) ?? readString(details?.clientMutationId);
    if ((!ownerId || ownerId === (currentActor.userId ?? "local-board")) && !consumeOwnRecentTaskMutationEcho(companyId, action, clientMutationId)) {
      queryClient.invalidateQueries({ queryKey: queryKeys.recentTasks.all(companyId) });
    }
    return;
  }
  if (action === "sidebar_preferences.pinned_navigation_updated") {
    // Another client of this person changed pins. While a save runs here, skip
    // the refetch so it cannot show a stale order: usePinnedNavigation reads
    // the server again after its last save, which picks up this change.
    const ownerId = readString(details?.userId) ?? (actorType === "user" ? actorId : null);
    if (ownerId && currentActor.userId && ownerId === currentActor.userId) {
      const key = queryKeys.sidebarPreferences.pinnedNavigation(companyId, ownerId);
      if (queryClient.isMutating({ mutationKey: key }) === 0) queryClient.invalidateQueries({ queryKey: key });
    }
  }
  queryClient.invalidateQueries({ queryKey: queryKeys.activity(companyId) });
  if (entityType === "issue" && (action === "issue.read_marked" || action === "issue.read_unmarked")) {
    const readerId = readString(details?.userId) ?? (actorType === "user" ? actorId : null);
    const chatListKey = queryKeys.agentChats.list(companyId, readerId);
    const matchedChat =
      entityId && readerId && readerId === currentActor.userId
        ? (queryClient.getQueryData<Issue[]>(chatListKey)?.find((chat) => chat.id === entityId) ??
          queryClient
            .getQueriesData<Issue | null>({ queryKey: ["agent-chat", companyId, readerId] })
            .map(([, chat]) => chat)
            .find((chat): chat is Issue => Boolean(chat && chat.id === entityId)) ??
          null)
        : null;
    if (action === "issue.read_marked" && matchedChat && readerId) {
      const rawLastReadAt = readString(details?.lastReadAt);
      const confirmedMs = rawLastReadAt ? Date.parse(rawLastReadAt) : Number.NaN;
      const latestExternalMs = matchedChat.lastExternalCommentAt
        ? new Date(matchedChat.lastExternalCommentAt).getTime()
        : Number.NaN;
      const alreadyMarkedLocally =
        matchedChat.isUnreadForMe === false && (matchedChat.unreadMessageCount ?? 0) === 0;
      const receiptCoversLatest =
        Number.isFinite(confirmedMs) &&
        (!Number.isFinite(latestExternalMs) || latestExternalMs <= confirmedMs);
      if (receiptCoversLatest || (!Number.isFinite(confirmedMs) && alreadyMarkedLocally)) {
        if (Number.isFinite(confirmedMs)) {
          const patchChat = (chat: Issue): Issue => {
            const existingTouchMs = chat.myLastTouchAt ? new Date(chat.myLastTouchAt).getTime() : -Infinity;
            const nextTouchAt = new Date(
              Number.isFinite(existingTouchMs) && existingTouchMs > confirmedMs ? existingTouchMs : confirmedMs,
            );
            return { ...chat, isUnreadForMe: false, unreadMessageCount: 0, myLastTouchAt: nextTouchAt };
          };
          queryClient.setQueryData<Issue[]>(chatListKey, (previous) =>
            previous?.map((chat) => (chat.id === entityId ? patchChat(chat) : chat)),
          );
          queryClient.setQueriesData<Issue | null>(
            { queryKey: ["agent-chat", companyId, readerId] },
            (previous) => (previous && previous.id === entityId ? patchChat(previous) : previous),
          );
        }
        for (const queryKey of [
          queryKeys.issues.listMineByMe(companyId),
          queryKeys.issues.listTouchedByMe(companyId),
          queryKeys.issues.listUnreadTouchedByMe(companyId),
          queryKeys.sidebarBadges(companyId),
        ]) queryClient.invalidateQueries({ queryKey });
        return;
      }
    }
    // Audit views show read receipts, while unread state belongs to one person.
    if (entityId) {
      for (const ref of resolveIssueActivityQueryRefs(queryClient, companyId, entityId, details, options)) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref) });
      }
    }
    if (readerId && readerId === currentActor.userId) {
      refreshRecentTaskSummaries(queryClient, companyId, entityId, subtaskParents);
      for (const queryKey of [
        queryKeys.issues.listMineByMe(companyId),
        queryKeys.issues.listTouchedByMe(companyId),
        queryKeys.issues.listUnreadTouchedByMe(companyId),
        queryKeys.sidebarBadges(companyId),
        queryKeys.agentChats.list(companyId, readerId),
      ]) queryClient.invalidateQueries({ queryKey });
    }
    return;
  }
  queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
  const decisionActivity = classifyDecisionProjectionActivity(
    payload,
    currentActor,
    BOARD_DECISION_PROJECTION_ACTIONS,
    { queryClient, companyId },
  );
  const decisionAudienceChanged = action?.startsWith("issue_access_grant.") ||
    action?.startsWith("resource_membership.") ||
    action?.startsWith("company_membership.") ||
    action?.startsWith("membership.") || action?.includes("privacy");
  if (decisionAudienceChanged) {
    void queryClient.resetQueries({ queryKey: queryKeys.issues.summaries(companyId) });
    // Drop old permission-filtered payloads immediately while the API resolves
    // the current audience. A failed refetch must not retain a revoked receipt.
    for (const queryKey of [queryKeys.attention(companyId), ["decisions", companyId, "task-record"], ["issues", "decision-receipts"], ["issues", "chat-handoffs"], ["issues", "pending-questions"]]) {
      void queryClient.resetQueries({ queryKey });
    }
    void queryClient.resetQueries({
      queryKey: ["issues", companyId, "project"],
      predicate: (query) => isProjectChatTasksQueryKey(query.queryKey, companyId),
    });
  } else if (decisionActivity.decisionProjectionChanged) {
    if (action?.startsWith("issue.thread_interaction_")) {
      invalidateInteractionRecordViews(queryClient, companyId, undefined, {
        cancelAttention: !options?.calmAttention,
        includeChatDecisionPanels: false,
      });
    }
    if (decisionActivity.immediate) {
      invalidateAttentionImmediate(queryClient, companyId, decisionActivity.includeHistory);
    } else {
      scheduleAttentionInvalidation(queryClient, companyId, {
        includeHistory: decisionActivity.includeHistory,
      });
    }
    queryClient.invalidateQueries({ queryKey: ["decisions", companyId] });
    queryClient.invalidateQueries({ queryKey: queryKeys.decisionQueues.list(companyId) });
    const chatTaskPanelsUnchanged = payload.chatTaskPanelsUnchanged === true && entityType === "issue" &&
      (action === "issue.updated" || action === "issue.status_decision_recorded");
    if (!chatTaskPanelsUnchanged) {
      invalidateChatDecisionPanels(queryClient, companyId, payload, subtaskParents);
    }
  } else if (action === "issue.conversation_session_started") {
    invalidateChatDecisionPanels(queryClient, companyId, payload, subtaskParents);
  }
  const ownActorActivity =
    (actorType === "user" &&
      !!currentActor.userId &&
      actorId === currentActor.userId) ||
    (actorType === "agent" &&
      !!currentActor.agentId &&
      actorId === currentActor.agentId);

  if (action?.startsWith("ai_connection.") || action?.startsWith("connection_grant.")) {
    queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
  }

  if (
    entityType === "company_secret_proposal" ||
    action?.startsWith("secret.proposal.") ||
    (action?.startsWith("issue.thread_interaction_") &&
      readString(details?.serverOwnedPayload) === "secretProposal")
  ) {
    queryClient.invalidateQueries({ queryKey: ["secret-proposals", companyId] });
    if (action === "secret.proposal.approved") {
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
    }
  }

  if (action?.startsWith("primary_agent.") || action?.startsWith("agent.") || action?.startsWith("resource_membership.")) {
    queryClient.invalidateQueries({ queryKey: ["primary-agent", companyId] });
  }

  if (action?.startsWith("resource_membership.") || action?.startsWith("primary_agent.")) {
    const targetUserId = readString(details?.userId);
    if (!targetUserId || targetUserId === currentActor.userId) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.resourceMemberships.mine(companyId),
      });
    }
  }

  if (entityType === "issue") {
    refreshRecentTaskSummaries(queryClient, companyId, entityId, subtaskParents);
    // Browser lists stop polling while connected; this activity refreshes them.
    if (entityId && action?.startsWith("browser.")) refreshTaskBrowsers(queryClient, entityId);
    const chatListKey = queryKeys.agentChats.list(companyId, currentActor.userId);
    const knownChat = entityId && queryClient.getQueryData<Issue[]>(chatListKey)?.some(chat => chat.id === entityId);
    const ownChatDelivery = readString(details?.conversationUserId) === (currentActor.userId ?? "local-board");
    if (knownChat || ownChatDelivery || action === "issue.conversation_opened" && ownActorActivity) {
      queryClient.invalidateQueries({ queryKey: chatListKey });
      queryClient.invalidateQueries({ queryKey: ["agent-chat", companyId, currentActor.userId] });
    }
    if (action === "issue.tree_hold_created" || action === "issue.tree_hold_released" || action === "issue.updated") {
      // An ancestor hold or reparenting changes descendants' effective pause.
      queryClient.invalidateQueries({ queryKey: ["issues", "tree-control-state"] });
    }
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.list(companyId),
      predicate: excludingQueryKeys(...issueListBroadcastExclusions(companyId)),
    });
    refreshProjectIssueListsForActivity(queryClient, companyId, payload, ownActorActivity);
    // Refresh only cached routine history queries that already list this issue,
    // leaving routine history untouched on unrelated company-wide issue updates
    // (new runs invalidate ["routines"] via routine_run events).
    if (entityId && typeof queryClient.getQueriesData === "function") {
      const cachedRoutineHistories = queryClient.getQueriesData<{ pages?: Array<Array<{ id?: string }>> }>({
        queryKey: queryKeys.routines.historyPrefix(companyId),
      });
      for (const [historyKey, data] of cachedRoutineHistories) {
        const containsIssue = Boolean(
          data?.pages?.some((page) => Array.isArray(page) && page.some((row) => row?.id === entityId)),
        );
        if (containsIssue) {
          queryClient.invalidateQueries({ queryKey: historyKey, exact: true });
        }
      }
    }
    if (shouldRefreshOnboardingFirstTask(queryClient, companyId, action, entityId)) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.onboardingFirstTask(companyId) });
    }
    if (shouldRefreshStarPromptDone(queryClient, companyId, action)) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.starPromptDone(companyId) });
    }
    if (isVisibleRowDetailRelationAction(action)) {
      invalidateVisibleRowDetails(queryClient, companyId);
    } else if (isVisibleRowDetailDirectAction(action)) {
      invalidateVisibleRowDetails(queryClient, companyId, entityId);
    }
    refreshTaskIndexForActivity(queryClient, companyId, ownActorActivity);
    refreshMentionPoolForActivity(
      queryClient,
      companyId,
      entityId,
      activityChangesTaskIdentity(payload, action, details),
    );
    const inboxMineUrgency =
      options?.inboxMineUrgency ??
      classifyInboxMineActivityRefresh(queryClient, companyId, payload, currentActor, {
        toastEligible: options?.toastEligible,
      });
    if (inboxMineUrgency !== "none") {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.listMineByMe(companyId),
      });
    }
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.listTouchedByMe(companyId),
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.listUnreadTouchedByMe(companyId),
    });
    if (entityId) {
      const isHeadlessCommentActivity =
        readString(details?.source) === "headless" ||
        Boolean(readString(details?.actorProfile));
      const selfCommentActivity =
        !isHeadlessCommentActivity &&
        (action === "issue.comment_added" ||
          (action === "issue.updated" &&
            readString(details?.source) === "comment")) &&
        ((actorType === "user" &&
          !!currentActor.userId &&
          actorId === currentActor.userId) ||
          (actorType === "agent" &&
            !!currentActor.agentId &&
            actorId === currentActor.agentId));
      const visibleIssueAgentActivity =
        !!options?.pathname &&
        shouldDeferIssueRefetchForVisibleAgentActivity(
          queryClient,
          options.pathname,
          payload,
          { isForegrounded: options.isForegrounded },
        );
      const visibleIssueCommentActivity =
        !!options?.pathname &&
        shouldDeferVisibleIssueCommentActivity(
          queryClient,
          options.pathname,
          payload,
          { isForegrounded: options.isForegrounded },
        );
      const issueRefs = resolveIssueActivityQueryRefs(
        queryClient,
        companyId,
        entityId,
        details,
        options,
      );
      if (action && ISSUE_RELATION_SUMMARY_ACTIVITY_ACTIONS.has(action)) {
        invalidateIssueDetailsEmbeddingRelation(queryClient, [entityId, ...issueRefs]);
      }
      const visibleConversation = !!options?.pathname && action === "issue.updated"
        && (() => {
          const context = resolveVisibleIssueRouteContext(queryClient, options.pathname!, { isForegrounded: options.isForegrounded });
          return !!context?.conversation && context.issueRefs.has(entityId);
        })();
      for (const ref of issueRefs) {
        const invalidationOptions =
          selfCommentActivity ||
          visibleIssueAgentActivity ||
          visibleIssueCommentActivity
            ? { refetchType: "inactive" as const }
            : undefined;
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref), ...invalidationOptions });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref), ...invalidationOptions });
        if (action === "issue.comment_added" || action === "issue.queued_comment_steered") {
          const commentId = readString(details?.commentId) ?? readString(payload.commentInputId)
            ?? readString(readRecord(payload.notificationDetails)?.commentId);
          void invalidateCommentInputFacts(queryClient, ref, commentId);
          if (selfCommentActivity && commentId && !visibleIssueCommentActivity) {
            const recentKey = [...queryKeys.issues.comments(ref), "recent"];
            const recent = queryClient.getQueryData<IssueRecentComments>(recentKey);
            const acknowledged = queryClient.getQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref));
            if (recent && !acknowledged?.some(row => row.id === commentId) && !recent.comments.some(row => row.id === commentId)) {
              void queryClient.invalidateQueries({ queryKey: recentKey, exact: true, type: "active" });
            }
          }
        }
        if (action === "issue.comment_added" || action?.startsWith("issue.queued_comment")) {
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.queuedComments(ref) });
        }
        if (action?.startsWith("issue.timer_")) {
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.timers(ref) });
        }
        const isBoardCommentAction =
          !!action && BOARD_COMMENT_PRODUCING_ACTIONS.has(action);
        if (
          action === "issue.comment_added" ||
          isBoardCommentAction ||
          action?.startsWith("issue.comment_reaction_") ||
          action === "issue.conversation_session_started" ||
          visibleConversation
        ) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.comments(ref),
            ...(visibleConversation || isBoardCommentAction ? undefined : invalidationOptions),
          });
        }
        if (action?.startsWith("issue.attachment_") || action?.startsWith("issue.work_product_")) {
          // These cards are durable API objects, not streamed text. Refresh the
          // visible task too, including attachments bound to an existing comment.
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(ref) });
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.workProducts(ref) });
        }
        if (action === "issue.chat_settings_updated") {
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.chatSettings(ref) });
        }
        if (action === "issue.conversation_session_started") {
          queryClient.invalidateQueries({ queryKey: ["issues", "tree-control-state", ref] });
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(ref) });
        }
        if (action && ISSUE_DOCUMENT_ACTIVITY_ACTIONS.has(action)) {
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(ref) });
          const documentKey = readString(details?.key);
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.documents(ref),
            ...invalidationOptions,
          });
          if (documentKey) {
            queryClient.invalidateQueries({
              queryKey: queryKeys.issues.document(ref, documentKey),
              ...invalidationOptions,
            });
            queryClient.invalidateQueries({
              queryKey: queryKeys.issues.documentRevisions(ref, documentKey),
              ...invalidationOptions,
            });
          } else {
            queryClient.invalidateQueries({
              queryKey: ["issues", "document", ref],
              ...invalidationOptions,
            });
            queryClient.invalidateQueries({
              queryKey: ["issues", "document-revisions", ref],
              ...invalidationOptions,
            });
          }
        }
        if (
          action &&
          (ISSUE_DOCUMENT_ACTIVITY_ACTIONS.has(action) ||
            ISSUE_DOCUMENT_ANNOTATION_ACTIVITY_ACTIONS.has(action))
        ) {
          const documentKey =
            readString(details?.key) ?? readString(details?.documentKey);
          queryClient.invalidateQueries({
            queryKey: documentKey
              ? ["issues", "document-annotations", ref, documentKey]
              : ["issues", "document-annotations", ref],
            ...invalidationOptions,
          });
        }
        if (action === "attention.claimed" || action === "attention.transferred") {
          // A claim or transfer stores a new addressee (PAP-749), so the
          // audience line in task detail, chat and the card resolver changes.
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(ref) });
        }
        if (
          action?.startsWith("issue.thread_interaction_") ||
          ((action === "issue.updated" ||
            action === "issue.status_decision_recorded") &&
            readString(details?.source) === "native_status_decision")
        ) {
          // Native status decisions may materialize a review interaction in the
          // same transaction. Unlike run/activity rows, that card is not present
          // in the streamed PRP projection, so inactive-only invalidation leaves
          // the visible task stale until a full reload.
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.interactions(ref),
          });
          queryClient.invalidateQueries({
            queryKey: queryKeys.tools.actionRequests(companyId, "pending"),
          });
          queryClient.invalidateQueries({
            queryKey: queryKeys.apps.attention(companyId),
          });
          queryClient.invalidateQueries({
            queryKey: queryKeys.tools.trustRules(companyId),
          });
        }
      }
    }
    return;
  }

  if (entityType === "label") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.labels(companyId),
    });
    return;
  }

  if (entityType === "agent") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.list(companyId),
    });
    queryClient.invalidateQueries({ queryKey: queryKeys.org(companyId) });
    if (entityId) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.agents.detail(entityId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.heartbeats(companyId, entityId),
      });
    }
    return;
  }

  if (entityType === "project") {
    const sourceIssueId = readString((payload.details as Record<string, unknown> | undefined)?.sourceIssueId);
    if (sourceIssueId) queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(sourceIssueId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
    if (entityId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(entityId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.context(entityId) });
    }
    return;
  }

  if (entityType === "company_skill_source") {
    queryClient.invalidateQueries({ queryKey: queryKeys.skillSources.all(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.skillSources.projects(companyId) });
    return;
  }

  if (entityType === "company_skill") {
    const sourceIssueId = readString((payload.details as Record<string, unknown> | undefined)?.sourceIssueId);
    if (sourceIssueId) queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(sourceIssueId) });
    if (entityId) queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.detail(companyId, entityId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.companySkills.list(companyId) });
    return;
  }

  if (entityType === "record") {
    const details = readRecord(payload.details);
    const sourceIssueId =
      readString(payload.sourceIssueId) ??
      readString(details?.sourceIssueId);
    if (sourceIssueId) {
      for (const ref of resolveIssueActivityQueryRefs(queryClient, companyId, sourceIssueId, details, options)) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref) });
      }
    }
    if (entityId && (action?.startsWith("record.document_annotation_") || action === "record.document_suggestion_updated")) {
      queryClient.invalidateQueries({ queryKey: queryKeys.records.documentAnnotations(entityId, "notes") });
      return;
    }
    if (entityId && action === "record.document_updated") {
      queryClient.invalidateQueries({ queryKey: queryKeys.records.all(companyId), refetchType: "none" });
      for (const queryKey of [
        queryKeys.records.detail(companyId, entityId),
        ["records", companyId, "history", entityId],
        ["records", companyId, "document-revisions", entityId],
      ]) {
        queryClient.invalidateQueries({ queryKey });
      }
      return;
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.records.all(companyId) });
    return;
  }

  if (entityType === "goal") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.goals.list(companyId),
    });
    if (entityId)
      queryClient.invalidateQueries({
        queryKey: queryKeys.goals.detail(entityId),
      });
    return;
  }

  if (entityType === "approval") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.approvals.list(companyId),
    });
    if (entityId) {
      // An open approval page shows the answer given from Needs You or a task.
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.detail(entityId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.comments(entityId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.issues(entityId) });
    }
    return;
  }

  if (entityType === "decision") {
    // Detail is keyed outside the `["decisions", companyId]` prefix above.
    if (entityId) queryClient.invalidateQueries({ queryKey: queryKeys.decisions.detail(entityId) });
    return;
  }

  if (entityType === "budget_incident" || entityType === "budget_policy") {
    queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(companyId) });
    // Raise limit and Keep paused also answer the hard stop's override
    // approval (PAP-768). The live payload has no approval ID.
    queryClient.invalidateQueries({ queryKey: ["approvals", companyId] });
    queryClient.invalidateQueries({ queryKey: ["approvals", "detail"] });
    return;
  }

  if (entityType === "company_membership" || action === "join.approved") {
    queryClient.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.access.companyMembers(companyId) });
  }

  if (entityType === "join_request") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.access.joinRequests(companyId),
    });
    return;
  }

  if (entityType === "chat_share") {
    // Sent only to the share's sender and recipients: refresh the recipient's
    // Inbox rows, the sender's read states, and the share page. The sidebar
    // badges, which count unread shares, were invalidated above with every
    // activity event.
    queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.received(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.sent(companyId) });
    if (entityId) queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.detail(companyId, entityId) });
    // A share also lands in the conversation between its sender and recipient.
    queryClient.invalidateQueries({ queryKey: queryKeys.directChats.all(companyId) });
    return;
  }

  if (entityType === "direct_chat") {
    // Sent only to the two people of the conversation. Reading a conversation
    // reads its shares, so the reader's Inbox and the sender's read states follow.
    queryClient.invalidateQueries({ queryKey: queryKeys.directChats.all(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.received(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.sent(companyId) });
    // The event names the conversation, not its shares, so every open share page refreshes.
    queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.details(companyId) });
    return;
  }

  if (entityType === "cost_event") {
    scheduleCostsInvalidation(queryClient, companyId);
    queryClient.invalidateQueries({
      queryKey: ["usage-by-provider", companyId],
    });
    queryClient.invalidateQueries({ queryKey: ["usage-by-biller", companyId] });
    queryClient.invalidateQueries({
      queryKey: queryKeys.usageWindowSpend(companyId),
    });
    // usageQuotaWindows is intentionally excluded: quota windows come from external provider
    // apis on a 5-minute poll and do not change in response to cost events logged by agents
    return;
  }

  if (
    entityType === "routine" ||
    entityType === "routine_trigger" ||
    entityType === "routine_run"
  ) {
    queryClient.invalidateQueries({ queryKey: ["routines"] });
    if (entityType === "routine") {
      const sourceIssueId =
        readString(payload.sourceIssueId) ??
        readString(details?.sourceIssueId) ??
        readString(payload.issueId);
      if (sourceIssueId) {
        for (const ref of resolveIssueActivityQueryRefs(queryClient, companyId, sourceIssueId, details, options)) {
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref) });
        }
      }
    }
    if (
      entityType === "routine" &&
      action &&
      ROUTINE_DOCUMENT_ANNOTATION_ACTIVITY_ACTIONS.has(action) &&
      entityId
    ) {
      const documentKey =
        readString(details?.key) ??
        readString(details?.documentKey) ??
        "description";
      const routineInvalidationOptions = ownActorActivity
        ? { refetchType: "inactive" as const }
        : undefined;
      queryClient.invalidateQueries({
        queryKey: ["routines", "document-annotations", entityId, documentKey],
        ...routineInvalidationOptions,
      });
    }
    return;
  }

  if (entityType === "company" && !action?.startsWith("inbox.") && !action?.startsWith("attention.")) {
    queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
  }
}

interface ToastGate {
  cooldownHits: Map<string, number[]>;
  suppressUntil: number;
  observedRunOutcomes: Set<string>;
}

function observeRunOutcome(gate: ToastGate, event: LiveEvent): boolean {
  const payload = event.payload ?? {};
  const runId = readString(payload.runId);
  const status = readString(payload.status);
  if (!runId || !status || !TERMINAL_RUN_STATUSES.has(status)) return false;
  const key = `${event.companyId}:${runId}:${status}`;
  const observed = gate.observedRunOutcomes.has(key);
  // Refresh insertion order so repeated deliveries stay remembered even in a
  // busy company. Remember suppressed outcomes too (visible task/reconnect).
  gate.observedRunOutcomes.delete(key);
  gate.observedRunOutcomes.add(key);
  if (gate.observedRunOutcomes.size > MAX_OBSERVED_RUN_OUTCOMES) {
    gate.observedRunOutcomes.delete(gate.observedRunOutcomes.values().next().value!);
  }
  // Use the two server timestamps: delivery time is not failure time. This
  // also keeps historical failures quiet after a reload, without client clock
  // skew hiding fresh failures. Missing timestamps retain legacy behavior.
  const finishedAt = Date.parse(readString(payload.finishedAt) ?? "");
  const deliveredAt = Date.parse(event.createdAt);
  return observed || deliveredAt - finishedAt > RUN_TOAST_MAX_AGE_MS;
}

function shouldSuppressToast(gate: ToastGate, category: string): boolean {
  const now = Date.now();
  if (now < gate.suppressUntil) return true;

  const hits = gate.cooldownHits.get(category);
  if (!hits) return false;

  const recent = hits.filter((t) => now - t < TOAST_COOLDOWN_WINDOW_MS);
  gate.cooldownHits.set(category, recent);
  return recent.length >= TOAST_COOLDOWN_MAX;
}

function recordToastHit(gate: ToastGate, category: string) {
  const now = Date.now();
  const hits = gate.cooldownHits.get(category) ?? [];
  hits.push(now);
  gate.cooldownHits.set(category, hits);
}

function gatedPushToast(
  gate: ToastGate,
  pushToast: (toast: ToastInput) => string | null,
  category: string,
  toast: ToastInput,
) {
  if (shouldSuppressToast(gate, category)) return;
  const id = pushToast(toast);
  if (id !== null) recordToastHit(gate, category);
}

function handleLiveEvent(
  queryClient: QueryClient,
  expectedCompanyId: string,
  pathname: string,
  event: LiveEvent,
  pushToast: (toast: ToastInput) => string | null,
  gate: ToastGate,
  currentActor: { userId: string | null; agentId: string | null },
  options?: {
    calmAttention?: boolean;
    inboxMineUrgency?: InboxMineRefreshUrgency;
    onboardingActive?: boolean;
  },
) {
  if (event.companyId !== expectedCompanyId) return;

  const toastEligible = typeof event.toastEligible === "boolean" ? event.toastEligible : undefined;
  const suppressOnboardingToasts =
    options?.onboardingActive ?? isOnboardingPath(pathname);

  const nameOf = (id: string) =>
    resolveAgentName(queryClient, expectedCompanyId, id);
  if (event.type === "heartbeat.run.progress" && event.payload?.executionProjectionChanged === true) {
    const issueId = readString(event.payload.issueId);
    if (!issueId) return;
    for (const ref of resolveIssueQueryRefs(queryClient, expectedCompanyId, issueId, null)) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) });
    }
    return;
  }

  // Tool call progress is read by the tool row itself (useToolCallProgress); it
  // changes no cached run state and must not invalidate queries several times a second.
  if (event.type === "heartbeat.run.tool_progress") return;
  const payload = event.payload ?? {};
  if (event.type === "activity.logged" || event.type === "heartbeat.run.queued" || event.type === "heartbeat.run.status") {
    invalidateProjectChatTimelines(queryClient, expectedCompanyId, payload);
  }
  // Resolve membership before terminal lifecycle patches remove live-run rows.
  const suppressRunToast =
    event.type === "heartbeat.run.status" &&
    (observeRunOutcome(gate, event) ||
      suppressOnboardingToasts ||
      shouldSuppressRunStatusToastForVisibleIssue(queryClient, pathname, payload));
  const liveStatusPatch = readRunLiveStatusPatchFromPayload(
    payload,
    event.createdAt,
    event.type,
  );
  const liveStatusPatched = liveStatusPatch
    ? applyRunLiveStatusPatchToCaches(
        queryClient,
        expectedCompanyId,
        pathname,
        liveStatusPatch,
      )
    : false;
  // The startup stage only patches cached runs; the next run read carries it too.
  if (event.type === "heartbeat.run.log" || event.type === "heartbeat.run.activity"
    || event.type === "heartbeat.run.startup_stage") {
    return;
  }

  if (
    event.type === "heartbeat.run.queued" ||
    event.type === "heartbeat.run.status"
  ) {
    const { patched: liveRunsPatched, unchangedActiveStatus } = applyRunLifecycleWithTransition(
      queryClient,
      expectedCompanyId,
      payload,
      event.type,
    );
    if (!unchangedActiveStatus) {
      invalidateHeartbeatQueries(queryClient, expectedCompanyId, payload, {
        pathname,
        eventType: event.type,
        toastEligible,
        inboxMineUrgency: options?.inboxMineUrgency,
      });
      invalidateProjectChatTasks(queryClient, expectedCompanyId, payload);
      if (!liveRunsPatched) {
        // A new run we couldn't reconstruct from the event — refetch once to add it.
        queryClient.invalidateQueries({
          queryKey: queryKeys.liveRuns(expectedCompanyId),
        });
      }
    }
    const visibleHandled = invalidateVisibleIssueRunQueries(queryClient, pathname, payload);
    const visibleRefs = visibleHandled
      ? resolveVisibleIssueRouteContext(queryClient, pathname)?.issueRefs
      : undefined;
    markNonVisibleIssueRunQueriesStale(queryClient, expectedCompanyId, payload, visibleRefs);
    if (event.type === "heartbeat.run.status") {
      const runStatus = String(payload.status);
      if (TERMINAL_RUN_STATUSES.has(runStatus)) {
        refreshUnfocusedChatOnRunEnd(queryClient, pathname, payload);
      }
      if (!unchangedActiveStatus) {
        invalidateChatDecisionPanels(queryClient, expectedCompanyId, { entityType: "issue", entityId: payload.issueId, action: event.type });
      }
      if (!unchangedActiveStatus && shouldRefreshAttentionForHeartbeatRun(queryClient, expectedCompanyId, payload)) {
        scheduleAttentionInvalidation(queryClient, expectedCompanyId, { includeHistory: false });
      }
      if (TERMINAL_OR_RETRY_RUN_STATUSES.has(runStatus)) {
        const issueId = readString(payload.issueId);
        if (issueId) invalidateVisibleRowDetails(queryClient, expectedCompanyId, issueId);
      }
      const toast = buildRunStatusToast(payload, nameOf);
      if (toast && event.toastEligible === true && !suppressRunToast) {
        gatedPushToast(gate, pushToast, "run-status", toast);
      }
    }
    return;
  }

  if (event.type === "heartbeat.run.progress") {
    invalidateHeartbeatProgressQueries(queryClient, expectedCompanyId, payload);
    if (!liveStatusPatched) {
      const visibleHandled = invalidateVisibleIssueRunQueries(queryClient, pathname, payload);
      const visibleRefs = visibleHandled
        ? resolveVisibleIssueRouteContext(queryClient, pathname)?.issueRefs
        : undefined;
      markNonVisibleIssueRunQueriesStale(queryClient, expectedCompanyId, payload, visibleRefs);
    }
    return;
  }

  if (event.type === "heartbeat.run.event") {
    return;
  }

  if (event.type === "agent_setup_progress.updated") {
    // A person's own agent checked off a setup step; the open setup page shows it.
    const progressId = readString(payload.progressId);
    if (progressId) queryClient.invalidateQueries({ queryKey: queryKeys.agentSetupProgress(progressId) });
    return;
  }

  if (event.type === "agent.runtime_state.updated") {
    // The server saved a new provider rate-limit snapshot for this agent.
    const agentId = readString(payload.agentId);
    if (agentId) queryClient.invalidateQueries({ queryKey: queryKeys.agents.runtimeState(agentId) });
    return;
  }

  if (event.type === "ai_provider.budget_exhausted") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.aiConnections.all(expectedCompanyId),
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.list(expectedCompanyId),
    });
    if (typeof window !== "undefined") {
      const pluginKey = readString(payload.pluginKey);
      const agentId = readString(payload.agentId);
      window.dispatchEvent(
        new CustomEvent("paperclip:ai-provider-budget-exhausted", {
          detail: {
            companyId: expectedCompanyId,
            ...(pluginKey ? { pluginKey } : {}),
            ...(agentId ? { agentId } : {}),
          },
        }),
      );
    }
    return;
  }

  if (event.type === "cloud_trial.status.updated") {
    queryClient.invalidateQueries({
      queryKey: queryKeys.cloudInference.status(expectedCompanyId),
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.agents.list(expectedCompanyId),
    });
    return;
  }

  if (event.type === "agent.status") {
    if (!applyAgentStatusToList(queryClient, expectedCompanyId, payload)) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.agents.list(expectedCompanyId),
      });
    }
    queryClient.invalidateQueries({
      queryKey: queryKeys.dashboard(expectedCompanyId),
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.org(expectedCompanyId),
    });
    const agentId = readString(payload.agentId);
    if (agentId)
      queryClient.invalidateQueries({
        queryKey: queryKeys.agents.detail(agentId),
      });
    // Agent-wide errors have no task participation context. Task-linked
    // failures are announced through the personally scoped run-status event.
    return;
  }

  if (event.type === "activity.logged") {
    invalidateActivityQueries(
      queryClient,
      expectedCompanyId,
      payload,
      currentActor,
      {
        pathname,
        calmAttention: options?.calmAttention,
        toastEligible,
        inboxMineUrgency: options?.inboxMineUrgency,
      },
    );
    if (
      shouldDeferVisibleIssueCommentActivity(queryClient, pathname, payload)
    ) {
      void hydrateVisibleIssueComment(queryClient, pathname, payload);
    }
    const action = readString(payload.action);
    const toast =
      (event.toastEligible === true ? buildActivityToast(
        queryClient,
        expectedCompanyId,
        payload,
        currentActor,
      ) : null)
      ?? buildJoinRequestToast(payload)
      ?? buildDirectChatToast(queryClient, expectedCompanyId, payload, currentActor, pathname);
    if (
      toast &&
      !suppressOnboardingToasts &&
      !shouldSuppressActivityToastForVisibleIssue(
        queryClient,
        pathname,
        payload,
      )
    ) {
      gatedPushToast(gate, pushToast, `activity:${action ?? "unknown"}`, toast);
    }
  }
}

function resolveLiveCompanyId(
  selectedCompanyId: string | null,
  selectedCompanyLiveId: string | null,
): string | null {
  return selectedCompanyId && selectedCompanyId === selectedCompanyLiveId
    ? selectedCompanyId
    : null;
}

function resetSocketHandlers(target: LiveUpdatesSocketLike) {
  target.onopen = null;
  target.onmessage = null;
  target.onerror = null;
  target.onclose = null;
}

function closeSocketQuietly(
  target: LiveUpdatesSocketLike | null,
  reason: string,
) {
  if (!target) return;

  if (target.readyState === SOCKET_CONNECTING) {
    // Let the handshake complete and then close. Calling close() while the
    // socket is still CONNECTING is what triggers the noisy browser error.
    target.onopen = () => {
      resetSocketHandlers(target);
      target.close(1000, reason);
    };
    target.onmessage = null;
    target.onerror = () => undefined;
    target.onclose = null;
    return;
  }

  resetSocketHandlers(target);

  if (target.readyState === SOCKET_OPEN) {
    target.close(1000, reason);
  }
}

export const __liveUpdatesTestUtils = {
  buildDirectChatToast,
  createLiveInvalidationBatcher,
  isAmbientCompanyQueryKey,
  isAttentionSurfaceLocation,
  isDirectAttentionLiveEvent,
  isInboxMineLocation,
  isInboxMineQueryKey,
  applyAgentStatusToList,
  classifyDecisionProjectionActivity,
  classifyInboxMineActivityRefresh,
  classifyInboxMineHeartbeatRefresh,
  resolveInboxMineEventUrgency,
  resolveTargetChatIdsForDecisionPanels,
  shouldReconcileOnInitialHealthyOpen,
  shouldRefreshAgentsListForHeartbeat,
  shouldRefreshAttentionForHeartbeatRun,
  shouldRefreshInboxMineForHeartbeat,
  MENTION_POOL_REFRESH_WINDOW_MS,
  TASK_INDEX_REFRESH_WINDOW_MS,
  ATTENTION_INVALIDATION_THROTTLE_MS,
  COSTS_INVALIDATION_THROTTLE_MS,
  clearPendingAttentionInvalidations,
  clearPendingChatDecisionPanelInvalidations,
  clearPendingCostsInvalidations,
  buildActivityToast,
  applyRunLifecycleToCompanyLiveRuns,
  buildAgentStatusToast,
  buildRunStatusToast,
  closeSocketQuietly,
  dispatchLiveEventToSubscribers,
  handleLiveEvent,
  CompanyLiveConnectionContext,
  LiveEventSubscriptionContext,
  applyRunLiveStatusPatchToCaches,
  hydrateVisibleIssueComment,
  invalidateActivityQueries,
  invalidateHeartbeatQueries,
  invalidateHeartbeatProgressQueries,
  invalidateVisibleIssueRunQueries,
  markNonVisibleIssueRunQueriesStale,
  readRunLiveStatusPatchFromPayload,
  resolveLiveCompanyId,
  canUseLiveSession,
  nextSocketAuthScope,
  shouldDeferIssueRefetchForVisibleAgentActivity,
  shouldDeferVisibleIssueCommentActivity,
  shouldSuppressActivityToastForVisibleIssue,
  shouldSuppressRunStatusToastForVisibleIssue,
  shouldSuppressAgentStatusToastForVisibleIssue,
};

type SocketAuthScope = { userId: string | null; sessionId: string | null; key: string };

/**
 * The socket's sign-in scope. A new key closes the socket, opens another and
 * refreshes every active query, because events are not replayed.
 *
 * A session restored from the saved query cache carries the user but no
 * session id. Its first verified read adds the id for the same user. That is
 * the same sign-in, so the key stays and the open socket is kept. A
 * different user, or a different session id once one is known, still
 * reconnects.
 */
function nextSocketAuthScope(previous: SocketAuthScope | null, userId: string | null, sessionId: string | null): SocketAuthScope {
  if (previous && previous.userId === userId && previous.sessionId === sessionId) return previous;
  if (previous && userId !== null && previous.userId === userId && previous.sessionId === null) return { ...previous, sessionId };
  return { userId, sessionId, key: sessionId ?? userId ?? "signed_out" };
}

function canUseLiveSession(sessionStatus: string, hasSession: boolean, deploymentMode?: string) {
  return sessionStatus === "success" && (hasSession || deploymentMode === "local_trusted");
}

export function LiveUpdatesProvider({ children }: { children: ReactNode }) {
  const { visible } = usePageVisibility();
  const wasHidden = useRef(!visible);
  const openedSocketScopesRef = useRef<Set<string>>(new Set());
  const hasNeededSocketRecovery = useRef(!visible);
  const { selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const connectivity = useConnectivityStore();
  const { pushToast } = useToastActions();
  const onboardingDialog = useOptionalOnboardingDialogState();
  const location = useLocation();
  const onboardingActive = onboardingDialog
    ? isOnboardingOverlayVisible({
        onboardingOpen: onboardingDialog.onboardingOpen,
        onboardingRouteDismissed: onboardingDialog.onboardingRouteDismissed,
        pathname: location.pathname,
      })
    : isOnboardingPath(location.pathname);
  const gateRef = useRef<ToastGate>({
    cooldownHits: new Map(),
    suppressUntil: 0,
    observedRunOutcomes: new Set(),
  });
  const pathnameRef = useRef(location.pathname);
  const searchRef = useRef(location.search ?? "");
  const onboardingActiveRef = useRef(onboardingActive);
  const wasOnAttentionSurfaceRef = useRef(isAttentionSurfaceLocation(location.pathname, location.search ?? ""));
  const wasOnInboxMineRef = useRef(isInboxMineLocation(location.pathname, location.search ?? ""));
  const { data: session, status: sessionStatus } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const { data: health } = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get });
  const currentUserId = session?.user?.id ?? session?.session?.userId ??
    (health?.deploymentMode === "local_trusted" ? "local-board" : null);
  const sessionId = session?.session?.id ?? null;
  const [socketAuth, setSocketAuth] = useState(() => nextSocketAuthScope(null, currentUserId, sessionId));
  const nextSocketAuth = nextSocketAuthScope(socketAuth, currentUserId, sessionId);
  // Adjust state during render: the scope depends on the previous scope.
  if (nextSocketAuth !== socketAuth) setSocketAuth(nextSocketAuth);
  const socketAuthKey = nextSocketAuth.key;
  const [connectedScopeKey, setConnectedScopeKey] = useState<string | null>(null);
  const liveCompanyId = resolveLiveCompanyId(selectedCompanyId, selectedCompany?.id ?? null);
  const socketScopeKey = JSON.stringify([liveCompanyId, socketAuthKey]);
  const canConnectSocket = canUseLiveSession(sessionStatus, session != null, health?.deploymentMode) && liveCompanyId !== null;
  const currentActorRef = useRef<{ userId: string | null; agentId: string | null }>({
    userId: currentUserId,
    agentId: null,
  });
  const subscribersRef = useRef<Set<CompanyLiveEventHandler>>(new Set());
  const subscribe = useCallback((handler: CompanyLiveEventHandler) => {
    subscribersRef.current.add(handler);
    return () => {
      subscribersRef.current.delete(handler);
    };
  }, []);
  const transcripts = useMemo(() => new LiveTranscriptInterests(), [liveCompanyId, socketAuthKey]);
  const subscriptionValue = useMemo<LiveEventSubscription>(
    () => ({ subscribe, transcripts, companyId: liveCompanyId }),
    [subscribe, transcripts, liveCompanyId],
  );

  // Coalesce the per-event invalidation storm. Optimistic setQueryData writes
  // still pass straight through (immediate); only invalidateQueries is batched
  // and flushed at most a few times per second. Company-wide lists and
  // projections use a slower lane, so a busy company does not refetch them on
  // every batch while a task is open.
  const invalidationBatcher = useMemo(
    () => createLiveInvalidationBatcher(queryClient, liveCompanyId, AMBIENT_INVALIDATION_SPACING_MS),
    [queryClient, liveCompanyId],
  );
  useEffect(
    () => () => {
      invalidationBatcher.dispose();
      clearPendingAttentionInvalidations(queryClient, liveCompanyId);
      clearPendingChatDecisionPanelInvalidations(queryClient, liveCompanyId);
      clearPendingCostsInvalidations(queryClient, liveCompanyId);
    },
    [invalidationBatcher, queryClient, liveCompanyId],
  );

  useEffect(() => {
    const nextSearch = location.search ?? "";
    pathnameRef.current = location.pathname;
    searchRef.current = nextSearch;
    const onAttentionSurface = isAttentionSurfaceLocation(location.pathname, nextSearch);
    if (onAttentionSurface && !wasOnAttentionSurfaceRef.current) {
      void invalidationBatcher.flushLane("calmAttention");
    }
    wasOnAttentionSurfaceRef.current = onAttentionSurface;
    const onInboxMine = isInboxMineLocation(location.pathname, nextSearch);
    if (onInboxMine && !wasOnInboxMineRef.current) {
      void invalidationBatcher.flushLane("calmInboxMine");
    }
    wasOnInboxMineRef.current = onInboxMine;
  }, [location.pathname, location.search, invalidationBatcher]);

  useEffect(() => {
    onboardingActiveRef.current = onboardingActive;
  }, [onboardingActive]);

  useEffect(() => {
    currentActorRef.current = {
      userId: currentUserId,
      agentId: null,
    };
  }, [currentUserId]);

  useEffect(() => {
    if (!visible) {
      wasHidden.current = true;
      hasNeededSocketRecovery.current = true;
      invalidationBatcher.dispose();
      clearPendingAttentionInvalidations(queryClient, liveCompanyId);
      clearPendingChatDecisionPanelInvalidations(queryClient, liveCompanyId);
      clearPendingCostsInvalidations(queryClient, liveCompanyId);
      return;
    }
    if (!canConnectSocket || !liveCompanyId) return;
    let visibilityReopen = wasHidden.current;
    if (visibilityReopen) {
      wasHidden.current = false;
      void queryClient.invalidateQueries({ type: "active", predicate: isVisibilityReconciledQuery }, { cancelRefetch: false });
    }

    let closed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let pollTimer: number | null = null;
    let socket: WebSocket | null = null;

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const startPolling = () => {
      if (closed || pollTimer !== null) return;
      // Visible queries still need fresh state when realtime is unavailable.
      pollTimer = window.setInterval(() => {
        void queryClient.invalidateQueries({ type: "active", predicate: isLiveReconciledQuery }, { cancelRefetch: false });
      }, DISCONNECTED_POLL_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer !== null) return;
      reconnectAttempt += 1;
      hasNeededSocketRecovery.current = true;
      const delayMs = Math.min(
        15000,
        1000 * 2 ** Math.min(reconnectAttempt - 1, 4),
      );
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (closed) return;
      const url = withLocalOperatorSocketToken(buildSameOriginWebSocketUrl(
        `/api/companies/${encodeURIComponent(liveCompanyId)}/events/ws`,
      ));
      const nextSocket = tryCreateWebSocket(url);
      if (!nextSocket) {
        startPolling();
        scheduleReconnect();
        return;
      }
      socket = nextSocket;
      let recoveryActive = true;
      const recoverQueries = createLiveQueryRecovery(queryClient,
        () => !closed && recoveryActive && socket === nextSocket && getPageVisibility().visible,
        { predicate: isLiveReconciledQuery });

      nextSocket.onopen = () => {
        if (closed || socket !== nextSocket) {
          closeSocketQuietly(nextSocket, "stale_connection");
          return;
        }
        setConnectedScopeKey(socketScopeKey);
        stopPolling();
        connectivity.reportSocketStatus("open");
        transcripts.open(nextSocket);
        if (reconnectAttempt > 0) {
          gateRef.current.suppressUntil = Date.now() + RECONNECT_SUPPRESS_MS;
        }
        // The initial page queries can finish before the first subscription,
        // too. Reconcile that gap as well as reconnects: events are not replayed.
        // Skip freshly booted company-wide lists and seed the spaced lanes'
        // baseline so mount reads are not immediately doubled 1 second later.
        const initialHealthyOpen = !openedSocketScopesRef.current.has(socketScopeKey) && !hasNeededSocketRecovery.current;
        openedSocketScopesRef.current.add(socketScopeKey);
        refreshPendingTaskBrowserReads(queryClient);
        const openAt = Date.now();
        if (initialHealthyOpen) invalidationBatcher.markBaseline(openAt);
        const reconcilePredicate = visibilityReopen && reconnectAttempt === 0 ? isVisibilityReconciledQuery : isLiveReconciledQuery;
        visibilityReopen = false;
        void queryClient.invalidateQueries({
          type: "active",
          predicate: initialHealthyOpen
            ? (query) => shouldReconcileOnInitialHealthyOpen(liveCompanyId, query, {
              now: openAt,
              isRestoredSavedRead: isRestoredSavedRead(queryClient, query.queryKey),
              onAttentionSurface: isAttentionSurfaceLocation(pathnameRef.current, searchRef.current),
            })
            : reconcilePredicate,
        }, { cancelRefetch: false });
        reconnectAttempt = 0;
      };

      nextSocket.onmessage = (message) => {
        if (closed || socket !== nextSocket) return;
        const raw = typeof message.data === "string" ? message.data : "";
        if (!raw) return;

        try {
          const parsed = JSON.parse(raw) as LiveEvent;
          if (transcripts.receive(parsed, recoverQueries)) {
            return;
          }
          if (!getPageVisibility().visible) return;
          const currentActor = {
            userId: currentActorRef.current.userId,
            agentId: currentActorRef.current.agentId,
          };
          const useCalmAttention =
            !isAttentionSurfaceLocation(pathnameRef.current, searchRef.current) &&
            !isDirectAttentionLiveEvent(parsed, currentActor);
          const inboxMineUrgency = resolveInboxMineEventUrgency(
            queryClient,
            liveCompanyId,
            parsed,
            currentActor,
          );
          const eventClient = invalidationBatcher.clientForEvent({
            useCalmAttention,
            useCalmInboxMine: inboxMineUrgency === "calm",
          });
          handleLiveEvent(
            eventClient,
            liveCompanyId,
            pathnameRef.current,
            parsed,
            pushToast,
            gateRef.current,
            currentActor,
            {
              calmAttention: useCalmAttention,
              inboxMineUrgency,
              onboardingActive: onboardingActiveRef.current,
            },
          );
          // Fan the raw event out to component subscribers after cache
          // handling so any reader sees fresh query data.
          dispatchLiveEventToSubscribers(
            subscribersRef.current,
            liveCompanyId,
            parsed,
          );
        } catch {
          // Ignore non-JSON payloads.
        }
      };

      nextSocket.onerror = () => {
        if (closed || socket !== nextSocket) return;
        recoveryActive = false;
        setConnectedScopeKey((current) => current === socketScopeKey ? null : current);
        // Wait for onclose to drive the reconnect. Self-closing here is what
        // produces the "closed before connection established" browser noise.
      };

      nextSocket.onclose = () => {
        if (socket !== nextSocket) return;
        recoveryActive = false;
        socket = null;
        transcripts.close();
        if (closed) return;
        setConnectedScopeKey((current) => current === socketScopeKey ? null : current);
        // A dropped socket may be the first sign of an outage; the store
        // confirms with a health probe before it changes state.
        connectivity.reportSocketStatus("closed");
        startPolling();
        scheduleReconnect();
      };
    };

    // Delay initial connect slightly so React StrictMode's double-invoke
    // cleanup fires before the WebSocket is created, avoiding the
    // "WebSocket closed before connection established" dev-mode error.
    const connectTimer = window.setTimeout(connect, 0);

    return () => {
      closed = true;
      setConnectedScopeKey((current) => current === socketScopeKey ? null : current);
      window.clearTimeout(connectTimer);
      clearReconnect();
      stopPolling();
      clearPendingAttentionInvalidations(queryClient, liveCompanyId);
      clearPendingChatDecisionPanelInvalidations(queryClient, liveCompanyId);
      clearPendingCostsInvalidations(queryClient, liveCompanyId);
      const activeSocket = socket;
      socket = null;
      transcripts.close();
      closeSocketQuietly(activeSocket, "provider_unmount");
    };
  }, [
    visible,
    invalidationBatcher,
    queryClient,
    liveCompanyId,
    pushToast,
    canConnectSocket,
    socketAuthKey,
    connectivity,
    socketScopeKey,
    transcripts,
  ]);

  return (
    <CompanyLiveConnectionContext.Provider value={
      visible && canConnectSocket && connectedScopeKey === socketScopeKey ? liveCompanyId : null
    }>
      <LiveEventSubscriptionContext.Provider value={subscriptionValue}>
        {children}
      </LiveEventSubscriptionContext.Provider>
    </CompanyLiveConnectionContext.Provider>
  );
}
