import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { describeError } from "../api/errors";
import { useSelectedHeartbeatRun } from "../hooks/useSelectedHeartbeatRun";
import { grokBotApi } from "@/api/grokBot";
import { GROK_BOT_APPROVAL_GUIDANCE } from "@/components/GrokBotWorkSummary";
import { DuetRunDetailPickup } from "./agent-detail/DuetRunDetailPickup";
import { isDuetRun } from "@/lib/duet-run";
import { DuetReplacementLink } from "./agent-detail/DuetReplacementLink";
import { PrimaryAgentCrownButton } from "@/components/primary-agent/PrimaryAgentPresentation";
import { AiConnectionPoolRunDetails } from "@/components/ai-connections/AiConnectionPoolRunDetails";
import { findManagedAiHarnessForAgent } from "@/components/ai-connections/managed-harness";
import { AppLogo } from "@/pages/apps/AppLogo";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { ProviderFailureNotice } from "@/components/ProviderFailureNotice";
import {
  AI_PROVIDER_PLUGIN_HARNESSES,
  agentHarnessType,
  aiRuntimeConnectionBindingSchema,
  readProviderFailure,
  runFailureMessage,
  type AiRuntimeConnectionBinding,
} from "@paperclipai/shared";
import { AgentConnectionInstructions } from "@/features/connections/ConnectionInstructions";
import type { AgentInstructionCandidate, AgentInstructionsBundle } from "@paperclipai/shared";
import { InstructionHistory } from "../components/InstructionHistory";
import { SleepingZs } from "../components/onboarding/SleepingZs";
import { AgentCharacter } from "../components/AgentCharacter";
import { characterStateForAgent } from "@paperclipai/shared";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useParams, useNavigate, useLocation, Link, Navigate, useBeforeUnload, type NavigateFunction } from "@/lib/router";
import { MinichatTrigger } from "@/components/minichat/MinichatTrigger";
import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  agentsApi,
  type ClaudeLoginResult,
  type AgentPermissionUpdate,
} from "../api/agents";
import { KeysTab } from "./agent-detail/KeysTab";
export { KeysTab };
import { builtInAgentsApi, type BuiltInManagedResourceKind } from "../api/builtInAgents";
import { heartbeatsApi } from "../api/heartbeats";
import { runCancellationLabel } from "../lib/run-cancellation-label";
import { stopFailedNativeRun } from "../lib/native-run-stop";
import { ApiError } from "../api/client";
import { activityApi } from "../api/activity";
import { accessApi } from "../api/access";
import { issuesApi } from "../api/issues";
import { usePanel } from "../context/PanelContext";
import { useSidebar } from "../context/SidebarContext";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useToastActions } from "../context/ToastContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentDetailQueryKey,
  fetchAgentDetailWithAliases,
} from "../lib/agent-detail-query";
import {
  consumeRunObservedLive,
  isTerminalRunStatus,
  markRunObservedLive,
} from "../lib/heartbeat-run-cache";
import { copyTextToClipboard } from "../lib/clipboard";
import { AgentSkillsTab } from "./agent-skills/AgentSkillsTab";
import { AgentConfigForm } from "../components/AgentConfigForm";
import { agentDisplayAdapterType, getAdapterDisplay } from "../adapters/adapter-display-registry";
import { adapterLabels, roleLabels, help } from "../components/agent-config-primitives";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useAdapterCapabilities } from "@/adapters/use-adapter-capabilities";
import {
  AgentInstructionFileView,
  classifyInstructionFile,
  isSvgInstructionFile,
  preloadMarkdownEditor,
  type InstructionViewMode,
} from "./agent-detail/AgentInstructionFileView";
import { assetsApi } from "../api/assets";
import { StatusBadge } from "../components/StatusBadge";
import { AgentPausePill, AgentLifecycleStatus, keyCreationBlockReasonFor, useAgentLifecycleStatus } from "../components/AgentLifecycleStatus";
import { MarkdownBody } from "../components/MarkdownBody";
import { CopyText } from "../components/CopyText";
import { IssueRow } from "../components/IssueRow";
import { TaskSummaryList } from "../components/TaskSummaryList";
import { useDesignSandbox } from "../context/DesignSandboxContext";
import { StatusGlyph } from "../components/StatusGlyph";
import { MembershipAction } from "../components/MembershipAction";
import { StarToggle } from "../components/StarToggle";
import { Identity } from "../components/Identity";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, queryViewKind, useQueryView } from "../components/QueryView";
import { AgentActionButtons } from "../components/AgentActionButtons";
import { InlineBanner } from "../components/InlineBanner";
import { BuiltInBundlePanel } from "../components/BuiltInBundlePanel";
import { ConfigureBuiltInAgentModal } from "../components/ConfigureBuiltInAgentModal";
import { TrustPresetSection } from "../components/TrustPresetSection";
import { AgentProjectAccessSettings } from "../components/AgentProjectAccessSettings";
import {
  AgentOverviewTeamsRow,
  AgentPermissionsTeamsSection,
} from "../components/teams/PrincipalTeamMemberships";
import { FileTree, buildFileTree } from "../components/FileTree";
import { ScrollToBottom } from "../components/ScrollToBottom";
import { SourceResolvedFoldCallout } from "../components/SourceResolvedFoldCallout";
import { SourceResolvedFoldBadge } from "../components/SourceResolvedFoldBadge";
import { readSourceResolvedWatchdogFold } from "../lib/source-resolved-watchdog-fold";
import { indexRecoveredRetryRuns } from "../lib/recovered-retry-runs";
import { RecoveredAttemptNotice, RecoveredRetryDisclosure } from "../components/RecoveredRetryDisclosure";
import { formatCents, formatDate, relativeTime, formatTokens, visibleRunCostUsd, visibleRunTokenTotal, hasUnavailableProviderAccounting, supportsRawProviderTrace } from "../lib/utils";
import { cn } from "../lib/utils";
import { getRunSnapshotIssueId, invocationSourceLabel, runInvocationSource } from "../lib/heartbeat-runs";
import { ProviderLimitMessage } from "../components/ProviderLimitMessage";
import { RunRetryDetails } from "../components/RunRetryDetails";
import { Button } from "@/components/ui/button";
import { AuditFeed } from "./audit/AuditFeed";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Paperclip,
  CheckCircle2,
  XCircle,
  Clock,
  Timer,
  Loader2,
  Slash,
  RotateCcw,
  Plus,
  Eye,
  Copy,
  CodeXml,
  ChevronRight,
  ChevronDown,
  ArrowLeft,
  ArrowUpRight,
  HelpCircle,
  FolderOpen,
  AlertTriangle,
  History as HistoryIcon,
  Activity as ActivityIcon,
  PlayCircle,
  ReceiptText,
  Gauge,
  Pencil,
  Trash2,
} from "lucide-react";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { AgentToolsTab } from "./AgentToolsTab";
import { AgentChannelsPanel } from "../components/chat/AgentChannelsPanel";
import {
  isUuidLike,
  type Agent,
  type AgentDetail as AgentDetailRecord,
  type HeartbeatRun,
  type AgentRuntimeState,
  type Issue,
  type LiveEvent,
  isResponsibleUserDenialCode,
  responsibleUserLabel,
} from "@paperclipai/shared";
import { ResponsibleUserDenialNotice } from "../components/ResponsibleUserDenialNotice";
import { RunWorkspaceRecoverySurface } from "../components/RunWorkspaceRecoverySurface";
import { RunnerInspector } from "../components/RunnerInspector";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import {
  ProviderTraceStatusBadge,
  runRequestedProviderTrace,
} from "../components/ProviderTraceStatusBadge";
import { buildPermissionsForTrustPreset, getTrustPreset } from "../lib/trust-policy-ui";
import { agentRouteRef } from "../lib/utils";
import { syncAgentRouteAfterRename } from "./agent-detail/agent-route";
import { InstructionsBundleSettings } from "./agent-detail/InstructionsBundleSettings";
import { AgentAllowedConnectors } from "./agent-detail/AgentAllowedConnectors";
import { AgentAuditTab } from "./AgentAuditTab";
import { AgentDirectReports } from "./agent-detail/AgentDirectReports";
import { instructionFileDateLabel } from "./agent-detail/instruction-file-date";
import { indexInstructionFiles } from "./agent-detail/instruction-file-index";
import { AgentConfigSaveBar } from "./agent-detail/AgentConfigSaveBar";
import { markdownFileName } from "./agent-detail/markdown-file-name";
import { AgentReportingManager } from "./agent-detail/AgentReportingManager";
import { AgentChip, AgentMetricTile, AgentPanel, AgentSectionHeading } from "../components/agent-detail/AgentPanels";
import { AgentHistoryDialog } from "./agent-detail/AgentHistoryDialog";
import {
  AGENT_DETAIL_HEARTBEATS_LIMIT, OVERVIEW_RECENT_TASKS_LIMIT,
  agentDetailBoardAccessQueryOptions,
  agentDetailBuiltInAgentsQueryOptions,
  agentDetailCompanyAgentsQueryOptions,
  agentDetailHeartbeatsQueryOptions,
  agentOverviewActivitySummaryQueryOptions,
  agentOverviewCompanySkillsCacheQueryOptions,
  agentOverviewCompanySkillsListCacheQueryOptions,
  agentOverviewRecentIssuesQueryOptions,
  agentOverviewSkillsSnapshotQueryOptions,
  resolveAgentDetailQueryGates,
  selectAgentOverviewRecentIssues,
  selectAgentOverviewSkillNames,
} from "./agent-detail/overview-queries";
import { experimentalSettingsQueryOptions } from "./records/records-queries";
import {
  isAgentDetailReadinessGateEnabled,
  resolveAgentDetailPageContentReady,
  resolveInitialInstructionEntryFile,
  resolvePromptsTabPageContentReady,
} from "./agent-detail/agent-detail-readiness";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { agentRuntimeStateQueryOptions } from "../lib/agent-runtime-state-query";
import { countSince, formatWindowCount } from "./agent-detail/overview-counts";
import { InlineEditor } from "../components/InlineEditor";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
export { syncAgentRouteAfterRename };
import { humanAgentCreatorUserId, resolveAgentCreatorLabel } from "../lib/agent-creator";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { Badge } from "@/components/ui/badge";
import {
  agentDetailHref,
  agentDetailSegment,
  agentDetailViewLabel,
  agentLegacyAuditSection,
  agentScopedAuditHref,
  isAgentAuditView,
  parseAgentDetailView,
  type AgentDetailView,
} from "./agent-detail-navigation";
import { LogViewer } from "../components/run-log/LogViewer";
import { asRecord, asNonEmptyString } from "../components/run-log/RunDetails";

export { LogViewer } from "../components/run-log/LogViewer";
export {
  type RunLogChunk,
  shouldPollRunShellLog,
  buildHeartbeatProgressLogLine,
  heartbeatProgressLogLineKey,
  RunInvocationCard,
} from "../components/run-log/RunDetails";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";

const AgentAdvancedTab = lazy(() => import("./AgentAdvancedTab").then(module => ({ default: module.AgentAdvancedTab })));

const runStatusIcons: Record<string, { icon: typeof CheckCircle2; color: string }> = {
  succeeded: { icon: CheckCircle2, color: uiStyle("text-green-600 dark:text-green-400", "text-success") },
  failed: { icon: XCircle, color: uiStyle("text-red-600 dark:text-red-400", "text-destructive") },
  running: { icon: Loader2, color: uiStyle("text-blue-600 dark:text-blue-400", "text-info") }, // Gallery feedback r1: running = status blue, not cyan.
  queued: { icon: Clock, color: uiStyle("text-yellow-600 dark:text-yellow-400", "text-warning") },
  scheduled_retry: { icon: Clock, color: uiStyle("text-sky-600 dark:text-sky-400", "text-info") },
  timed_out: { icon: Timer, color: uiStyle("text-orange-600 dark:text-orange-400", "text-warning") },
  cancelled: { icon: Slash, color: uiStyle("text-neutral-500 dark:text-neutral-400", "text-muted-foreground") },
};

function formatOrgChainHealthPath(agent: AgentDetailRecord) {
  return agent.orgChainHealth?.fullChain
    .map((entry) => `${entry.name}${entry.status !== "active" && entry.status !== "idle" ? ` (${entry.status})` : ""}`)
    .join(" -> ") ?? agent.name;
}

export const DISCARD_AGENT_CONFIG_CHANGES_MESSAGE = "Discard unsaved agent configuration changes?";

export function confirmAgentConfigNavigation(
  dirty: boolean,
  confirm: (message: string) => boolean = (message) =>
    typeof window === "undefined" || window.confirm(message),
): boolean {
  return !dirty || confirm(DISCARD_AGENT_CONFIG_CHANGES_MESSAGE);
}

export function agentConfigHistoryRestoreDelta(currentIndex: unknown, nextIndex: unknown): number | null {
  if (typeof currentIndex !== "number" || typeof nextIndex !== "number") return null;
  const delta = currentIndex - nextIndex;
  return delta === 0 ? null : delta;
}

export function restoreAgentConfigHistoryEntry(
  history: Pick<History, "go" | "pushState">,
  currentEntry: { index: unknown; state: unknown; url: string },
  nextIndex: unknown,
): boolean {
  const restoreDelta = agentConfigHistoryRestoreDelta(currentEntry.index, nextIndex);
  if (restoreDelta === null) {
    // Some legacy URL-cleanup paths erased React Router's history index. A
    // fresh copy of the guarded entry is the only safe way to return without
    // letting Router consume the unindexed destination and discard the form.
    history.pushState(currentEntry.state, "", currentEntry.url);
    return false;
  }

  history.go(restoreDelta);
  return true;
}

export { agentDetailHref, agentScopedAuditHref, parseAgentDetailView };

function usageNumber(usage: Record<string, unknown> | null, ...keys: string[]) {
  if (!usage) return 0;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function setsEqual<T>(left: Set<T>, right: Set<T>) {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

export function runMetrics(run: HeartbeatRun) {
  const usage = (run.usageJson ?? null) as Record<string, unknown> | null;
  const result = (run.resultJson ?? null) as Record<string, unknown> | null;
  const usageUnavailable = hasUnavailableProviderAccounting(result);
  const input = usageNumber(usage, "inputTokens", "input_tokens");
  const output = usageNumber(usage, "outputTokens", "output_tokens");
  const cached = usageNumber(
    usage,
    "cachedInputTokens",
    "cached_input_tokens",
    "cache_read_input_tokens",
  );
  const cost = visibleRunCostUsd(usage, result);
  const provider = asNonEmptyString(usage?.provider) ?? null;
  const model = asNonEmptyString(usage?.model) ?? null;
  return {
    usageUnavailable,
    input: usageUnavailable ? null : input,
    output: usageUnavailable ? null : output,
    cached: usageUnavailable ? null : cached,
    cost: usageUnavailable ? null : cost,
    totalTokens: usageUnavailable ? null : visibleRunTokenTotal(usage),
    provider,
    model,
  };
}

export function runDetailRefetchIntervalMs(status: HeartbeatRun["status"]): 5000 | 15000 | false {
  if (status === "queued") return 5000;
  if (status === "running") return 15000;
  return false;
}

function hasPendingRunRecovery(run: HeartbeatRun) {
  // A failed attempt can still be shutting down or continuing automatically.
  return (run.status === "failed" || run.status === "timed_out") &&
    ["reconnecting", "retry_scheduled", "finishing", "queued"].includes(run.execution?.phase ?? "");
}

const UNTITLED_AGENT_VIEWS: ReadonlySet<AgentDetailView> = new Set(["overview", "instructions", "budgets"]);

function agentViewDescription(view: AgentDetailView, name: string): string | null {
  switch (view) {
    case "runtime":
      return `How ${name} runs: harness, model and environment.`;
    case "secrets":
      return "Secrets this agent can reach. Values are never shown here.";
    case "permissions":
      return `What ${name} may do without asking, and where.`;
    case "activity":
      return `Everything ${name} did and everything done to ${name}.`;
    case "runs":
      return `Every execution of ${name}, newest first.`;
    case "costs":
      return `What ${name} spent, by model.`;
    default:
      return null;
  }
}

const AI_PROVIDER_PLUGIN_HARNESS_SET = new Set<string>(AI_PROVIDER_PLUGIN_HARNESSES);

export function agentDetailHeaderAiAccountsQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  adapterType: string | null | undefined;
  adapterConfig?: Record<string, unknown> | null;
  aiBinding: AiRuntimeConnectionBinding | undefined;
  isRedirectingToDefaultTab: boolean;
}) {
  const harnessType = input.adapterType ? agentHarnessType(input.adapterType, input.adapterConfig ?? undefined) : null;
  const canMatchManagedHarness = Boolean(
    !input.isRedirectingToDefaultTab
    && input.companyId
    && input.agentId
    && harnessType
    && AI_PROVIDER_PLUGIN_HARNESS_SET.has(harnessType)
    && input.aiBinding
    && (input.aiBinding.mode === "shared" || input.aiBinding.mode === "delegated")
    && input.aiBinding.method === "api_key",
  );
  return aiConnectionsQueryOptions(input.companyId, {
    enabled: canMatchManagedHarness,
  });
}

