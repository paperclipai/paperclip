import { uiRefresh } from "@/lib/ui-refresh";
import { Badge } from "@/components/ui/badge";
import { InboxLimitCards, InboxProviderLimit } from "./InboxProviderLimit";
import { DecisionInboxColumns } from "./DecisionInboxColumns";
import { InboxRunHistory } from "./InboxRunHistory";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, FileText, Image as ImageIcon, Loader2, X } from "lucide-react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { attentionCardType, type AttentionCloseMode, type AttentionItem, type AttentionPersonalView, type DecisionHistoryItem } from "@paperclipai/shared";
import { useOptionalToastActions } from "@/context/ToastContext";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { attentionApi } from "@/api/attention";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { usePanel } from "@/context/PanelContext";
import { useSidebar } from "@/context/SidebarContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { useAttentionPrioritization } from "@/hooks/useAttentionPrioritization";
import { useAttentionCloseActions, useAttentionEveryoneAccess, useClaimAttentionItem, useCoordinatorAttentionCounts, useDismissAttentionReceipt } from "@/hooks/useAttentionViews";
import { Link, useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { queryKeys } from "@/lib/queryKeys";
import { COORDINATOR_ASSIGNEE_PARAM, COORDINATOR_RECENT_DECISION_MS, DEFAULT_DECISION_HISTORY_SCOPE, coordinatorAssignee, coordinatorAssigneeNeedsEveryone, coordinatorAssigneeTarget, coordinatorAudienceKey, coordinatorCardDetail, coordinatorCardTitle, loadNeedsYouToolbar, needsYouToolbarStorageKey, openingCoordinatorAssignee, recentDecisionReceipts, saveNeedsYouToolbar, type CoordinatorAssignee, type NeedsYouGroup, type NeedsYouToolbar } from "@/lib/coordinator-attention";
import { attentionDetailLine, buildPriorityShelves, isInlineResolvable, sortAttentionItems } from "@/lib/attention";
import { ATTENTION_VIEW_PARAM, EMPTY_ATTENTION_VIEW_COUNTS, attentionAudienceLineNamesResponders, parseAttentionView } from "@/lib/attention-views";
import { splitArchivedAttentionItems, splitStaleAttentionItems } from "@/lib/attention-close";
import { useCoordinatorDecisionKeyboard } from "./useCoordinatorDecisionKeyboard";
import { attentionEvidenceToShow, attentionObligationEvidence, foldAttentionObligations, inboxCardMatchesFilters, inboxProjectOptions } from "@/lib/attention-obligations";
import { buildCompanyUserLabelMap, buildCompanyUserProfileMap } from "@/lib/company-members";
import { AttentionCloseMenu, AttentionForOtherGate, AttentionHiddenChip, AttentionSnoozedGroup, AttentionStaleChip, AttentionStaleGroup } from "@/components/AttentionCloseMenu";
import { BudgetAlertActions, FailedRunActions } from "@/components/AttentionInlineVerbs";
import { AttentionInteractionResolver } from "@/components/AttentionInteractionResolver";
import { ApprovalResolver, JoinRequestResolver } from "@/components/AttentionQueueRow";
import { AttentionObligationEvidence } from "@/components/AttentionObligationEvidence";
import { DecisionHistoryPanel } from "@/components/DecisionHistoryPanel";
import { DecisionResolver } from "@/components/DecisionResolver";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { useSidePanelTabs } from "@/components/side-panel";
import { EmptyState } from "@/components/EmptyState";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { CoordinatorNeedsYouFiltersPopover } from "./CoordinatorNeedsYouFiltersPopover";
import { CoordinatorNeedsYouGroupPopover } from "./CoordinatorNeedsYouGroupPopover";
import { CoordinatorNeedsYouSortPopover } from "./CoordinatorNeedsYouSortPopover";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { parseCssTimeMs } from "@/components/task-chat/motion-tokens";
import { motionNumber } from "@/lib/onboarding-motion-tokens";
import { timeAgo } from "@/lib/timeAgo";
import { CoordinatorDecisionReceipt as Receipt } from "./CoordinatorDecisionReceipt";
import { CoordinatorTaskMotion } from "./CoordinatorTaskCommitment";
import { CoordinatorReviewPanel, needsYouArtifact, needsYouArtifactLabel, needsYouMentionedArtifact, type NeedsYouArtifact } from "./CoordinatorReviewPanel";
import { BlockedTaskCardBody, RecoveryCardBody, ReviewTaskCardBody } from "./NeedsYouCardBodies";
import { NEEDS_YOU_SECTIONS, NeedsYouAnchor, NeedsYouPanelRow, isPlainPrimaryClick, needsYouSection, type NeedsYouSection } from "./NeedsYouCardKit";
import { NeedsYouAudience, NeedsYouReceiptCard, NeedsYouRequester, NeedsYouTaskLink, NeedsYouTypeLabel, needsYouTaskRef } from "./NeedsYouCardParts";
import { CoordinatorNeedsYouSidePanel, needsYouReviewTab, needsYouReviewTabId, needsYouTabArtifact, type NeedsYouReviewPayload } from "./CoordinatorNeedsYouSidePanel";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { clearInteractionCelebration, markInteractionCelebrated } from "@/lib/interaction-celebration";
import { cn } from "@/lib/utils";

const inboxFolders: ReadonlyArray<{ value: "needs" | "waiting" | "history"; label: string; description?: string }> = [
  { value: "needs", label: "Needs attention" },
  { value: "waiting", label: "Waiting" },
  { value: "history", label: "History" },
];

/** Rule 7: a card that cannot answer inline links to the exact control, named by its verb. */
function openLabel(item: AttentionItem) {
  return (item.decisionVerbs ?? []).find((verb) => verb.id === "open_recovery" || verb.id === "inspect")?.label ?? "Open to review";
}

/** Say each thing once (IA4): a quoted excerpt of the title is not a second line. */
function sameText(left: string, right: string) {
  const plain = (text: string) => text.trim().replace(/^[“"']+|[”"']+$/g, "").replace(/[.\s]+$/, "").trim().toLocaleLowerCase();
  const a = plain(left);
  const b = plain(right);
  return a === b || b.includes(`“${a}”`.toLocaleLowerCase()) || b.endsWith(a);
}

/** A document key as a name ("email-draft" → "Email draft") until its title loads. */
function documentKeyLabel(key: string) {
  const words = key.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

const EMPTY_AGENTS: ReadonlyArray<{ id: string; name: string }> = [];
const RECENT_HISTORY_LIMIT = 30;
const RECENT_HISTORY_STALE_TIME_MS = 60_000;

function buildOptimisticReceipt(
  item: AttentionItem,
  userId: string | null | undefined,
  optimistic?: { label?: string; outcome?: string },
): DecisionHistoryItem {
  const sourceKind = item.sourceKind === "decision" || item.sourceKind === "approval"
    ? item.sourceKind
    : "issue_thread_interaction";
  return {
    id: `${item.sourceKind}:${item.subject.id}`,
    sourceKind,
    sourceId: item.subject.id,
    issueId: item.relatedIssue?.id ?? null,
    issueIdentifier: item.relatedIssue?.identifier ?? null,
    issueTitle: item.relatedIssue?.title ?? null,
    agentId: null,
    agentName: item.originAgentName ?? null,
    projectId: item.project?.id ?? null,
    projectName: item.project?.name ?? null,
    title: coordinatorCardTitle(item),
    outcome: optimistic?.outcome ?? "accepted",
    label: optimistic?.label ?? "Saved",
    resolvedAt: new Date().toISOString(),
    resolvedByUserId: userId ?? null,
    resolvedByAgentId: null,
    href: needsYouTaskRef(item)?.href ?? item.subject.href ?? "",
    target: null,
  };
}

const EMPTY_VIEW_TEXT: Record<AttentionPersonalView, string> = {
  mine: "You're caught up.",
  unassigned: "No cards need an owner.",
  company: "No company alerts right now.",
  archived: "Nothing archived. Cards you archive or snooze for yourself show here.",
  all: "No open cards for anyone.",
};

export function CoordinatorNeedsYou({ threeColumn = false }: { threeColumn?: boolean } = {}) {
  const { selectedCompanyId } = useCompany();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  const { isMobile } = useSidebar();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkDecisionId = searchParams.get("decisionId");
  const toolbarKey = needsYouToolbarStorageKey(selectedCompanyId, userId);
  const [toolbarState, setToolbarState] = useState(() => ({ key: toolbarKey, toolbar: loadNeedsYouToolbar(toolbarKey) }));
  const toolbar = toolbarState.key === toolbarKey ? toolbarState.toolbar : loadNeedsYouToolbar(toolbarKey);
  useEffect(() => {
    setToolbarState(current => current.key === toolbarKey ? current : { key: toolbarKey, toolbar: loadNeedsYouToolbar(toolbarKey) });
  }, [toolbarKey]);
  const keepToolbar = (patch: Partial<NeedsYouToolbar>) => {
    setToolbarState({ key: toolbarKey, toolbar: { ...toolbar, ...patch } });
    saveNeedsYouToolbar(toolbarKey, { ...loadNeedsYouToolbar(toolbarKey), ...patch });
  };
  const clearToolbarFilters = useCallback(() => setToolbarState(current => ({ key: toolbarKey,
    toolbar: { ...(current.key === toolbarKey ? current.toolbar : loadNeedsYouToolbar(toolbarKey)), agentId: "", project: null } })), [toolbarKey]);
  const folder = searchParams.get("folder");
  const historyOpen = folder === "history";
  const waitingOpen = folder === "waiting";
  const { everyone, settled: everyoneSettled } = useAttentionEveryoneAccess(selectedCompanyId);
  const requestedView = searchParams.get(ATTENTION_VIEW_PARAM) || null;
  const awaitingEveryone = !waitingOpen && !historyOpen && !everyoneSettled
    && (requestedView ? requestedView === "all" : coordinatorAssigneeNeedsEveryone(openingCoordinatorAssignee(toolbar.assignee, true)));
  const mayOpenEveryone = everyone || awaitingEveryone;
  const opening = coordinatorAssigneeTarget(openingCoordinatorAssignee(toolbar.assignee, mayOpenEveryone), userId);
  const view = requestedView ? parseAttentionView(requestedView, { everyone: mayOpenEveryone }) : opening.view;
  // Everyone can be narrowed to one person (PAP-775); the person lives in the URL too.
  const forUserId = waitingOpen || view !== "all" ? null : requestedView ? searchParams.get(COORDINATOR_ASSIGNEE_PARAM) : opening.forUserId;
  const setView = useCallback((next: typeof view | null, person: string | null = null) => setSearchParams(current => {
    const params = new URLSearchParams(current);
    params.delete("folder");
    if (next) params.set(ATTENTION_VIEW_PARAM, next); else params.delete(ATTENTION_VIEW_PARAM);
    if (person) params.set(COORDINATOR_ASSIGNEE_PARAM, person); else params.delete(COORDINATOR_ASSIGNEE_PARAM);
    return params;
  }, { replace: true }), [setSearchParams]);
  const assignee = coordinatorAssignee(view, forUserId);
  const reducedMotion = useReducedMotion();
  const [query, setQuery] = useState("");
  const [waitingFilters, setWaitingFilters] = useState({ agentId: "", projectId: "" });
  const viewHref = useCallback((next: typeof view | null, person: string | null = null) => {
    const params = new URLSearchParams(searchParams);
    params.delete("folder");
    if (next) params.set(ATTENTION_VIEW_PARAM, next); else params.delete(ATTENTION_VIEW_PARAM);
    if (person) params.set(COORDINATOR_ASSIGNEE_PARAM, person); else params.delete(COORDINATOR_ASSIGNEE_PARAM);
    const search = params.toString();
    return search ? `${location.pathname}?${search}` : location.pathname;
  }, [location.pathname, searchParams]);
  const folderHref = useCallback((next: "needs" | "waiting" | "history") => {
    const params = new URLSearchParams(searchParams);
    params.delete(ATTENTION_VIEW_PARAM); params.delete(COORDINATOR_ASSIGNEE_PARAM);
    if (next === "needs") params.delete("folder"); else params.set("folder", next);
    const search = params.toString();
    return search ? `${location.pathname}?${search}` : location.pathname;
  }, [location.pathname, searchParams]);
  const resetFolderSearch = () => {
    setQuery("");
    setWaitingFilters({ agentId: "", projectId: "" });
  };
  // Focus (PAP-770): documents a card asks about open as side-panel tabs, the
  // same chrome as task detail. Decision history is a main-pane view instead.
  const reviewTabs = useSidePanelTabs<NeedsYouReviewPayload>({ initialState: { tabs: [], activeTabId: null } });
  const [reviewPanelOpen, setReviewPanelOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [settling, setSettling] = useState<AttentionItem[]>([]);
  const [optimisticReceipts, setOptimisticReceipts] = useState<Map<string, DecisionHistoryItem>>(() => new Map());
  const [savedIds, setSavedIds] = useState<Map<string, { version: number; fingerprint: string; closed: boolean; pending: boolean }>>(() => new Map());
  const [restoredItems, setRestoredItems] = useState<Map<string, { item: AttentionItem; version: number; pending: boolean }>>(() => new Map());
  // The Stale (N) group starts collapsed in each view; the Archived view's
  // Snoozed group starts open (PAP-749 plan §3).
  const [staleOpen, setStaleOpen] = useState(false);
  const [snoozedOpen, setSnoozedOpen] = useState(true);
  const sectionRef = useRef<HTMLElement | null>(null);
  const markCardArchivedRef = useRef<(item: AttentionItem) => void>(() => {});
  const markCardRestoredRef = useRef<(item: AttentionItem) => boolean>(() => false);
  const selectRestoredCardRef = useRef<(cardId: string) => void>(() => {});
  const activeCompanyIdRef = useRef(selectedCompanyId);
  activeCompanyIdRef.current = selectedCompanyId;
  const viewScopeKey = `${selectedCompanyId ?? ""}:${userId ?? ""}:${view}:${forUserId ?? ""}:${folder ?? ""}`;
  const lastViewScopeKeyRef = useRef(viewScopeKey);
  const viewScopeGenRef = useRef(0);
  if (lastViewScopeKeyRef.current !== viewScopeKey) {
    lastViewScopeKeyRef.current = viewScopeKey;
    viewScopeGenRef.current += 1;
  }
  const closeOriginGenRef = useRef<Map<string, number>>(new Map());
  const restoreOriginRef = useRef<Map<string, { gen: number; wasUndoable: boolean }>>(new Map());
  const optimisticResolvedKeysRef = useRef<Set<string>>(new Set());
  const settledMotionIdsRef = useRef<Set<string>>(new Set());
  const toasts = useOptionalToastActions();
  useEffect(() => {
    optimisticResolvedKeysRef.current.clear();
    settledMotionIdsRef.current.clear();
    setSettling([]); setOptimisticReceipts(new Map()); setSavedIds(new Map()); setRestoredItems(new Map()); setStaleOpen(false); setSnoozedOpen(true);
  }, [viewScopeKey]);
  useEffect(() => { setWaitingFilters({ agentId: "", projectId: "" }); }, [selectedCompanyId, userId, folder]);
  const archivedView = view === "archived";
  const [renderLimit, setRenderLimit] = useState(40);
  const [readyHistoryCompanyId, setReadyHistoryCompanyId] = useState<string | null>(null);
  useEffect(() => {
    if (!historyOpen) setReadyHistoryCompanyId(null);
  }, [historyOpen]);
  const handleHistoryReadyChange = useCallback(
    (ready: boolean) => {
      setReadyHistoryCompanyId((current) =>
        ready ? (selectedCompanyId ?? null) : current === selectedCompanyId ? null : current,
      );
    },
    [selectedCompanyId],
  );
  // Keyed by person and view; the For you key is the one the badge reads.
  const { feed, mine, latestCounts } = useCoordinatorAttentionCounts(selectedCompanyId, {
    view: waitingOpen ? "waiting" : view,
    enabled: Boolean(selectedCompanyId),
    enableFeed: !historyOpen && (waitingOpen || !awaitingEveryone),
    enableSummaryFallback: historyOpen,
  });
  useEffect(() => {
    setSavedIds(current => {
      const pending = new Map([...current].filter(([, hidden]) => hidden.pending || hidden.closed || hidden.version === feed.dataUpdatedAt));
      return pending.size === current.size ? current : pending;
    });
    setRestoredItems(current => {
      const pending = new Map([...current].filter(([, entry]) => entry.pending || entry.version === feed.dataUpdatedAt));
      return pending.size === current.size ? current : pending;
    });
  }, [feed.dataUpdatedAt]);
  const feedView = useQueryView(feed);
  const feedWaiting =
    feedView.kind === "loading" ||
    feedView.kind === "reconnecting" ||
    (feed.isPlaceholderData && (feed.data?.items.length ?? 0) === 0);
  const viewCounts = feed.data?.viewCounts ?? latestCounts?.viewCounts ?? EMPTY_ATTENTION_VIEW_COUNTS;
  const waitingCount = feed.data?.waitingCount ?? latestCounts?.waitingCount;
  const historyReady = readyHistoryCompanyId === selectedCompanyId;
  usePageContentReady(!selectedCompanyId || (historyOpen ? historyReady : !feedWaiting));
  const claim = useClaimAttentionItem(selectedCompanyId);
  const receiptActions = useDismissAttentionReceipt(selectedCompanyId);
  const directory = useQuery(companyUserDirectoryQueryOptions(selectedCompanyId));
  const userLabelMap = useMemo(() => buildCompanyUserLabelMap(directory.data?.users), [directory.data?.users]);
  const userProfileMap = useMemo(() => buildCompanyUserProfileMap(directory.data?.users), [directory.data?.users]);
  // A closed card leaves the list optimistically; if the server rejects it,
  // it rolls back into view. In the Archived view a new snooze time keeps the
  // card (it only changes group), and a restored card leaves it immediately;
  // elsewhere an Undo brings the card straight back even before refetch.
  const hideCard = useCallback((item: AttentionItem, closed = false, pending = false) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    setSavedIds(current => new Map(current).set(key, { version: feed.dataUpdatedAt, fingerprint: item.changeFingerprint, closed, pending }));
    setRestoredItems(current => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }, [feed.dataUpdatedAt]);
  const settleHiddenCard = useCallback((item: AttentionItem, closed = false) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    setSavedIds(current => {
      if (!current.has(key)) return current;
      return new Map(current).set(key, { version: feed.dataUpdatedAt, fingerprint: item.changeFingerprint, closed, pending: false });
    });
  }, [feed.dataUpdatedAt]);
  const showCard = useCallback((item: AttentionItem) => {
    setSavedIds(current => { const next = new Map(current); next.delete(`${item.sourceKind}:${item.subject.id}`); return next; });
  }, []);
  const onCardCloseStart = useCallback((item: AttentionItem, mode: AttentionCloseMode) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    closeOriginGenRef.current.set(key, viewScopeGenRef.current);
    if (archivedView && mode !== "withdraw") return;
    if (mode === "archive") {
      markCardArchivedRef.current(item);
    }
    hideCard(item, mode === "withdraw", true);
  }, [archivedView, hideCard]);
  const onCardClosed = useCallback((item: AttentionItem, mode: AttentionCloseMode) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    const originGen = closeOriginGenRef.current.get(key);
    closeOriginGenRef.current.delete(key);
    if (originGen !== undefined && originGen !== viewScopeGenRef.current) return;
    if (archivedView && mode !== "withdraw") return;
    hideCard(item, mode === "withdraw", false);
  }, [archivedView, hideCard]);
  const onCardCloseFailed = useCallback((item: AttentionItem, mode: AttentionCloseMode) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    const originGen = closeOriginGenRef.current.get(key);
    closeOriginGenRef.current.delete(key);
    if (originGen !== undefined && originGen !== viewScopeGenRef.current) return;
    if (archivedView && mode !== "withdraw") return;
    if (mode === "archive") {
      markCardRestoredRef.current(item);
    }
    showCard(item);
    if (!archivedView) {
      setRestoredItems(current => new Map(current).set(key, { item, version: feed.dataUpdatedAt, pending: false }));
    }
  }, [archivedView, feed.dataUpdatedAt, showCard]);
  const onCardRestoreStart = useCallback((item: AttentionItem) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    const wasUndoable = markCardRestoredRef.current(item);
    restoreOriginRef.current.set(key, { gen: viewScopeGenRef.current, wasUndoable });
    if (archivedView) {
      hideCard(item, false, true);
      return;
    }
    showCard(item);
    setRestoredItems(current => new Map(current).set(key, { item, version: feed.dataUpdatedAt, pending: true }));
    selectRestoredCardRef.current(item.id);
  }, [archivedView, feed.dataUpdatedAt, hideCard, showCard]);
  const onCardRestored = useCallback((item: AttentionItem) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    const origin = restoreOriginRef.current.get(key);
    restoreOriginRef.current.delete(key);
    if (origin !== undefined && origin.gen !== viewScopeGenRef.current) return;
    markCardRestoredRef.current(item);
    if (archivedView) {
      settleHiddenCard(item, false);
      return;
    }
    setRestoredItems(current => {
      const existing = current.get(key);
      if (!existing) return current;
      return new Map(current).set(key, { ...existing, version: feed.dataUpdatedAt, pending: false });
    });
  }, [archivedView, feed.dataUpdatedAt, settleHiddenCard]);
  const onCardRestoreFailed = useCallback((item: AttentionItem) => {
    const key = `${item.sourceKind}:${item.subject.id}`;
    const origin = restoreOriginRef.current.get(key);
    restoreOriginRef.current.delete(key);
    if (origin !== undefined && origin.gen !== viewScopeGenRef.current) return;
    if (archivedView) {
      showCard(item);
      return;
    }
    if (origin?.wasUndoable) {
      markCardArchivedRef.current(item);
    }
    setRestoredItems(current => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    hideCard(item, false, false);
  }, [archivedView, hideCard, showCard]);
  const closeActions = useAttentionCloseActions(selectedCompanyId, {
    userLabelMap,
    onCloseStart: onCardCloseStart,
    onClosed: onCardClosed,
    onCloseFailed: onCardCloseFailed,
    onRestoreStart: onCardRestoreStart,
    onRestored: onCardRestored,
    onRestoreFailed: onCardRestoreFailed,
  });
  const agentQuery = useQuery({ ...companyAgentsQuery(selectedCompanyId ?? ""), enabled: !!selectedCompanyId });
  const lastRecentSinceMsRef = useRef(0);
  // History has one home, the main-pane Decision history view (PAP-775, IA3/IA4).
  // The newest page is read here only so an answered card can turn into its
  // receipt in place before it leaves, and so a card already answered elsewhere
  // never shows twice. `since` stays strictly monotonic across refetches so a
  // post-answer `recent.refetch()` never coalesces onto a pre-answer in-flight GET.
  const recent = useQuery({
    queryKey: [...queryKeys.attention(selectedCompanyId!), "history", "recent", DEFAULT_DECISION_HISTORY_SCOPE],
    queryFn: ({ signal }) => {
      const sinceMs = Math.max(Date.now() - COORDINATOR_RECENT_DECISION_MS, lastRecentSinceMsRef.current + 1);
      lastRecentSinceMsRef.current = sinceMs;
      return attentionApi.history(
        selectedCompanyId!,
        {
          limit: RECENT_HISTORY_LIMIT,
          scope: DEFAULT_DECISION_HISTORY_SCOPE,
          since: new Date(sinceMs).toISOString(),
        },
        { signal },
      );
    },
    enabled: !!selectedCompanyId && !historyOpen && !waitingOpen,
    staleTime: RECENT_HISTORY_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const agentMap = useMemo(() => new Map((agentQuery.data ?? []).map((agent) => [agent.id, agent])), [agentQuery.data]);
  const activeAgentId = waitingOpen ? waitingFilters.agentId : toolbar.agentId;
  const agentFilter = agentMap.has(activeAgentId) ? activeAgentId : "";
  const projectFilter = waitingOpen ? waitingFilters.projectId : toolbar.project?.id ?? "";
  const [threeColumnGroupBy, setThreeColumnGroupBy] = useState<NeedsYouGroup>(() => {
    try {
      const saved = window.localStorage.getItem("paperclip:decision-inbox:group-by:v1");
      if (saved === "none" || saved === "type" || saved === "agent" || saved === "project") return saved;
    } catch {
      // Ignore storage errors.
    }
    return "none";
  });
  const updateGroupBy = useCallback((next: NeedsYouGroup) => {
    if (threeColumn) {
      setThreeColumnGroupBy(next);
      try {
        window.localStorage.setItem("paperclip:decision-inbox:group-by:v1", next);
      } catch {
        // Ignore storage errors.
      }
      return;
    }
    keepToolbar({ groupBy: next });
  }, [threeColumn, keepToolbar]);
  const groupBy = threeColumn ? threeColumnGroupBy : toolbar.groupBy;
  const recentItems = useMemo(() => recentDecisionReceipts(recent.data?.items ?? [], now), [recent.data, now]);
  const settlingIds = useMemo(() => new Set(settling.map(item => `${item.sourceKind}:${item.subject.id}`)), [settling]);
  // One card for each obligation (PAP-749 Rule 11): evidence folds into its
  // lead before the page hides, splits or groups anything.
  const obligations = useMemo(() => foldAttentionObligations(feed.data?.items ?? []), [feed.data]);
  const pendingItems = useMemo(() => {
    const receipts = new Set(recentItems.map((item) => item.id));
    const items = new Map(obligations.cards.map((item) => [`${item.sourceKind}:${item.subject.id}`, item]));
    if (!archivedView) {
      for (const [key, entry] of restoredItems) {
        if (!items.has(key)) items.set(key, entry.item);
      }
    }
    for (const item of settling) if (!items.has(`${item.sourceKind}:${item.subject.id}`)) items.set(`${item.sourceKind}:${item.subject.id}`, item);
    return [...items].filter(([key, item]) => {
      const hidden = savedIds.get(key);
      const locallyHidden = hidden && (hidden.pending || (hidden.closed ? hidden.fingerprint === item.changeFingerprint : hidden.version === feed.dataUpdatedAt));
      return settlingIds.has(key) || (!receipts.has(key) && !locallyHidden);
    }).map(([, item]) => item);
  }, [obligations, archivedView, restoredItems, settling, settlingIds, recentItems, savedIds, feed.dataUpdatedAt]);
  const { prioritizationActive, sortOrder, updateSortOrder, resetPrioritization, resettingPrioritization } = useAttentionPrioritization({ companyId: selectedCompanyId, view, meta: waitingOpen ? undefined : feed.data?.prioritization });
  const feedNow = useMemo(() => (feed.data?.generatedAt ? new Date(feed.data.generatedAt).getTime() : Date.now()), [feed.data?.generatedAt]);
  const filtered = useMemo(() => {
    const matched = pendingItems.filter((item) => {
      if (forUserId && coordinatorAudienceKey(item) !== `user:${forUserId}`) return false;
      return inboxCardMatchesFilters(obligations, item, { query, agentId: agentFilter, agentName: agentMap.get(agentFilter)?.name, projectId: projectFilter });
    });
    return sortOrder === "priority" && prioritizationActive
      ? buildPriorityShelves(matched, feedNow).flatMap((shelf) => shelf.items)
      : sortAttentionItems(matched, sortOrder);
  }, [pendingItems, obligations, agentFilter, projectFilter, forUserId, query, agentMap, sortOrder, prioritizationActive, feedNow]);
  // Stale cards go to the collapsed group at the bottom of each view (Rule 10).
  // The Archived view keeps stale cards in place with their chip, and puts
  // snoozed cards in their own group (plan §3).
  const { current: currentItems, stale: staleItems, snoozed: snoozedItems } = useMemo(() => {
    if (archivedView) {
      const { archived, snoozed } = splitArchivedAttentionItems(filtered);
      return { current: archived, stale: [] as AttentionItem[], snoozed };
    }
    return { ...splitStaleAttentionItems(filtered), snoozed: [] as AttentionItem[] };
  }, [archivedView, filtered]);
  const groups = useMemo(() => {
    const visible = currentItems.slice(0, renderLimit);
    if (groupBy === "none" && sortOrder === "priority" && prioritizationActive) {
      return buildPriorityShelves(visible, feedNow).map((shelf) => [shelf.label, shelf.items] as [string, AttentionItem[]]);
    }
    const result = new Map<string, AttentionItem[]>();
    for (const item of visible) {
      const label = groupBy === "type" ? needsYouSection(item) : groupBy === "task" ? item.relatedIssue?.identifier ?? item.relatedIssue?.title ?? "Other decisions"
        : groupBy === "agent" ? item.originAgentName ?? "Other agents" : groupBy === "project" ? item.project?.name ?? "No project" : "";
      const group = result.get(label);
      if (group) group.push(item);
      else result.set(label, [item]);
    }
    // By type, decisions come before problems (Paper "A · Compact cards").
    return groupBy === "type" ? [...result].sort(([a], [b]) => (a === "decisions" ? 0 : 1) - (b === "decisions" ? 0 : 1)) : [...result];
  }, [currentItems, groupBy, renderLimit, sortOrder, prioritizationActive, feedNow]);
  const keyboardItems = useMemo(() => {
    const list = groups.flatMap(([, items]) => items);
    if (staleOpen) list.push(...staleItems);
    if (snoozedOpen) list.push(...snoozedItems);
    return list.filter((item) => !settlingIds.has(`${item.sourceKind}:${item.subject.id}`));
  }, [groups, staleOpen, staleItems, snoozedOpen, snoozedItems, settlingIds]);
  const archiveCard = useCallback((entry: AttentionItem) => {
    closeActions.close({ item: entry, mode: "archive" });
  }, [closeActions.close]);
  const keptProjectId = waitingOpen ? undefined : toolbar.project?.id;
  const keptProjectName = waitingOpen ? undefined : toolbar.project?.name;
  const projects = useMemo(() => {
    const entries = inboxProjectOptions(obligations, pendingItems, recentItems);
    if (keptProjectId && !entries.some(([id]) => id === keptProjectId)) {
      return [...entries, [keptProjectId, keptProjectName || "Unnamed project"] as const];
    }
    return entries;
  }, [obligations, pendingItems, recentItems, keptProjectId, keptProjectName]);
  const chooseAgent = (agentId: string) => waitingOpen
    ? setWaitingFilters(current => ({ ...current, agentId }))
    : keepToolbar({ agentId });
  const chooseProject = (id: string) => waitingOpen
    ? setWaitingFilters(current => ({ ...current, projectId: id }))
    : keepToolbar({ project: id ? { id, name: projects.find(([projectId]) => projectId === id)?.[1] ?? "Unnamed project" } : null });
  // Assigned to you, everyone the viewer may see, one person, no owner yet, or company alerts.
  const assigneeOptions = useMemo(() => {
    const people = [...userLabelMap].filter(([id]) => id !== userId).sort(([, a], [, b]) => a.localeCompare(b));
    return [
      { value: "me" as CoordinatorAssignee, label: "Assigned to you" },
      ...(mayOpenEveryone ? [{ value: "all" as CoordinatorAssignee, label: "All assignees" }, ...people.map(([id, name]) => ({ value: `user:${id}` as CoordinatorAssignee, label: name }))] : []),
      { value: "unassigned" as CoordinatorAssignee, label: "No owner yet" },
      { value: "company" as CoordinatorAssignee, label: "Company alerts" },
    ];
  }, [userLabelMap, userId, mayOpenEveryone]);
  const chooseAssignee = (value: CoordinatorAssignee) => {
    const target = coordinatorAssigneeTarget(value, userId);
    keepToolbar({ assignee: value });
    setView(target.view, target.forUserId);
  };
  const clearAllFilters = () => {
    if (waitingOpen) {
      setWaitingFilters({ agentId: "", projectId: "" });
      if (threeColumn) updateGroupBy("none");
      else keepToolbar({ groupBy: "type" });
      return;
    }
    if (threeColumn) {
      updateGroupBy("none");
      keepToolbar({
        agentId: "",
        project: null,
        ...(assignee && assignee !== "me" ? { assignee: "me" } : {}),
      });
    } else {
      keepToolbar({
        agentId: "",
        project: null,
        groupBy: "type",
        ...(assignee && assignee !== "me" ? { assignee: "me" } : {}),
      });
    }
    if (assignee && assignee !== "me") setView("mine", null);
  };
  // Cards whose artifact can open beside them: the + launcher lists these.
  const reviewable = useMemo(() => pendingItems.filter(item => !!needsYouArtifact(item)), [pendingItems]);
  const { openTab: openReviewTab, closeTab: closeReviewTab, selectTab: selectReviewTab, reorderTabs: reorderReviewTabs, resetTabs: resetReviewTabs } = reviewTabs;
  const showReview = useCallback((item: AttentionItem, artifact?: NeedsYouArtifact | null) => {
    openReviewTab(needsYouReviewTab(item, artifact));
    setReviewPanelOpen(true);
    if (!isMobile) setPanelVisible(true);
  }, [isMobile, openReviewTab, setPanelVisible]);
  // The frame's close control hides the panel; its tabs come back with the next Review.
  useEffect(() => { if (!isMobile && !panelVisible) setReviewPanelOpen(false); }, [isMobile, panelVisible]);
  // A resolved or closed card's tabs close with it.
  useEffect(() => {
    const open = new Set(pendingItems.map(item => item.id));
    for (const tab of reviewTabs.tabs) if (!open.has(tab.payload.itemId)) closeReviewTab(tab.id);
  }, [pendingItems, reviewTabs.tabs, closeReviewTab]);
  useEffect(() => {
    if (isMobile && reviewPanelOpen && reviewTabs.tabs.length === 0) setReviewPanelOpen(false);
  }, [isMobile, reviewPanelOpen, reviewTabs.tabs.length]);
  useEffect(() => { setBreadcrumbs([{ label: "Inbox" }]); }, [setBreadcrumbs]);
  useEffect(() => {
    setSettling([]); setReviewPanelOpen(false); resetReviewTabs({ tabs: [], activeTabId: null }); setNow(Date.now()); closePanel();
    return closePanel;
  }, [selectedCompanyId, closePanel, resetReviewTabs]);
  useEffect(() => {
    if (!selectedCompanyId || isMobile || !reviewPanelOpen) { closePanel(); return; }
    openPanel(<CoordinatorNeedsYouSidePanel tabs={reviewTabs.tabs} activeTabId={reviewTabs.activeTabId} items={pendingItems} reviewable={reviewable}
      onSelectTab={selectReviewTab} onCloseTab={closeReviewTab} onReorderTabs={reorderReviewTabs} onOpenItem={item => showReview(item)}
      renderReview={(item, tab) => { const artifact = needsYouTabArtifact(item, tab.payload); return artifact ? <CoordinatorReviewPanel key={tab.id} companyId={selectedCompanyId} item={item} artifact={artifact}
        agentMap={agentMap} currentUserId={userId} userLabelMap={userLabelMap} onResolved={() => closeReviewTab(tab.id)} /> : null; }} />);
  }, [reviewPanelOpen, reviewTabs.tabs, reviewTabs.activeTabId, pendingItems, reviewable, selectedCompanyId, isMobile, agentMap, userId, userLabelMap, openPanel, closePanel, selectReviewTab, closeReviewTab, reorderReviewTabs, showReview]);
  useEffect(() => {
    const next = recentItems.reduce((earliest, item) => Math.min(earliest, Date.parse(item.resolvedAt) + COORDINATOR_RECENT_DECISION_MS), Infinity);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [recentItems]);
  const clearSettlingCard = useCallback((id: string) => {
    setSettling(current => current.filter(entry => `${entry.sourceKind}:${entry.subject.id}` !== id));
    setOptimisticReceipts(current => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);
  const onResolving = useCallback((item: AttentionItem, originCompanyId: string | null, optimistic?: { label?: string; outcome?: string }) => {
    if (activeCompanyIdRef.current !== originCompanyId) return;
    const id = `${item.sourceKind}:${item.subject.id}`;
    if (optimistic?.outcome === "accepted" || optimistic?.outcome === "answered") {
      markInteractionCelebrated(item.subject.id);
    }
    settledMotionIdsRef.current.delete(id);
    optimisticResolvedKeysRef.current.add(id);
    hideCard(item, true, true);
    setOptimisticReceipts(current => new Map(current).set(id, buildOptimisticReceipt(item, userId, optimistic)));
    setSettling(current => current.some(entry => entry.id === item.id) ? current : [...current, item]);
  }, [hideCard, userId]);
  const onResolveFailed = useCallback((item: AttentionItem, originCompanyId: string | null, error?: unknown) => {
    if (activeCompanyIdRef.current !== originCompanyId) return;
    const id = `${item.sourceKind}:${item.subject.id}`;
    optimisticResolvedKeysRef.current.delete(id);
    settledMotionIdsRef.current.delete(id);
    clearInteractionCelebration(item.subject.id);
    showCard(item);
    clearSettlingCard(id);
    if (error !== undefined) {
      toasts?.pushToast({
        title: "Could not save your decision",
        body: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    }
  }, [clearSettlingCard, showCard, toasts]);
  const finishOptimisticResolve = useCallback((item: AttentionItem, originCompanyId: string | null) => {
    if (activeCompanyIdRef.current !== originCompanyId) return false;
    const id = `${item.sourceKind}:${item.subject.id}`;
    if (optimisticResolvedKeysRef.current.delete(id)) {
      settleHiddenCard(item, true);
      if (settledMotionIdsRef.current.delete(id)) {
        clearSettlingCard(id);
      }
    } else {
      hideCard(item, true, false);
      setSettling(current => current.some(entry => entry.id === item.id) ? current : [...current, item]);
    }
    return true;
  }, [clearSettlingCard, hideCard, settleHiddenCard]);
  const onResolved = (item: AttentionItem, originCompanyId: string | null) => {
    if (!finishOptimisticResolve(item, originCompanyId)) return;
    const id = `${item.sourceKind}:${item.subject.id}`;
    void recent.refetch().then(result => {
      if (result.isError) clearSettlingCard(id);
    });
    void feed.refetch();
  };
  const {
    selectedCardId,
    setSelectedCardId,
    isMac,
    cmdHeld,
    markCardArchived,
    markCardRestored,
    selectRestoredCard,
  } = useCoordinatorDecisionKeyboard({
    sectionRef,
    keyboardItems,
    historyOpen,
    archivedView,
    closingItemId: closeActions.closingItemId,
    reviewPanelOpen,
    panelVisible,
    isMobile,
    activeReviewTabId: reviewTabs.activeTabId,
    reducedMotion: Boolean(reducedMotion),
    resetKey: viewScopeKey,
    archiveCard,
    restoreCard: closeActions.restore,
    showReview,
    closeReviewTab,
    navigate,
  });
  markCardArchivedRef.current = markCardArchived;
  markCardRestoredRef.current = markCardRestored;
  selectRestoredCardRef.current = selectRestoredCard;
  useEffect(() => {
    if (!deepLinkDecisionId || !selectedCompanyId || feed.isPlaceholderData) return;
    if (!pendingItems.some(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId)) {
      if (!feedWaiting && everyone && view !== "all") setView("all");
      return;
    }
    // A saved decision link takes precedence over local toolbar filters and the
    // rendering window. Consume it only after its actual card has mounted.
    if (query || toolbar.agentId || projectFilter) { setQuery(""); clearToolbarFilters(); return; }
    if (forUserId) { setView("all"); return; }
    if (staleItems.some(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId)) setStaleOpen(true);
    const index = currentItems.findIndex(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId);
    if (index >= renderLimit) { setRenderLimit(Math.ceil((index + 1) / 40) * 40); return; }
    if (threeColumn && index >= 0 && currentItems[index].id !== selectedCardId) {
      setSelectedCardId(currentItems[index].id);
      return;
    }
    const card = document.getElementById(`coordinator-decision-${deepLinkDecisionId}`);
    if (!card) return;
    const target = pendingItems.find(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId);
    if (target) setSelectedCardId(target.id);
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
    setSearchParams(current => { const next = new URLSearchParams(current); next.delete("decisionId"); return next; }, { replace: true });
  }, [threeColumn, selectedCardId, deepLinkDecisionId, selectedCompanyId, pendingItems, currentItems, staleItems, feedWaiting, feed.isPlaceholderData, everyone, view, query, toolbar.agentId, projectFilter, forUserId, setView, clearToolbarFilters, renderLimit, reducedMotion, setSearchParams, setSelectedCardId]);
  const duration = typeof document === "undefined" ? 0 : parseCssTimeMs(getComputedStyle(document.documentElement).getPropertyValue("--motion-duration-base")) / 1_000;
  const cardMotionTravel = motionNumber("--decision-card-motion-travel");
  const cardMotionEnterScale = motionNumber("--decision-card-motion-enter-scale");
  const cardMotionExitScale = motionNumber("--decision-card-motion-exit-scale");
  const renderCard = (item: AttentionItem) => {
    const issueId = item.relatedIssue?.id ?? String(item.subject.metadata?.issueId ?? "");
    const interaction = item.sourceKind === "issue_thread_interaction" && isInlineResolvable(item) && issueId;
    const decision = item.sourceKind === "decision" && isInlineResolvable(item);
    const stalledReview = item.sourceKind === "review" && item.subject.kind === "issue" && isInlineResolvable(item) && item.subject.metadata?.reviewAttentionState === "stalled";
    const failedRun = item.sourceKind === "failed_run" && isInlineResolvable(item);
    const budget = item.sourceKind === "budget_alert" && isInlineResolvable(item);
    // PAP-775 (UX1): approvals and join requests are answered on the card.
    const approval = item.sourceKind === "approval" && isInlineResolvable(item);
    const joinRequest = item.sourceKind === "join_request" && isInlineResolvable(item);
    const taskRef = needsYouTaskRef(item);
    // null when there is no task, so the footer keeps its actions on the right (UI4).
    const taskLink = taskRef?.href ? <NeedsYouTaskLink task={taskRef} /> : null;
    const strictMaskTaskLink = taskRef?.href ? <NeedsYouTaskLink task={taskRef} insideStrictMask /> : null;
    const id = `${item.sourceKind}:${item.subject.id}`;
    const receipt = settlingIds.has(id)
      ? recentItems.find(entry => entry.id === id) ?? optimisticReceipts.get(id)
      : undefined;
    const phase = !receipt ? "pending" : ["cancelled", "expired"].includes(receipt.outcome) ? "closed" : "resolved";
    const refetchAll = () => { void feed.refetch(); void recent.refetch(); };
    // Focus (PAP-770, PAP-775 IA5): a card about an artifact opens it beside the card.
    const artifact = needsYouArtifact(item);
    // The card stays highlighted while any of its artifacts is open beside it (UI9).
    const panelOpen = reviewPanelOpen && (isMobile || panelVisible);
    const activeTab = panelOpen ? reviewTabs.tabs.find(tab => tab.id === reviewTabs.activeTabId) : undefined;
    const reviewing = !!activeTab && activeTab.payload.itemId === item.id;
    const reviewingOwn = !!artifact && panelOpen && reviewTabs.activeTabId === needsYouReviewTabId(item);
    const artifactPrefix = (taskRef?.href ?? item.subject.href ?? "").match(/^\/[^/]+/)?.[0] ?? "";
    const artifactHref = !artifact || artifact.kind === "approval" ? undefined
      : artifact.kind === "document"
        ? `${taskRef?.href ?? `${artifactPrefix}/issues/${artifact.requestIssueId ?? artifact.issueId}`}${buildDocumentAnnotationHash(artifact.documentTarget ?? { documentKey: artifact.key, threadId: null, commentId: null })}`
        : taskRef?.href ?? item.subject.href ?? undefined;
    // The artifact opens beside the card from the first row of its context panel (IA5).
    const artifactRow = artifact && artifact.kind !== "approval" ? <NeedsYouPanelRow
      artifactRow
      icon={artifact.kind === "images" ? <ImageIcon /> : <FileText />}
      title={artifact.kind === "document" && !artifact.title ? (artifact.key === "plan" ? "Plan" : documentKeyLabel(artifact.key)) : needsYouArtifactLabel(artifact)}
      meta={isMobile ? (reviewingOwn ? "Showing details" : "View details") : (reviewingOwn ? "Open in sidebar · Showing" : "Open in sidebar")}
      label={isMobile ? `${reviewingOwn ? "Close" : "Open"} ${needsYouArtifactLabel(artifact)}` : `${reviewingOwn ? "Close" : "Open"} ${needsYouArtifactLabel(artifact)} in the sidebar`}
      href={artifactHref}
      data-artifact-row=""
      onOpen={() => reviewingOwn ? closeReviewTab(needsYouReviewTabId(item)) : showReview(item)} /> : null;
    // A plan, document, approval or attachment the card links to opens as a
    // side-panel tab beside the card, not a page change (PAP-775, IA5).
    // A modified click still opens the link itself.
    const openMentionedDocument = (event: ReactMouseEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("data-artifact-row")) return;
      const mentioned = needsYouMentionedArtifact(link.getAttribute("href")!, link.textContent);
      if (!mentioned) return;
      event.preventDefault();
      showReview(item, mentioned);
    };
    const title = coordinatorCardTitle(item);
    const detail = coordinatorCardDetail(item, attentionDetailLine(item));
    // The ask, with one plain line under it (UI1).
    const heading = <div className={cn("space-y-1.5", ANALYTICS_MASK_CLASS)}><h2>{title}</h2>{detail && !sameText(detail, title) ? <p className="text-sm text-muted-foreground">{detail}</p> : null}</div>;
    const footerContext = <AttentionObligationEvidence item={item} evidence={attentionEvidenceToShow(item, attentionObligationEvidence(obligations, item))} />;
    const type = attentionCardType(item);
    const requestContext = (
      <div key="requester" className="flex min-w-0 items-center gap-2">
        {item.providerLimit ? <span className="text-sm font-medium">Provider usage limit</span> : <NeedsYouTypeLabel item={item} />}
        <NeedsYouRequester item={item} agentMap={agentMap} userLabelMap={userLabelMap} currentUserId={userId} />
        <AttentionHiddenChip item={item} />
        <AttentionStaleChip item={item} />
      </div>
    );
    const ownershipContext = (
      <div key="ownership" className={cn("flex min-w-0 items-center", isMobile ? "w-full gap-2" : "ms-auto gap-3")} data-attention-context>
        <NeedsYouAudience compact={isMobile} item={item} currentUserId={userId} userLabelMap={userLabelMap} onClaim={entry => claim.mutate(entry)} claiming={claim.isPending && claim.variables?.id === item.id} />
        <time dateTime={item.activityAt} title={new Date(item.activityAt).toLocaleString()} className={cn("shrink-0 whitespace-nowrap text-xs leading-4.5 text-muted-foreground", isMobile && "ms-auto")}>{timeAgo(item.activityAt)}</time>
        <AttentionCloseMenu className={isMobile ? "size-11 -me-2 text-muted-foreground" : undefined} item={item} currentUserId={userId} userLabelMap={userLabelMap} userProfileMap={userProfileMap}
          busy={closeActions.closingItemId === item.id || closeActions.transferringItemId === item.id}
          onWithdraw={(entry) => closeActions.close({ item: entry, mode: "withdraw" })}
          onArchive={archiveCard}
          onSnooze={(entry, until) => closeActions.close({ item: entry, mode: "snooze", until })}
          onTransfer={(entry, target) => closeActions.transfer({ item: entry, userId: target })}
          onRestore={archivedView || item.dismissal?.isActive ? entry => void closeActions.restore(entry) : undefined} />
      </div>
    );
    return <motion.div id={item.sourceKind === "decision" ? `coordinator-decision-${item.subject.id}` : undefined} tabIndex={item.sourceKind === "decision" ? -1 : undefined} layout={reducedMotion ? false : "position"} layoutId={reducedMotion ? undefined : id} initial={reducedMotion ? false : { opacity: 0, y: cardMotionTravel, scale: cardMotionEnterScale }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={reducedMotion ? undefined : { opacity: 0, y: cardMotionTravel, scale: cardMotionExitScale }} transition={{ duration }} key={id}>
    <CoordinatorTaskMotion eventId={`decision:${selectedCompanyId}:${userId}:${id}`} phase={phase} createdAt={item.activityAt} className="coordinator-decision-motion"
      onSettled={() => {
        if (optimisticResolvedKeysRef.current.has(id)) {
          settledMotionIdsRef.current.add(id);
          return;
        }
        clearSettlingCard(id);
      }}>
    {receipt ? <Receipt item={receipt} userLabelMap={userLabelMap} /> : null}
    <article
      hidden={Boolean(receipt)}
      aria-hidden={receipt ? true : undefined}
      onClickCapture={openMentionedDocument}
      onMouseDownCapture={() => setSelectedCardId(item.id)}
      tabIndex={-1}
      className={cn("coordinator-decision-card space-y-3 focus:outline-none", receipt && "hidden")}
      data-attention-card={receipt ? undefined : item.id} data-card-type={type} data-card-kind={needsYouSection(item) === "problems" ? "problem" : "decision"} data-reviewing={reviewing || undefined}
      data-keyboard-selected={!receipt && selectedCardId === item.id ? "true" : undefined}>
      <div className={cn("flex", isMobile ? "flex-col" : "flex-wrap items-center justify-between gap-3")}>
        {isMobile ? [ownershipContext, requestContext] : [requestContext, ownershipContext]}
      </div>
      <AttentionForOtherGate item={item} currentUserId={userId} userLabelMap={userLabelMap}>
      {item.providerLimit ? <InboxProviderLimit item={item} evidence={attentionObligationEvidence(obligations, item)} />
        : interaction ? <AttentionInteractionResolver footerSlot={strictMaskTaskLink} artifactRow={artifactRow} presentation="coordinator-decision" audienceStated={attentionAudienceLineNamesResponders(item, userId)} companyId={selectedCompanyId!} issueId={issueId} interactionId={item.subject.id} initialInteraction={item.interaction} shareReviseDraft agentMap={agentMap} currentUserId={userId} userLabelMap={userLabelMap} userProfileMap={userProfileMap} onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={(err) => onResolveFailed(item, selectedCompanyId, err)} onResolved={resolved => {
        if (!resolved || resolved.status === "pending") { refetchAll(); return; }
        onResolved(item, selectedCompanyId);
      }} />
        : decision ? <DecisionResolver companyId={selectedCompanyId!} decisionId={item.subject.id} originIssue={item.relatedIssue} agentMap={agentMap} leading={strictMaskTaskLink} onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={(err) => onResolveFailed(item, selectedCompanyId, err)} onResolved={() => onResolved(item, selectedCompanyId)} />
        : stalledReview ? <><div className="space-y-1.5"><h2>Choose how this task continues</h2><p className="text-sm text-muted-foreground">This task is still in review with no active reviewer or continuation. Return it to work, request changes, or mark the task done.</p></div><BlockedTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={() => onResolveFailed(item, selectedCompanyId)} onResolved={() => { if (finishOptimisticResolve(item, selectedCompanyId)) refetchAll(); }} /></>
        : failedRun ? <>{heading}<FailedRunActions item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} presentation="card" onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={() => onResolveFailed(item, selectedCompanyId)} onResolved={() => { if (finishOptimisticResolve(item, selectedCompanyId)) refetchAll(); }} /></>
        : budget ? <>{heading}<BudgetAlertActions item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} presentation="card" onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={() => onResolveFailed(item, selectedCompanyId)} onResolved={() => { if (finishOptimisticResolve(item, selectedCompanyId)) refetchAll(); }} /></>
        : approval ? <>{heading}<ApprovalResolver item={item} companyId={selectedCompanyId!} toggle={taskLink} footerContext={footerContext} presentation="card" onViewDetails={() => showReview(item)} shareDraft onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={(err) => onResolveFailed(item, selectedCompanyId, err)} onResolved={() => onResolved(item, selectedCompanyId)} /></>
        : joinRequest ? <>{heading}<JoinRequestResolver item={item} companyId={selectedCompanyId!} toggle={taskLink} presentation="card" onResolving={(optimistic) => onResolving(item, selectedCompanyId, optimistic)} onResolveFailed={(err) => onResolveFailed(item, selectedCompanyId, err)} onResolved={() => onResolved(item, selectedCompanyId)} /></>
        : type === "review_task" ? <>{heading}<ReviewTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onResolved={refetchAll} /></>
        : type === "blocked_task" ? <>{heading}<BlockedTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onResolved={refetchAll} /></>
        : type === "recovery" ? <>{heading}<RecoveryCardBody item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} onResolved={refetchAll} /></>
        : <>{heading}{footerContext}<DecisionCardFooter leading={taskLink}>{item.subject.href ? <Button asChild><NeedsYouAnchor href={item.subject.href}>{openLabel(item)}<ArrowUpRight className="size-4" /></NeedsYouAnchor></Button> : <Button disabled>{openLabel(item)}<ArrowUpRight className="size-4" /></Button>}</DecisionCardFooter></>}
      </AttentionForOtherGate>
    </article>
    </CoordinatorTaskMotion>
    </motion.div>;
  };
  if (!selectedCompanyId) return <p className="text-sm text-muted-foreground">Choose a company to see its decisions.</p>;
  // Decision history is a view of the main pane (PAP-770), not a side panel
  // that repeats Recent Decisions beside them.
  const activeFolder = inboxFolders.find(({ value }) =>
    value === "needs" ? !waitingOpen && !historyOpen && !archivedView : value === folder);
  const activeThreeColumnView = historyOpen
    ? "history"
    : waitingOpen
      ? "waiting"
      : archivedView
        ? "archived"
        : "needs";
  const threeColumnViews: ReadonlyArray<{
    value: "needs" | "waiting" | "archived" | "history";
    label: string;
    href: string;
    badge?: number;
    replace?: boolean;
    resetSearch?: boolean;
  }> = [
    { value: "needs", label: "Needs attention", href: folderHref("needs"), resetSearch: true },
    { value: "waiting", label: "Waiting", href: folderHref("waiting"), badge: waitingCount || undefined, resetSearch: true },
    { value: "archived", label: "Archived", href: viewHref("archived"), badge: viewCounts.archived || undefined, replace: true },
    { value: "history", label: "Decision history", href: folderHref("history"), resetSearch: true },
  ];
  const activeThreeColumnEntry = threeColumnViews.find((entry) => entry.value === activeThreeColumnView) ?? threeColumnViews[0];
  const folderDropdown = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 font-medium text-foreground"
          data-inbox-folder-dropdown=""
          aria-label={`Inbox view: ${activeThreeColumnEntry.label}`}
        >
          <span>{activeThreeColumnEntry.label}</span>
          {activeThreeColumnEntry.badge ? (
            <Badge variant="secondary">{activeThreeColumnEntry.badge}</Badge>
          ) : null}
          <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" collisionPadding={8} className="w-56">
        {threeColumnViews.map((entry) => {
          const selected = entry.value === activeThreeColumnView;
          return (
            <DropdownMenuItem key={entry.value} asChild>
              <Link
                to={entry.href}
                replace={entry.replace}
                aria-current={selected ? "page" : undefined}
                className="flex items-center justify-between gap-2"
                onClick={(event) => {
                  if (entry.resetSearch && isPlainPrimaryClick(event)) resetFolderSearch();
                }}
              >
                <span className="flex items-center gap-2">
                  <span>{entry.label}</span>
                  {entry.badge ? (
                    <Badge variant="secondary">{entry.badge}</Badge>
                  ) : null}
                </span>
                {selected ? <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" /> : null}
              </Link>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const folderNav = <nav className="flex items-center gap-1" aria-label="Inbox views">{inboxFolders.map(({ value, label }) => {
    const selected = value === activeFolder?.value;
    return <Button key={value} asChild size="sm" variant={selected ? "secondary" : "ghost"}>
      <Link to={folderHref(value)} aria-current={selected ? "page" : undefined} onClick={(event) => { if (isPlainPrimaryClick(event)) resetFolderSearch(); }}>
        {label}
        {value === "waiting" && waitingCount
          ? uiRefresh ? <Badge variant="secondary">{waitingCount}</Badge> : ` · ${waitingCount}`
          : null}
      </Link>
    </Button>;
  })}</nav>;
  const folders = <div className="space-y-2" data-inbox-folders>
    {folderNav}
    {activeFolder?.description && <p className="text-sm text-muted-foreground">{activeFolder.description}</p>}
  </div>;
  const receipts = feed.data?.receipts ?? mine.data?.receipts ?? [];
  if (historyOpen) {
    if (threeColumn) {
      return (
        <section
          className="coordinator-needs-you flex h-full min-h-0 w-full flex-col gap-3"
          aria-label="Decision history"
          data-three-column="true"
          data-coordinator-decision-history
        >
          <div className="shrink-0" data-inbox-folders>
            <div data-canonical-toolbar="inbox" className="design-page-toolbar" role="toolbar" aria-label="Decisions controls">
              {folderDropdown}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border/60 px-6 py-4">
            <div className="mx-auto w-full max-w-4xl space-y-6">
              {receipts.length > 0 ? (
                <section className="space-y-3">
                  <h2 className="text-base font-semibold">Updates</h2>
                  {receipts.map((entry) => (
                    <NeedsYouReceiptCard
                      key={entry.id}
                      receipt={entry}
                      userLabelMap={userLabelMap}
                      onDismiss={receiptActions.dismiss}
                      dismissing={receiptActions.dismissingId === entry.id}
                    />
                  ))}
                </section>
              ) : null}
              <DecisionHistoryPanel
                companyId={selectedCompanyId}
                agents={agentQuery.data ?? []}
                userLabelMap={userLabelMap}
                onReadyChange={handleHistoryReadyChange}
              />
              <InboxRunHistory companyId={selectedCompanyId} userId={userId} />
            </div>
          </div>
        </section>
      );
    }
    return <section className="coordinator-needs-you w-full space-y-6" aria-label="Decision history" data-coordinator-decision-history>
      <DecisionHistoryPanel companyId={selectedCompanyId} agents={agentQuery.data ?? []} userLabelMap={userLabelMap} onReadyChange={handleHistoryReadyChange} afterControls={<>
        {folders}
        {receipts.length > 0 && <section className="space-y-3"><h2>Updates</h2>{receipts.map(entry => <NeedsYouReceiptCard key={entry.id} receipt={entry} userLabelMap={userLabelMap}
            onDismiss={receiptActions.dismiss} dismissing={receiptActions.dismissingId === entry.id} />)}</section>}
        <h1 className="text-2xl font-medium">Decision history</h1>
      </>} />
      <InboxRunHistory companyId={selectedCompanyId} userId={userId} />
    </section>;
  }
  const counts = { decisions: 0, problems: 0, updates: 0 };
  for (const item of currentItems) counts[needsYouSection(item)]++;
  const summarySections = (Object.keys(counts) as NeedsYouSection[]).filter(section => counts[section] > 0);
  const summaryContent = feed.data && !waitingOpen && summarySections.length > 0 ? (
    <span data-needs-you-summary>
      {summarySections.map((section, index) => {
        const label = NEEDS_YOU_SECTIONS[section].title.toLocaleLowerCase();
        return <span key={section}>{index ? " · " : ""}{counts[section]} {counts[section] === 1 ? label.slice(0, -1) : label}</span>;
      })}
    </span>
  ) : null;

  const sectionHeading = (section: NeedsYouSection) => <h2 className="text-base font-medium" data-needs-you-section={section}>
    {NEEDS_YOU_SECTIONS[section].title}
  </h2>;
  const mobileActiveTab = isMobile && reviewPanelOpen
    ? reviewTabs.tabs.find(tab => tab.id === reviewTabs.activeTabId) ?? reviewTabs.tabs[0] ?? null
    : null;
  const mobileActiveItem = mobileActiveTab
    ? pendingItems.find(entry => entry.id === mobileActiveTab.payload.itemId) ?? null
    : null;
  const mobileActiveArtifact = mobileActiveTab && mobileActiveItem
    ? needsYouTabArtifact(mobileActiveItem, mobileActiveTab.payload)
    : null;

  const baseThreeColumnGroups = groups.map(([label, items]) => ({
    label: groupBy === "type" ? NEEDS_YOU_SECTIONS[label as NeedsYouSection].title : label,
    items,
  }));
  const threeColumnGroups = archivedView && snoozedItems.length > 0
    ? [
        ...baseThreeColumnGroups.map((group) =>
          !group.label && group.items.length > 0 ? { ...group, label: "Archived" } : group,
        ),
        { label: "Snoozed", items: snoozedItems },
      ]
    : baseThreeColumnGroups;
  const threeColumnItems = threeColumnGroups.flatMap((group) => group.items);
  const threeColumnSelectedIndex = threeColumnItems.findIndex((item) => item.id === selectedCardId);
  const threeColumnCurrentIndex = Math.max(threeColumnSelectedIndex, 0);

  const showMore = currentItems.length > renderLimit
    ? <Button variant="outline" onClick={() => setRenderLimit((value) => value + 40)}>Show more decisions</Button>
    : null;
  return <LayoutGroup id="coordinator-decisions"><section ref={sectionRef}
    className={cn(
      "coordinator-needs-you w-full",
      threeColumn ? "flex h-full min-h-0 flex-col gap-3" : "space-y-6",
    )}
    aria-label="Inbox"
    data-three-column={threeColumn ? "true" : undefined}
    data-shortcut-hints={cmdHeld ? "cmd" : undefined}
    data-shortcut-platform={isMac ? "mac" : "other"}>
    {!threeColumn && archivedView ? <div className="flex items-center gap-2"><Button asChild variant="ghost" size="icon-sm"><Link to={viewHref(null)} replace aria-label="Back to Needs You"><ArrowLeft className="size-4" /></Link></Button><h1 className="text-2xl font-medium">Archived</h1></div> : null}
    <div className="shrink-0 space-y-2" data-inbox-folders>
      <div data-canonical-toolbar="inbox" className="design-page-toolbar" role="toolbar" aria-label="Decisions controls">
        {threeColumn ? folderDropdown : folderNav}
        <div className="design-toolbar-actions">
          <ToolbarSearch expandable query={query} onQueryChange={setQuery} label="Search decisions" placeholder="Search…" />
          <CoordinatorNeedsYouSortPopover sortOrder={sortOrder} onSortOrderChange={updateSortOrder} prioritizationActive={prioritizationActive}
            onResetPrioritization={resetPrioritization} resettingPrioritization={resettingPrioritization} />
          {threeColumn ? (
            <CoordinatorNeedsYouGroupPopover groupBy={groupBy} onGroupByChange={updateGroupBy} />
          ) : null}
          <div className="design-toolbar-filter">
            <CoordinatorNeedsYouFiltersPopover
              agentFilter={agentFilter}
              onAgentChange={chooseAgent}
              agents={agentQuery.data ?? EMPTY_AGENTS}
              projectFilter={projectFilter}
              onProjectChange={chooseProject}
              projects={projects}
              assignee={assignee}
              assigneeOptions={assigneeOptions}
              onAssigneeChange={chooseAssignee}
              assigneeDisabled={awaitingEveryone}
              showAssigneeFilter={!waitingOpen && Boolean(assignee)}
              showGroupFilter={!threeColumn}
              groupBy={groupBy}
              onGroupByChange={updateGroupBy}
              onClear={clearAllFilters}
            />
          </div>
          {!threeColumn ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" data-attention-view-menu>View<ChevronDown className="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" collisionPadding={8} className="w-(--sz-260px)">
                <DropdownMenuLabel>View</DropdownMenuLabel>
                <DropdownMenuItem asChild><Link to={viewHref("archived")} replace>Archived{viewCounts.archived ? ` · ${viewCounts.archived}` : ""}</Link></DropdownMenuItem>
                <DropdownMenuItem asChild><Link to={folderHref("history")} onClick={(event) => { if (isPlainPrimaryClick(event)) resetFolderSearch(); }}>Decision history</Link></DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {threeColumn && threeColumnItems.length > 0 ? (
            <div className="hidden items-center gap-1 border-l border-border/60 pl-2 text-xs text-muted-foreground md:flex" data-decision-paginator="">
              <span className="px-1 tabular-nums">
                {threeColumnCurrentIndex + 1} of {threeColumnItems.length}
              </span>
              <Button
                size="icon-sm"
                variant="ghost"
                data-toolbar-icon-bare=""
                aria-label="Previous decision"
                disabled={threeColumnCurrentIndex <= 0}
                onClick={() => setSelectedCardId(threeColumnItems[threeColumnCurrentIndex - 1].id)}
              >
                <ChevronLeft className="size-4" />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                data-toolbar-icon-bare=""
                aria-label="Next decision"
                disabled={threeColumnCurrentIndex >= threeColumnItems.length - 1}
                onClick={() => setSelectedCardId(threeColumnItems[threeColumnCurrentIndex + 1].id)}
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
      </div>
      {activeFolder?.description && <p className="text-sm text-muted-foreground">{activeFolder.description}</p>}
    </div>
    {!threeColumn && summaryContent ? <p className="text-sm text-muted-foreground">{summaryContent}</p> : null}
    {feedWaiting ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Loading decisions…</p> : null}
    {feedView.kind === "error" ? <QueryErrorState error={feedView.error} onRetry={feedView.retry} /> : null}
    {!feedWaiting && feedView.kind !== "error" && (threeColumn ? threeColumnItems.length === 0 : currentItems.length === 0) && (
      !threeColumn && (staleItems.length || snoozedItems.length)
        ? <p className="py-8 text-center text-sm text-muted-foreground">{staleItems.length ? "No current cards. Stale cards are below." : "No archived cards. Snoozed cards are below."}</p>
        : <EmptyState placement="upper" message={pendingItems.length ? "No open decisions match these filters." : waitingOpen ? "Nothing is waiting." : view === "mine" && feed.data?.waitingCount ? `You’re caught up. ${feed.data.waitingCount} ${feed.data.waitingCount === 1 ? "item is" : "items are"} waiting.` : EMPTY_VIEW_TEXT[view]} />
    )}
    {threeColumn ? (
      <DecisionInboxColumns
        key={viewScopeKey}
        groups={threeColumnGroups}
        selectedId={selectedCardId}
        select={setSelectedCardId}
        renderCard={renderCard}
        settlingIds={settlingIds}
        more={showMore}
        agentMap={agentMap}
      />
    ) : <>
    {groups.map(([label, items], index) => <div key={label} className="space-y-3" role={groupBy === "type" ? "group" : undefined} aria-label={groupBy === "type" ? NEEDS_YOU_SECTIONS[label as NeedsYouSection].title : undefined}>
      {groupBy === "type" ? index > 0 ? sectionHeading(label as NeedsYouSection) : null : label ? <h2 className="text-sm font-medium text-muted-foreground">{label}</h2> : null}
      <InboxLimitCards items={items} renderCard={renderCard} />
    </div>)}
    {showMore}
    </>}
    {!threeColumn ? (
      <>
        <AttentionStaleGroup items={staleItems} open={staleOpen} onToggle={() => setStaleOpen(open => !open)} onWithdrawAll={closeActions.withdrawAll}
          busy={closeActions.bulkPending} currentUserId={userId} userLabelMap={userLabelMap} titleOf={coordinatorCardTitle}>
          <InboxLimitCards items={staleItems} renderCard={renderCard} />
        </AttentionStaleGroup>
        {/* Snoozed by you: each card says when it comes back (PAP-749 plan §3). */}
        <AttentionSnoozedGroup count={snoozedItems.length} open={snoozedOpen} onToggle={() => setSnoozedOpen(open => !open)}>
          <InboxLimitCards items={snoozedItems} renderCard={renderCard} />
        </AttentionSnoozedGroup>
      </>
    ) : null}
    <Sheet open={isMobile && reviewPanelOpen} onOpenChange={(open) => { if (!open) setReviewPanelOpen(false); }}>
      <SheetContent
        side="bottom"
        className="max-h-(--sz-85dvh) gap-0 overflow-hidden p-0 pb-(--sz-safe-bottom)"
        data-testid="mobile-coordinator-review-sheet"
      >
        <SheetHeader className="border-b border-border px-4 py-3 pr-10">
          <SheetTitle className="truncate text-sm">{mobileActiveTab?.label ?? "Review"}</SheetTitle>
        </SheetHeader>
        {reviewTabs.tabs.length > 1 ? (
          <div className="flex items-center gap-1 overflow-x-auto border-b border-border px-4 py-2" role="tablist" aria-label="Open review artifacts">
            {reviewTabs.tabs.map((tab) => {
              const selected = tab.id === mobileActiveTab?.id;
              return (
                <div key={tab.id} className="inline-flex shrink-0 items-center rounded-md border border-border">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => selectReviewTab(tab.id)}
                    className={cn(
                      "px-2.5 py-1 text-xs",
                      selected ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.label}
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${tab.label}`}
                    onClick={() => closeReviewTab(tab.id)}
                    className="px-1.5 py-1 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {mobileActiveTab && mobileActiveItem && mobileActiveArtifact ? (
            <CoordinatorReviewPanel
              key={mobileActiveTab.id}
              companyId={selectedCompanyId}
              item={mobileActiveItem}
              artifact={mobileActiveArtifact}
              agentMap={agentMap}
              currentUserId={userId}
              userLabelMap={userLabelMap}
              onOpenTask={(href) => {
                setReviewPanelOpen(false);
                navigate(href);
              }}
              onResolved={() => {
                closeReviewTab(mobileActiveTab.id);
                if (reviewTabs.tabs.length <= 1) setReviewPanelOpen(false);
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">This is no longer waiting on you.</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  </section></LayoutGroup>;
}