export function AgentDetail() {
  const { companyPrefix, agentId, tab: urlTab, runId: urlRunId } = useParams<{
    companyPrefix?: string;
    agentId: string;
    tab?: string;
    runId?: string;
  }>();
  const { companies, selectedCompanyId, setSelectedCompanyId } = useCompany();
  const { pushToast } = useToastActions();
  const { closePanel } = usePanel();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const previewPause = import.meta.env.DEV && new URLSearchParams(location.search).get("preview") === "pause";
  const [previewPhase, setPreviewPhase] = useState<"ready" | "pausing" | "paused" | "resuming">("ready");
  const previewPending = previewPhase === "pausing" || previewPhase === "resuming";
  useEffect(() => {
    if (!previewPause || (previewPhase !== "pausing" && previewPhase !== "resuming")) return;
    const timer = window.setTimeout(() => setPreviewPhase(previewPhase === "pausing" ? "paused" : "ready"), 1800);
    return () => window.clearTimeout(timer);
  }, [previewPause, previewPhase]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedLeftAgentIds, setDismissedLeftAgentIds] = useState<Set<string>>(() => new Set());
  const activeView: AgentDetailView = urlRunId ? "run-detail"
    : parseAgentDetailView(urlTab ?? null);
  const legacyAuditSection = !urlRunId ? agentLegacyAuditSection(urlTab ?? null) : null;
  const legacyView = urlRunId
    ? "runs"
    : legacyAuditSection === "runs"
      ? "runs"
      : legacyAuditSection === "activity"
        ? "audit"
        : legacyAuditSection === "costs" || legacyAuditSection === "budgets"
          ? "budget"
          : activeView === "overview"
            ? "dashboard"
            : activeView === "runtime"
              ? "configuration"
              : activeView;
  const {
    isRedirectingToDefaultTab,
    needsOverviewData,
    shouldLoadHeartbeats,
  } = resolveAgentDetailQueryGates({ urlTab, urlRunId, activeView });
  const [configDirty, setConfigDirty] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configSaveVersion, setConfigSaveVersion] = useState(0);
  const onConfigSaved = useCallback(() => setConfigSaveVersion(value => value + 1), []);
  const [pendingLeave, setPendingLeave] = useState<HTMLAnchorElement | null>(null);
  const leaveBypassRef = useRef(false);
  const saveConfigActionRef = useRef<(() => Promise<boolean> | boolean | void) | null>(null);
  const cancelConfigActionRef = useRef<(() => void) | null>(null);
  const { isMobile } = useSidebar();
  const routeAgentRef = agentId ?? "";
  const routeCompanyId = useMemo(() => {
    if (!companyPrefix) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix)?.id ?? null;
  }, [companies, companyPrefix]);
  const lookupCompanyId = routeCompanyId ?? selectedCompanyId ?? undefined;
  const canFetchAgent = routeAgentRef.length > 0 && (isUuidLike(routeAgentRef) || Boolean(lookupCompanyId));
  const setSaveConfigAction = useCallback((fn: (() => Promise<boolean> | boolean | void) | null) => { saveConfigActionRef.current = fn; }, []);
  const setCancelConfigAction = useCallback((fn: (() => void) | null) => { cancelConfigActionRef.current = fn; }, []);
  const prepareAgentNavigation = useCallback(() => {
    if (activeView === "advanced" && configSaving) return false;
    return confirmAgentConfigNavigation(configDirty);
  }, [activeView, configDirty, configSaving]);
  const agentQuery = useQuery<AgentDetailRecord>({
    queryKey: agentDetailQueryKey(routeAgentRef, lookupCompanyId),
    queryFn: () => fetchAgentDetailWithAliases(queryClient, routeAgentRef, lookupCompanyId),
    enabled: canFetchAgent,
    staleTime: AGENT_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const { data: agent, isLoading, error } = agentQuery;
  const agentView = useQueryView(agentQuery);
  const lifecycle = useAgentLifecycleStatus(
    isRedirectingToDefaultTab ? undefined : agent,
    { initialDataUpdatedAt: agentQuery.dataUpdatedAt },
  );
  const resolvedCompanyId = agent?.companyId ?? selectedCompanyId;
  const canonicalAgentRef = agent ? agentRouteRef(agent) : routeAgentRef;
  const handleLegacyTabChange = useCallback((next: string) => {
    if (!prepareAgentNavigation()) return;
    navigate(`/agents/${canonicalAgentRef || routeAgentRef}/${next}`);
  }, [canonicalAgentRef, navigate, prepareAgentNavigation, routeAgentRef]);
  const agentLookupRef = agent?.id ?? routeAgentRef;
  const resolvedAgentId = agent?.id ?? null;
  const { data: boardAccess } = useQuery(agentDetailBoardAccessQueryOptions({ enabled: !isRedirectingToDefaultTab }));
  const canUseProviderTrace =
    boardAccess?.source === "local_implicit" ||
    boardAccess?.isInstanceAdmin === true;
  const membershipsQuery = useResourceMemberships(isRedirectingToDefaultTab ? null : resolvedCompanyId);
  const membershipMutation = useResourceMembershipMutation(resolvedCompanyId);
  const agentMembershipState = resolvedAgentId
    ? resourceMembershipState(membershipsQuery.data, "agent", resolvedAgentId)
    : "joined";

  const { data: experimentalSettings } = useQuery(
    experimentalSettingsQueryOptions({ enabled: !isRedirectingToDefaultTab && !!resolvedCompanyId }),
  );
  const builtInAgentsEnabled = experimentalSettings?.enableBuiltInAgents === true;
  const { data: builtInStates } = useQuery(
    agentDetailBuiltInAgentsQueryOptions({
      companyId: resolvedCompanyId,
      enabled: !isRedirectingToDefaultTab && builtInAgentsEnabled,
    }),
  );
  const builtInState = builtInAgentsEnabled
    ? builtInStates?.find((entry) => entry.agentId === resolvedAgentId) ?? null
    : null;
  const builtInFeatureLabel = builtInState
    ? builtInState.definition.featureKeys
        .map((key) => key.charAt(0).toUpperCase() + key.slice(1))
        .join(", ")
    : "";
  const invalidateBuiltIn = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: queryKeys.builtInAgents.list(resolvedCompanyId!) });
    if (resolvedAgentId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(resolvedAgentId) });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(routeAgentRef) });
  }, [queryClient, resolvedCompanyId, resolvedAgentId, routeAgentRef]);

  const resetBuiltIn = useMutation({
    mutationFn: () => builtInAgentsApi.reset(resolvedCompanyId!, builtInState!.definition.key),
    onSuccess: invalidateBuiltIn,
  });

  const [showBuiltInConfigure, setShowBuiltInConfigure] = useState(false);
  const resetBuiltInResource = useMutation({
    mutationFn: (kind: BuiltInManagedResourceKind) =>
      builtInAgentsApi.reset(resolvedCompanyId!, builtInState!.definition.key, [kind]),
    onSuccess: invalidateBuiltIn,
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "Failed to update bundle resource");
    },
  });
  const runBuiltInRoutine = useMutation({
    mutationFn: (routineKey: string) =>
      builtInAgentsApi.runRoutine(resolvedCompanyId!, builtInState!.definition.key, routineKey),
    onSuccess: invalidateBuiltIn,
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "Failed to run built-in routine");
    },
  });
  const enableBuiltInSchedule = useMutation({
    mutationFn: (routineKey: string) =>
      builtInAgentsApi.enableRoutineSchedule(resolvedCompanyId!, builtInState!.definition.key, routineKey),
    onSuccess: invalidateBuiltIn,
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "Failed to enable routine schedule");
    },
  });
  const disableBuiltInSchedule = useMutation({
    mutationFn: (routineKey: string) =>
      builtInAgentsApi.disableRoutineSchedule(resolvedCompanyId!, builtInState!.definition.key, routineKey),
    onSuccess: invalidateBuiltIn,
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "Failed to disable routine schedule");
    },
  });
  const builtInRoutineActionPending =
    runBuiltInRoutine.isPending
      ? "run"
      : enableBuiltInSchedule.isPending
        ? "enable"
        : disableBuiltInSchedule.isPending
          ? "disable"
          : null;

  const { data: runtimeState } = useQuery(
    agentRuntimeStateQueryOptions({
      agentId: resolvedAgentId,
      fallbackAgentRef: routeAgentRef,
      companyId: resolvedCompanyId,
      enabled: needsOverviewData,
    }),
  );

  const agentAiBinding = useMemo(
    () => aiRuntimeConnectionBindingSchema.safeParse(asRecord(agent?.runtimeConfig)?.aiConnection).data,
    [agent?.runtimeConfig],
  );
  const { data: headerAiAccounts } = useQuery(
    agentDetailHeaderAiAccountsQueryOptions({
      companyId: resolvedCompanyId,
      agentId: resolvedAgentId,
      adapterType: agent?.adapterType,
      adapterConfig: asRecord(agent?.adapterConfig),
      aiBinding: agentAiBinding,
      isRedirectingToDefaultTab,
    }),
  );
  const headerManagedHarness = useMemo(
    () =>
      agent
        ? findManagedAiHarnessForAgent({
            harnessType: agentHarnessType(agent.adapterType, agent.adapterConfig),
            aiConnection: agentAiBinding,
            connections: headerAiAccounts?.connections,
            pluginProviders: headerAiAccounts?.pluginProviders,
          })
        : null,
    [agent, agentAiBinding, headerAiAccounts?.connections, headerAiAccounts?.pluginProviders],
  );

  const heartbeatsQuery = useQuery(
    agentDetailHeartbeatsQueryOptions({
      companyId: resolvedCompanyId,
      agentId: agent?.id,
      enabled: shouldLoadHeartbeats,
    }),
  );
  const { data: heartbeats } = heartbeatsQuery;
  const heartbeatsView = useQueryView(heartbeatsQuery);

  const allIssuesQuery = useQuery(
    agentOverviewRecentIssuesQueryOptions({
      companyId: resolvedCompanyId,
      agentId: resolvedAgentId,
      enabled: needsOverviewData,
    }),
  );
  const { data: allIssues } = allIssuesQuery;
  const allIssuesView = useQueryView(allIssuesQuery);

  const { data: allAgents } = useQuery(
    agentDetailCompanyAgentsQueryOptions({
      companyId: resolvedCompanyId,
      enabled: needsOverviewData,
    }),
  );

  const { data: skillSnapshot } = useQuery(
    agentOverviewSkillsSnapshotQueryOptions({
      companyId: resolvedCompanyId,
      agentId: resolvedAgentId,
      enabled: needsOverviewData,
    }),
  );

  const { data: overviewCompanySkills } = useQuery(
    agentOverviewCompanySkillsCacheQueryOptions({
      companyId: resolvedCompanyId,
    }),
  );

  const { data: overviewCompanySkillsList } = useQuery(
    agentOverviewCompanySkillsListCacheQueryOptions({
      companyId: resolvedCompanyId,
    }),
  );

  const assignedIssues = useMemo(
    () => selectAgentOverviewRecentIssues(allIssues),
    [allIssues],
  );
  const reportsToAgent = (allAgents ?? []).find((a) => a.id === agent?.reportsTo);
  const [historyOpen, setHistoryOpen] = useState(false);
  const headerUpdate = useMutation({
    mutationFn: ({ target, patch }: { target: AgentDetailRecord; patch: Record<string, unknown> }) =>
      agentsApi.update(target.id, patch, resolvedCompanyId ?? undefined),
    onSuccess: (updated, { target }) => {
      if (resolvedCompanyId) queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(resolvedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(target.id) });
      if (!syncAgentRouteAfterRename(queryClient, navigate, target, updated, urlTab ?? "overview")) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(target.id) });
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentRouteRef(target)) });
      }
    },
  });
  const saveHeaderField = async (patch: { name?: string; title?: string | null }) => {
    if (!agent) return;
    if (configDirty || configSaving) {
      setActionError(`Save or discard your unsaved changes before you change the ${patch.name === undefined ? "title" : "name"}.`);
      return;
    }
    setActionError(null);
    try {
      await headerUpdate.mutateAsync({ target: agent, patch });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not save that change");
    }
  };
  const directReports = (allAgents ?? []).filter((a) => a.reportsTo === agent?.id && a.status !== "terminated");
  const overviewSkillNames = useMemo(
    () =>
      selectAgentOverviewSkillNames(
        skillSnapshot,
        overviewCompanySkillsList ?? overviewCompanySkills,
      ),
    [overviewCompanySkills, overviewCompanySkillsList, skillSnapshot],
  );
  const mobileLiveRun = useMemo(
    () => (heartbeats ?? []).find((r) => r.status === "running" || r.status === "queued") ?? null,
    [heartbeats],
  );

  useEffect(() => {
    if (!agent || isRedirectingToDefaultTab) return;
    if (activeView === "advanced" && (configSaving || configDirty)) return;
    if (urlRunId) {
      if (routeAgentRef !== canonicalAgentRef) {
        navigate(`/agents/${canonicalAgentRef}/runs/${urlRunId}`, { replace: true });
      }
      return;
    }
    const canonicalTab = activeView === "run-detail" ? "overview" : activeView;
    if (routeAgentRef !== canonicalAgentRef || urlTab !== agentDetailSegment(canonicalTab)) {
      navigate(`${agentDetailHref(canonicalAgentRef, canonicalTab)}${location.search}`, { replace: true });
      return;
    }
  }, [agent, routeAgentRef, canonicalAgentRef, urlRunId, urlTab, activeView, configSaving, configDirty, navigate, location.search]);

  useEffect(() => {
    if (!agent?.companyId || agent.companyId === selectedCompanyId) return;
    setSelectedCompanyId(agent.companyId, { source: "route_sync" });
  }, [agent?.companyId, selectedCompanyId, setSelectedCompanyId]);

  // Invoke / pause / resume / terminate / duplicate / reset live in the shared
  // AgentActionButtons component. Approval and lifecycle retry stay in the detail header.
  const agentAction = useMutation({
    mutationFn: async (action: "approve" | "retryLifecycle") => {
      if (!agentLookupRef) return Promise.reject(new Error("No agent reference"));
      if (action === "approve") {
        return agentsApi.approve(agentLookupRef, resolvedCompanyId ?? undefined);
      }
      return agentsApi.retryLifecycle(agentLookupRef, resolvedCompanyId ?? undefined);
    },
    onSuccess: (_data, action) => {
      setActionError(null);
      if (action === "retryLifecycle") {
        queryClient.invalidateQueries({ queryKey: [...queryKeys.agents.detail(agentLookupRef), "lifecycle"] });
        return;
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(routeAgentRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentLookupRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.runtimeState(agentLookupRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.taskSessions(agentLookupRef) });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(resolvedCompanyId) });
        if (agent?.id) {
          queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(resolvedCompanyId, agent.id) });
        }
      }
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Action failed");
    },
  });

  const finishSetup = useMutation({
    mutationFn: async () => {
      if (!agent || !resolvedCompanyId) throw new Error("Select an organization to finish setup.");
      if (configDirty && saveConfigActionRef.current) {
        const saved = await Promise.resolve(saveConfigActionRef.current());
        if (saved === false) return null;
      }
      const fresh = await agentsApi.get(agent.id, resolvedCompanyId);
      return agentsApi.hire(resolvedCompanyId, {
        setupAgentId: fresh.id,
        name: fresh.name,
        appearance: fresh.appearance,
        role: fresh.role,
        reportsTo: fresh.reportsTo,
        adapterType: fresh.adapterType,
        adapterConfig: fresh.adapterConfig,
        defaultEnvironmentId: fresh.defaultEnvironmentId,
        runtimeConfig: fresh.runtimeConfig,
        budgetMonthlyCents: fresh.budgetMonthlyCents,
      });
    },
    onSuccess: (response) => {
      if (!response) return;
      setActionError(null);
      queryClient.setQueryData(queryKeys.agents.detail(response.agent.id), response.agent);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(routeAgentRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentLookupRef) });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(resolvedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(resolvedCompanyId) });
      }
      pushToast({
        title: response.agent.status === "pending_approval" ? "Agent submitted for approval" : "Agent ready",
        tone: "success",
      });
    },
    onError: (err) => {
      const message = describeError(err).body;
      setActionError(message);
      pushToast({ title: "Could not finish setup", body: message, tone: "error" });
    },
  });

  const updateIcon = useMutation({
    mutationFn: (icon: string) => agentsApi.update(agentLookupRef, { icon }, resolvedCompanyId ?? undefined),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(routeAgentRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentLookupRef) });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(resolvedCompanyId) });
      }
    },
  });

  const updatePermissions = useMutation({
    mutationFn: (permissions: AgentPermissionUpdate) =>
      agentsApi.updatePermissions(agentLookupRef, permissions, resolvedCompanyId ?? undefined),
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(routeAgentRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentLookupRef) });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(resolvedCompanyId) });
      }
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Failed to update permissions");
    },
  });

  useEffect(() => {
    const crumbs: { label: string; href?: string }[] = [
      { label: "Agents", href: "/agents" },
    ];
    const agentName = agent?.name ?? routeAgentRef ?? "Agent";
    if (activeView === "overview" && !urlRunId) {
      crumbs.push({ label: agentName });
    } else {
      crumbs.push({ label: agentName, href: agentDetailHref(canonicalAgentRef) });
      if (urlRunId) {
        crumbs.push({ label: "Runs", href: agentDetailHref(canonicalAgentRef, "runs") });
        crumbs.push({ label: `Run ${urlRunId.slice(0, 8)}` });
      } else {
        crumbs.push({ label: agentDetailViewLabel(activeView === "run-detail" ? "overview" : activeView) });
      }
    }
    setBreadcrumbs(crumbs);
  }, [setBreadcrumbs, agent, routeAgentRef, canonicalAgentRef, activeView, urlRunId]);

  useEffect(() => {
    closePanel();
    return () => closePanel();
  }, [closePanel]);

  useEffect(() => {
    if (!resolvedAgentId || agentMembershipState !== "joined") return;
    setDismissedLeftAgentIds((current) => {
      if (!current.has(resolvedAgentId)) return current;
      const next = new Set(current);
      next.delete(resolvedAgentId);
      return next;
    });
  }, [resolvedAgentId, agentMembershipState]);

  useBeforeUnload(
    useCallback((event) => {
      if (!configDirty) return;
      event.preventDefault();
      event.returnValue = "";
    }, [configDirty]),
  );

  useEffect(() => {
    if (!configDirty) return;

    function handleDocumentClick(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target && anchor.target !== "_self") return;

      const nextUrl = new URL(anchor.href, window.location.href);
      const currentUrl = new URL(window.location.href);
      if (nextUrl.origin !== currentUrl.origin) return;
      if (
        nextUrl.pathname === currentUrl.pathname &&
        nextUrl.search === currentUrl.search &&
        nextUrl.hash === currentUrl.hash
      ) {
        return;
      }
      if (leaveBypassRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (activeView === "advanced" && configSaving) return;
      setPendingLeave(anchor);
    }

    document.addEventListener("click", handleDocumentClick, true);
    return () => document.removeEventListener("click", handleDocumentClick, true);
  }, [activeView, configDirty, configSaving]);

  useEffect(() => {
    if (!configDirty) return;

    // BrowserRouter updates after popstate. Run first in the capture phase so a
    // rejected Back/Forward navigation can be restored before React Router
    // consumes it and unmounts the route-backed form.
    const currentEntry = {
      index: window.history.state?.idx,
      state: window.history.state,
      url: window.location.href,
    };
    let restoring = false;

    function handlePopState(event: PopStateEvent) {
      if (restoring) {
        restoring = false;
        return;
      }

      if (prepareAgentNavigation()) return;

      event.stopImmediatePropagation();
      restoring = restoreAgentConfigHistoryEntry(window.history, currentEntry, event.state?.idx);
    }

    window.addEventListener("popstate", handlePopState, true);
    return () => window.removeEventListener("popstate", handlePopState, true);
  }, [configDirty, prepareAgentNavigation]);

  usePageContentReady(
    resolveAgentDetailPageContentReady({
      canFetchAgent,
      agentViewKind: agentView.kind,
      agentLoading: isLoading,
      hasAgent: Boolean(agent),
      isRedirectingToDefaultTab,
      activeView,
      overviewIssuesViewKind: allIssuesView.kind,
      overviewHeartbeatsViewKind: heartbeatsView.kind,
    }),
    null,
    {
      enabled: isAgentDetailReadinessGateEnabled({
        routeAgentRef,
        activeView,
        agentViewKind: agentView.kind,
        isRedirectingToDefaultTab,
      }),
    },
  );

  if (isLoading || agentView.kind === "reconnecting") return <PageSkeleton variant="detail" />;
  if (agentView.kind === "error") {
    return <QueryErrorState size="page" error={error} action="load this agent" onRetry={agentView.retry} retrying={agentView.isFetching} />;
  }
  if (!agent) return null;
  if (isRedirectingToDefaultTab) {
    return <Navigate to={`${agentDetailHref(canonicalAgentRef)}${location.search}`} replace />;
  }
  const currentAgent = lifecycle.data && (lifecycle.data.lifecycleVersion ?? 0) >= (agent.lifecycleVersion ?? 0)
    ? { ...agent, ...lifecycle.data } : agent;
  const keyCreationBlockReason = keyCreationBlockReasonFor(currentAgent);
  const isNeedsSetup = keyCreationBlockReason === "setup";
  const isPendingApproval = keyCreationBlockReason === "pending_approval";
  const hasInvalidOrgChain = agent.orgChainHealth?.status === "invalid_org_chain";
  const pausedEscalationWarning = !hasInvalidOrgChain ? agent.orgChainHealth?.escalationWarning ?? null : null;
  const showConfigActionBar = (
    activeView === "runtime" || activeView === "instructions" || activeView === "secrets"
  );
  const showLeftAgentNotice = agentMembershipState === "left" && !dismissedLeftAgentIds.has(agent.id);
  const agentMembershipPending =
    membershipMutation.isPending &&
    membershipMutation.variables?.resourceType === "agent" &&
    membershipMutation.variables.resourceId === agent.id;
  const agentStarred = isStarred(membershipsQuery.data, "agent", agent.id);
  const agentStarPending = agentMembershipPending && membershipMutation.variables?.starred !== undefined;
  const agentJoinLeavePending = agentMembershipPending && membershipMutation.variables?.starred === undefined;

  const pauseState = previewPause ? previewPhase : currentAgent.lifecycleState ?? currentAgent.status;
  const sleeping = pauseState === "paused";
  const characterState = sleeping ? "sleepy" : characterStateForAgent(currentAgent.status);
  const showPausePill = (previewPause || !currentAgent.lifecycleError)
    && (pauseState === "pausing" || pauseState === "paused" || pauseState === "resuming");

  return (
    <div className={cn("agent-settings-content mx-auto max-w-5xl space-y-8", `agent-settings-${activeView}`, showConfigActionBar && "agent-settings-with-save-bar")}>
      {showLeftAgentNotice ? (
        <div className={`flex flex-wrap items-center gap-3 border ${uiStyle("border-yellow-300/35 bg-yellow-300/10 px-3 py-2 text-sm text-yellow-900 dark:text-yellow-100", "border-warning/30 bg-warning-surface px-3 py-2 text-sm text-warning")}`}>
          <p className="min-w-0 flex-1">
            You left this agent. It no longer appears in your sidebar.
          </p>
          <MembershipAction
            compact
            state="left"
            pending={agentJoinLeavePending}
            pendingState={agentJoinLeavePending ? membershipMutation.variables?.state : null}
            resourceName={agent.name}
            onJoin={() => membershipMutation.mutate({
              resourceType: "agent",
              resourceId: agent.id,
              resourceName: agent.name,
              state: "joined",
            })}
            onLeave={() => membershipMutation.mutate({
              resourceType: "agent",
              resourceId: agent.id,
              resourceName: agent.name,
              state: "left",
            })}
          />
          <button
            type="button"
            className={uiStyle("h-6 w-6 shrink-0 text-yellow-900/70 hover:text-yellow-900 dark:text-yellow-100/70 dark:hover:text-yellow-100", "h-6 w-6 shrink-0 text-warning hover:text-foreground")}
            aria-label="Dismiss agent membership notice"
            onClick={() => setDismissedLeftAgentIds((current) => new Set(current).add(agent.id))}
          >
            ×
          </button>
        </div>
      ) : null}
      {pausedEscalationWarning ? (
        <div className={`flex items-start gap-3 border ${uiStyle("border-amber-300/35 bg-amber-300/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-100", "border-warning/30 bg-warning-surface px-3 py-2 text-sm text-warning")}`}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">Escalation path is paused</p>
            <p className={uiStyle("text-amber-900/90 dark:text-amber-100/90", "text-warning")}>{pausedEscalationWarning}</p>
          </div>
        </div>
      ) : null}
      {hasInvalidOrgChain ? (
        <div className={`flex items-start gap-3 border ${uiStyle("border-amber-300/35 bg-amber-300/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-100", "border-warning/30 bg-warning-surface px-3 py-2 text-sm text-warning")}`}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">Invalid reporting chain</p>
            <p className={uiStyle("text-amber-900/90 dark:text-amber-100/90", "text-warning")}>
              {agent.name} cannot accept tasks or start runs until its reporting chain is repaired.
            </p>
            <p className={`break-words font-mono text-xs ${uiStyle("text-amber-900/80 dark:text-amber-100/80", "text-warning")}`}>
              {formatOrgChainHealthPath(agent)}
            </p>
            {agent.orgChainHealth?.repairGuidance ? (
              <p className={uiStyle("text-amber-900/85 dark:text-amber-100/85", "text-warning")}>{agent.orgChainHealth.repairGuidance}</p>
            ) : (
              <p className={uiStyle("text-amber-900/85 dark:text-amber-100/85", "text-warning")}>
                Assign this agent to an active manager/root, or explicitly pause or terminate the affected agent/subtree.
              </p>
            )}
          </div>
        </div>
      ) : null}
      {/* Header */}
      <header className="agent-character-header flex items-center gap-2">
        <div role="img" aria-label={`${agent.name} avatar`} className="relative shrink-0">
          <AgentCharacter agent={agent} state={characterState === "rest" ? "idle" : characterState} size={128} className="agent-header-character" transitionStates trackingScope="page" followCursor />
          {sleeping && !agent.appearance?.customAvatarAssetId && <SleepingZs />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <InlineEditor
              as="h1"
              value={agent.name}
              fitContent
              placeholder="Agent name"
              className="min-w-0 truncate text-2xl font-semibold leading-8 text-foreground"
              onSave={(name) => saveHeaderField({ name })}
            />
            <PrimaryAgentCrownButton agent={agent} />
            <AgentPausePill state={showPausePill ? pauseState : undefined} />
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2 text-sm leading-5 text-muted-foreground">
            <Link
              to={agentDetailHref(canonicalAgentRef, "runtime")}
              aria-label={`Open ${headerManagedHarness?.label ?? getAdapterDisplay(agentDisplayAdapterType(agent)).label} harness settings`}
              className="flex shrink-0 items-center gap-1 rounded-sm no-underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {headerManagedHarness ? (
                <AppLogo
                  name={headerManagedHarness.label}
                  brandKey={headerManagedHarness.slug}
                  logoUrl={headerManagedHarness.logoUrl}
                  darkLogoUrl={headerManagedHarness.darkLogoUrl}
                  size={16}
                  compact
                />
              ) : agent.adapterType === "claude_local" || agent.adapterType === "codex_local"
                ? <img src={`/brands/${agent.adapterType === "claude_local" ? "claude" : "codex"}-color.svg`} className="-ml-0.5 size-4" alt="" />
                : null}
              <span>{headerManagedHarness?.label ?? getAdapterDisplay(agentDisplayAdapterType(agent)).label}</span>
            </Link>
            <span aria-hidden="true">•</span>
            <InlineEditor
              fitContent
              value={agent.title ?? ""}
              nullable
              placeholder={roleLabels[agent.role] ?? agent.role}
              className="agent-header-custom-title min-w-0 truncate text-sm leading-5 text-muted-foreground"
              onSave={(title) => saveHeaderField({ title: title || null })}
            />
          </div>
          <AgentLifecycleStatus
            agent={currentAgent}
            refreshError={lifecycle.isError}
            onRetry={() => agentAction.mutate("retryLifecycle")}
            retryPending={agentAction.isPending}
          />
        </div>
        {previewPause ? (
          <Button
            variant="outline"
            disabled={previewPending}
            onClick={() => setPreviewPhase(previewPhase === "paused" ? "resuming" : "pausing")}
          >
            {previewPhase === "paused" || previewPhase === "resuming" ? "Preview resume" : "Preview pause"}
          </Button>
        ) : <AgentActionButtons
          agent={currentAgent}
          companyId={resolvedCompanyId}
          assignLabel="New task"
          size="default"
          assignIcon={Paperclip}
          showChat
          showStatus={false}
          workActionsInMenu
          menuItems={[{ label: "Agent history", icon: HistoryIcon, onSelect: () => setHistoryOpen(true) }]}
          actionsDisabled={agentAction.isPending || (activeView === "advanced" && configSaving)}
          workActionsDisabled={hasInvalidOrgChain}
          workActionsDisabledReason="Repair this agent's reporting chain before assigning tasks or starting runs"
          hasPendingNavigationChanges={configDirty}
          onBeforeNavigate={prepareAgentNavigation}
          onActionError={setActionError}
          onTerminateSuccess={() => navigate("/agents/all", { replace: true })}
          hideTerminate={Boolean(builtInState)}
          pauseConfirm={
            builtInState
              ? {
                  title: `Pause the ${builtInState.definition.displayName}?`,
                  description: (
                    <>
                      {builtInFeatureLabel} depends on this agent. While paused,{" "}
                      {builtInFeatureLabel.toLowerCase()} generation is skipped and the{" "}
                      {builtInFeatureLabel} page shows a warning.
                    </>
                  ),
                }
              : undefined
          }
        >
          {mobileLiveRun && (
            <Link
              to={`/agents/${canonicalAgentRef}/runs/${mobileLiveRun.id}`}
              className={`sm:hidden flex items-center gap-1.5 px-2 py-0.5 rounded-full ${uiStyle("bg-blue-500/10 hover:bg-blue-500/20", "bg-info-surface hover:bg-selected")} transition-colors no-underline`}
            >
              <span className="relative flex h-2 w-2">
                <span className={`animate-pulse absolute inline-flex h-full w-full rounded-full ${uiStyle("bg-blue-400", "bg-interactive")} opacity-75`} />
                <span className={uiStyle("relative inline-flex rounded-full h-2 w-2 bg-blue-500", "relative inline-flex rounded-full h-2 w-2 bg-interactive")} />
              </span>
              <span className={`text-(length:--text-micro) font-medium ${uiStyle("text-blue-600 dark:text-blue-400", "text-info")}`}>Live</span>
            </Link>
          )}
        </AgentActionButtons>}
        <MinichatTrigger
          context={{
            kind: "agent_config",
            kindLabel: "Agent config",
            entityTitle: agent.name,
            entityId: agent.id,
            pageUrl: `${location.pathname}${location.search}`,
            defaultAgentId: agent.id,
            defaultAgentReason: "This agent",
            params: [
              { label: "Agent", value: agent.name },
              {
                label: "Tab",
                value: activeView === "run-detail" ? "Run detail" : agentDetailViewLabel(activeView),
              },
              {
                label: "Adapter",
                value: headerManagedHarness?.label ?? getAdapterDisplay(agentDisplayAdapterType(agent)).label,
                mono: true,
              },
              { label: "Status", value: agent.status },
            ],
          }}
        />
      </header>
      <AgentHistoryDialog agent={agent} companyId={resolvedCompanyId ?? undefined} open={historyOpen} onOpenChange={setHistoryOpen} />
      <AlertDialog open={pendingLeave !== null} onOpenChange={(open) => (open ? undefined : setPendingLeave(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes to {agent.name}&rsquo;s {activeView === "runtime" ? "harness settings" : activeView === "secrets" ? "secrets and variables" : activeView === "advanced" ? "configuration" : "instructions"}. If you continue, they&rsquo;ll be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:justify-between">
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              className={`bg-destructive ${uiStyle("text-white", "text-destructive-foreground")} hover:bg-destructive/90`}
              onClick={() => {
                const anchor = pendingLeave;
                setPendingLeave(null);
                cancelConfigActionRef.current?.();
                if (!anchor) return;
                leaveBypassRef.current = true;
                try {
                  anchor.click();
                } finally {
                  leaveBypassRef.current = false;
                }
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {builtInState && (
        <InlineBanner
          tone="info"
          title="Built-in agent"
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={() => resetBuiltIn.mutate()}
              disabled={resetBuiltIn.isPending}
            >
              {resetBuiltIn.isPending ? "Resetting…" : "Reset to defaults"}
            </Button>
          }
        >
          Ships with Paperclip and powers <strong>{builtInFeatureLabel}</strong>. Configure it like
          any agent — model, instructions, budget. It can be paused but not deleted; pausing it
          pauses {builtInFeatureLabel}.
        </InlineBanner>
      )}

      {builtInState?.definition.bundle && (
        <BuiltInBundlePanel
          state={builtInState}
          agentRef={canonicalAgentRef}
          onConfigure={() => setShowBuiltInConfigure(true)}
          onResetResource={(kind) => resetBuiltInResource.mutate(kind)}
          onRunRoutine={(routineKey) => runBuiltInRoutine.mutate(routineKey)}
          onEnableSchedule={(routineKey) => enableBuiltInSchedule.mutate(routineKey)}
          onDisableSchedule={(routineKey) => disableBuiltInSchedule.mutate(routineKey)}
          resettingResource={resetBuiltInResource.isPending ? resetBuiltInResource.variables ?? null : null}
          routineActionPending={builtInRoutineActionPending}
        />
      )}

      {builtInState && resolvedCompanyId && (
        <ConfigureBuiltInAgentModal
          companyId={resolvedCompanyId}
          state={builtInState}
          open={showBuiltInConfigure}
          onOpenChange={setShowBuiltInConfigure}
          onConfigured={() => {
            setShowBuiltInConfigure(false);
            invalidateBuiltIn();
          }}
        />
      )}

      {actionError && <p className="text-sm text-destructive">{actionError}</p>}
      {isNeedsSetup && (
        <InlineBanner
          tone="info"
          title="Finish agent setup"
          actions={
            activeView === "runtime" ? (
              <Button
                size="sm"
                onClick={() => finishSetup.mutate()}
                disabled={finishSetup.isPending || configSaving}
              >
                {finishSetup.isPending ? "Finishing…" : "Finish setup"}
              </Button>
            ) : (
              <Button variant="outline" size="sm" asChild>
                <Link to={`/agents/${canonicalAgentRef}/runtime`}>
                  Configure harness
                </Link>
              </Button>
            )
          }
        >
          This agent is paused until setup is finished. Review its harness settings below, then finish setup to activate it.
        </InlineBanner>
      )}
      {isPendingApproval && (
        <div className={`flex flex-wrap items-center gap-3 rounded-md border ${uiStyle("border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-400/40 dark:bg-amber-950/30 dark:text-amber-200", "border-warning/30 bg-warning-surface px-3 py-2 text-sm text-warning")}`}>
          <span>This agent is awaiting approval. It can run once approved.</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => agentAction.mutate("approve")}
            disabled={agentAction.isPending}
          >
            <CheckCircle2 className="h-3.5 w-3.5 sm:mr-1" />
            <span>Approve agent</span>
          </Button>
        </div>
      )}

      {activeView !== "run-detail" && activeView !== "channels" && !UNTITLED_AGENT_VIEWS.has(activeView) ? (
        <div className="mb-4 space-y-1">
          <h2 className="text-lg font-semibold text-foreground">{agentDetailViewLabel(activeView)}</h2>
          {agentViewDescription(activeView, agent.name) ? (
            <p className="text-sm text-muted-foreground">{agentViewDescription(activeView, agent.name)}</p>
          ) : null}
        </div>
      ) : null}

      {/* View content */}
      {isAgentAuditView(activeView) && resolvedCompanyId ? (
        <AgentAuditTab agent={agent} companyId={resolvedCompanyId} section={activeView} />
      ) : null}

      {activeView === "overview" && (
        <AgentOverview
          agent={agent}
          runs={heartbeats ?? []}
          assignedIssues={assignedIssues}
          runtimeState={runtimeState}
          reportsToAgent={reportsToAgent}
          directReportCount={directReports.length}
          directReports={directReports}
          skillNames={overviewSkillNames}
          agentRouteId={canonicalAgentRef}
        />
      )}

      {activeView === "instructions" && (
        <div><PromptsTab
          agent={agent}
          companyId={resolvedCompanyId ?? undefined}
          showSaveNotice={false}
          onSaved={onConfigSaved}
          onDirtyChange={setConfigDirty}
          onSaveActionChange={setSaveConfigAction}
          onCancelActionChange={setCancelConfigAction}
          onSavingChange={setConfigSaving}
        />
        {resolvedCompanyId && <AgentConnectionInstructions companyId={resolvedCompanyId} agentId={agent.id} />}
        </div>
      )}

      {activeView === "runtime" && (
        <div>
          <ConfigurationTab
            agent={agent}
            companyId={resolvedCompanyId ?? undefined}
            onDirtyChange={setConfigDirty}
            onSaveActionChange={setSaveConfigAction}
            onCancelActionChange={setCancelConfigAction}
            onSavingChange={setConfigSaving}
            onSaved={onConfigSaved}
            updatePermissions={updatePermissions}
            canConfigureProviderTrace={canUseProviderTrace}
            content="runtime"
            hidePromptTemplate
            hideInstructionsFile
          />
        </div>
      )}

      {activeView === "secrets" && (
        <div>
          <ConfigurationTab
            agent={agent}
            companyId={resolvedCompanyId ?? undefined}
            onDirtyChange={setConfigDirty}
            onSaveActionChange={setSaveConfigAction}
            onCancelActionChange={setCancelConfigAction}
            onSavingChange={setConfigSaving}
            onSaved={onConfigSaved}
            updatePermissions={updatePermissions}
            content="secrets"
          />
        </div>
      )}

      {activeView === "skills" && (
        <AgentSkillsTab
          agent={agent}
          companyId={resolvedCompanyId ?? undefined}
        />
      )}

      {activeView === "tools" && resolvedCompanyId && (
        <AgentToolsTab agent={agent} companyId={resolvedCompanyId} />
      )}

      {activeView === "channels" && resolvedCompanyId && (
        <AgentChannelsPanel agentId={agent.id} companyId={resolvedCompanyId} />
      )}

      {activeView === "permissions" && (
        <div>
          <ConfigurationTab
            agent={agent}
            companyId={resolvedCompanyId ?? undefined}
            onDirtyChange={setConfigDirty}
            onSaveActionChange={setSaveConfigAction}
            onCancelActionChange={setCancelConfigAction}
            onSavingChange={setConfigSaving}
            onSaved={onConfigSaved}
            updatePermissions={updatePermissions}
            content="permissions"
          />
        </div>
      )}

      {activeView === "api-keys" && (
        <div className="max-w-3xl">
          <KeysTab
            agentId={agent.id}
            companyId={resolvedCompanyId ?? undefined}
            keyCreationBlockReason={keyCreationBlockReason}
            setupHref={`/agents/${canonicalAgentRef}/runtime`}
          />
        </div>
      )}

      {activeView === "revisions" && (
        <AgentRevisionsTab agent={agent} companyId={resolvedCompanyId ?? undefined} />
      )}

      {activeView === "advanced" && (
        <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">Loading configuration…</p>}>
          <AgentAdvancedTab key={agent.id} agent={agent} onDirtyChange={setConfigDirty} onSavingChange={setConfigSaving}
            onSaved={updated => {
              const nextRef = agentRouteRef(updated);
              const currentKey = [...queryKeys.agents.detail(routeAgentRef), lookupCompanyId ?? null];
              void queryClient.cancelQueries({ queryKey: currentKey, exact: true });
              queryClient.setQueryData(currentKey, { ...agent, ...updated });
              queryClient.setQueryData([...queryKeys.agents.detail(nextRef), lookupCompanyId ?? null], { ...agent, ...updated });
              if (nextRef !== routeAgentRef) navigate(`/agents/${nextRef}/advanced`, { replace: true });
            }} />
        </Suspense>
      )}

      {activeView === "run-detail" && (
        <RunsTab
          runs={heartbeats ?? []}
          companyId={resolvedCompanyId!}
          agentId={agent.id}
          agentRouteId={canonicalAgentRef}
          selectedRunId={urlRunId ?? null}
          adapterType={agent.adapterType}
          adapterConfig={agent.adapterConfig}
        />
      )}

      {showConfigActionBar && <AgentConfigSaveBar key={`${agent.id}-${activeView}`} dirty={configDirty} saving={configSaving} savedVersion={configSaveVersion}
        onDiscard={() => cancelConfigActionRef.current?.()}
        onSave={() => { Promise.resolve(saveConfigActionRef.current?.()).catch(() => {}); }} />}


    </div>
  );
}

/* ---- Helper components ---- */

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground text-xs">{label}</span>
      <div className="flex items-center gap-1">{children}</div>
    </div>
  );
}

export type LatestRunIssue = { id: string; title: string; status: string; identifier?: string | null };

/**
 * Resolve the Live Run section's two navigation destinations and the task (if
 * any) the run works on. The run→task link lives in the run's context snapshot
 * (`issueId`, falling back to `taskId` for older snapshots); the `HeartbeatRun`
 * itself doesn't carry the issue id. The heading always links to the run detail
 * page; the running row links to the task detail page when the snapshot resolves
 * to a known issue, otherwise falls back to the run detail page (pure timer
 * heartbeats or an issue that can't be resolved).
 */
export function resolveLatestRunNavigation(
  run: Pick<HeartbeatRun, "id" | "contextSnapshot">,
  agentId: string,
  issuesById: Map<string, LatestRunIssue>,
): { task: LatestRunIssue | undefined; runHref: string; rowHref: string } {
  const issueId = getRunSnapshotIssueId(run);
  const task = issueId ? issuesById.get(issueId) : undefined;
  const runHref = `/agents/${agentId}/runs/${run.id}`;
  const rowHref = task ? `/issues/${task.identifier ?? task.id}` : runHref;
  return { task, runHref, rowHref };
}

function LatestRunCard({
  runs,
  agentId,
  issuesById,
}: {
  runs: HeartbeatRun[];
  agentId: string;
  issuesById: Map<string, LatestRunIssue>;
}) {
  const sorted = useMemo(
    () =>
      [...runs].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      ),
    [runs]
  );

  const liveRun = sorted.find((r) => r.status === "running" || r.status === "queued");
  const run = liveRun ?? sorted[0];

  // The assigned-issues list this card resolves against is bounded (server page
  // limit), so a live run can reference a valid issue that isn't on the loaded
  // page. When the snapshot points at an issue we don't already have, fetch it
  // directly so the running row always links to the task rather than falling
  // back to run metadata. `enabled` keeps this a no-op for the common case.
  const snapshotIssueId = run ? getRunSnapshotIssueId(run) : undefined;
  const needsFallbackFetch = !!snapshotIssueId && !issuesById.has(snapshotIssueId);
  const { data: fallbackIssue } = useQuery({
    queryKey: queryKeys.issues.detail(snapshotIssueId ?? "__none__"),
    queryFn: () => issuesApi.get(snapshotIssueId as string),
    enabled: needsFallbackFetch,
    staleTime: 30_000,
  });

  const summaryRaw = run
    ? run.resultJson
      ? String((run.resultJson as Record<string, unknown>).summary ?? (run.resultJson as Record<string, unknown>).result ?? "")
      : run.error ?? ""
    : "";

  // Extract a clean 2-3 line excerpt: first non-empty, non-header, non-list-mark lines
  const summary = useMemo(() => {
    if (!summaryRaw) return "";
    const lines = summaryRaw
      .replace(/^#{1,6}\s+/gm, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("---") && !l.startsWith("|") && !l.startsWith("```") && !/^[-*>]/.test(l) && !/^\d+\./.test(l));
    const excerpt: string[] = [];
    let chars = 0;
    for (const line of lines) {
      if (excerpt.length >= 3 || chars + line.length > 280) break;
      excerpt.push(line);
      chars += line.length;
    }
    return excerpt.join(" ");
  }, [summaryRaw]);

  if (!run) return null;

  const source = runInvocationSource(run);
  const isLive = run.status === "running" || run.status === "queued";
  // Fold any directly-fetched fallback issue into the lookup, keyed by the same
  // snapshot id used to resolve the row so it hits regardless of id-vs-slug.
  const effectiveIssuesById =
    fallbackIssue && snapshotIssueId
      ? new Map(issuesById).set(snapshotIssueId, {
          id: fallbackIssue.id,
          title: fallbackIssue.title,
          status: fallbackIssue.status,
          identifier: fallbackIssue.identifier,
        })
      : issuesById;
  const { task, runHref, rowHref } = resolveLatestRunNavigation(run, agentId, effectiveIssuesById);
  const statusInfo = runStatusIcons[run.status] ?? { icon: Clock, color: uiStyle("text-neutral-400", "text-muted-foreground") };
  const StatusIcon = statusInfo.icon;

  return (
    <div className="space-y-3">
      <div className="flex w-full items-center justify-between">
        <Link
          to={runHref}
          className="no-underline"
        >
          <h3 className="flex items-center gap-2 text-sm font-medium transition-colors hover:text-foreground">
            {isLive && (
              <span className="relative flex h-2 w-2">
                <span className={`animate-pulse absolute inline-flex h-full w-full rounded-full ${uiStyle("bg-blue-400", "bg-interactive")} opacity-75`} />
                <span className={uiStyle("relative inline-flex rounded-full h-2 w-2 bg-blue-500", "relative inline-flex rounded-full h-2 w-2 bg-interactive")} />
              </span>
            )}
            <span>{isLive ? "Live Run" : "Latest Run"}</span>
            <span className="font-mono text-xs font-normal text-muted-foreground">
              &middot; {run.id.slice(0, 8)}
            </span>
          </h3>
        </Link>
      </div>

      <Link
        to={rowHref}
        className={cn(
          "block border rounded-lg p-4 space-y-2 w-full no-underline transition-colors hover:bg-muted/50 cursor-pointer",
          isLive ? uiStyle("border-blue-500/30 shadow-(--shadow-extract-14)", "border-info/30 shadow-(--shadow-extract-14)") : "border-border"
        )}
      >
        <div className="flex items-center gap-2">
          <StatusIcon className={cn("h-3.5 w-3.5", statusInfo.color, run.status === "running" && "animate-spin")} />
          <StatusBadge status={run.status} />
          {task ? (
            <>
              <StatusGlyph status={task.status} size="sm" />
              <span className="font-mono text-xs text-muted-foreground">
                {task.identifier ?? task.id.slice(0, 8)}
              </span>
              <span className={cn("truncate text-xs", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
            </>
          ) : (
            <>
              <span className="font-mono text-xs text-muted-foreground">{run.id.slice(0, 8)}</span>
              <Badge variant="ghost" className={cn(
                "px-1.5 text-(length:--text-nano)",
                source === "timer" ? uiStyle("bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300", "bg-info-surface text-info")
                  : source === "assignment" ? uiStyle("bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300", "bg-review-surface text-review")
                  : source === "on_demand" ? uiStyle("bg-cyan-100 text-cyan-700 dark:bg-cyan-900/50 dark:text-cyan-300", "bg-info-surface text-info")
                  : "bg-muted text-muted-foreground"
              )}>
                {invocationSourceLabel(source)}
              </Badge>
            </>
          )}
          <span className="ml-auto text-xs text-muted-foreground">{relativeTime(run.createdAt)}</span>
        </div>

        {summary && (
          <div className="overflow-hidden max-h-16">
            <MarkdownBody className="[&>*:first-child]:mt-0 [&>*:last-child]:mb-0">{summary}</MarkdownBody>
          </div>
        )}
      </Link>
    </div>
  );
}

/* ---- Agent Overview ---- */

export function AgentOverview({
  agent,
  runs,
  assignedIssues,
  directReports = [],
  skillNames,
}: {
  agent: AgentDetailRecord;
  runs: HeartbeatRun[];
  assignedIssues: Issue[];
  runtimeState?: AgentRuntimeState;
  reportsToAgent?: Agent;
  directReportCount: number;
  directReports?: Agent[];
  skillNames: string[];
  agentRouteId: string;
}) {
  const agentRef = agentRouteRef(agent);
  const { openNewIssue } = useDialogActions();
  const taskSuggestions = [
    "Research a topic and summarize the key findings",
    "Create a step-by-step plan for a project",
    "Review a document and suggest improvements",
  ];
  const hasHumanCreator = Boolean(humanAgentCreatorUserId(agent.createdByUserId));
  const userDirectory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(agent.companyId),
    queryFn: () => accessApi.listUserDirectory(agent.companyId),
    enabled: hasHumanCreator,
  });
  const creatorLabel = resolveAgentCreatorLabel(agent.createdByUserId, userDirectory.data?.users);
  const creatorFailed = hasHumanCreator && queryViewKind(userDirectory) === "error";
  const activitySummary = useQuery(
    agentOverviewActivitySummaryQueryOptions({
      companyId: agent.companyId,
      agentId: agent.id,
      enabled: true,
    }),
  );
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  const activityThisWeek = {
    count: activitySummary.data?.count ?? 0,
    atLeast: Boolean(activitySummary.data?.capped),
  };
  const runsThisWeek = countSince(runs, weekAgo, AGENT_DETAIL_HEARTBEATS_LIMIT);
  const recentFailures = countSince(runs, twoDaysAgo, AGENT_DETAIL_HEARTBEATS_LIMIT, (run) => run.status === "failed");
  const budget = agent.budgetMonthlyCents ?? 0;
  const spent = agent.spentMonthlyCents ?? 0;
  const budgetPercent = budget > 0 ? Math.round((spent / budget) * 100) : null;
  return (
    <div className="flex flex-col gap-(--agent-detail-band-gap)">
      <div className="grid grid-cols-1 gap-(--agent-detail-module-gap) sm:grid-cols-2 lg:grid-cols-4">
        <AgentMetricTile
          icon={ActivityIcon}
          value={activitySummary.isLoading ? "–" : formatWindowCount(activityThisWeek)}
          label="Activity"
          description="Events this week"
          to={agentDetailHref(agentRef, "activity")}
        />
        <AgentMetricTile
          icon={PlayCircle}
          value={formatWindowCount(runsThisWeek)}
          label="Runs"
          description={`${formatWindowCount(recentFailures)} failed in the last 2 days`}
          to={agentDetailHref(agentRef, "runs")}
        />
        <AgentMetricTile
          icon={ReceiptText}
          value={formatCents(spent)}
          label="Costs"
          description="Month to date"
          to={agentDetailHref(agentRef, "costs")}
        />
        <AgentMetricTile
          icon={Gauge}
          value={budgetPercent === null ? "–" : `${budgetPercent}%`}
          label="Budget used"
          description={budgetPercent === null ? "No monthly budget set" : `of ${formatCents(budget)} this month`}
          to={agentDetailHref(agentRef, "budgets")}
        />
        <AgentPanel title="Profile" className="min-h-(--agent-detail-tile-min-h) sm:col-span-2" aria-label="Profile"
          meta={<span className={creatorFailed ? "text-destructive" : undefined}>
            {creatorFailed ? "Could not load creator" : creatorLabel ? `Created by ${creatorLabel} · ${formatDate(agent.createdAt)}` : `Created ${formatDate(agent.createdAt)}`}
          </span>}>
          <div className="flex flex-col pb-3">
            <AgentReportingManager key={agent.id} agent={agent} />
            {directReports.length > 0 && <div className="flex flex-col gap-1.5 px-(--agent-detail-module-inset) py-1.5 text-sm">
              <span className="text-muted-foreground">Direct reports:</span>
              <AgentDirectReports reports={directReports} />
            </div>}
            <AgentOverviewTeamsRow
              companyId={agent.companyId}
              agentId={agent.id}
              isLowTrust={getTrustPreset(agent.permissions) === "low_trust_review"}
            />

          </div>
        </AgentPanel>
        <AgentPanel
          title="Skills"
          meta={<span>{skillNames.length} enabled</span>}
          className="min-h-(--agent-detail-tile-min-h) sm:col-span-2"
          aria-label="Skills"
        >
          <div className="flex flex-wrap gap-1.5 px-(--agent-detail-module-inset) pt-1 pb-(--agent-detail-module-inset)">
            {skillNames.map((name) => <AgentChip key={name} className="h-7 px-2">{name}</AgentChip>)}
            <Link to={agentDetailHref(agentRef, "skills")} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1 text-sm text-muted-foreground no-underline transition-colors hover:bg-accent hover:text-foreground">
              Explore skills <ArrowUpRight className="size-3.5" aria-hidden />
            </Link>
          </div>
        </AgentPanel>
      </div>

      <section className="flex flex-col gap-3" aria-label="Recent tasks">
        <AgentSectionHeading
          title="Recent tasks"
          action={
            <Link to={`/issues?participantAgentId=${agent.id}`} className="text-xs text-muted-foreground no-underline transition-colors hover:text-foreground">
              See all tasks
            </Link>
          }
        />
        {assignedIssues.length === 0 ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">Start with a suggested task</p>
            <ul className="overflow-hidden rounded-lg border border-border bg-(--agent-detail-tile) divide-y divide-dashed divide-border" aria-label="Suggested tasks">
              {taskSuggestions.map((title) => (
                <li key={title}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 px-4 py-4 text-left text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => openNewIssue({ title, assigneeAgentId: agent.id })}
                  >
                    <Paperclip className="size-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">{title}</span>
                    <ChevronRight className="size-4 shrink-0" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-(--agent-detail-tile)">
            <TaskSummaryList issues={assignedIssues.slice(0, OVERVIEW_RECENT_TASKS_LIMIT)} />
          </div>
        )}
      </section>
    </div>
  );
}

/* ---- Agent Configure Page ---- */

export function AgentRevisionsTab({
  agent,
  companyId,
}: {
  agent: AgentDetailRecord;
  companyId?: string;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const { data: configRevisions } = useQuery({
    queryKey: queryKeys.agents.configRevisions(agent.id),
    queryFn: () => agentsApi.listConfigRevisions(agent.id, companyId),
  });

  const rollbackConfig = useMutation({
    mutationFn: (revisionId: string) => agentsApi.rollbackConfigRevision(agent.id, revisionId, companyId),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(agent.id) });
      if (!syncAgentRouteAfterRename(queryClient, navigate, agent, updated, "revisions")) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) });
      }
    },
  });

  return (
    <div className="max-w-3xl space-y-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium">Configuration Revisions</h3>
        <span className="text-xs text-muted-foreground">{configRevisions?.length ?? 0} total</span>
      </div>
      {(configRevisions ?? []).length === 0 ? (
        <p className="text-sm text-muted-foreground">No configuration revisions yet.</p>
      ) : (
        <div className="space-y-2">
          {(configRevisions ?? []).map((revision) => (
            <div key={revision.id} className="space-y-2 rounded-md border border-border p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-muted-foreground">
                  <span className="font-mono">{revision.id.slice(0, 8)}</span>
                  <span className="mx-1">·</span>
                  <span>{formatDate(revision.createdAt)}</span>
                  <span className="mx-1">·</span>
                  <span>{revision.source}</span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => rollbackConfig.mutate(revision.id)}
                  disabled={rollbackConfig.isPending}
                >
                  Restore
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Changed: {revision.changedKeys.length > 0 ? revision.changedKeys.join(", ") : "no tracked changes"}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---- Configuration Tab ---- */

export function ConfigurationTab({
  agent,
  companyId,
  onDirtyChange,
  onSaveActionChange,
  onCancelActionChange,
  onSavingChange,
  onSaved,
  updatePermissions,
  hidePromptTemplate,
  hideInstructionsFile,
  content = "runtime",
  canConfigureProviderTrace = false,
}: {
  agent: AgentDetailRecord;
  companyId?: string;
  onDirtyChange: (dirty: boolean) => void;
  onSaveActionChange: (save: (() => void) | null) => void;
  onCancelActionChange: (cancel: (() => void) | null) => void;
  onSavingChange: (saving: boolean) => void;
  onSaved?: () => void;
  updatePermissions: { mutate: (permissions: AgentPermissionUpdate) => void; isPending: boolean };
  hidePromptTemplate?: boolean;
  hideInstructionsFile?: boolean;
  content?: "runtime" | "permissions" | "secrets";
  canConfigureProviderTrace?: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { tab: urlTab } = useParams<{ tab?: string }>();
  const { pushToast } = useToastActions();
  const [awaitingRefreshAfterSave, setAwaitingRefreshAfterSave] = useState(false);
  const lastAgentRef = useRef(agent);

  const catalogProvider = agent.adapterType === "paperclip_runner" ? String(agent.adapterConfig.provider ?? "codex") : undefined;
  const isAwsAgentCoreRuntime =
    catalogProvider === "aws_agentcore" &&
    (agent.adapterConfig.agentCoreMode === "runtime" ||
      (typeof agent.adapterConfig.runtimeArn === "string" &&
        agent.adapterConfig.runtimeArn.trim().length > 0 &&
        !(
          typeof agent.adapterConfig.agentCoreProfileId === "string" &&
          agent.adapterConfig.agentCoreProfileId.trim().length > 0
        )));
  const { data: adapterModels } = useQuery({
    queryKey:
      companyId
        ? queryKeys.agents.adapterModels(companyId, agent.adapterType, null, catalogProvider)
        : ["agents", "none", "adapter-models", agent.adapterType],
    queryFn: () => agentsApi.adapterModels(companyId!, agent.adapterType, { provider: catalogProvider }),
    enabled:
      Boolean(companyId) &&
      content === "runtime" &&
      !isAwsAgentCoreRuntime &&
      !["openai_dot", "grok_bot", "claude_duet", "muse", "azure_foundry"].includes(catalogProvider ?? ""),
  });

  const lowTrustSelected = getTrustPreset(agent.permissions) === "low_trust_review";

  const { data: boundaryProjects, isLoading: boundaryProjectsLoading } = useQuery({
    ...companyProjectsQuery(companyId ?? ""),
    enabled: Boolean(companyId && lowTrustSelected) && content === "permissions",
  });

  const { data: boundaryIssues, isLoading: boundaryIssuesLoading } = useQuery({
    queryKey: companyId
      ? [...queryKeys.issues.list(companyId), "low-trust-boundary-candidates"]
      : ["issues", "__low-trust-disabled"],
    queryFn: () => issuesApi.list(companyId!, { limit: 100, sortField: "updated", sortDir: "desc" }),
    enabled: Boolean(companyId && lowTrustSelected) && content === "permissions",
  });

  const boundaryProjectCandidates = useMemo(
    () =>
      (boundaryProjects ?? []).map((project) => ({
        id: project.id,
        label: project.name,
        description: project.description,
        icon: project.icon,
        color: project.color,
        visibility: project.visibility,
      })),
    [boundaryProjects],
  );

  const boundaryIssueCandidates = useMemo(
    () =>
      (boundaryIssues ?? []).map((issue) => ({
        id: issue.id,
        label: `${issue.identifier ?? issue.id.slice(0, 8)} · ${issue.title}`,
      })),
    [boundaryIssues],
  );

  const updateAgent = useMutation({
    mutationFn: ({ target, patch }: { target: AgentDetailRecord; patch: Record<string, unknown> }) =>
      agentsApi.update(target.id, patch, target.companyId),
    onMutate: () => {
      setAwaitingRefreshAfterSave(true);
    },
    onSuccess: (updated, { target }) => {
      if (lastAgentRef.current.id === target.id) onSaved?.();
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(target.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(target.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(target.companyId) });
      if (lastAgentRef.current.id !== target.id
        || !syncAgentRouteAfterRename(queryClient, navigate, target, updated, urlTab ?? content)) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(target.urlKey) });
      }
      pushToast({ title: "Agent saved", tone: updated.configurationWarnings?.length ? "warn" : "success",
        body: updated.configurationWarnings?.map(warning => warning.message).join("\n") });
    },
    onError: (err) => {
      setAwaitingRefreshAfterSave(false);
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Could not save agent";
      pushToast({ title: "Save failed", body: message, tone: "error" });
    },
  });

  useEffect(() => {
    if (awaitingRefreshAfterSave && agent !== lastAgentRef.current) {
      setAwaitingRefreshAfterSave(false);
    }
    lastAgentRef.current = agent;
  }, [agent, awaitingRefreshAfterSave]);
  const isConfigSaving = content !== "permissions" && (updateAgent.isPending || awaitingRefreshAfterSave);

  useEffect(() => {
    onSavingChange(isConfigSaving);
  }, [onSavingChange, isConfigSaving]);

  useEffect(() => {
    if (content !== "permissions") return;
    onDirtyChange(false);
    onSaveActionChange(null);
    onCancelActionChange(null);
  }, [content, onCancelActionChange, onDirtyChange, onSaveActionChange]);

  const canCreateAgents = Boolean(agent.permissions?.canCreateAgents);
  const canCreateSkills = agent.permissions?.canCreateSkills !== false;
  const canManageRecordDatabases = Boolean(agent.permissions?.canManageRecordDatabases);
  const isLowTrust = getTrustPreset(agent.permissions) === "low_trust_review";
  const canAssignTasks = Boolean(agent.access?.canAssignTasks);
  const canConfigureAgentHostCommands = Boolean(agent.access?.canConfigureAgentHostCommands);
  const canRetryTasks = Boolean(agent.access?.canRetryTasks);
  const { data: boardAccess } = useQuery(agentDetailBoardAccessQueryOptions());
  const canManageInstanceGrants =
    boardAccess?.source === "local_implicit" || boardAccess?.isInstanceAdmin === true;
  const taskAssignSource = agent.access?.taskAssignSource ?? "none";
  const taskAssignLocked = agent.role === "ceo" || canCreateAgents;
  const taskAssignHint =
    taskAssignSource === "ceo_role"
      ? "Enabled automatically for CEO agents."
      : taskAssignSource === "agent_creator"
        ? "Enabled automatically while this agent can create new agents."
        : taskAssignSource === "explicit_grant"
          ? "Enabled via explicit organization permission grant."
          : taskAssignSource === "simple_default"
            ? "Enabled by simple organization-wide task assignment defaults."
            : "Disabled unless explicitly granted.";

  return (
    <div className={cn("agent-settings-form", content === "permissions" ? "flex flex-col gap-(--agent-detail-module-gap)" : "space-y-6")}>
      {content !== "permissions" ? <AgentConfigForm
        mode="edit"
        agent={agent}
        onSave={(patch) => updateAgent.mutateAsync({ target: agent, patch })}
        isSaving={isConfigSaving}
        adapterModels={adapterModels}
        onDirtyChange={onDirtyChange}
        onSaveActionChange={onSaveActionChange}
        onCancelActionChange={onCancelActionChange}
        hideInlineSave
        hidePromptTemplate={hidePromptTemplate}
        hideInstructionsFile={hideInstructionsFile}
        content={content === "runtime" ? "configuration" : "secrets"}
        sectionLayout="panels"
        environmentVariablesPlacement={content === "secrets" ? "secrets" : "configuration"}
        compactTestFeedback
        sectionOrder={["adapter", "configuration", "environment", "environment-variables"]}
        hiddenSections={["identity", "run-policy"]}
        sectionTitles={{ adapter: "", configuration: "", environment: "" }}
        canConfigureProviderTrace={canConfigureProviderTrace}
      /> : null}

      {content === "permissions" ? <TrustPresetSection
        layout="cards"
        aside={companyId ? <AgentAllowedConnectors agentId={agent.id} companyId={companyId} /> : null}
        projectAccessEditor={<AgentProjectAccessSettings agent={agent} />}
        permissions={agent.permissions}
        disabled={updatePermissions.isPending}
        companyId={companyId}
        projectCandidates={boundaryProjectCandidates}
        issueCandidates={boundaryIssueCandidates}
        candidatesLoading={boundaryProjectsLoading || boundaryIssuesLoading}
        onChange={(nextPermissions) =>
          updatePermissions.mutate({
            canCreateAgents,
            canCreateSkills,
            canAssignTasks,
            ...buildPermissionsForTrustPreset(nextPermissions, nextPermissions.trustPreset === "low_trust_review" ? "low_trust_review" : "standard"),
          })
        }
      /> : null}

      {content === "permissions" && companyId ? (
        <AgentPermissionsTeamsSection
          companyId={companyId}
          agentId={agent.id}
          agentName={agent.name}
          isLowTrust={isLowTrust}
        />
      ) : null}

      {content === "permissions" ? <AgentPanel title="Capabilities" aria-label="Capabilities">
        <div className="flex flex-col pb-3">
          <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
            <div className="space-y-1">
              <div>Can create new agents</div>
              <p className="text-xs text-muted-foreground">
                Lets this agent create or hire agents. This also grants task assignment authority.
              </p>
            </div>
            <ToggleSwitch
              aria-label={uiRefresh ? "Can create new agents" : undefined}
              checked={canCreateAgents}
              onCheckedChange={() =>
                updatePermissions.mutate({
                  canCreateAgents: !canCreateAgents,
                  canCreateSkills,
                  canManageRecordDatabases,
                  canAssignTasks: !canCreateAgents ? true : canAssignTasks,
                })
              }
              disabled={updatePermissions.isPending}
            />
          </div>
          <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
            <div className="space-y-1">
              <div>Can create/import skills</div>
              <p className="text-xs text-muted-foreground">
                Lets this agent install, import, create, and scan organization skills without creating agents.
              </p>
            </div>
            <ToggleSwitch
              aria-label={uiRefresh ? "Can create/import skills" : undefined}
              checked={canCreateSkills}
              onCheckedChange={() =>
                updatePermissions.mutate({
                  canCreateAgents,
                  canCreateSkills: !canCreateSkills,
                  canManageRecordDatabases,
                  canAssignTasks,
                })
              }
              disabled={updatePermissions.isPending}
            />
          </div>
          {isLowTrust ? (
            <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
              <div className="space-y-1">
                <div>Can edit database schemas &amp; create databases</div>
                <p className="text-xs text-muted-foreground">
                  Off by default for low-trust agents. Lets this agent create private record databases and edit schemas on private databases it can manage, without opening them to standard-trust agents.
                </p>
              </div>
              <ToggleSwitch
                aria-label="Can edit database schemas & create databases"
                checked={canManageRecordDatabases}
                onCheckedChange={() =>
                  updatePermissions.mutate({
                    canCreateAgents,
                    canCreateSkills,
                    canManageRecordDatabases: !canManageRecordDatabases,
                    canAssignTasks,
                  })
                }
                disabled={updatePermissions.isPending}
              />
            </div>
          ) : null}
          <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
            <div className="space-y-1">
              <div>Can assign tasks</div>
              <p className="text-xs text-muted-foreground">
                {taskAssignHint}
              </p>
            </div>
            <ToggleSwitch
              aria-label={uiRefresh ? "Can assign tasks" : undefined}
              checked={canAssignTasks}
              onCheckedChange={() =>
                updatePermissions.mutate({
                  canCreateAgents,
                  canCreateSkills,
                  canManageRecordDatabases,
                  canAssignTasks: !canAssignTasks,
                })
              }
              disabled={updatePermissions.isPending || taskAssignLocked}
            />
          </div>
          <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
            <div className="space-y-1">
              <div>Can configure any agent, host commands included</div>
              <p className="text-xs text-muted-foreground">
                {canManageInstanceGrants
                  ? "Lets this agent change any agent's settings in this company, including commands, arguments, environment and workspace commands that run on the server. Off unless you turn it on here."
                  : "Lets this agent change any agent's settings, including commands that run on the server. Only an instance admin can change this."}
              </p>
            </div>
            <ToggleSwitch
              aria-label="Can configure any agent, host commands included"
              checked={canConfigureAgentHostCommands}
              onCheckedChange={() =>
                updatePermissions.mutate({
                  canCreateAgents,
                  canCreateSkills,
                  canAssignTasks,
                  canConfigureAgentHostCommands: !canConfigureAgentHostCommands,
                })
              }
              disabled={updatePermissions.isPending || !canManageInstanceGrants}
            />
          </div>
          <div className="flex min-h-11 items-center justify-between gap-4 px-(--agent-detail-module-inset) py-2 text-sm">
            <div className="space-y-1">
              <div>Can press Retry on tasks</div>
              <p className="text-xs text-muted-foreground">
                {canManageInstanceGrants
                  ? "Lets this agent press Retry on a stopped task, as you. Your access applies, at most 3 times per task a day. Chat tasks stay yours."
                  : "Lets this agent press Retry on a stopped task, as the person who turned this on. Only an instance admin can change this."}
              </p>
            </div>
            <ToggleSwitch
              aria-label="Can press Retry on tasks"
              checked={canRetryTasks}
              onCheckedChange={() =>
                updatePermissions.mutate({
                  canCreateAgents,
                  canCreateSkills,
                  canAssignTasks,
                  canRetryTasks: !canRetryTasks,
                })
              }
              disabled={updatePermissions.isPending || !canManageInstanceGrants}
            />
          </div>
        </div>
      </AgentPanel> : null}
    </div>
  );
}

/* ---- Prompts Tab ---- */

function readAgentFileConflict(error: unknown): { path: string; currentHash: string | null } | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body && typeof error.body === "object"
    ? (error.body as { code?: unknown; details?: unknown })
    : null;
  const details = body?.details && typeof body.details === "object"
    ? (body.details as { code?: unknown; path?: unknown; currentHash?: unknown })
    : null;
  const code = typeof details?.code === "string"
    ? details.code
    : typeof body?.code === "string"
      ? body.code
      : null;
  if (code !== "AGENT_FILE_CONFLICT") return null;
  const path = typeof details?.path === "string" ? details.path : null;
  const currentHash = typeof details?.currentHash === "string"
    ? details.currentHash
    : details?.currentHash === null
      ? null
      : undefined;
  if (!path || currentHash === undefined) return null;
  return { path, currentHash };
}

export function PromptsTab({
  agent,
  companyId,
  onDirtyChange,
  onSaveActionChange,
  onCancelActionChange,
  onSavingChange,
  showSaveNotice = true,
  onSaved,
}: {
  showSaveNotice?: boolean;
  onSaved?: () => void;
  agent: Agent;
  companyId?: string;
  onDirtyChange: (dirty: boolean) => void;
  onSaveActionChange: (save: (() => void) | null) => void;
  onCancelActionChange: (cancel: (() => void) | null) => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { selectedCompanyId } = useCompany();
  const { isMobile } = useSidebar();
  const initialEntryFile = useMemo(
    () => resolveInitialInstructionEntryFile(asRecord(agent.adapterConfig)),
    [agent.adapterConfig],
  );
  const [selectedFileState, setSelectedFileState] = useState<{
    agentId: string;
    path: string;
    explicit: boolean;
  }>(() => ({
    agentId: agent.id,
    path: initialEntryFile,
    explicit: false,
  }));
  const selectedFile = selectedFileState.agentId === agent.id ? selectedFileState.path : initialEntryFile;
  const hasExplicitFileSelection = selectedFileState.agentId === agent.id && selectedFileState.explicit;
  const [instructionMode, setInstructionMode] = useState<InstructionViewMode>("raw");
  const [showFilePanel, setShowFilePanel] = useState(false);
  const [draft, setDraft] = useState<{ path: string; content: string } | null>(null);
  const draftBaseRevisionRef = useRef<string | null | undefined>(undefined);
  const draftBaseHashRef = useRef<string | null | undefined>(undefined);
  const [candidateRunId, setCandidateRunId] = useState<string | null>(null);
  const [readOnlyCandidateRunId, setReadOnlyCandidateRunId] = useState<string | null>(null);
  const candidateAgentRef = useRef(agent.id);
  candidateAgentRef.current = agent.id;
  const [bundleDraft, setBundleDraft] = useState<{
    mode: "managed" | "external";
    rootPath: string;
    entryFile: string;
  } | null>(null);
  const [fileNameDraft, setFileNameDraft] = useState<string | null>(null);
  const [editingFileName, setEditingFileName] = useState(false);
  const [fileNameError, setFileNameError] = useState<string | null>(null);
  const fileNameInputRef = useRef<HTMLInputElement>(null);
  const [fileSaveInProgress, setFileSaveInProgress] = useState(false);
  const fileSaveLock = useRef(false);
  const [copyVisible, setCopyVisible] = useState(false);
  const [copyNotice, setCopyNotice] = useState<"copied" | "error" | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  useEffect(() => { clearTimeout(copyTimer.current); setCopyNotice(null); }, [agent.id, selectedFile]);
  const [pendingFiles, setPendingFiles] = useState<string[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [filePanelWidth, setFilePanelWidth] = useState(260);
  const [instructionPaneWidth, setInstructionPaneWidth] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [awaitingRefresh, setAwaitingRefresh] = useState(false);
  const lastFileVersionRef = useRef<string | null>(null);
  const externalBundleRef = useRef<{
    rootPath: string;
    entryFile: string;
    selectedFile: string;
  } | null>(null);
  // MDXEditor can normalize markdown and emit onChange while it mounts. Only
  // treat editor output as a draft after a real interaction so merely opening
  // an instructions file cannot mark the agent dirty.
  const editorInteractedRef = useRef(false);
  const markEditorInteracted = useCallback(() => {
    editorInteractedRef.current = true;
  }, []);
  const changeInstructionMode = useCallback((mode: InstructionViewMode) => {
    editorInteractedRef.current = false;
    setInstructionMode(mode);
  }, []);
  const setSelectedFile = useCallback((
    filePath: string,
    mode: InstructionViewMode = "raw",
    explicit = false,
  ) => {
    changeInstructionMode(mode);
    draftBaseRevisionRef.current = undefined;
    draftBaseHashRef.current = undefined;
    setCandidateRunId(null);
    setSelectedFileState({ agentId: agent.id, path: filePath, explicit });
  }, [agent.id, changeInstructionMode]);

  const initialEntryFileRef = useRef(initialEntryFile);
  initialEntryFileRef.current = initialEntryFile;

  useEffect(() => {
    setSelectedFile(initialEntryFileRef.current);
    setShowFilePanel(false);
    setDraft(null);
    setReadOnlyCandidateRunId(null);
    setBundleDraft(null);
    setFileNameDraft(null);
    setEditingFileName(false);
    setFileNameError(null);
    setPendingFiles([]);
    setExpandedDirs(new Set());
    setAwaitingRefresh(false);
    lastFileVersionRef.current = null;
    externalBundleRef.current = null;
  }, [agent.id, setSelectedFile]);

  const getCapabilities = useAdapterCapabilities();
  const isLocal = getCapabilities(agent.adapterType).supportsInstructionsBundle;

  const { data: bundle, isLoading: bundleLoading, error: bundleError, refetch: refetchBundle, isFetching: bundleFetching } = useQuery({
    queryKey: queryKeys.agents.instructionsBundle(agent.id),
    queryFn: ({ signal }) => agentsApi.instructionsBundle(agent.id, companyId, { signal }),
    enabled: Boolean(companyId && isLocal),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchInterval: draft === null ? 30_000 : false,
  });

  const persistedMode = bundle?.mode ?? "managed";
  const persistedRootPath = persistedMode === "managed"
    ? (bundle?.managedRootPath ?? bundle?.rootPath ?? "")
    : (bundle?.rootPath ?? "");
  const currentMode = bundleDraft?.mode ?? persistedMode;
  const currentEntryFile = bundleDraft?.entryFile ?? bundle?.entryFile ?? "AGENTS.md";
  const currentRootPath = bundleDraft?.rootPath ?? persistedRootPath;
  const { paths: fileOptions, filesByPath } = useMemo(
    () => indexInstructionFiles(bundle?.files),
    [bundle?.files],
  );
  const bundleMatchesDraft = Boolean(
    bundle &&
    currentMode === persistedMode &&
    currentEntryFile === bundle.entryFile &&
    currentRootPath === persistedRootPath,
  );
  const draftPath = draft?.path ?? null;
  const visibleFilePathsKey = (bundleMatchesDraft
    ? [...new Set([currentEntryFile, ...fileOptions, ...pendingFiles, ...(draftPath !== null ? [draftPath] : [])])]
    : [...new Set([currentEntryFile, ...pendingFiles, ...(draftPath !== null ? [draftPath] : [])])]
  ).join("\0");
  const visibleFilePaths = useMemo(() => visibleFilePathsKey.split("\0"), [visibleFilePathsKey]);
  const fileTree = useMemo(
    () => buildFileTree(Object.fromEntries(visibleFilePaths.map((filePath) => [filePath, ""]))),
    [visibleFilePaths],
  );
  const selectedOrEntryFile = selectedFile || currentEntryFile;
  const displayedFilePath = fileNameDraft ?? selectedOrEntryFile;
  const namingPrefix = displayedFilePath.replace(/\.md$/i, "");
  const renamedFilePath = fileNameDraft === null ? selectedOrEntryFile : markdownFileName(fileNameDraft.replace(/\.md$/i, ""));
  const nameConflict = renamedFilePath !== selectedOrEntryFile && visibleFilePaths.some(path => path.toLowerCase() === renamedFilePath?.toLowerCase());
  const fileNameInvalid = !renamedFilePath || nameConflict;
  useEffect(() => {
    if (editingFileName) fileNameInputRef.current?.focus();
  }, [editingFileName]);
  const supportsInlineMediaPreview = persistedMode === "managed";
  const selectedFileExists = bundleMatchesDraft && fileOptions.includes(selectedOrEntryFile);
  const selectedFileSummary = filesByPath.get(selectedOrEntryFile) ?? null;
  const preliminaryFileKind = classifyInstructionFile({
    path: selectedOrEntryFile,
    binary: selectedFileSummary?.binary,
    markdown: selectedFileSummary?.markdown,
    allowMediaPreview: supportsInlineMediaPreview,
  });
  const isDirectMediaFile =
    supportsInlineMediaPreview &&
    ((preliminaryFileKind === "image" && !isSvgInstructionFile(selectedOrEntryFile)) ||
      preliminaryFileKind === "video" ||
      preliminaryFileKind === "audio" ||
      preliminaryFileKind === "pdf");
  const optimisticInitialEntryFetch =
    !bundle &&
    !bundleError &&
    selectedOrEntryFile === initialEntryFile &&
    !pendingFiles.includes(selectedOrEntryFile);

  const { data: selectedFileDetail, isLoading: fileLoading, error: fileError } = useQuery({
    queryKey: queryKeys.agents.instructionsFile(agent.id, selectedOrEntryFile),
    queryFn: ({ signal }) => agentsApi.instructionsFile(agent.id, selectedOrEntryFile, companyId, { signal }),
    enabled: Boolean(
      companyId &&
      isLocal &&
      !isDirectMediaFile &&
      (selectedFileExists || optimisticInitialEntryFetch),
    ),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchInterval: draft === null ? 30_000 : false,
    retry: (failureCount, err) => {
      if (err instanceof ApiError && err.status === 404) return false;
      return failureCount < 2;
    },
  });

  usePageContentReady(
    resolvePromptsTabPageContentReady({
      isLocal,
      hasBundle: Boolean(bundle),
      bundleLoading,
      hasBundleError: Boolean(bundleError),
      selectedFileExists,
      isDirectMediaFile,
      hasSelectedFileDetail: selectedFileDetail !== undefined,
      fileLoading,
      hasFileError: Boolean(fileError),
    }),
  );

  const candidates = useQuery({
    queryKey: queryKeys.agents.instructionCandidates(agent.id),
    queryFn: ({ signal }) => agentsApi.instructionCandidates(agent.id, companyId, { signal }),
    enabled: Boolean(companyId && isLocal && bundle && currentMode === "managed"),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  // Whole-folder failures belong to their run's diagnostics. They have no
  // preserved edits to resolve and do not describe the current saved files.
  const preservedCandidates = candidates.data?.filter((candidate) => candidate.contract !== "agent_files") ?? [];
  const loadCandidate = useMutation({
    mutationFn: async (candidate: AgentInstructionCandidate) => {
      if (candidate.content === null) throw new Error("These instruction edits have not been retrieved yet.");
      const file = await agentsApi.instructionsFile(agent.id, candidate.entryFile, companyId).catch((error) => {
        if (error instanceof ApiError && error.status === 404 && candidate.baseRevisionId === null) return null;
        throw error;
      });
      return { candidate, file, agentId: agent.id };
    },
    onSuccess: ({ candidate, file, agentId: requestedAgentId }) => {
      if (candidateAgentRef.current !== requestedAgentId) return;
      setSelectedFile(candidate.entryFile, "edit", true);
      if (file) queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, candidate.entryFile), file);
      draftBaseRevisionRef.current = file?.revision?.id ?? null;
      setCandidateRunId(candidate.runId);
      setDraft(candidate.content === null ? null : { path: candidate.entryFile, content: candidate.content });
    },
  });
  const resolveCandidate = useMutation({
    mutationFn: async (data: { runId: string; content: string; baseRevisionId: string | null }) => ({
      file: await agentsApi.resolveInstructionCandidate(agent.id, data.runId, { content: data.content, baseRevisionId: data.baseRevisionId }, companyId),
      agentId: agent.id,
    }),
    onSuccess: ({ file, agentId: requestedAgentId }) => {
      if (candidateAgentRef.current !== requestedAgentId) return;
      setDraft(null);
      setCandidateRunId(null);
      draftBaseRevisionRef.current = undefined;
      draftBaseHashRef.current = undefined;
      queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, file.path), file);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionCandidates(agent.id) });
    },
  });

  const refreshCandidateBase = useMutation({
    mutationFn: async () => ({
      file: await agentsApi.instructionsFile(agent.id, selectedOrEntryFile, companyId),
      agentId: agent.id, runId: candidateRunId,
    }),
    onSuccess: ({ file, agentId: requestedAgentId, runId }) => {
      if (candidateAgentRef.current !== requestedAgentId || candidateRunId !== runId) return;
      draftBaseRevisionRef.current = file.revision?.id ?? null;
      queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, file.path), file);
      resolveCandidate.reset();
    },
  });

  const updateBundle = useMutation({
    mutationFn: (data: {
      mode?: "managed" | "external";
      rootPath?: string | null;
      entryFile?: string;
      clearLegacyPromptTemplate?: boolean;
    }) => agentsApi.updateInstructionsBundle(agent.id, data, companyId),
    onMutate: () => {
      editorInteractedRef.current = false;
    },
    onSuccess: () => {
      setAwaitingRefresh(true);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) });
    },
    onError: () => setAwaitingRefresh(false),
  });

  const saveFile = useMutation({
    mutationFn: (data: { path: string; content: string; baseRevisionId?: string | null; baseHash?: string | null; clearLegacyPromptTemplate?: boolean }) =>
      agentsApi.saveInstructionsFile(agent.id, data, companyId),
    onMutate: () => {
      editorInteractedRef.current = false;
    },
    onSuccess: (file, variables) => {
      setDraft(null);
      setFileNameError(null);
      draftBaseRevisionRef.current = undefined;
      draftBaseHashRef.current = undefined;
      queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, variables.path), file);
      // Keep the selected file present while the refreshed bundle is in flight.
      // Otherwise removing its pending placeholder briefly selects AGENTS.md.
      queryClient.setQueryData<AgentInstructionsBundle>(queryKeys.agents.instructionsBundle(agent.id), previous => previous ? {
        ...previous, files: [...previous.files.filter(item => item.path !== file.path), {
          path: file.path, size: file.size, language: file.language, markdown: file.markdown,
          isEntryFile: file.isEntryFile, editable: file.editable, deprecated: file.deprecated,
          virtual: file.virtual, binary: file.binary, contentHash: file.contentHash,
          createdAt: file.createdAt, updatedAt: file.updatedAt,
        }],
      } : previous);
      setPendingFiles((prev) => prev.filter((f) => f !== variables.path));
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsFile(agent.id, variables.path) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) });
    },
    onError: (error) => {
      setAwaitingRefresh(false);
      if (readAgentFileConflict(error)) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      }
    },
  });

  const deleteFile = useMutation({
    mutationFn: (relativePath: string) => agentsApi.deleteInstructionsFile(agent.id, relativePath, companyId, filesByPath.get(relativePath)?.contentHash),
    onMutate: () => {
      editorInteractedRef.current = false;
      setAwaitingRefresh(true);
    },
    onSuccess: (_, relativePath) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
      queryClient.removeQueries({ queryKey: queryKeys.agents.instructionsFile(agent.id, relativePath) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) });
    },
    onError: () => setAwaitingRefresh(false),
  });

  const uploadMarkdownImage = useMutation({
    mutationFn: async ({ file, namespace }: { file: File; namespace: string }) => {
      if (!selectedCompanyId) throw new Error("Select an organization to upload images");
      return assetsApi.uploadImage(selectedCompanyId, file, namespace);
    },
  });

  useEffect(() => {
    if (!bundle) return;
    if (editingFileName || fileNameDraft !== null) return;
    if (draft && draft.path === selectedFile) return;
    if (!bundleMatchesDraft) {
      if (selectedFile !== currentEntryFile) setSelectedFile(currentEntryFile);
      return;
    }
    const availablePaths = bundle.files.map((file) => file.path);
    if (pendingFiles.includes(selectedFile)) return;
    if (availablePaths.length === 0) {
      if (selectedFile !== bundle.entryFile) setSelectedFile(bundle.entryFile);
      return;
    }
    if (!hasExplicitFileSelection && bundle.entryFile && selectedFile !== bundle.entryFile) {
      setSelectedFile(
        availablePaths.includes(bundle.entryFile) ? bundle.entryFile : availablePaths[0]!,
      );
      return;
    }
    if (!availablePaths.includes(selectedFile) && selectedFile !== currentEntryFile && !pendingFiles.includes(selectedFile)) {
      setSelectedFile(availablePaths.includes(bundle.entryFile) ? bundle.entryFile : availablePaths[0]!);
    }
  }, [bundle, bundleMatchesDraft, currentEntryFile, draft, editingFileName, fileNameDraft, hasExplicitFileSelection, pendingFiles, selectedFile, setSelectedFile]);

  useEffect(() => {
    const nextExpanded = new Set<string>();
    for (const filePath of visibleFilePaths) {
      const parts = filePath.split("/");
      let currentPath = "";
      for (let i = 0; i < parts.length - 1; i++) {
        currentPath = currentPath ? `${currentPath}/${parts[i]}` : parts[i]!;
        nextExpanded.add(currentPath);
      }
    }
    setExpandedDirs((current) => (setsEqual(current, nextExpanded) ? current : nextExpanded));
  }, [visibleFilePaths]);

  useEffect(() => {
    if (isMobile) {
      setInstructionPaneWidth(null);
      return;
    }
    const element = containerRef.current;
    if (!element) return;

    const updateWidth = () => setInstructionPaneWidth(element.getBoundingClientRect().width);
    updateWidth();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setInstructionPaneWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [bundleLoading, isMobile, visibleFilePaths.length]);

  useEffect(() => {
    const versionKey = selectedFileExists && selectedFileDetail
      ? `${selectedFileDetail.path}:${selectedFileDetail.content}`
      : `draft:${currentMode}:${currentRootPath}:${selectedOrEntryFile}`;
    if (awaitingRefresh) {
      setAwaitingRefresh(false);
      setBundleDraft(null);
      setDraft(null);
      lastFileVersionRef.current = versionKey;
      return;
    }
    if (lastFileVersionRef.current !== versionKey) {
      if (draftBaseRevisionRef.current === undefined) setDraft(null);
      lastFileVersionRef.current = versionKey;
    }
  }, [awaitingRefresh, currentMode, currentRootPath, selectedFileDetail, selectedFileExists, selectedOrEntryFile]);

  useEffect(() => {
    if (!bundle || currentMode !== "external") return;
    externalBundleRef.current = {
      rootPath: currentRootPath,
      entryFile: currentEntryFile,
      selectedFile: selectedOrEntryFile,
    };
  }, [bundle, currentEntryFile, currentMode, currentRootPath, selectedOrEntryFile]);

  const currentContent = selectedFileExists ? (selectedFileDetail?.content ?? "") : "";
  const activeDraft = draft && draft.path === selectedOrEntryFile ? draft.content : null;
  const displayValue = activeDraft ?? currentContent;
  const saveFileConflict = readAgentFileConflict(saveFile.error);
  const deletedFileSaveConflict = Boolean(
    saveFileConflict &&
    saveFileConflict.path === selectedOrEntryFile &&
    saveFileConflict.currentHash === null &&
    activeDraft !== null,
  );
  const fileRecreatedOnServer = Boolean(
    saveFileConflict &&
    saveFileConflict.path === selectedOrEntryFile &&
    saveFileConflict.currentHash !== null,
  );
  const draftFileDeletedInBundle = Boolean(
    bundle &&
    bundleMatchesDraft &&
    activeDraft !== null &&
    !pendingFiles.includes(selectedOrEntryFile) &&
    !selectedFileExists &&
    Boolean(draftBaseHashRef.current),
  );
  const deletedFileConflict = deletedFileSaveConflict || (draftFileDeletedInBundle && !fileRecreatedOnServer);
  const selectedFileBinary = selectedFileDetail?.binary ?? selectedFileSummary?.binary ?? false;
  const selectedFileKind = classifyInstructionFile({
    path: selectedOrEntryFile,
    binary: selectedFileBinary,
    markdown: selectedFileDetail?.markdown ?? selectedFileSummary?.markdown,
    allowMediaPreview: supportsInlineMediaPreview,
  });
  const canEditSelectedFile =
    selectedFileKind === "markdown" ||
    selectedFileKind === "text" ||
    (selectedFileKind === "image" &&
      isSvgInstructionFile(selectedOrEntryFile) &&
      !selectedFileBinary &&
      (selectedFileDetail !== undefined || !selectedFileExists));
  const selectedFileContentHash =
    selectedFileSummary?.contentHash ?? selectedFileDetail?.contentHash;
  const resolveRelativeAssetUrl = useCallback(
    (relativePath: string) => agentsApi.rawInstructionsFile(
      agent.id,
      relativePath,
      companyId,
      filesByPath.get(relativePath)?.contentHash,
    ),
    [agent.id, companyId, filesByPath],
  );
  const bundleDirty = Boolean(
    bundleDraft &&
      (
        bundleDraft.mode !== persistedMode ||
        bundleDraft.rootPath !== persistedRootPath ||
        bundleDraft.entryFile !== (bundle?.entryFile ?? "AGENTS.md")
      ),
  );
  const fileDirty = (fileNameDraft !== null && fileNameDraft !== selectedOrEntryFile) || (activeDraft !== null && activeDraft !== currentContent) || pendingFiles.includes(selectedOrEntryFile);
  const isDirty = bundleDirty || fileDirty || candidateRunId !== null;
  const isSaving = fileSaveInProgress || updateBundle.isPending || saveFile.isPending || resolveCandidate.isPending || loadCandidate.isPending || refreshCandidateBase.isPending || deleteFile.isPending || awaitingRefresh;

  useEffect(() => { onSavingChange(isSaving); }, [onSavingChange, isSaving]);
  useEffect(() => { onDirtyChange(isDirty); }, [onDirtyChange, isDirty]);

  useEffect(() => () => {
    onSaveActionChange(null);
    onCancelActionChange(null);
    onDirtyChange(false);
    onSavingChange(false);
  }, [onCancelActionChange, onDirtyChange, onSaveActionChange, onSavingChange]);

  useEffect(() => {
    onSaveActionChange(isDirty ? () => {
      if (fileSaveLock.current) return;
      const save = async () => {
        if (fileNameInvalid) {
          setFileNameError(nameConflict ? "A file with this name already exists." : "Use letters, numbers, hyphens or underscores.");
          setEditingFileName(true);
          return;
        }
        setFileNameError(null);
        const shouldClearLegacy =
          Boolean(bundle?.legacyPromptTemplateActive) || Boolean(bundle?.legacyBootstrapPromptTemplateActive);
        if (bundleDirty && bundleDraft) {
          await updateBundle.mutateAsync({
            mode: bundleDraft.mode,
            rootPath: bundleDraft.mode === "external" ? bundleDraft.rootPath : null,
            entryFile: bundleDraft.entryFile,
          });
        }
        if (candidateRunId) {
          await resolveCandidate.mutateAsync({ runId: candidateRunId, content: displayValue,
            baseRevisionId: draftBaseRevisionRef.current ?? null });
        } else if (fileDirty && renamedFilePath && renamedFilePath !== selectedOrEntryFile) {
          fileSaveLock.current = true;
          setFileSaveInProgress(true);
          try {
            const latest = await agentsApi.instructionsBundle(agent.id, companyId);
            const sourceHash = draftBaseHashRef.current ?? selectedFileDetail?.contentHash;
            if (selectedFileExists && !sourceHash) throw new Error("Reload this file before renaming; your draft is retained.");
            const copied = selectedFileExists || selectedOrEntryFile === currentEntryFile
              ? await agentsApi.renameInstructionsFile(agent.id, {
                  path: selectedOrEntryFile, renameTo: renamedFilePath, content: displayValue, baseHash: selectedFileExists ? sourceHash! : null,
                }, companyId)
              : await agentsApi.saveInstructionsFile(agent.id, { path: renamedFilePath, content: displayValue, baseHash: null }, companyId);
            queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, renamedFilePath), copied);
            queryClient.setQueryData<AgentInstructionsBundle>(queryKeys.agents.instructionsBundle(agent.id), {
              ...latest,
              entryFile: selectedOrEntryFile === currentEntryFile ? renamedFilePath : latest.entryFile,
              files: [...latest.files.filter(file => file.path !== selectedOrEntryFile), copied],
            });
            setBundleDraft(null);
            setPendingFiles([]);
            setDraft(null);
            setFileNameDraft(null);
            setSelectedFile(renamedFilePath, "raw", true);
            queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
            queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
          } catch (error) {
            setFileNameError(error instanceof Error ? error.message : "Could not save the file. Your unsaved edits are retained.");
            return;
          }
        } else if (fileDirty) {
          await saveFile.mutateAsync({
            path: selectedOrEntryFile,
            content: displayValue,
            ...(bundle?.persistence === "agent_files" ? { baseHash: draftBaseHashRef.current !== undefined ? draftBaseHashRef.current : selectedFileDetail?.contentHash ?? null } : {}),
            ...(selectedOrEntryFile === currentEntryFile && currentMode === "managed" ? { baseRevisionId: draftBaseRevisionRef.current !== undefined ? draftBaseRevisionRef.current : selectedFileDetail?.revision?.id ?? null } : {}),
            clearLegacyPromptTemplate: shouldClearLegacy,
          });
        }
        onSaved?.();
      };
      void save().catch(() => {
        // Mutation errors (updateBundle, resolveCandidate, saveFile) are surfaced in their dedicated alerts.
      }).finally(() => { fileSaveLock.current = false; setFileSaveInProgress(false); });
    } : null);
  }, [
    bundle,
    bundleDirty,
    bundleDraft,
    candidateRunId,
    resolveCandidate,
    displayValue,
    fileDirty,
    isDirty,
    onSaveActionChange,
    onSaved,
    selectedFileDetail?.revision?.id,
    currentEntryFile,
    currentMode,
    saveFile,
    selectedOrEntryFile,
    renamedFilePath,
    fileNameInvalid,
    nameConflict,
    selectedFileExists,
    currentContent,
    selectedFileDetail?.contentHash,
    agent.id,
    companyId,
    queryClient,
    updateBundle,
  ]);

  useEffect(() => {
    onCancelActionChange(isDirty ? () => {
      draftBaseRevisionRef.current = undefined;
      draftBaseHashRef.current = undefined;
      setCandidateRunId(null);
      resolveCandidate.reset();
      saveFile.reset();
      setDraft(null);
      setPendingFiles([]);
      setFileNameDraft(null);
      setEditingFileName(false);
      setFileNameError(null);
      if (pendingFiles.includes(selectedOrEntryFile) || deletedFileConflict) setSelectedFile(currentEntryFile);
      setBundleDraft(null);
    } : null);
  }, [isDirty, onCancelActionChange, resolveCandidate, saveFile, pendingFiles, selectedOrEntryFile, deletedFileConflict, currentEntryFile, setSelectedFile]);

  const handleRecreateDeletedFile = useCallback(() => {
    if (fileSaveLock.current || !deletedFileConflict || activeDraft === null) return;
    fileSaveLock.current = true;
    setFileSaveInProgress(true);
    setFileNameError(null);
    const shouldClearLegacy =
      Boolean(bundle?.legacyPromptTemplateActive) || Boolean(bundle?.legacyBootstrapPromptTemplateActive);
    void saveFile
      .mutateAsync({
        path: selectedOrEntryFile,
        content: displayValue,
        ...(bundle?.persistence === "agent_files" ? { baseHash: null } : {}),
        ...(selectedOrEntryFile === currentEntryFile && currentMode === "managed" ? { baseRevisionId: null } : {}),
        clearLegacyPromptTemplate: shouldClearLegacy,
      })
      .then(() => {
        onSaved?.();
      })
      .catch(() => {
        // saveFile.error surfaces the failure in the editor alert.
      })
      .finally(() => {
        fileSaveLock.current = false;
        setFileSaveInProgress(false);
      });
  }, [
    activeDraft,
    bundle?.legacyBootstrapPromptTemplateActive,
    bundle?.legacyPromptTemplateActive,
    bundle?.persistence,
    currentEntryFile,
    currentMode,
    deletedFileConflict,
    displayValue,
    onSaved,
    saveFile,
    selectedOrEntryFile,
  ]);

  const handleDiscardDeletedFileDraft = useCallback(() => {
    draftBaseRevisionRef.current = undefined;
    draftBaseHashRef.current = undefined;
    setCandidateRunId(null);
    resolveCandidate.reset();
    saveFile.reset();
    setDraft(null);
    setPendingFiles([]);
    setFileNameDraft(null);
    setEditingFileName(false);
    setFileNameError(null);
    setBundleDraft(null);
    setSelectedFile(currentEntryFile);
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
  }, [agent.id, currentEntryFile, queryClient, resolveCandidate, saveFile, setSelectedFile]);

  const handleSeparatorDrag = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = filePanelWidth;
    const onMouseMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      const next = Math.max(180, Math.min(500, startWidth + delta));
      setFilePanelWidth(next);
    };
    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [filePanelWidth]);

  const instructionsSideBySide =
    !isMobile && instructionPaneWidth !== null && instructionPaneWidth >= filePanelWidth + 520;

  if (!isLocal) {
    return (
      <div className="max-w-3xl">
        <p className="text-sm text-muted-foreground">
          Instructions bundles are only available for local adapters.
        </p>
      </div>
    );
  }

  if (bundleLoading && !bundle) {
    return <PromptsTabSkeleton />;
  }

  // Without the bundle the selected file cannot be matched to its saved
  // version, so an editor here would start blank and could save over it.
  if (!bundle && bundleError) {
    const loadError = describeError(bundleError, { action: "load instruction files" });
    return (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-destructive">
          {loadError.title}. {loadError.body} Editing is unavailable until they load.
        </p>
        <Button type="button" variant="outline" size="sm" disabled={bundleFetching} onClick={() => void refetchBundle()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {(bundle?.warnings ?? []).length > 0 && (
        <div className="space-y-2">
          {(bundle?.warnings ?? []).map((warning) => (
            <div key={warning} className={uiStyle("rounded-md border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-900 dark:text-sky-100", "rounded-md border border-info/30 bg-info-surface px-3 py-2 text-xs text-info")}>
              {warning}
            </div>
          ))}
        </div>
      )}
      {showSaveNotice && <p className="text-xs text-muted-foreground">
        Saved instructions affect the next run. Active runs keep the instructions they started with, and instruction changes may start a fresh adapter session.
      </p>}

      <InstructionsBundleSettings
        agentId={agent.id}
        agentUrlKey={agent.urlKey}
        companyId={companyId}
        mode={persistedMode}
        rootPath={persistedRootPath}
        entryFile={bundle?.entryFile ?? "AGENTS.md"}
        blocked={isDirty}
        onSwitched={() => setBundleDraft(null)}
      />

      <div
        ref={containerRef}
        className="grid min-w-0 agent-instruction-panels"
        style={
          instructionsSideBySide
            ? { gridTemplateColumns: `${filePanelWidth}px var(--agent-identity-resizer-width) minmax(0, 1fr)` }
            : undefined
        }
      >
        <div data-agent-tile="" className={cn(
          "min-w-0 w-full space-y-3 self-start rounded-lg bg-(--agent-detail-tile) p-(--agent-identity-panel-gap)",
          isMobile && showFilePanel && "block",
          isMobile && !showFilePanel && "hidden",
        )}>
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold text-foreground">Files</h4>
            <div className="flex items-center gap-1">
              {(
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Add agent file"
                  disabled={isSaving}
                  onClick={() => {
                    if (isDirty && !window.confirm(DISCARD_AGENT_CONFIG_CHANGES_MESSAGE)) return;
                    saveFile.reset();
                    let candidate = "Untitled.md";
                    let suffix = 2;
                    while (fileOptions.some(path => path.toLowerCase() === candidate.toLowerCase())) candidate = `Untitled-${suffix++}.md`;
                    setPendingFiles([candidate]);
                    setSelectedFile(candidate, "edit", true);
                    draftBaseRevisionRef.current = null;
                    draftBaseHashRef.current = null;
                    setDraft({ path: candidate, content: "" });
                    setFileNameDraft(null);
                    setFileNameError(null);
                    setEditingFileName(true);
                    setShowFilePanel(false);
                  }}
                >
                  <Plus className="size-4" />
                </Button>
              )}
              {isMobile && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7"
                  onClick={() => setShowFilePanel(false)}
                >
                  ✕
                </Button>
              )}
            </div>
          </div>
          <FileTree
            nodes={fileTree.map(function labelDraft(node): typeof node {
              return { ...node, name: node.path === selectedOrEntryFile ? displayedFilePath.split("/").pop()! : node.name, children: node.children.map(labelDraft) };
            })}
            selectedFile={selectedOrEntryFile}
            expandedDirs={expandedDirs}
            checkedFiles={new Set()}
            onToggleDir={(dirPath) => setExpandedDirs((current) => {
              const next = new Set(current);
              if (next.has(dirPath)) next.delete(dirPath);
              else next.add(dirPath);
              return next;
            })}
            onSelectFile={(filePath) => {
              if (filePath === selectedOrEntryFile) return;
              if (isDirty && !window.confirm(DISCARD_AGENT_CONFIG_CHANGES_MESSAGE)) return;
              saveFile.reset();
              setDraft(null);
              setPendingFiles([]);
              setFileNameDraft(null);
              setEditingFileName(false);
              setFileNameError(null);
              setSelectedFile(filePath, "raw", true);
              if (!fileOptions.includes(filePath)) setDraft({ path: filePath, content: "" });
              if (isMobile) setShowFilePanel(false);
            }}
            onToggleCheck={() => {}}
            showCheckboxes={false}
            wrapLabels={false}
            fileRowClassName={(node) => cn("agent-instruction-file-row font-mono", pendingFiles.includes(node.path) && "agent-instruction-file-pending italic text-muted-foreground/60")}
            renderFileExtra={(node) => {
              const file = filesByPath.get(node.path);
              if (!file) return null;
              if (file.deprecated) {
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className={`ml-3 shrink-0 rounded border ${uiStyle("border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200", "border-warning/30 bg-warning-surface text-warning")} px-1.5 py-0.5 text-(length:--text-nano) uppercase tracking-wide cursor-help`}>
                        virtual file
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="right" sideOffset={4}>
                      Legacy inline prompt — this deprecated virtual file preserves the old promptTemplate content
                    </TooltipContent>
                  </Tooltip>
                );
              }
              return (
                <span className={cn("ml-3 shrink-0 rounded text-muted-foreground px-1.5 py-0.5 font-sans text-(length:--text-nano) uppercase tracking-wide", file.isEntryFile && "bg-(--agent-detail-tile-chip)")}>
                  {file.isEntryFile ? "ROOT" : `${file.size}b`}
                </span>
              );
            }}
          />
        </div>

        {/* Draggable separator */}
        {instructionsSideBySide && (
          <div
            className="w-1 cursor-col-resize rounded transition-colors hover:bg-border active:bg-primary/50"
            onMouseDown={handleSeparatorDrag}
          />
        )}

        <div data-agent-tile="" className={cn("min-w-0 w-full overflow-hidden rounded-lg bg-(--agent-detail-tile)", isMobile && showFilePanel && "hidden")}>
          <div className="agent-identity-preview-header flex items-center justify-between gap-3 px-(--agent-identity-panel-gap) pt-(--agent-identity-panel-gap) pb-5">
            <div className="flex items-center gap-2 min-w-0">
              {isMobile && (
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  className="h-7 w-7 shrink-0"
                  onClick={() => setShowFilePanel(true)}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </Button>
              )}
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="agent-identity-file-heading flex min-w-0 items-center gap-2">
                  {editingFileName ? (
                    <div className="agent-identity-preview-title flex min-w-0 items-baseline font-mono text-(length:--agent-identity-preview-title-size)">
                      <input ref={fileNameInputRef} aria-label="Markdown file name" autoFocus
                        value={fileNameDraft === null && pendingFiles.includes(selectedOrEntryFile) ? "" : namingPrefix}
                        placeholder={selectedOrEntryFile.replace(/\.md$/i, "")}
                        aria-invalid={fileNameInvalid || undefined}
                        disabled={isSaving}
                        className="agent-identity-file-name-input min-w-0 bg-transparent text-foreground outline-none placeholder:italic placeholder:text-muted-foreground/50"
                        onChange={(event) => { setFileNameDraft(`${event.target.value}.md`); setFileNameError(null); }}
                        onBlur={() => { if (!fileNameInvalid) setEditingFileName(false); }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") { event.preventDefault(); if (!fileNameInvalid) setEditingFileName(false); }
                          if (event.key === "Escape") { setFileNameDraft(null); setEditingFileName(false); setFileNameError(null); }
                        }}
                      />
                      <span className="text-muted-foreground/50">.md</span>
                    </div>
                  ) : (
                    <button type="button" disabled={isSaving || Boolean(candidateRunId) || selectedFileSummary?.deprecated || selectedFileDetail?.binary || !selectedOrEntryFile.endsWith(".md")}
                      aria-label={`Rename ${displayedFilePath}`} onClick={() => setEditingFileName(true)}
                      className={cn("agent-identity-preview-title min-w-0 truncate rounded font-mono text-(length:--agent-identity-preview-title-size) text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", pendingFiles.includes(selectedOrEntryFile) ? "italic text-muted-foreground/60" : "text-foreground")}>
                      {displayedFilePath}
                    </button>
                  )}
                  <AgentChip>{currentMode === "external" ? "Managed externally" : "Managed by you"}</AgentChip>
                </div>
                <p className="text-xs text-muted-foreground">
                  {selectedFileExists
                    ? selectedFileSummary?.deprecated
                      ? "Deprecated virtual file"
                      : instructionFileDateLabel(selectedFileDetail ?? selectedFileSummary)
                    : deletedFileConflict
                      ? "Removed from this bundle"
                      : "New file in this bundle"}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span role="status" aria-hidden={!copyVisible} className={cn("agent-file-copy-notice flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground", !copyVisible && "opacity-0", copyNotice === "error" && "text-destructive")}>
                {copyNotice === "copied" && <CheckCircle2 className="size-3.5" aria-hidden />}
                {copyNotice === "copied" ? "File copied" : copyNotice === "error" ? "Copy failed" : null}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cn("size-8", instructionMode === "edit" && "bg-(--agent-detail-tile-chip) text-foreground")}
                aria-pressed={instructionMode === "edit"}
                aria-label={instructionMode === "edit" ? `Stop editing ${selectedOrEntryFile}` : `Edit ${selectedOrEntryFile}`}
                title={instructionMode === "edit" ? "Stop editing" : "Edit"}
                disabled={!canEditSelectedFile}
                onMouseEnter={() => { if (selectedFileKind === "markdown") preloadMarkdownEditor(); }}
                onFocus={() => { if (selectedFileKind === "markdown") preloadMarkdownEditor(); }}
                onClick={() => changeInstructionMode(instructionMode === "edit" ? "raw" : "edit")}
              >
                <Pencil className="size-4" />
              </Button>
              {selectedFileKind === "markdown" && !fileLoading && !fileError && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cn("size-8", instructionMode === "source" && "bg-(--agent-detail-tile-chip) text-foreground")}
                  aria-pressed={instructionMode === "source"}
                  aria-label={`Edit source for ${selectedOrEntryFile}`}
                  title="Edit Markdown source"
                  onClick={() => changeInstructionMode(instructionMode === "source" ? "raw" : "source")}
                >
                  <CodeXml className="size-4" />
                </Button>
              )}
              {!fileLoading && canEditSelectedFile && (
                <Button type="button" variant="ghost" size="icon-xs" className="size-8"
                  aria-label="Copy instructions file as markdown" title="Copy as markdown"
                  onClick={async () => {
                    clearTimeout(copyTimer.current);
                    setCopyVisible(true);
                    try { await copyTextToClipboard(displayValue); setCopyNotice("copied"); }
                    catch { setCopyNotice("error"); }
                    copyTimer.current = setTimeout(() => setCopyVisible(false), 5000);
                  }}>
                  <Copy className="size-4" />
                </Button>
              )}
              {selectedOrEntryFile === currentEntryFile && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span tabIndex={0} aria-label="This file is required" className="inline-flex">
                      <Button type="button" variant="ghost" size="icon-xs" className="size-8" aria-label={`Delete ${selectedOrEntryFile}`} disabled><Trash2 className="size-4" /></Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>This file is required</TooltipContent>
                </Tooltip>
              )}
              {selectedFileExists && !selectedFileSummary?.deprecated && selectedOrEntryFile !== currentEntryFile && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="size-8"
                  aria-label={`Delete ${selectedOrEntryFile}`}
                  title="Delete file"
                  onClick={() => {
                    if (confirm(`Delete ${selectedOrEntryFile}?`)) {
                      deleteFile.mutate(selectedOrEntryFile, {
                        onSuccess: () => {
                          setSelectedFile(currentEntryFile);
                          setDraft(null);
                        },
                      });
                    }
                  }}
                  disabled={deleteFile.isPending}
                >
                  <Trash2 className="size-4" />
                </Button>
              )}
            </div>
          </div>

          <div aria-hidden className="h-px" />
          <div className="space-y-3 px-(--agent-identity-panel-gap) pt-4 empty:hidden">
          {currentMode === "managed" && preservedCandidates.length > 0 && (
            <div className="space-y-3">
              <p className="text-sm font-medium">Preserved instruction edits</p>
              <p className="text-sm text-muted-foreground">Older instruction-only sessions have edits to review.</p>
              {preservedCandidates.map((candidate) => (
                <div key={candidate.runId} className="flex flex-wrap items-center gap-3">
                  <span className="font-mono text-xs text-muted-foreground">{candidate.runId.slice(0, 8)}</span>
                  <span className="text-sm text-muted-foreground">{candidate.entryFile} · {formatDate(candidate.createdAt)}</span>
                  <Button type="button" variant="outline" size="sm"
                    disabled={candidate.content === null || (candidate.entryFile === currentEntryFile && (isDirty || isSaving))}
                    aria-expanded={candidate.entryFile !== currentEntryFile ? readOnlyCandidateRunId === candidate.runId : undefined}
                    onClick={() => {
                      if (candidate.entryFile !== currentEntryFile) {
                        setReadOnlyCandidateRunId((current) => current === candidate.runId ? null : candidate.runId);
                      } else {
                        loadCandidate.mutate(candidate);
                      }
                    }}>Review preserved edits</Button>
                  {candidate.errorMessage && <p className="text-sm text-muted-foreground">{candidate.errorMessage}</p>}
                  {candidate.entryFile !== currentEntryFile && <p className="text-sm text-muted-foreground">The instruction entry changed. These edits remain preserved for the original file.</p>}
                  {candidate.entryFile !== currentEntryFile && candidate.content !== null && readOnlyCandidateRunId === candidate.runId && (
                    <div role="region" aria-label={`Preserved edits for ${candidate.entryFile}`} className="w-full space-y-3">
                      <p className="text-sm text-muted-foreground">Read only: {candidate.entryFile}. To keep any of these edits in {currentEntryFile}, copy them and edit the current entry explicitly.</p>
                      <CopyText text={candidate.content} ariaLabel={`Copy preserved edits for ${candidate.entryFile}`}
                        className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
                        <Copy className="h-3.5 w-3.5" />Copy preserved edits
                      </CopyText>
                      <pre className={cn("overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted p-3 font-mono text-sm", ANALYTICS_MASK_CLASS)}>{candidate.content}</pre>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {candidateRunId && <div role="status" className="space-y-3">
            <p className="text-sm text-muted-foreground">Reviewing preserved edits. Save to apply your resolved draft and close this preserved edit.</p>
            <details><summary className="cursor-pointer text-sm text-muted-foreground">Compare current instructions</summary>
              <pre className={cn("whitespace-pre-wrap break-words rounded-md border border-border p-3 font-mono text-sm", ANALYTICS_MASK_CLASS)}>{currentContent}</pre>
            </details>
            {draftBaseRevisionRef.current !== (selectedFileDetail?.revision?.id ?? null) && <p className="text-sm text-destructive">The current instructions changed after this draft was loaded. Refresh the current revision, compare the instructions, and save your resolved draft again.</p>}
            {(resolveCandidate.error || draftBaseRevisionRef.current !== (selectedFileDetail?.revision?.id ?? null)) && <Button type="button" variant="outline" size="sm" disabled={isSaving} onClick={() => refreshCandidateBase.mutate()}>Refresh current revision</Button>}
          </div>}
          {(candidates.error || loadCandidate.error || resolveCandidate.error || refreshCandidateBase.error) && <p role="alert" className="text-sm text-destructive">{(candidates.error ?? loadCandidate.error ?? resolveCandidate.error ?? refreshCandidateBase.error)?.message} Your preserved edits remain available.</p>}
          {(fileNameError || (editingFileName && fileNameInvalid)) && <p role="alert" className="text-sm text-destructive">{fileNameError ?? (nameConflict ? "A file with this name already exists." : "Use letters, numbers, hyphens or underscores.")}</p>}
          {deletedFileConflict && (
            <div role="alert" className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
              <p className="text-sm text-destructive">
                {saveFile.error
                  ? `${describeError(saveFile.error, { action: "save this file" }).body} ${selectedOrEntryFile} was deleted outside this editor. Your unsaved edits are retained.`
                  : `${selectedOrEntryFile} was deleted outside this editor. Your unsaved edits are retained.`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isSaving}
                  onClick={handleRecreateDeletedFile}
                >
                  Recreate file
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isSaving}
                  onClick={handleDiscardDeletedFileDraft}
                >
                  Discard draft
                </Button>
              </div>
            </div>
          )}
          {!deletedFileConflict && (saveFile.error || (selectedFileExists ? fileError : null) || updateBundle.error) && <p role="alert" className="text-sm text-destructive">{(saveFile.error ?? (selectedFileExists ? fileError : null) ?? updateBundle.error)?.message} Your unsaved edits are retained.</p>}
          {selectedFileDetail?.receipt?.materialization === "pending" && <p role="status" className="text-sm text-muted-foreground">Revision saved. The instruction file still needs to be rebuilt from the saved revision.</p>}
          {selectedFileDetail?.revision && currentMode === "managed" && bundle?.persistence !== "agent_files" && <InstructionHistory
            key={selectedOrEntryFile} agentId={agent.id} companyId={companyId} path={selectedOrEntryFile}
            currentRevisionId={selectedFileDetail.revision.id} disabled={isDirty || isSaving}
            onRestored={(file) => {
              setDraft(null);
              draftBaseRevisionRef.current = undefined;
              draftBaseHashRef.current = undefined;
              queryClient.setQueryData(queryKeys.agents.instructionsFile(agent.id, selectedOrEntryFile), file);
              queryClient.invalidateQueries({ queryKey: queryKeys.agents.instructionsBundle(agent.id) });
            }}
          />}
          </div>
          {!isDirectMediaFile && selectedFileExists && fileLoading && !selectedFileDetail ? (
            <div className="px-(--agent-identity-panel-gap) py-5">
              <PromptEditorSkeleton />
            </div>
          ) : (
            <AgentInstructionFileView
              filePath={selectedOrEntryFile}
              kind={selectedFileKind}
              mode={canEditSelectedFile ? instructionMode : "raw"}
              value={displayValue}
              size={selectedFileDetail?.size ?? selectedFileSummary?.size}
              rawUrl={agentsApi.rawInstructionsFile(agent.id, selectedOrEntryFile, companyId, selectedFileContentHash)}
              downloadUrl={agentsApi.downloadInstructionsFile(agent.id, selectedOrEntryFile, companyId)}
              autoFocus={!editingFileName}
              editorSkeleton={<PromptEditorSkeleton />}
              onEnterEdit={() => changeInstructionMode("edit")}
              onEditorInteract={() => {
                editorInteractedRef.current = true;
              }}
              onMarkdownChange={(next) => {
                if (!editorInteractedRef.current) return;
                if (draftBaseRevisionRef.current === undefined) draftBaseRevisionRef.current = selectedFileDetail?.revision?.id ?? null;
                if (draftBaseHashRef.current === undefined) draftBaseHashRef.current = selectedFileDetail?.contentHash ?? null;
                setDraft({ path: selectedOrEntryFile, content: next });
              }}
              onTextChange={(next) => {
                if (draftBaseRevisionRef.current === undefined) draftBaseRevisionRef.current = selectedFileDetail?.revision?.id ?? null;
                if (draftBaseHashRef.current === undefined) draftBaseHashRef.current = selectedFileDetail?.contentHash ?? null;
                const lineEnding = currentContent.match(/\r\n|\r|\n/)?.[0];
                const content = instructionMode === "source" && lineEnding === "\r\n"
                  ? next.replaceAll("\n", "\r\n")
                  : next;
                setDraft({ path: selectedOrEntryFile, content });
              }}
              onUploadImage={async (file) => {
                // A drop can upload before the first click or keystroke. Mark
                // the editor dirty before the async insert, or Save stays off
                // and the new image reference is discarded.
                editorInteractedRef.current = true;
                const namespace = `agents/${agent.id}/instructions/${selectedOrEntryFile.replaceAll("/", "-")}`;
                const asset = await uploadMarkdownImage.mutateAsync({ file, namespace });
                return asset.contentPath;
              }}
              resolveRelativeAssetUrl={supportsInlineMediaPreview ? resolveRelativeAssetUrl : undefined}
            />
          )}
        </div>
      </div>

    </div>
  );
}

function PromptsTabSkeleton() {
  return (
    <div className="max-w-5xl space-y-4">
      <div className="rounded-lg border border-border p-4 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-(--sz-30rem) max-w-full" />
          </div>
          <Skeleton className="h-4 w-16" />
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="space-y-2">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-(--gtc-19)">
        <div className="rounded-lg border border-border p-3 space-y-3">
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-8 w-16" />
          </div>
          <Skeleton className="h-10 w-full" />
          <div className="space-y-2">
            {Array.from({ length: 5 }).map((_, index) => (
              <Skeleton key={index} className="h-9 w-full rounded-none" />
            ))}
          </div>
        </div>
        <div className="rounded-lg border border-border p-4 space-y-3">
          <div className="space-y-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-28" />
          </div>
          <PromptEditorSkeleton />
        </div>
      </div>
    </div>
  );
}

function PromptEditorSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-(--sz-420px) w-full" />
    </div>
  );
}

/* ---- Runs Tab ---- */

function RunListItem({
  run,
  isSelected,
  agentId,
  isRecoveredAttempt = false,
}: {
  run: HeartbeatRun;
  isSelected: boolean;
  agentId: string;
  isRecoveredAttempt?: boolean;
}) {
  const source = runInvocationSource(run);
  const statusInfo = isRecoveredAttempt
    ? { icon: RotateCcw, color: "text-muted-foreground" }
    : (runStatusIcons[run.status] ?? { icon: Clock, color: uiStyle("text-neutral-400", "text-muted-foreground") });
  const StatusIcon = statusInfo.icon;
  const metrics = runMetrics(run);
  const summary = run.resultJson
    ? String((run.resultJson as Record<string, unknown>).summary ?? (run.resultJson as Record<string, unknown>).result ?? "")
    : run.error ?? "";
  const sourceResolvedFold = readSourceResolvedWatchdogFold(run.resultJson);

  return (
    <Link
      to={isSelected ? `/agents/${agentId}/runs` : `/agents/${agentId}/runs/${run.id}`}
      className={cn(
        "flex flex-col gap-1 w-full py-2.5 text-left border-b border-border last:border-b-0 transition-colors no-underline text-inherit",
        isRecoveredAttempt ? "pl-6 pr-3 bg-muted/15" : "px-3",
        isSelected ? "bg-accent/40" : "hover:bg-accent/20",
      )}
    >
      <div className="flex items-center gap-2">
        <StatusIcon className={cn("h-3.5 w-3.5 shrink-0", statusInfo.color, run.status === "running" && "animate-spin")} />
        <span className="font-mono text-xs text-muted-foreground">
          {run.id.slice(0, 8)}
        </span>
        <Badge variant="ghost" className={cn(
          "px-1.5 text-(length:--text-nano)",
          source === "timer" ? uiStyle("bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300", "bg-info-surface text-info")
            : source === "assignment" ? uiStyle("bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300", "bg-review-surface text-review")
            : source === "on_demand" ? uiStyle("bg-cyan-100 text-cyan-700 dark:bg-cyan-900/50 dark:text-cyan-300", "bg-info-surface text-info")
            : "bg-muted text-muted-foreground"
        )}>
          {invocationSourceLabel(source)}
        </Badge>
        {sourceResolvedFold ? <SourceResolvedFoldBadge showIcon={false} className="shrink-0 text-(length:--text-nano) py-0" /> : null}
        <span className="ml-auto text-(length:--text-micro) text-muted-foreground shrink-0">
          {relativeTime(run.createdAt)}
        </span>
      </div>
      {summary && (
        <span className="text-xs text-muted-foreground truncate pl-5.5">
          {summary.slice(0, 60)}
        </span>
      )}
      {(metrics.usageUnavailable || (metrics.totalTokens ?? 0) > 0 || (metrics.cost ?? 0) > 0) && (
        <div className="flex items-center gap-2 pl-5.5 text-(length:--text-micro) text-muted-foreground tabular-nums">
          {metrics.usageUnavailable && <span>Usage and cost unavailable</span>}
          {metrics.totalTokens !== null && metrics.totalTokens > 0 && <span>{formatTokens(metrics.totalTokens)} tok</span>}
          {metrics.cost !== null && metrics.cost > 0 && <span>${metrics.cost.toFixed(3)}</span>}
        </div>
      )}
    </Link>
  );
}

export function RunsTab({
  runs,
  companyId,
  agentId,
  agentRouteId,
  selectedRunId,
  adapterType,
  adapterConfig,
}: {
  runs: HeartbeatRun[];
  companyId: string;
  agentId: string;
  agentRouteId: string;
  selectedRunId: string | null;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
}) {
  const { isMobile } = useSidebar();
  const [expandedWinnerIds, setExpandedWinnerIds] = useState<Record<string, boolean>>({});

  // Sort by created descending
  const sorted = useMemo(
    () => [...runs].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    [runs],
  );
  const recoveryIndex = useMemo(() => indexRecoveredRetryRuns(sorted, (run) => run.id), [sorted]);
  const topLevelRuns = useMemo(
    () => sorted.filter((run) => !recoveryIndex.recoveredByRunId.has(run.id)),
    [recoveryIndex.recoveredByRunId, sorted],
  );

  // On mobile, don't auto-select so the list shows first; on desktop, auto-select latest top-level run
  const effectiveRunId = isMobile ? selectedRunId : (selectedRunId ?? topLevelRuns[0]?.id ?? sorted[0]?.id ?? null);
  const selectedWinnerId = effectiveRunId ? recoveryIndex.recoveredByRunId.get(effectiveRunId) : undefined;
  useEffect(() => {
    if (!selectedWinnerId) return;
    setExpandedWinnerIds((prev) => ({ ...prev, [selectedWinnerId]: true }));
  }, [selectedWinnerId]);
  const isWinnerExpanded = (winnerId: string) =>
    expandedWinnerIds[winnerId] !== undefined
      ? Boolean(expandedWinnerIds[winnerId])
      : selectedWinnerId === winnerId;
  const toggleWinner = (winnerId: string) =>
    setExpandedWinnerIds((prev) => ({ ...prev, [winnerId]: !isWinnerExpanded(winnerId) }));
  const selection = useSelectedHeartbeatRun(sorted, effectiveRunId, companyId, agentId);
  const selectedRun = selection.run;
  const selectedRecoveredByRunId = selectedRun ? (recoveryIndex.recoveredByRunId.get(selectedRun.id) ?? null) : null;
  if (selectedRunId && !selectedRun) {
    if (selection.loading) return <p className="text-sm text-muted-foreground">Loading run…</p>;
    return <div role="alert">
      <p className="text-sm text-destructive">{selection.error instanceof Error ? selection.error.message : "This run is unavailable for this agent."}</p>
      {selection.error && <Button variant="outline" onClick={() => { void selection.retry(); }}>Try again</Button>}
    </div>;
  }
  if (runs.length === 0 && !selectedRun) return <p className="text-sm text-muted-foreground">No runs yet.</p>;

  const renderRunRows = (highlightSelection: boolean) =>
    topLevelRuns.map((run) => {
      const healedAttempts = recoveryIndex.healedAttemptsByWinnerId.get(run.id) ?? [];
      return (
        <div key={run.id} className="border-b border-border last:border-b-0">
          <RunListItem run={run} isSelected={highlightSelection && run.id === effectiveRunId} agentId={agentRouteId} />
          {healedAttempts.length > 0 ? (
            <RecoveredRetryDisclosure
              compact
              count={healedAttempts.length}
              expanded={isWinnerExpanded(run.id)}
              onToggle={() => toggleWinner(run.id)}
            >
              {healedAttempts.map((attempt) => (
                <RunListItem
                  key={attempt.id}
                  run={attempt}
                  isSelected={highlightSelection && attempt.id === effectiveRunId}
                  agentId={agentRouteId}
                  isRecoveredAttempt
                />
              ))}
            </RecoveredRetryDisclosure>
          ) : null}
        </div>
      );
    });

  // Mobile: show either run list OR run detail with back button
  if (isMobile) {
    if (selectedRun) {
      return (
        <div className="space-y-3 min-w-0 overflow-x-hidden">
          <Link
            to={`/agents/${agentRouteId}/runs`}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors no-underline"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to runs
          </Link>
          <RunDetail key={selectedRun.id} run={selectedRun} runs={runs} agentRouteId={agentRouteId} adapterType={adapterType} adapterConfig={adapterConfig} recoveredByRunId={selectedRecoveredByRunId} />
        </div>
      );
    }
    return (
      <div className="border border-border rounded-lg overflow-x-hidden">
        {renderRunRows(false)}
      </div>
    );
  }

  // Desktop: side-by-side layout
  return (
    <div className="flex gap-0">
      {/* Left: run list — border stretches full height, content sticks */}
      <div className={cn(
        "shrink-0 border border-border rounded-lg",
        selectedRun ? "w-72" : "w-full",
      )}>
        <div className="sticky top-4 overflow-y-auto" style={{ maxHeight: "calc(100vh - 2rem)" }}>
        {renderRunRows(true)}
        </div>
      </div>

      {/* Right: run detail — natural height, page scrolls */}
      {selectedRun && (
        <div className="flex-1 min-w-0 pl-4">
          <RunDetail key={selectedRun.id} run={selectedRun} runs={runs} agentRouteId={agentRouteId} adapterType={adapterType} adapterConfig={adapterConfig} recoveredByRunId={selectedRecoveredByRunId} />
        </div>
      )}
    </div>
  );
}

/* ---- Run Detail (expanded) ---- */

export function AgentFileRunNotice({ resultJson }: { resultJson: HeartbeatRun["resultJson"] }) {
  const save = asRecord(resultJson?.instructionSave);
  const storageWarning = asNonEmptyString(save?.storageWarning);
  const error = asNonEmptyString(save?.errorMessage);
  const syncFailure = save?.contract === "agent_files" && save.state === "unavailable" && error;
  // A quota rejection is already explained by the storage warning. A separate
  // I/O failure must stay visible even when storage was full at run start.
  const showSyncFailure = syncFailure && (!storageWarning || save?.errorCode !== "AGENT_FILES_LIMIT_EXCEEDED");
  return <>
    {storageWarning && <InlineBanner tone="warning" title="Agent storage warning" compact>{storageWarning}</InlineBanner>}
    {showSyncFailure && <InlineBanner tone="warning" title="Agent file sync failed for this run" compact>{error}</InlineBanner>}
  </>;
}

export function RunAccountingMetrics({ run }: { run: HeartbeatRun }) {
  const metrics = runMetrics(run);
  if (!metrics.usageUnavailable && ![metrics.input, metrics.output, metrics.cached, metrics.cost].some(value => (value ?? 0) > 0)) return null;
  const values = [
    ["Input", metrics.input === null ? "Unavailable" : formatTokens(metrics.input)],
    ["Output", metrics.output === null ? "Unavailable" : formatTokens(metrics.output)],
    ["Cached", metrics.cached === null ? "Unavailable" : formatTokens(metrics.cached)],
    ["Cost", metrics.cost === null ? "Unavailable" : metrics.cost > 0 ? `$${metrics.cost.toFixed(4)}` : "-"],
  ];
  return (
    <div className="border-t sm:border-t-0 sm:border-l border-border p-4 grid grid-cols-2 gap-x-4 sm:gap-x-8 gap-y-3 content-center tabular-nums">
      {values.map(([label, value]) => (
        <div key={label}>
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="text-sm font-medium font-mono">{value}</div>
        </div>
      ))}
    </div>
  );
}

export function RunDetail({ run: initialRun, runs = [], agentRouteId, adapterType, adapterConfig, recoveredByRunId = null }: { run: HeartbeatRun; runs?: HeartbeatRun[]; agentRouteId: string; adapterType: string; adapterConfig: Record<string, unknown>; recoveredByRunId?: string | null }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const detail = useQuery({
    queryKey: queryKeys.runDetail(initialRun.id),
    queryFn: ({ signal }) => heartbeatsApi.get(initialRun.id, { signal }),
    enabled: Boolean(initialRun.id),
    staleTime: (query) => {
      const current = query.state.data ?? initialRun;
      return isTerminalRunStatus(current.status) && !hasPendingRunRecovery(current) ? Infinity : 0;
    },
    refetchOnWindowFocus: (query) => hasPendingRunRecovery(query.state.data ?? initialRun),
    refetchInterval: (query) => runDetailRefetchIntervalMs(
      (query.state.data ?? initialRun).status,
    ),
    refetchIntervalInBackground: false,
  });
  const { data: hydratedRun, refetch, error: detailError } = detail;
  const run = hydratedRun ?? initialRun;
  const recoveryPending = hasPendingRunRecovery(run);
  const failed = run.status === "failed" || run.status === "timed_out";
  // The run list can lack the execution projection. Load the recovery state before offering a new attempt.
  const needsRecoveryDetails = failed && adapterType === "paperclip_runner" && !hydratedRun && !run.execution;
  const canRetryRun = failed && !needsRecoveryDetails && !recoveredByRunId && !recoveryPending
    && run.execution?.phase !== "recovery_needed" && !run.execution?.successorRunId;
  const retryAt = run.execution?.retryAt;
  useEffect(() => {
    // The recovery window can close without changing the failed run's status.
    // Recheck once at the scheduled retry or after the one-minute control window.
    if (!recoveryPending || recoveredByRunId || run.execution?.successorRunId) return;
    const untilRetry = retryAt ? Date.parse(retryAt) - Date.now() : 0;
    const delay = untilRetry > 0 ? Math.min(untilRetry + 1_000, 2_147_483_647) : 60_000;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void refetch({ cancelRefetch: false });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [recoveryPending, recoveredByRunId, run.id, run.execution?.successorRunId, retryAt, refetch]);
  const isTerminalRun = isTerminalRunStatus(run.status);
  const terminalCapturingDeadlineRef = useRef<number | null>(null);
  useEffect(() => {
    terminalCapturingDeadlineRef.current = null;
  }, [run.id, isTerminalRun]);
  useEffect(() => {
    if (!run.id) return;
    if (!isTerminalRun) {
      markRunObservedLive(queryClient, "run-detail", run.id);
      return;
    }
    if (consumeRunObservedLive(queryClient, "run-detail", run.id)) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.providerTraceMetadata(run.companyId, [run.id]),
      });
    }
  }, [isTerminalRun, queryClient, run.companyId, run.id]);
  const { data: boardAccess } = useQuery(agentDetailBoardAccessQueryOptions());
  const canUseProviderTrace =
    boardAccess?.source === "local_implicit" ||
    boardAccess?.isInstanceAdmin === true;
  const runToolbarSlotsResult = usePluginSlots({
    slotTypes: ["toolbarButton"],
    entityType: "run",
    companyId: run.companyId,
    enabled: Boolean(run.companyId),
  });
  const runToolbarSlots = runToolbarSlotsResult?.errorMessage
    ? []
    : (runToolbarSlotsResult?.slots ?? []);
  const canRerunWithProviderTrace = canUseProviderTrace && supportsRawProviderTrace(adapterType, adapterConfig)
    && !["queued", "running"].includes(run.status) && !needsRecoveryDetails && !recoveryPending;
  const { data: providerTraceRows } = useQuery({
    queryKey: queryKeys.providerTraceMetadata(run.companyId, [run.id]),
    queryFn: ({ signal }) => heartbeatsApi.providerTraceMetadata(run.companyId, [run.id], { signal }),
    enabled: canUseProviderTrace,
    staleTime: (query) => {
      if (!isTerminalRun) return 0;
      const trace = query.state.data?.[0];
      return trace?.status === "capturing" ? 0 : Infinity;
    },
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      if (run.status === "running" || run.status === "queued") return 3000;
      if (isTerminalRun && query.state.data?.[0]?.status === "capturing") {
        const now = Date.now();
        if (terminalCapturingDeadlineRef.current === null) {
          terminalCapturingDeadlineRef.current = now + 15_000;
        }
        return now < terminalCapturingDeadlineRef.current ? 3000 : false;
      }
      return false;
    },
  });
  const providerTraceMetadata = providerTraceRows?.[0] ?? null;
  const metrics = runMetrics(run);
  const { data: userDirectory } = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(run.companyId),
    queryFn: ({ signal }) => accessApi.listUserDirectory(run.companyId, { signal }),
    enabled: Boolean(run.companyId && run.responsibleUserId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const responsibleUserName = useMemo(() => {
    if (!run.responsibleUserId) return null;
    const entry = userDirectory?.users.find(
      (candidate) => candidate.principalId === run.responsibleUserId,
    );
    return entry?.user?.name ?? entry?.user?.email ?? null;
  }, [run.responsibleUserId, userDirectory]);
  const responsibleDenialCode = isResponsibleUserDenialCode(run.errorCode) ? run.errorCode : null;
  const [sessionOpen, setSessionOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [claudeLoginResult, setClaudeLoginResult] = useState<ClaudeLoginResult | null>(null);

  useEffect(() => {
    setClaudeLoginResult(null);
  }, [run.id]);

  const grokWork = run.driverKind === "grok_bot_mcp";
  const duetWork = isDuetRun(run);
  const cancelRun = useMutation({
    mutationFn: () => {
      if (grokWork) return grokBotApi.stop(run.companyId, run.agentId, run.id);
      if (run.status !== "failed") return heartbeatsApi.cancel(run.id);
      return stopFailedNativeRun(initialRun.id, initialRun.companyId);
    },
    onSettled: () => {
      const refreshedRun = queryClient.invalidateQueries({ queryKey: queryKeys.runDetail(run.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      return refreshedRun;
    },
  });
  const stopResult = duetWork && !isTerminalRun ? asRecord(cancelRun.data) : null;
  const duetCancelled = stopResult?.status === "cancelled" && stopResult.id === run.id &&
    stopResult.companyId === run.companyId && stopResult.agentId === run.agentId;
  const canResumeLostRun = run.errorCode === "process_lost" && run.status === "failed";
  const resumePayload = useMemo(() => {
    const payload: Record<string, unknown> = {
      resumeFromRunId: run.id,
    };
    const context = asRecord(run.contextSnapshot);
    if (!context) return payload;
    const issueId = asNonEmptyString(context.issueId);
    const taskId = asNonEmptyString(context.taskId);
    const taskKey = asNonEmptyString(context.taskKey);
    const commentId = asNonEmptyString(context.wakeCommentId) ?? asNonEmptyString(context.commentId);
    if (issueId) payload.issueId = issueId;
    if (taskId) payload.taskId = taskId;
    if (taskKey) payload.taskKey = taskKey;
    if (commentId) payload.commentId = commentId;
    return payload;
  }, [run.contextSnapshot, run.id]);
  const resumeRun = useMutation({
    mutationFn: async () => {
      const result = await agentsApi.wakeup(run.agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "resume_process_lost_run",
        payload: resumePayload,
      }, run.companyId);
      if (!("id" in result)) {
        throw new Error(result.message ?? "Resume request was skipped.");
      }
      return result;
    },
    onSuccess: (resumedRun) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      navigate(`/agents/${agentRouteId}/runs/${resumedRun.id}`);
    },
  });

  const retryPayload = useMemo(() => {
    const payload: Record<string, unknown> = {};
    const context = asRecord(run.contextSnapshot);
    if (!context) return payload;
    const issueId = asNonEmptyString(context.issueId);
    const taskId = asNonEmptyString(context.taskId);
    const taskKey = asNonEmptyString(context.taskKey);
    if (issueId) payload.issueId = issueId;
    if (taskId) payload.taskId = taskId;
    if (taskKey) payload.taskKey = taskKey;
    return payload;
  }, [run.contextSnapshot]);
  const retryRun = useMutation({
    mutationFn: async () => {
      return agentsApi.retryFailedRun(run.agentId, run.id, run.companyId);
    },
    onSuccess: (newRun) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      if (newRun.runId)
        navigate(`/agents/${agentRouteId}/runs/${newRun.runId}`);
      else if (newRun.issueId) navigate(`/issues/${newRun.issueId}`);
    },
  });

  const rerunWithTrace = useMutation({
    mutationFn: async () => {
      const result = await agentsApi.wakeup(run.agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "rerun_with_provider_trace",
        payload: retryPayload,
        debug: { providerTrace: "raw" },
      }, run.companyId);
      if (!("id" in result)) {
        throw new Error(result.message ?? "Trace re-run was skipped.");
      }
      return result;
    },
    onSuccess: (newRun) => {
      setInspectorOpen(false);
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      navigate(`/agents/${agentRouteId}/runs/${newRun.id}`);
    },
  });

  const { data: touchedIssues } = useQuery({
    queryKey: queryKeys.runIssues(run.id),
    queryFn: ({ signal }) => activityApi.issuesForRun(run.id, { signal }),
    staleTime: isTerminalRun ? 60_000 : 0,
    refetchOnWindowFocus: false,
  });
  const touchedIssueIds = useMemo(
    () => Array.from(new Set((touchedIssues ?? []).map((issue) => issue.issueId))),
    [touchedIssues],
  );

  const clearSessionsForTouchedIssues = useMutation({
    mutationFn: async () => {
      if (touchedIssueIds.length === 0) return 0;
      await Promise.all(touchedIssueIds.map((issueId) => agentsApi.resetSession(run.agentId, issueId, run.companyId)));
      return touchedIssueIds.length;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.runtimeState(run.agentId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.taskSessions(run.agentId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.runIssues(run.id) });
    },
  });

  const runClaudeLogin = useMutation({
    mutationFn: () => agentsApi.loginWithClaude(run.agentId, run.companyId),
    onSuccess: (data) => {
      setClaudeLoginResult(data);
    },
  });

  const isRunning = run.status === "running" && !!run.startedAt && !run.finishedAt;
  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    if (!run.startedAt) return 0;
    return Math.max(0, Math.round((Date.now() - new Date(run.startedAt).getTime()) / 1000));
  });

  useEffect(() => {
    if (!isRunning || !run.startedAt) return;
    const startMs = new Date(run.startedAt).getTime();
    setElapsedSec(Math.max(0, Math.round((Date.now() - startMs) / 1000)));
    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.round((Date.now() - startMs) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [isRunning, run.startedAt]);

  const timeFormat: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
  const startTime = run.startedAt ? new Date(run.startedAt).toLocaleTimeString("en-US", timeFormat) : null;
  const endTime = run.finishedAt ? new Date(run.finishedAt).toLocaleTimeString("en-US", timeFormat) : null;
  const durationSec = run.startedAt && run.finishedAt
    ? Math.round((new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000)
    : null;
  const displayDurationSec = durationSec ?? (isRunning ? elapsedSec : null);
  const hasSession = !!(run.sessionIdBefore || run.sessionIdAfter);
  const sessionChanged = run.sessionIdBefore && run.sessionIdAfter && run.sessionIdBefore !== run.sessionIdAfter;
  const sessionId = run.sessionIdAfter || run.sessionIdBefore;
  const hasNonZeroExit = run.exitCode !== null && run.exitCode !== 0;

  return (
    <div className="space-y-4 min-w-0">
      {recoveredByRunId ? (
        <RecoveredAttemptNotice winnerRunId={recoveredByRunId} agentRouteId={agentRouteId} />
      ) : null}
      {/* Workspace-validation recovery: surfaces the recovery card when this run was declined over a
          git workspace it could not validate, wired to the same reconcile / repair / re-issue /
          break-glass handlers as the task detail page. */}
      <RunWorkspaceRecoverySurface run={run} />
      {needsRecoveryDetails && detailError && (
        <InlineBanner tone="warning" compact actions={
          <Button size="sm" variant="outline" onClick={() => void refetch()}>Reload details</Button>
        }>
          {describeError(detailError, { action: "check run recovery" }).body}
        </InlineBanner>
      )}
      <AiConnectionPoolRunDetails context={run.contextSnapshot} />
      {!isTerminalRun && !recoveredByRunId && (!run.driverKind || duetWork) && (
        <DuetRunDetailPickup key={initialRun.id} initialRun={initialRun} detail={detail} stopping={cancelRun.isPending || cancelRun.isSuccess} />
      )}
      {grokWork && <p className="text-sm text-muted-foreground">Runs in Grok Bot. Usage not reported. Stopping this session revokes Paperclip authority; remote execution may continue. This view contains Paperclip-reported activity. {isRunning ? GROK_BOT_APPROVAL_GUIDANCE : "Open the Grok Bot desktop app to inspect it."}</p>}
      {run.driverKind === "claude_duet_mcp" && (
        <p className="text-sm text-muted-foreground">
          {failed && !recoveredByRunId && run.execution?.successorRunId && run.execution.successorRunId !== run.id && (
            <DuetReplacementLink run={run} runs={runs} agentRouteId={agentRouteId} successorId={run.execution.successorRunId} />
          )}
          Claude Duet doesn’t report usage or cost. Stop ends this run’s Paperclip access. Check <a className="underline" href="https://claude.ai/duet" target="_blank" rel="noopener noreferrer">Claude Duet</a> for active work or pending approvals.
        </p>
      )}
      {/* Run summary card */}
      <div className="border border-border rounded-lg overflow-hidden">
        <div className="flex flex-col sm:flex-row">
          {/* Left column: status + timing */}
          <div className="flex-1 p-4 space-y-3">
            <div className="flex items-center gap-2 flex-wrap">
              <StatusBadge status={duetCancelled ? "cancelled" : run.status} />
              <ProviderTraceStatusBadge
                trace={providerTraceMetadata}
                requested={runRequestedProviderTrace(run.contextSnapshot)}
                showOff
              />
              {(((run.status === "running" || run.status === "queued") && !duetCancelled && run.execution?.canStop !== false) ||
                (run.status === "failed" && run.driverKind !== "grok_bot_mcp" && run.execution?.canStop === true)) && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive text-xs h-6 px-2"
                  onClick={() => cancelRun.mutate()}
                  disabled={cancelRun.isPending}
                >
                  {runCancellationLabel({ grokWork, duetWork, isFailed: run.status === "failed", isPending: cancelRun.isPending })}
                </Button>
              )}
              {canResumeLostRun && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs h-6 px-2"
                  onClick={() => resumeRun.mutate()}
                  disabled={resumeRun.isPending}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1" />
                  {resumeRun.isPending ? "Resuming…" : "Resume"}
                </Button>
              )}
              {canRetryRun && !canResumeLostRun && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs h-6 px-2"
                  onClick={() => retryRun.mutate()}
                  disabled={retryRun.isPending}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1" />
                  {retryRun.isPending ? "Retrying…" : "Retry"}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="text-xs h-6 px-2"
                onClick={() => setInspectorOpen(true)}
              >
                <Eye className="h-3.5 w-3.5 mr-1" />
                Inspect run
              </Button>
              {runToolbarSlots.map((slot) => (
                <PluginSlotMount
                  key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
                  slot={slot}
                  context={{
                    companyId: run.companyId,
                    entityType: "run",
                    entityId: run.id,
                  }}
                  fallback={null}
                />
              ))}
              {canRerunWithProviderTrace ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs h-6 px-2"
                  onClick={() => rerunWithTrace.mutate()}
                  disabled={rerunWithTrace.isPending}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1" />
                  {rerunWithTrace.isPending ? "Starting…" : "Re-run with provider trace"}
                </Button>
              ) : null}
            </div>
            {/* Adapter type · provider · model */}
            {(() => {
              const displayProvider = metrics.provider
                ?? asNonEmptyString(adapterConfig?.provider);
              const displayModel = metrics.model
                ?? asNonEmptyString(adapterConfig?.model);
              if (!adapterType && !displayProvider && !displayModel) return null;
              return (
                <div className="text-(length:--text-micro) text-muted-foreground font-mono flex items-center gap-1.5 flex-wrap">
                  {adapterType && (
                    <span className="bg-muted rounded px-1.5 py-0.5 text-(length:--text-nano) font-medium uppercase tracking-wide">{adapterType.replace(/_/g, " ")}</span>
                  )}
                  {displayProvider && displayModel && (
                    <span>{displayProvider}/{displayModel}</span>
                  )}
                  {!displayProvider && displayModel && (
                    <span>{displayModel}</span>
                  )}
                </div>
              );
            })()}
            {run.responsibleUserId && (
              <div
                data-testid="run-detail-on-behalf-of"
                className="text-xs text-muted-foreground"
              >
                On behalf of{" "}
                <span className={cn("text-foreground", ANALYTICS_MASK_CLASS)}>
                  {responsibleUserName ?? responsibleUserLabel(null)}
                </span>
              </div>
            )}
            {Boolean(run.identityHistory?.length) && (
              <details className="text-xs text-muted-foreground" data-testid="run-identity-history">
                <summary className="cursor-pointer">GitHub identity history</summary>
                <ol className={cn("mt-2 space-y-2", ANALYTICS_MASK_CLASS)}>
                  {run.identityHistory!.map((identity) => {
                    const person = userDirectory?.users.find((entry) => entry.principalId === identity.responsibleUserId);
                    return (
                      <li key={identity.id}>
                        <span className="text-foreground">{person?.user?.name ?? person?.user?.email ?? identity.responsibleUserId ?? "No responsible person"}</span>
                        {" · "}{identity.cause}{" · "}{identity.status}
                        {identity.github ? (
                          <span className="block">
                            {identity.github.login ? `@${identity.github.login} · ` : ""}
                            {identity.github.source ? `${identity.github.source} · ` : ""}
                            {identity.github.status}{identity.github.reason ? `: ${identity.github.reason}` : ""}
                          </span>
                        ) : <span className="block">No GitHub operation recorded</span>}
                      </li>
                    );
                  })}
                </ol>
              </details>
            )}
            {cancelRun.error && (
              <div className="text-xs text-destructive" role="alert">
                {cancelRun.error instanceof Error ? cancelRun.error.message : "Failed to stop run"}
              </div>
            )}
            {resumeRun.isError && ( // query-error-ok: mutation result, not a query
              <div className="text-xs text-destructive">
                {resumeRun.error instanceof Error ? resumeRun.error.message : "Failed to resume run"}
              </div>
            )}
            {retryRun.isError && ( // query-error-ok: mutation result, not a query
              <div className="text-xs text-destructive">
                {retryRun.error instanceof Error ? retryRun.error.message : "Failed to retry run"}
              </div>
            )}
            {startTime && (
              <div className="space-y-0.5">
                <div className="text-sm font-mono">
                  {startTime}
                  {endTime && <span className="text-muted-foreground"> &rarr; </span>}
                  {endTime}
                </div>
                <div className="text-(length:--text-micro) text-muted-foreground">
                  {relativeTime(run.startedAt!)}
                  {run.finishedAt && <> &rarr; {relativeTime(run.finishedAt)}</>}
                </div>
                {displayDurationSec !== null && (
                  <div className="text-xs text-muted-foreground">
                    Duration: {displayDurationSec >= 60 ? `${Math.floor(displayDurationSec / 60)}m ${displayDurationSec % 60}s` : `${displayDurationSec}s`}
                  </div>
                )}
              </div>
            )}
            <AgentFileRunNotice resultJson={run.resultJson} />
            {run.errorCode !== "sandbox_disk_full" && readProviderFailure(run.resultJson?.providerFailure) ? (
              <ProviderFailureNotice failure={readProviderFailure(run.resultJson?.providerFailure)!} />
            ) : runFailureMessage(run) && (
              <div className="text-xs">
                <span className="text-destructive"><ProviderLimitMessage>{runFailureMessage(run)!}</ProviderLimitMessage></span>
                {run.errorCode && <span className="text-muted-foreground ml-1">({run.errorCode})</span>}
              </div>
            )}
            {run.errorCode === "claude_auth_required" && adapterType === "claude_local" && (
              <div className="space-y-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => runClaudeLogin.mutate()}
                  disabled={runClaudeLogin.isPending}
                >
                  {runClaudeLogin.isPending ? "Running claude login..." : "Login to Claude Code"}
                </Button>
                {runClaudeLogin.isError && ( // query-error-ok: mutation result, not a query
                  <p className="text-xs text-destructive">
                    {runClaudeLogin.error instanceof Error
                      ? runClaudeLogin.error.message
                      : "Failed to run Claude login"}
                  </p>
                )}
                {claudeLoginResult?.loginUrl && (
                  <p className="text-xs">
                    Login URL:
                    <a
                      href={claudeLoginResult.loginUrl}
                      className={uiStyle("text-blue-600 underline underline-offset-2 ml-1 break-all dark:text-blue-400", "text-info underline underline-offset-2 ml-1 break-all")}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {claudeLoginResult.loginUrl}
                    </a>
                  </p>
                )}
                {claudeLoginResult && (
                  <>
                    {!!claudeLoginResult.stdout && (
                      <pre className={cn(`${uiStyle("bg-neutral-100 dark:bg-neutral-950", "bg-muted")} rounded-md p-3 text-xs font-mono text-foreground overflow-x-auto whitespace-pre-wrap`, ANALYTICS_MASK_CLASS)}>
                        {claudeLoginResult.stdout}
                      </pre>
                    )}
                    {!!claudeLoginResult.stderr && (
                      <pre className={cn(`${uiStyle("bg-neutral-100 dark:bg-neutral-950 rounded-md p-3 text-xs font-mono text-red-700 dark:text-red-300", "bg-muted rounded-md p-3 text-xs font-mono text-destructive")} overflow-x-auto whitespace-pre-wrap`, ANALYTICS_MASK_CLASS)}>
                        {claudeLoginResult.stderr}
                      </pre>
                    )}
                  </>
                )}
              </div>
            )}
            {responsibleDenialCode && (
              <ResponsibleUserDenialNotice
                code={responsibleDenialCode}
                userName={responsibleUserName}
              />
            )}
            {hasNonZeroExit && (
              <div className={uiStyle("text-xs text-red-600 dark:text-red-400", "text-xs text-destructive")}>
                Exit code {run.exitCode}
                {run.signal && <span className="text-muted-foreground ml-1">(signal: {run.signal})</span>}
              </div>
            )}
            <RunRetryDetails run={run} agentRouteId={agentRouteId} />
          </div>

          <RunAccountingMetrics run={run} />
        </div>

        {/* Collapsible session row */}
        {hasSession && (
          <div className="border-t border-border">
            <button
              className="flex items-center gap-1.5 w-full px-4 py-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
              onClick={() => setSessionOpen((v) => !v)}
            >
              <ChevronRight className={cn("h-3 w-3 transition-transform", sessionOpen && "rotate-90")} />
              Session
              {sessionChanged && <span className={uiStyle("text-yellow-400 ml-1", "text-warning ml-1")}>(changed)</span>}
            </button>
            {sessionOpen && (
              <div className="px-4 pb-3 space-y-1 text-xs">
                {run.sessionIdBefore && (
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground w-12">{sessionChanged ? "Before" : "ID"}</span>
                    <CopyText text={run.sessionIdBefore} className="font-mono" />
                  </div>
                )}
                {sessionChanged && run.sessionIdAfter && (
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground w-12">After</span>
                    <CopyText text={run.sessionIdAfter} className="font-mono" />
                  </div>
                )}
                {touchedIssueIds.length > 0 && (
                  <div className="pt-1">
                    <button
                      type="button"
                      className="text-(length:--text-micro) text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-60"
                      disabled={clearSessionsForTouchedIssues.isPending}
                      onClick={() => {
                        const issueCount = touchedIssueIds.length;
                        const confirmed = window.confirm(
                          `Clear session for ${issueCount} issue${issueCount === 1 ? "" : "s"} touched by this run?`,
                        );
                        if (!confirmed) return;
                        clearSessionsForTouchedIssues.mutate();
                      }}
                    >
                      {clearSessionsForTouchedIssues.isPending
                        ? "clearing session..."
                        : "clear session for these tasks"}
                    </button>
                    {clearSessionsForTouchedIssues.isError && ( // query-error-ok: mutation result, not a query
                      <p className="text-(length:--text-micro) text-destructive mt-1">
                        {clearSessionsForTouchedIssues.error instanceof Error
                          ? clearSessionsForTouchedIssues.error.message
                          : "Failed to clear sessions"}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Issues touched by this run */}
      {touchedIssues && touchedIssues.length > 0 && (
        <div className="space-y-2">
          <span className="text-xs font-medium text-muted-foreground">Tasks Touched ({touchedIssues.length})</span>
          <div className="border border-border rounded-lg divide-y divide-border">
            {touchedIssues.map((issue) => (
              <Link
                key={issue.issueId}
                to={`/issues/${issue.identifier ?? issue.issueId}`}
                className="flex items-center justify-between w-full px-3 py-2 text-xs hover:bg-accent/20 transition-colors text-left no-underline text-inherit"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <StatusBadge status={issue.status} />
                  <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{issue.title}</span>
                </div>
                <span className="font-mono text-muted-foreground shrink-0 ml-2">{issue.identifier ?? issue.issueId.slice(0, 8)}</span>
              </Link>
            ))}
          </div>
        </div>
      )}

      {/* stderr excerpt for failed runs */}
      {run.stderrExcerpt && (
        <div className="space-y-1">
          <span className={uiStyle("text-xs font-medium text-red-600 dark:text-red-400", "text-xs font-medium text-destructive")}>stderr</span>
          <pre className={cn(`${uiStyle("bg-neutral-100 dark:bg-neutral-950 rounded-md p-3 text-xs font-mono text-red-700 dark:text-red-300", "bg-muted rounded-md p-3 text-xs font-mono text-destructive")} overflow-x-auto whitespace-pre-wrap`, ANALYTICS_MASK_CLASS)}>{run.stderrExcerpt}</pre>
        </div>
      )}

      {/* stdout excerpt when no log is available */}
      {run.stdoutExcerpt && !run.logRef && (
        <div className="space-y-1">
          <span className="text-xs font-medium text-muted-foreground">stdout</span>
          <pre className={cn(`${uiStyle("bg-neutral-100 dark:bg-neutral-950", "bg-muted")} rounded-md p-3 text-xs font-mono text-foreground overflow-x-auto whitespace-pre-wrap`, ANALYTICS_MASK_CLASS)}>{run.stdoutExcerpt}</pre>
        </div>
      )}

      {(() => {
        const fold = readSourceResolvedWatchdogFold(run.resultJson);
        if (!fold) return null;
        if (run.status === "failed" || run.status === "timed_out") return null;
        return <SourceResolvedFoldCallout fold={fold} finalizedAt={run.finishedAt} />;
      })()}

      {/* Log viewer */}
      <LogViewer run={run} adapterType={adapterType} />
      <ScrollToBottom />
      <RunnerInspector
        runId={run.id}
        run={run}
        open={inspectorOpen}
        onOpenChange={setInspectorOpen}
        onRerunWithTrace={canRerunWithProviderTrace ? () => rerunWithTrace.mutate() : undefined}
      />
    </div>
  );
}
