import { UndoMessageProvider } from "@/components/task-chat/UndoMessage";
import { MessageThreadProvider, useMessageThreadControl } from "@/components/task-chat/MessageThreadControls";
import { isRunUndone, undoableMessageId } from "@/lib/undo-message";
import { bindTaskViewport } from "@/hooks/task-viewport";
import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { createUuid } from "@/lib/uuid";
import { invalidateInteractionRecordViews } from "@/lib/attention-record-views";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { mentionPoolIndexQuery } from "@/lib/mention-pool-query";
import { useIssueIdBatches } from "@/hooks/useIssueIdBatches";
import { TaskChatLoadingShell } from "@/components/task-chat/TaskChatLoadingShell";
import { useConversationHistoryPages, type ConversationHistoryPage } from "@/hooks/useConversationHistoryPages";
import { taskChatHashAnchor } from "@/components/task-chat/scroll-navigation";
import { AgentChatReadProvider } from "@/hooks/useAgentChatRead";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { bindAccount } from "@/lib/account-scope";
import { mergeWindowComments, useIssueHistoryWindow } from "../hooks/useIssueHistoryWindow";
import type {
  AcceptRoutineTemplateOfferInput,
  DeclineRoutineTemplateOfferInput,
  IssueQueuedCommentQueue,
  MinichatPageContextPayload,
  RecommendRoutineTemplateInteraction,
} from "@paperclipai/shared";
import type { RoutineTemplateOfferAcceptedSummary } from "@/components/routines/RoutineTemplateOfferCard";
import { useTaskRunLiveUpdates } from "../context/LiveUpdatesProvider";
import { liveRunRefetchInterval } from "../lib/live-runs-cache";
import { useTaskRetry } from "../hooks/useTaskRetry";
import {
  readIssueRunStateFromCache,
  resolveInterruptibleIssueRun,
  useStopStartingRun,
} from "../hooks/useStopStartingRun";
import { grokBotApi } from "@/api/grokBot";
import { GROK_BOT_APPROVAL_GUIDANCE } from "@/components/GrokBotWorkSummary";
import { WorkspaceBaseRefRecoveryProvider } from "../components/WorkspaceBaseRefRecovery";
import { WorkspaceRetryControl } from "../components/WorkspaceRetryButton";
import { isLockedIssueStub, LockedIssueChip } from "@/components/LockedIssueChip";
import { canManageIssuePrivacy, currentBoardAccessQueryOptions } from "../lib/issuePrivacy";
import { TextAttachmentContext } from "../context/TextAttachmentContext";
import { TaskRecordPanelContext } from "../context/TaskRecordPanelContext";
import { TaskPanelPeekContext, type TaskPanelPeek, type TaskPanelPeekTarget } from "../context/TaskPanelPeekContext";
import { useTaskPluginPanels, taskPluginPanelActivationKey, taskPluginPanelId } from "@/hooks/useTaskPluginPanels";
import { useTaskBrowsers, useBrowserArrivals } from "@/hooks/useTaskBrowsers";
const LazyWorkspaceExportRecovery = lazy(() =>
  import("../components/WorkspaceExportRecovery").then((m) => ({
    default: m.WorkspaceExportRecovery,
  })),
);

function isPreviousServerStopCause(cause: string | null | undefined) {
  return (
    cause === "native_workspace_finalization_owner_unverified" ||
    cause === "native_controller_host_unverified" ||
    cause === "ownership_owner_unprovable"
  );
}
import { DispositionRecoveryProvider } from "../components/DispositionRecoveryNotice";
import { AgentAvatar } from "@/components/AgentAvatar";
import { mergeComposerRunSettings, type ComposerRunSettings } from "@/components/task-chat/composer-run-settings";
import { AgentIdentity } from "@/components/AgentIdentity";
import { clearLegacyChatMessageRequests } from "@/lib/chat-message-request";
import { isOnboardingWelcomeChoice, OnboardingWelcomeContext, type WelcomeAnimation } from "@/lib/onboarding-chat";
import { agentChatDraft } from "@/lib/agent-chat-draft";
import { useOnboardingReplyDisplay } from "@/hooks/useOnboardingReplyDisplay";
import { captureAgentChatMessageSent } from "@/lib/analytics/onboarding-analytics";
import { hasProductAnalyticsClient, subscribeFeatureFlags } from "@/lib/analytics/product-analytics";
import { trackRecentProject } from "@/lib/recent-projects";
import type { TaskComposerPause } from "../components/task-chat/TaskChatPausedTakeover";
import { IssueCreatedFromNote } from "@/components/task-detail/IssueCreatedFromNote";
import { EmailThreadProvider } from "../components/EmailMessageCard";
import { TaskTranscriptAgents } from "../components/task-chat/TaskChatBubble";
const LazyEmailTaskActivity = lazy(() =>
  import("../components/EmailTaskActivity").then((m) => ({
    default: m.EmailTaskActivity,
  })),
);
import { TaskChatScrollNavigation, taskChatScrollEntry } from "@/components/task-chat/scroll-navigation";
import { TrialBlockedBannerSlot } from "@/components/TrialBlockedBannerSlot";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";
import { requestCloudTrialConnectModal } from "@/lib/cloud-trial-gate";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { createTaskHeaderMotion } from "@/components/task-detail/task-header-motion";
import { detailTitleClassName } from "@/lib/detailTypography";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
  type Ref,
} from "react";
import { pickTextColorForPillBg } from "@/lib/color-contrast";
import { applyCompanyPrefix } from "@/lib/company-routes";
import {
  Link,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from "@/lib/router";
import {
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import {
  usePublishSharedQueryData,
  useSharedPollingQuery,
} from "@/hooks/useSharedPolling";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { classifySendFailure } from "../lib/pending-send";
import { startConfirmedIssueTextRead, useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";
import { SubtaskCancellationError, TaskCancellationDismissedError, useTaskCancellation } from "../hooks/useTaskCancellation";
import { describeInteractionResolutionFailure, interactionResolutionErrorMessage } from "../lib/interaction-resolution-error";
import { approvalsApi } from "../api/approvals";
import { activityApi, type RunForIssue } from "../api/activity";
import {
  fetchRecentIssueRunWindow,
  invalidateCommentInputFacts,
  issueCommentInputFactsQueryKey,
  issueInputCommentIds,
  knownRecentIssueRuns,
  recentIssueRunWindowQueryKey,
  type RecentIssueRunWindow,
} from "../lib/issue-chat-history-queries";
import { getIssueActivityQueryOptions, getIssueThreadActivityQueryOptions, invalidateIssueActivity, ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS } from "../lib/issue-detail-activity-query";
import {
  readFromIssueChatBootstrap,
  registerEarlyAgentChatBootstrapAliases,
  rememberIssueChatBackgroundWarm,
  sameIds,
  startIssueChatBootstrap,
} from "../lib/issue-chat-bootstrap";
import { hasFreshIssueChatFirstFrame, ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "../lib/issueChatBootstrapCache";
import { recordTaskOpen } from "../lib/persisted-query-cache";
import {
  heartbeatsApi,
  type ActiveRunForIssue,
  type LiveRunForIssue,
} from "../api/heartbeats";
import { instanceSettingsApi } from "../api/instanceSettings";
import { accessApi } from "../api/access";
import {
  canBoardManageRuntime,
  canBoardConfirmOwnerStop,
  canBoardResolveRecoveryAction,
  isRetainedWorkspaceExportCause,
  isWorkspaceExportRecoverySuperseded,
  readRecoveryReconcileWorkspaceId,
  selectCurrentLiveRunIds,
} from "../lib/recovery-reconcile";
import { agentsApi } from "../api/agents";
import { authApi } from "../api/auth";
import { executionWorkspacesApi } from "../api/execution-workspaces";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { usePanel } from "../context/PanelContext";
import {
  agentChatPanelScopeKey,
  readAgentChatPanelVisible,
  writeAgentChatPanelVisible,
} from "../lib/agent-chat-panel-state";
import { useSidebar } from "../context/SidebarContext";
import { useToastActions } from "../context/ToastContext";
import { DOCUMENT_TITLE_SEPARATOR, useBreadcrumbs } from "../context/BreadcrumbContext";
import {
  assigneeValueFromSelection,
  formatAssigneeUserLabel,
  formatUserLabel,
  suggestedCommentAssigneeValue,
} from "../lib/assignees";
import {
  buildCompanyUserInlineOptions,
  buildCompanyUserLabelMap,
  buildCompanyUserProfileMap,
  buildMarkdownMentionOptions,
  isAgentTaskTarget,
} from "../lib/company-members";
import {
  extractIssueTimelineEvents,
  extractIssueWorkModeChanges,
} from "../lib/issue-timeline-events";
import { projectChatDraftKey } from "@/components/project-chat/project-chat-room";
import { queryKeys } from "../lib/queryKeys";
import { keepPreviousDataForSameQueryTail } from "../lib/query-placeholder-data";
import { useIssueWorkProducts } from "../hooks/useIssueWorkProducts";
import {
  isQueuedInterruptHandoff,
  mergePendingIssueQueuedComments,
  normalizeIssueQueuedCommentQueue,
  pendingSendEntryIds,
  startingQueuedCommentIds,
} from "../lib/issue-queued-comment-queue";
import {
  agentUsuallySteers,
  CONVERSATION_LIVE_STEERING_GRACE_MS,
  LIVE_STEERING_GRACE_MS,
  liveSteeringPlacements,
  steeredMessageAnchorAt,
  type LivePlacement,
} from "../lib/live-steering";
import { useSentWhileIdle, useStartedRuns } from "../hooks/useMessageStart";
import { useLiveSteeringDelivery, useLiveSteeringState, useTurnHandover } from "../hooks/useLiveSteering";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import {
  hasLegacyIssueDetailQuery,
  createIssueDetailPath,
  readIssueDetailLocationState,
  readIssueDetailBreadcrumb,
  readIssueDetailHeaderSeed,
  withIssueDetailHeaderSeed,
  rememberIssueDetailLocationState,
} from "../lib/issueDetailBreadcrumb";
import {
  resolveIssueActiveRun,
  shouldTrackIssueActiveRun,
} from "../lib/issueActiveRun";
import { prefetchIssueThread } from "../lib/issue-thread-queries";
import { getIssueCoreQueryOptions, getIssueDetailQueryOptions, isColdIssueChat } from "../lib/issueDetailCache";
import {
  recordIssueDetailReadiness,
  ISSUE_DETAIL_HEADER_MEASURE,
  ISSUE_DETAIL_HEADER_PAINT_MARK,
  reportIssueDetailWebVitals,
  scheduleIssueDetailPaintMeasure,
  useScheduleIssueDetailContentPaint,
} from "../lib/issue-detail-performance";
import {
  useIssueDetailNavigationPaint,
  useIssueDetailPageReadiness,
} from "../hooks/useIssueDetailReadiness";
import {
  beginLocalInboxArchive,
  boundLocalInboxArchive,
  cancelInboxIssueQueries,
  confirmLocalInboxArchive,
  invalidateInboxIssueQueries,
  getIssuePresenceInActiveInboxCaches,
  removeIssueFromInboxCaches,
  restoreIssueToInboxCaches,
  snapshotInboxIssueCaches,
  type InboxIssueCacheSnapshot,
} from "../lib/inboxArchiveCache";
import {
  isShortcutBlockedByDialog,
  resolveIssueDetailGoKeyAction,
  resolveInboxQuickArchiveKeyAction,
} from "../lib/keyboardShortcuts";
import {
  applyOptimisticIssueCommentUpdate,
  applyLocalQueuedIssueCommentState,
  createOptimisticIssueComment,
  flattenIssueCommentPages,
  getNextIssueCommentPageParam,
  ISSUE_COMMENT_PAGE_SIZE,
  isQueuedIssueComment,
  loadRemainingIssueCommentPages,
  matchesIssueRef,
  mergeIssueComments,
  removeIssueCommentFromPages,
  shouldAutoloadOlderIssueComments,
  takeOptimisticIssueComment,
  upsertIssueCommentInPages,
  type IssueCommentReassignment,
  type OptimisticIssueComment,
} from "../lib/optimistic-issue-comments";
import {
  clearIssueExecutionRun,
  removeLiveRunById,
  upsertInterruptedRun,
} from "../lib/optimistic-issue-runs";
import { useProjectOrder } from "../hooks/useProjectOrder";
import { isEligibleRecentTask, recordRecentTask } from "../lib/recent-tasks";
import { modelStillUnavailableToast } from "../lib/model-retry-refusal";
import {
  agentRouteRef,
  relativeTime,
  cn,
  formatDurationMs,
  formatTokens,
  issueOriginRoutineId,
  visibleRunCostUsd,
  visibleRunTokenTotal,
} from "../lib/utils";
import { agentDetailHref } from "./agent-detail-navigation";
import { routinePath } from "@/components/routine-page/routine-routes";
import { liveBlueBadge } from "../lib/status-colors";
import { ProjectTile } from "../components/ProjectTile";
import { InlineEditor } from "../components/InlineEditor";
import { useDesignSandbox } from "../context/DesignSandboxContext";
import type {
  IssueChatComposerHandle,
  IssueChatRunFinalizationAction,
} from "../components/IssueChatThread";
import { TaskChatThread } from "../components/TaskChatThread";
import { hasVisibleRunAnswer } from "@/lib/run-answer-visibility";
import type { TaskChatIssueBrief } from "../components/task-chat/TaskChatDescriptionBubble";
import { useClassicTaskInterfaceEnabled } from "../hooks/useClassicTaskInterfaceEnabled";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { workModeMetaFor } from "../lib/work-mode-meta";
import { buildIssueMediaGalleryItems } from "../lib/issue-attachments";
import { getPromotedOutputAttachmentIds } from "../lib/issue-output";
import type { MarkdownExternalReferenceMap } from "../components/MarkdownBody";
import { IssueReferenceActivitySummary } from "../components/IssueReferenceActivitySummary";
import { IssueFieldChangeReceipt } from "../components/IssueFieldChangeReceipt";
import { IssueWriteDenialNotice } from "../components/IssueWriteDenialNotice";
import { issueWriteDenialForActivity } from "../lib/issue-write-denial-activity";
import { hasVisibleMonitorSurface } from "../lib/issue-monitor";
import {
  getPendingExecutionStageForUser,
  statusRequiresExecutionStageDecision,
} from "../lib/issue-execution-policy";
import type { ExternalComposerDraft } from "../components/chat/ExternallyConnectedTaskBanner";
import type { IssuePropertiesDocumentDeepLink } from "../components/IssueProperties";
import type { TaskSidePanelProps } from "../components/task-side-panel";
import type {
  EmbeddedTaskPanelHost,
  EmbeddedTaskSubPanelContext,
} from "../components/task-side-panel/right-task-types";
import { parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { PluginChatEmbedProvider } from "../components/plugin-chat-embed/PluginChatEmbedContext";
import { SidePanelToggleButton } from "../components/side-panel";
import {
  TaskTreeControlDialog,
  TaskTreeControlMenuItems,
} from "../components/TaskTreeControls";
import { waitForStoppedRuns } from "../lib/wait-for-stopped-runs";
import { useIssueExternalObjects } from "../hooks/useIssueExternalObjects";
import { IssueGalleryContext } from "../context/IssueGalleryContext";
import { useIssuePlanDocument } from "../hooks/useIssuePlanDocument";
import { isOutdatedPlanConfirmation } from "../components/task-chat/interaction-thread-order";
import { useTaskArtifactArrival } from "../hooks/useTaskArtifactArrival";
import type { MentionOption } from "../components/MarkdownEditor";
import type { GalleryMediaItem } from "../components/ImageGalleryModal";
import {
  FileViewerProvider,
  useRequiredFileViewer,
  type EmbeddedFileViewerHandler,
} from "../context/FileViewerContext";
import { ArtifactFileChip } from "../components/ArtifactFileChip";
import { ScrollToBottom } from "../components/ScrollToBottom";
import { StatusIcon } from "../components/StatusIcon";
import { PriorityIcon } from "../components/PriorityIcon";
import { SHOW_TASK_PRIORITY_UI } from "../lib/ui-flags";
import { Identity } from "../components/Identity";
import {
  PluginSlotMount,
  PluginSlotOutlet,
  usePluginSlots,
} from "@/plugins/slots";
import { PluginLauncherOutlet } from "@/plugins/launchers";
import { Separator } from "@/components/ui/separator";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { usePageSettled } from "@/hooks/usePageSettled";
import { whenPageSettles } from "@/lib/when-page-settles";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { describeError, isTransientError } from "@/api/errors";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarImage,
} from "@/components/ui/avatar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { formatIssueActivityAction } from "@/lib/activity-format";
import { copyTextToClipboard } from "../lib/clipboard";
import { buildIssuePropertiesPanelKey } from "../lib/issue-properties-panel-key";
import { openSkillPanelState, shouldSuppressTaskPanelUntilPlan } from "../lib/task-side-panel-state";
import {
  interactionReadinessRefetchInterval,
  isDeferredConversationInteraction,
  buildAnsweredQuestionsDeliveryText,
  buildIssueThreadInteractionSummary,
} from "../lib/issue-thread-interactions";
import { chatSidebarDocumentHash, resolveIssueDocumentDeepLink, sameIssueDocumentHash } from "../lib/issue-document-deep-link";
import {
  buildIssueSiblingNavigation,
  shouldRenderRichSubIssuesSection,
} from "../lib/issue-detail-subissues";
import { filterIssueDescendants } from "../lib/issue-tree";
import { buildSubIssueDefaultsForViewer } from "../lib/subIssueDefaults";
import {
  SUCCESSFUL_RUN_HANDOFF_ESCALATED_ACTION,
  SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION,
  successfulRunHandoffActivityTone,
} from "../lib/successful-run-handoff";
import { hasAssignedBacklogBlocker } from "../lib/issue-blockers";
import {
  Activity as ActivityIcon,
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  EyeOff,
  ScanEye,
  Flag,
  FileCode2,
  ListTree,
  MessageSquare,
  MoreHorizontal,
  MoreVertical,
  Paperclip,
  Plus,
  Repeat,
  SlidersHorizontal,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { IssuePrivacyActions } from "@/components/IssuePrivacyActions";
import {
  IssueTimersHeaderPill,
  useIssueTimerMutations,
  useIssueTimers,
} from "@/components/IssueTimersSurface";
import type { ShareSheetImplicitPrincipal } from "@/components/IssueShareSheet";
import {
  deriveOriginatingActor,
  isClosedIsolatedExecutionWorkspace,
  ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  type AskUserQuestionsAnswer,
  type AskUserQuestionsInteraction,
  type ActivityEvent,
  type Agent,
  type FeedbackVote,
  type Issue,
  type IssueRecoveryAction,
  type IssueAttachment,
  type IssueComment,
  type IssueRecentComments,
  type IssueDocumentSummary,
  type IssueWorkProduct,
  type Project,
  type IssueWorkMode,
  type IssueThreadInteraction,
  type RequestCheckboxConfirmationInteraction,
  type RequestConfirmationInteraction,
  type RequestDecisionViewInteraction,
  type RequestItemVerdictsInteraction,
  type RequestItemVerdictValue,
  type SuggestTasksInteraction,
  type IssueTreeControlMode,
  type WorkspaceFileRef,
  workspaceFileRefSchema,
  isUuidLike,
  type CompactIssue,
  type ExecutionAgentQueue,
} from "@paperclipai/shared";
import { AgentQueueWaitChip } from "@/components/AgentQueueWait";
import { agentQueueWaitOf, isWaitingToStart } from "@/lib/agent-queue-wait";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { openSafeUrl } from "@/lib/safe-url";

const CONNECTED_ACTIVE_RUN_REFETCH_MS = 15_000;

const LazyIssuesList = lazy(() =>
  import("../components/IssuesList").then((m) => ({ default: m.IssuesList })),
);
const LazyIssueOutputSection = lazy(() =>
  import("../components/issue-output/IssueOutputSection").then((m) => ({
    default: m.IssueOutputSection,
  })),
);
const LazyIssueAttachmentsSection = lazy(() =>
  import("../components/IssueAttachmentsSection").then((m) => ({
    default: m.IssueAttachmentsSection,
  })),
);
const LazyIssueWorkspaceCard = lazy(() =>
  import("../components/IssueWorkspaceCard").then((m) => ({
    default: m.IssueWorkspaceCard,
  })),
);
const LazyIssueChatThread = lazy(() =>
  import("../components/IssueChatThread").then((m) => ({
    default: m.IssueChatThread,
  })),
);
const LazyTaskSidePanel = lazy(() =>
  import("../components/task-side-panel").then((m) => ({
    default: m.TaskSidePanel,
  })),
);
const LazyIssueProperties = lazy(() =>
  import("../components/IssueProperties").then((m) => ({
    default: m.IssueProperties,
  })),
);
const LazyIssueRunLedger = lazy(() =>
  import("../components/IssueRunLedger").then((m) => ({
    default: m.IssueRunLedger,
  })),
);
const LazyIssueDocumentsSection = lazy(() =>
  import("../components/IssueDocumentsSection").then((m) => ({
    default: m.IssueDocumentsSection,
  })),
);
const LazyIssuePlanDecompositionsSection = lazy(() =>
  import("../components/IssuePlanDecompositionsSection").then((m) => ({
    default: m.IssuePlanDecompositionsSection,
  })),
);
const LazyFileViewerSheet = lazy(() =>
  import("../components/FileViewerSheet").then((m) => ({
    default: m.FileViewerSheet,
  })),
);
const LazyTaskPanelIndex = lazy(() =>
  import("@/components/task-side-panel/browse/TaskPanelIndex").then((m) => ({
    default: m.TaskPanelIndex,
  })),
);
const LazyTaskDecisionRecord = lazy(() =>
  import("@/components/TaskDecisionRecord").then((m) => ({
    default: m.TaskDecisionRecord,
  })),
);
const LazyExternallyConnectedTaskBanner = lazy(() =>
  import("../components/chat/ExternallyConnectedTaskBanner").then((m) => ({
    default: m.ExternallyConnectedTaskBanner,
  })),
);
const LazyNativeControllerContainmentRecovery = lazy(() =>
  import("../components/IssueRecoveryActionCard").then((m) => ({
    default: m.NativeControllerContainmentRecovery,
  })),
);
const LazyExecutionBlockerNotice = lazy(() =>
  import("../components/ExecutionBlockerNotice").then((m) => ({
    default: m.ExecutionBlockerNotice,
  })),
);
const LazyImageGalleryModal = lazy(() =>
  import("../components/ImageGalleryModal").then((m) => ({
    default: m.ImageGalleryModal,
  })),
);
const LazyIssueRelatedWorkPanel = lazy(() =>
  import("../components/IssueRelatedWorkPanel").then((m) => ({
    default: m.IssueRelatedWorkPanel,
  })),
);
const LazyExecutionStageDecisionCard = lazy(() =>
  import("../components/ExecutionStageDecisionCard").then((m) => ({
    default: m.ExecutionStageDecisionCard,
  })),
);
const LazyAgentChatDraftTasksPanel = lazy(() =>
  import("@/components/chat/AgentWorkPanels").then((m) => ({
    default: m.AgentChatDraftTasksPanel,
  })),
);
const LazyApprovalCard = lazy(() =>
  import("../components/ApprovalCard").then((m) => ({
    default: m.ApprovalCard,
  })),
);
const LazyIssueContinuationHandoff = lazy(() =>
  import("../components/IssueContinuationHandoff").then((m) => ({
    default: m.IssueContinuationHandoff,
  })),
);
const LazyIssueSiblingNavigation = lazy(() =>
  import("../components/IssueSiblingNavigation").then((m) => ({
    default: m.IssueSiblingNavigation,
  })),
);
const LazyStandaloneSchemaBlockList = lazy(() =>
  import("../components/SchemaBlockCard").then((m) => ({
    default: m.StandaloneSchemaBlockList,
  })),
);
const LazyIssueMonitorBanner = lazy(() =>
  import("../components/IssueMonitorBanner").then((m) => ({
    default: m.IssueMonitorBanner,
  })),
);
const LazyIssueMonitorComposerStrip = lazy(() =>
  import("../components/IssueMonitorBanner").then((m) => ({
    default: m.IssueMonitorComposerStrip,
  })),
);
const LazyIssueScheduledRetryCard = lazy(() =>
  import("../components/IssueScheduledRetryCard").then((m) => ({
    default: m.IssueScheduledRetryCard,
  })),
);

// Stable empty array for React Query `data` defaults. A literal `= []` default
// creates a new array reference on every render while `data` is undefined
// (loading/idle), which destabilizes downstream memos and panel keys that
// depend on it. Reusing one shared reference keeps those values stable.
const EMPTY_ISSUES: Issue[] = [];
const EMPTY_COMPACT_ISSUES: CompactIssue[] = [];
const EMPTY_PROJECTS: Project[] = [];

type StopAndFinalizeRunError = Error & {
  runCancelledBeforeStatusUpdateFailed?: boolean;
};

function createRunCancelledStatusUpdateError(
  err: unknown,
): StopAndFinalizeRunError {
  const message =
    err instanceof Error
      ? `Run was stopped, but updating the task failed: ${describeError(err).body}`
      : "Run was stopped, but updating the task failed. Retry the task status update.";
  const error = new Error(message) as StopAndFinalizeRunError;
  error.runCancelledBeforeStatusUpdateFailed = true;
  return error;
}

function didRunCancelBeforeStatusUpdateFail(
  err: unknown,
): err is StopAndFinalizeRunError {
  return (
    err instanceof Error &&
    (err as StopAndFinalizeRunError).runCancelledBeforeStatusUpdateFailed ===
      true
  );
}

type CommentReassignment = IssueCommentReassignment;
type ActionableIssueThreadInteraction =
  | SuggestTasksInteraction
  | RequestConfirmationInteraction
  | RequestCheckboxConfirmationInteraction;
type ResolveRecoveryActionOutcome =
  "restored" | "false_positive" | "blocked" | "cancelled";
type IssueDetailComment = (IssueComment | OptimisticIssueComment) & {
  questionReceipt?: AskUserQuestionsInteraction;
  runId?: string | null;
  runAgentId?: string | null;
  interruptedRunId?: string | null;
  queueState?: "queued";
  queueTargetRunId?: string | null;
  queueReason?: "hold" | "active_run" | "other";
  consumedByRunId?: string | null;
  consumedQueueIds?: string[];
  steeredIntoRunId?: string | null;
  steeringAcknowledged?: boolean;
  conversationAnchorAt?: Date | string | null;
  conversationAnchorSequence?: number;
};

function isPlanConfirmationInteraction(
  interaction: IssueThreadInteraction,
): interaction is RequestConfirmationInteraction {
  return (
    interaction.kind === "request_confirmation" &&
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.key === "plan"
  );
}

function buildPlanDecisionResponseText(
  interaction: RequestConfirmationInteraction,
) {
  if (interaction.status === "accepted") return "Approved plan";
  const reason = interaction.result?.reason?.trim();
  return reason ? `Requested changes\n\n${reason}` : "Requested changes";
}

const FEEDBACK_TERMS_URL =
  import.meta.env.VITE_FEEDBACK_TERMS_URL?.trim() ||
  "https://paperclip.ing/tos";
const ISSUE_COMMENT_AUTOLOAD_LIMIT = ISSUE_COMMENT_PAGE_SIZE * 3;
const JUMP_TO_LATEST_MAX_COMMENT_PAGES = 10;
function treeControlPreviewErrorCopy(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403)
      return "Only users can preview subtree controls.";
    if (error.status === 409)
      return "Preview is stale because subtree hold state changed. Retry to refresh.";
    if (error.status === 422)
      return "This subtree action is currently invalid for the selected tasks.";
  }
  return error instanceof Error ? error.message : "Unable to load preview.";
}

// `canBoardManageRuntime` and `readRecoveryReconcileWorkspaceId` moved to `@/lib/recovery-reconcile`
// so the run-page recovery surface can reuse them without importing this page module. Re-exported
// here (from the top-of-file import) to keep existing import sites — and their tests — stable, while
// the imported bindings stay usable within this module.
export { canBoardManageRuntime, canBoardResolveRecoveryAction, readRecoveryReconcileWorkspaceId };

export function shouldScrollIssueDetailToTopOnNavigation(input: {
  previousIssueId: string | undefined;
  nextIssueId: string | undefined;
  navigationType: ReturnType<typeof useNavigationType>;
}): boolean {
  if (input.navigationType === "POP") return false;
  return input.previousIssueId !== input.nextIssueId;
}

type LiveRunSummary = { count: number; waitingOnly: boolean; agentQueue: ExecutionAgentQueue | null; runIds: readonly string[] };
const EMPTY_LIVE_RUN_SUMMARY: LiveRunSummary = { count: 0, waitingOnly: false, agentQueue: null, runIds: [] };

function summarizeLiveRuns(
  runs: ReadonlyArray<Pick<LiveRunForIssue | ActiveRunForIssue, "id" | "status" | "startedAt" | "execution">>,
): LiveRunSummary {
  if (!runs.length) return EMPTY_LIVE_RUN_SUMMARY;
  return {
    count: runs.length,
    waitingOnly: runs.every(run => isWaitingToStart(run)),
    agentQueue: runs.map(run => agentQueueWaitOf(run.execution)).find(Boolean) ?? null,
    runIds: runs.map(run => run.id),
  };
}

function dedupeLiveRunsById(liveRuns: readonly LiveRunForIssue[]) {
  const seen = new Set<string>();
  return liveRuns.filter((run) => {
    if (seen.has(run.id)) return false;
    seen.add(run.id);
    return true;
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

function extractWorkspaceFileRefFromWorkProduct(workProduct: {
  metadata: Record<string, unknown> | null;
}): WorkspaceFileRef | null {
  const metadata = asRecord(workProduct.metadata);
  if (!metadata) return null;
  const parsed = workspaceFileRefSchema.safeParse(metadata.resourceRef);
  return parsed.success ? parsed.data : null;
}

function usageNumber(usage: Record<string, unknown> | null, ...keys: string[]) {
  if (!usage) return 0;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "\u2026";
}

function isMarkdownFile(file: File) {
  const name = file.name.toLowerCase();
  return (
    name.endsWith(".md") ||
    name.endsWith(".markdown") ||
    file.type === "text/markdown"
  );
}

function fileBaseName(filename: string) {
  return filename.replace(/\.[^.]+$/, "");
}

function slugifyDocumentKey(input: string) {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "document";
}

function titleizeFilename(input: string) {
  return input
    .split(/[-_ ]+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function mergeOptimisticFeedbackVote(
  previousVotes: FeedbackVote[] | undefined,
  nextVote: {
    issueId: string;
    targetType: "issue_comment" | "issue_document_revision";
    targetId: string;
    vote: "up" | "down";
    reason?: string;
  },
  currentUserId: string | null,
): FeedbackVote[] {
  const now = new Date();
  const existingVotes = previousVotes ?? [];
  const existingIndex = existingVotes.findIndex(
    (feedbackVote) =>
      feedbackVote.targetType === nextVote.targetType &&
      feedbackVote.targetId === nextVote.targetId &&
      (!currentUserId || feedbackVote.authorUserId === currentUserId),
  );

  if (existingIndex >= 0) {
    const existingVote = existingVotes[existingIndex]!;
    const updatedVote: FeedbackVote = {
      ...existingVote,
      vote: nextVote.vote,
      reason:
        nextVote.reason !== undefined
          ? nextVote.reason.trim() || null
          : existingVote.reason,
      updatedAt: now,
    };
    const nextVotes = [...existingVotes];
    nextVotes[existingIndex] = updatedVote;
    return nextVotes;
  }

  return [
    ...existingVotes,
    {
      id: `optimistic:${nextVote.targetType}:${nextVote.targetId}`,
      companyId: "",
      issueId: nextVote.issueId,
      targetType: nextVote.targetType,
      targetId: nextVote.targetId,
      authorUserId: currentUserId ?? "current-user",
      vote: nextVote.vote,
      reason: nextVote.reason?.trim() || null,
      sharedWithLabs: false,
      sharedAt: null,
      consentVersion: null,
      redactionSummary: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function ActorIdentity({
  evt,
  agentMap,
  userProfileMap,
}: {
  evt: ActivityEvent;
  agentMap: Map<string, Agent>;
  userProfileMap?: Map<
    string,
    import("../lib/company-members").CompanyUserProfile
  >;
}) {
  const id = evt.actorId;
  if (evt.actorType === "agent") {
    const agent = agentMap.get(id);
    return <AgentIdentity agent={agent ?? { id, name: id.slice(0, 8) }} size="sm" />;
  }
  if (evt.actorType === "system") return <Identity name="System" size="sm" />;
  if (evt.actorType === "user") {
    const profile = userProfileMap?.get(id);
    return (
      <Identity
        name={profile?.label ?? "User"}
        avatarUrl={profile?.image}
        size="sm"
      />
    );
  }
  return <Identity name={id || "Unknown"} size="sm" />;
}

export type AttributionActor = {
  appearance?: Agent["appearance"];
  kind: "agent" | "user";
  id: string;
  name: string;
  avatarUrl?: string | null;
};

function attributionInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2)
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function AttributionAvatar({
  label,
  actor,
  via,
}: {
  label: "Assignee" | "Originating";
  actor: AttributionActor;
  via?: string | null;
}) {
  const accessibleLabel = via
    ? `${label}: ${actor.name} · via ${via}`
    : `${label}: ${actor.name}`;
  const testIdLabel = label.toLowerCase();

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={accessibleLabel}
          data-testid={`issue-${testIdLabel}-avatar`}
          className={uiRefresh && actor.kind === "agent" ? "relative z-10 flex size-5 items-center justify-center" : undefined}
        >
          {actor.kind === "agent" ? (
            <AgentAvatar
              agent={actor}
              size={20}
              className={uiRefresh && !actor.appearance?.customAvatarAssetId ? "size-6 [&>img]:-translate-y-px" : undefined}
            />
          ) : (
            <Avatar size="xs" className="ring-2 ring-background">
              {actor.avatarUrl ? <AvatarImage src={actor.avatarUrl} alt="" /> : null}
              <AvatarFallback>{attributionInitials(actor.name)}</AvatarFallback>
            </Avatar>
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="px-2 py-1.5">
        <div
          className="flex items-center gap-2"
          data-testid={`issue-${testIdLabel}-tooltip`}
        >
          {actor.kind === "agent" ? <AgentAvatar agent={actor} size={32} /> : (
            <Avatar className="p-1 *:rounded-full *:ring-1 *:ring-background/30">
              {actor.avatarUrl ? <AvatarImage src={actor.avatarUrl} alt="" /> : null}
              <AvatarFallback className="text-xs">{attributionInitials(actor.name)}</AvatarFallback>
            </Avatar>
          )}
          <div className="min-w-0">
            <div className="text-(length:--text-nano) font-medium uppercase leading-none text-background/70">
              {label}
            </div>
            <div className="max-w-48 truncate text-xs font-medium leading-4 text-background">
              {actor.name}
            </div>
            {via ? (
              <div className="max-w-48 truncate text-(length:--text-nano) leading-3 text-background/60">
                via {via}
              </div>
            ) : null}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function IssueAttributionByline({
  issue,
  agentMap,
  userProfileMap,
  userLabelMap,
}: {
  issue: Issue;
  agentMap: Map<string, Agent>;
  userProfileMap: ReadonlyMap<
    string,
    import("../lib/company-members").CompanyUserProfile
  >;
  userLabelMap: ReadonlyMap<string, string>;
}) {
  const assignee: AttributionActor | null = issue.assigneeAgentId
    ? {
        kind: "agent",
        id: issue.assigneeAgentId,
        appearance: agentMap.get(issue.assigneeAgentId)?.appearance,
        name:
          agentMap.get(issue.assigneeAgentId)?.name ??
          issue.assigneeAgentId.slice(0, 8),
      }
    : issue.assigneeUserId
      ? {
          kind: "user",
          id: issue.assigneeUserId,
          name:
            formatUserLabel(issue.assigneeUserId, userLabelMap) ??
            userProfileMap.get(issue.assigneeUserId)?.label ??
            "User",
          avatarUrl: userProfileMap.get(issue.assigneeUserId)?.image ?? null,
        }
      : null;
  const originatingActor = deriveOriginatingActor(issue);
  const originator: AttributionActor | null = originatingActor
    ? originatingActor.kind === "agent"
      ? {
          kind: "agent",
          id: originatingActor.id,
          appearance: agentMap.get(originatingActor.id)?.appearance,
          name:
            agentMap.get(originatingActor.id)?.name ??
            originatingActor.id.slice(0, 8),
        }
      : {
          kind: "user",
          id: originatingActor.id,
          name:
            formatUserLabel(originatingActor.id, userLabelMap) ??
            userProfileMap.get(originatingActor.id)?.label ??
            "User",
          avatarUrl: userProfileMap.get(originatingActor.id)?.image ?? null,
        }
    : null;
  const originatorVia =
    originatingActor?.kind === "user" && originatingActor.viaAgentId
      ? (agentMap.get(originatingActor.viaAgentId)?.name ??
        originatingActor.viaAgentId.slice(0, 8))
      : null;
  if (!assignee && !originator) return null;

  const assigneeAvatar = assignee && <AttributionAvatar label="Assignee" actor={assignee} />;
  const originatorAvatar = originator && (
    <AttributionAvatar label="Originating" actor={originator} via={originatorVia} />
  );
  const userFirst = uiRefresh && assignee?.kind === "agent" && originator?.kind === "user";

  return (
    <TooltipProvider>
      <AvatarGroup
        className="-space-x-1.5"
        aria-label="Task people"
        data-testid="issue-attribution-avatar-stack"
      >
        {userFirst ? originatorAvatar : assigneeAvatar}
        {userFirst ? assigneeAvatar : originatorAvatar}
      </AvatarGroup>
    </TooltipProvider>
  );
}

function IssueSectionSkeleton({
  titleWidth = "w-28",
  rows = 3,
}: {
  titleWidth?: string;
  rows?: number;
}) {
  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <Skeleton className={cn("h-4", titleWidth)} />
      <div className="space-y-2">
        {Array.from({ length: rows }).map((_, index) => (
          <Skeleton key={index} className="h-12 w-full rounded-md" />
        ))}
      </div>
    </div>
  );
}

/**
 * One chat-bubble placeholder mirroring TaskChatBubble's anatomy: agent replies
 * sit left under an avatar + name author row, human messages sit right with no
 * header. The bubble reuses the real rounding (rounded-2xl with a squared tail
 * corner) so the skeleton reads as a conversation, not a stack of cards.
 */
function ChatBubbleSkeleton({
  side,
  className,
}: {
  side: "agent" | "human";
  className?: string;
}) {
  const isHuman = side === "human";
  return (
    <div
      className={cn(
        "flex w-full flex-col gap-1",
        isHuman ? "items-end" : "items-start",
      )}
    >
      {isHuman ? null : (
        <span className="flex items-center gap-2 px-1">
          <Skeleton className="h-6 w-6 rounded-full" />
          <Skeleton className="h-3 w-24" />
        </span>
      )}
      <Skeleton
        className={cn(
          "max-w-(--pct-85)",
          isHuman ? "rounded-2xl rounded-br-sm" : "rounded-2xl rounded-bl-sm",
          className,
        )}
      />
    </div>
  );
}

function TaskLiveBadge({ motionSafe }: { motionSafe: boolean }) {
  return (
    <Badge
      variant="outline"
      className={cn("gap-1.5 text-(length:--text-nano)", liveBlueBadge)}
    >
      <span className="relative flex h-1.5 w-1.5">
        <span className={`${motionSafe ? "motion-safe:animate-pulse" : "animate-pulse"} absolute inline-flex h-full w-full rounded-full ${uiStyle("bg-blue-400", "bg-interactive")} opacity-75`} />
        <span className={`relative inline-flex rounded-full h-1.5 w-1.5 ${uiStyle("bg-blue-500", "bg-interactive")}`} />
      </span>
      Live
    </Badge>
  );
}

/**
 * Alternating chat-bubble placeholders for the thread body. Widths and heights
 * vary so the skeleton mirrors a real back-and-forth (TaskChatThreadView)
 * rather than the pre-chat bordered card it replaced.
 */
function IssueChatSkeleton() {
  return (
    <div className="flex flex-col gap-3" data-testid="issue-chat-skeleton">
      <ChatBubbleSkeleton side="agent" className="h-16 w-3/4" />
      <ChatBubbleSkeleton side="human" className="h-9 w-1/2" />
      <ChatBubbleSkeleton side="agent" className="h-24 w-4/5" />
      <ChatBubbleSkeleton side="human" className="h-8 w-2/5" />
    </div>
  );
}

export function useTaskDetailInterfaceMode(conversationMode = false, forceChatShell = false) {
  const {
    enabled: classicTaskInterfacePreferenceEnabled,
    loaded: classicTaskInterfaceLoaded,
  } = useClassicTaskInterfaceEnabled();
  const { enabled: classicStreamlinedUiEnabled, loaded: streamlinedUiLoaded } =
    useStreamlinedUiEnabled();
  const { enabled: coordinatorWorkspaceEnabled, loaded: coordinatorLoaded } = useCoordinatorWorkspaceEnabled();
  const streamlinedUiEnabled = classicStreamlinedUiEnabled || coordinatorWorkspaceEnabled;
  const classicTaskInterfaceEnabled =
    classicTaskInterfacePreferenceEnabled && !conversationMode && !coordinatorWorkspaceEnabled && !forceChatShell;
  const taskChatShellEnabled = !classicTaskInterfaceEnabled;

  return {
    coordinatorWorkspaceEnabled,
    classicTaskInterfaceEnabled,
    taskChatShellEnabled,
    streamlinedTaskDetailEnabled: streamlinedUiEnabled && taskChatShellEnabled,
    streamlinedUiEnabled,
    // Agent conversations always render in the chat shell regardless of the
    // classic task interface or workspace preference, so they never need to
    // block first paint waiting on session or experimental-settings reads.
    loaded: conversationMode || (classicTaskInterfaceLoaded && streamlinedUiLoaded && coordinatorLoaded),
  };
}

export function IssueDetailLoadingState({
  headerSeed,
  titleEditor,
}: {
  headerSeed: ReturnType<typeof readIssueDetailHeaderSeed>;
  titleEditor?: React.ReactNode;
}) {
  const identifier =
    headerSeed?.identifier ?? headerSeed?.id.slice(0, 8) ?? null;
  const { taskChatShellEnabled, streamlinedUiEnabled, coordinatorWorkspaceEnabled, loaded } = useTaskDetailInterfaceMode();
  const { isMobile } = useSidebar();
  if (titleEditor) {
    return <div className="max-w-3xl space-y-6">
      <div data-testid="issue-detail-header">{titleEditor}</div>
      <div role="status" aria-label="Loading conversation" className="flex items-center justify-center">
        <Skeleton aria-hidden="true" className="h-4 w-24" />
      </div>
    </div>;
  }
  if (!loaded) {
    return <div data-testid="task-detail-presentation-loading" role="status" aria-label="Loading conversation" className="flex h-full min-h-0 w-full flex-1 items-center justify-center">
      <Skeleton aria-hidden="true" className="h-4 w-24" />
    </div>;
  }
  if (taskChatShellEnabled) {
    return <div ref={bindTaskViewport} data-task-chat-shell="" className="flex h-full min-h-0 w-full flex-1 flex-col">
      <TaskChatLoadingShell mobile={isMobile} streamlined={streamlinedUiEnabled} coordinator={coordinatorWorkspaceEnabled} />
    </div>;
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div className="space-y-3">
        <Skeleton className="h-3 w-40" />

        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {headerSeed ? (
            <>
              <StatusIcon
                {...taskStatusIconProps(headerSeed)}
              />
              {/* PAP-411: priority UI hidden behind SHOW_TASK_PRIORITY_UI. */}
              {SHOW_TASK_PRIORITY_UI && (
                <PriorityIcon priority={headerSeed.priority} />
              )}
              {identifier ? (
                <span className="text-sm font-mono text-muted-foreground shrink-0">
                  {identifier}
                </span>
              ) : null}
              {issueOriginRoutineId(headerSeed) ? (
                <Badge
                  variant="outline"
                  className={uiStyle("border-violet-500/30 bg-violet-500/10 text-(length:--text-nano) text-violet-600 dark:text-violet-400", "border-review/30 bg-review-surface text-(length:--text-nano) text-review")}
                  title={`Routine execution from routine ${headerSeed.originId}`}
                >
                  <Repeat className="h-3 w-3" />
                  Routine
                </Badge>
              ) : null}
              {/* Seeded header — same anatomy as the resolved one below, so the
                  eyebrow does not change shape when the real issue arrives. */}
              {headerSeed.projectId ? (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground rounded px-1 -mx-1 py-0.5 min-w-0">
                  <ProjectTile size="xs" />
                  <span className="truncate">
                    {headerSeed.projectName ?? headerSeed.projectId.slice(0, 8)}
                  </span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground opacity-50 px-1 -mx-1 py-0.5">
                  <ProjectTile size="xs" />
                  No project
                </span>
              )}
            </>
          ) : (
            <>
              <Skeleton className="h-6 w-6" />
              <Skeleton className="h-6 w-6" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-28" />
            </>
          )}
        </div>

        {headerSeed ? (
          <>
            <h2 className={cn("text-xl font-bold", ANALYTICS_WORK_CONTENT_CLASS)}>
              {headerSeed.title}
            </h2>
            <div className="space-y-2">
              <Skeleton className="h-4 w-full max-w-xl" />
              <Skeleton className="h-4 w-(--pct-72)" />
            </div>
          </>
        ) : (
          <>
            <Skeleton className="h-8 w-(--sz-calc-37)" />
            <Skeleton className="h-16 w-full" />
          </>
        )}
      </div>

      <Skeleton className="h-28 w-full rounded-lg border border-border" />

      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-20" />
        </div>
        <IssueChatSkeleton />
      </div>

      <IssueSectionSkeleton titleWidth="w-24" rows={3} />
    </div>
  );
}

interface InboxMobileToolbarProps {
  backHref: string;
  preferHistoryBack: boolean;
  issueId: string | undefined;
  issueHidden: boolean;
  onArchive: () => void;
  archivePending: boolean;
  onCopy: () => void;
  onProperties: () => void;
  onHide: () => void;
}

function InboxMobileToolbar({
  backHref,
  preferHistoryBack,
  issueId: issueIdProp,
  issueHidden,
  onArchive,
  archivePending,
  onCopy,
  onProperties,
  onHide,
}: InboxMobileToolbarProps) {
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="flex items-center w-full">
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => {
          // Use browser back when we have real history so the inbox
          // restores its scroll position. Fall back to a PUSH to
          // backHref when there's no prior entry (e.g. deep-link).
          if (preferHistoryBack && window.history.length > 1) {
            navigate(-1);
          } else {
            navigate(backHref);
          }
        }}
        aria-label="Back to inbox"
      >
        <ArrowLeft className="h-5 w-5" />
      </Button>

      <div className="ml-auto flex items-center gap-0.5">
        {issueIdProp && !issueHidden && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onArchive}
            disabled={archivePending}
            aria-label="Archive from inbox"
          >
            <Archive className="h-5 w-5" />
          </Button>
        )}

        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="More actions">
              <MoreVertical className="h-5 w-5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-44 p-1" align="end">
            <button
              className="flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50"
              onClick={() => {
                onCopy();
                setMenuOpen(false);
              }}
            >
              <Copy className="h-3 w-3" />
              Copy as markdown
            </button>
            <button
              className="flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50"
              onClick={() => {
                onProperties();
                setMenuOpen(false);
              }}
            >
              <SlidersHorizontal className="h-3 w-3" />
              Properties
            </button>
            {issueIdProp && (
              <button
                className="flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 text-destructive"
                onClick={() => {
                  onHide();
                  setMenuOpen(false);
                }}
              >
                <EyeOff className="h-3 w-3" />
                Hide this task
              </button>
            )}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}

type IssueDetailChatTabProps = {
  executionBlocked?: boolean;
  interruption?: Issue["interruption"];
  retryPreparing?: boolean;
  queryIssueId?: string;
  hasLiveConnection: boolean;
  browsers?: import("@paperclipai/shared").TaskBrowser[];
  onOpenBrowser?: (browserId: string) => void;
  onOpenSkill?: (skillId: string, name: string) => void;
  issueId: string;
  companyId: string;
  projectId: string | null;
  issueStatus: Issue["status"];
  /** Marks cross-issue agent comments in the thread (the open cross-task write design (attribution)). */
  issueAssigneeAgentId: Issue["assigneeAgentId"];
  issueWorkMode: IssueWorkMode;
  executionRunId: string | null;
  blockedBy: Issue["blockedBy"];
  liveIssueIds: ReadonlySet<string>;
  blockerAttention: Issue["blockerAttention"] | null;
  stalledDependencies?: Issue["stalledDependencies"];
  successfulRunHandoff: Issue["successfulRunHandoff"] | null;
  scheduledRetry: Issue["scheduledRetry"] | null;
  recoveryAction: Issue["activeRecoveryAction"];
  onResolveRecoveryAction?: (
    outcome: import("../components/IssueRecoveryActionCard").RecoveryResolveOutcome,
  ) => void;
  onReissueIsolatedRecoveryAction?: (
    request: import("../components/IssueRecoveryActionCard").RecoveryReissueRequest,
  ) => void;
  reissueIsolatedRecoveryActionPending?: boolean;
  onReconcileForwardRecoveryAction?: () => void;
  onBreakGlassOverrideRecoveryAction?: (reason: string) => void;
  onQuarantineRestoreRecoveryAction?: () => void;
  quarantineRestoreRecoveryActionPending?: boolean;
  canBreakGlassRecoveryAction?: boolean;
  reconcileRecoveryActionPending?: boolean;
  canFalsePositiveRecoveryAction?: boolean;
  legacyRecoverySourceIssue?: {
    identifier: string | null;
    href: string;
    title?: string | null;
  } | null;
  comments: IssueDetailComment[];
  commentsInitialLoading?: boolean;
  historyExpanded?: boolean;
  onExpandHistory?: () => void;
  hasEarlierMessages?: boolean;
  initialHistoryPending?: boolean;
  preferImmediateReveal?: boolean;
  initialMetadataPending?: boolean;
  initialHistoryError?: boolean;
  onRetryInitialHistory?: () => void;
  locallyQueuedCommentRunIds: ReadonlyMap<string, string>;
  sentWhileIdleCommentIds: ReadonlySet<string>;
  sendingComments: readonly OptimisticIssueComment[];
  interactions: IssueThreadInteraction[];
  documents: IssueDocumentSummary[];
  createdTasks: Issue[];
  workProducts: IssueWorkProduct[];
  attachments: IssueAttachment[];
  hasOlderComments: boolean;
  commentsLoadingOlder: boolean;
  commentsOlderError?: boolean;
  onLoadOlderComments: () => void;
  onRefreshLatestComments: () => Promise<unknown> | void;
  onWorkModeChange?: (workMode: IssueWorkMode) => Promise<void> | void;
  composerRef: Ref<IssueChatComposerHandle>;
  /** Optional node rendered inline directly above the reply composer (e.g. the monitor strip). */
  composerAccessory?: ReactNode;
  /**
   * Issue header (title row, badges, plugin toolbars) that the chat-style
   * thread renders inside its scroll viewport so it scrolls away with the
   * messages. Ignored by the classic thread (flag: enableClassicTaskInterface).
   */
  threadHeader?: ReactNode;
  startAtTitle?: boolean;
  /**
   * The task description rendered as the requester's first chat bubble in the
   * chat-style thread (PAP-375). Ignored by the classic thread.
   */
  issueBrief?: TaskChatIssueBrief;
  footer?: ReactNode;
  feedbackVotes?: FeedbackVote[];
  feedbackDataSharingPreference: "allowed" | "not_allowed" | "prompt";
  feedbackTermsUrl: string | null;
  agentMap: Map<string, Agent>;
  currentUserId: string | null;
  userLabelMap: ReadonlyMap<string, string> | null;
  userProfileMap: ReadonlyMap<
    string,
    import("../lib/company-members").CompanyUserProfile
  > | null;
  draftKey: string;
  reassignOptions: Array<{ id: string; label: string; searchText?: string }>;
  currentAssigneeValue: string;
  assigneeAdapterOverrides?: Issue["assigneeAdapterOverrides"];
  suggestedAssigneeValue: string;
  mentions: MentionOption[];
  conversationMode?: boolean;
  secondaryQueriesReady?: boolean;
  onboardingAnalyticsUserId?: string;
  composerPause?: TaskComposerPause | null;
  composerDisabledReason: string | null;
  composerHint: string | null;
  queuedCommentReason: "hold" | "active_run" | "other";
  onVote: (
    commentId: string,
    vote: "up" | "down",
    options?: { allowSharing?: boolean; reason?: string },
  ) => Promise<void>;
  onAdd: (
    body: string,
    reopen?: boolean,
    reassignment?: CommentReassignment,
    attachmentIds?: string[],
    clientRequestId?: string,
    runSettings?: ComposerRunSettings,
    nativeCommand?: "swarm",
    replyToCommentId?: string,
  ) => Promise<void>;
  onImageUpload: (file: File) => Promise<string>;
  onAttachImage: (file: File) => Promise<IssueAttachment | void>;
  onInterruptQueued: (runId: string | null) => Promise<IssueQueuedCommentQueue | void>;
  onRemoveCommentFromCache: (commentId: string) => Promise<void>;
  onDeleteComment?: (commentId: string) => Promise<void> | void;
  onPauseWorkRun?: (runId: string, feedback?: "composer") => Promise<void>;
  onStopResponse?: (runId: string) => Promise<void>;
  onStopStartingResponse?: () => Promise<void>;
  stopResponsePending?: boolean;
  pauseWorkPending?: boolean;
  pauseWorkScope?: "leaf" | "subtree";
  runFinalizationActions?: readonly IssueChatRunFinalizationAction[];
  onCancelQueued: (commentId: string) => void;
  interruptingQueuedRunId: string | null;
  pausingWorkRunId: string | null;
  onImageClick: (src: string) => void;
  onAcceptInteraction: (
    interaction: ActionableIssueThreadInteraction,
    selectedClientKeys?: string[],
    selectedOptionIds?: string[],
    rememberAction?: boolean,
  ) => Promise<void>;
  onRejectInteraction: (
    interaction: ActionableIssueThreadInteraction,
    reason?: string,
  ) => Promise<void>;
  onSubmitInteractionAnswers: (
    interaction: IssueThreadInteraction,
    answers: AskUserQuestionsAnswer[],
  ) => Promise<void>;
  onCancelInteraction: (
    interaction: AskUserQuestionsInteraction | RequestDecisionViewInteraction,
  ) => Promise<void>;
  onSkipInteraction: (interaction: IssueThreadInteraction) => Promise<void>;
  onDismissInteraction: (interaction: IssueThreadInteraction) => Promise<void>;
  onSubmitInteractionVerdicts: (
    interaction: RequestItemVerdictsInteraction,
    verdicts: {
      id: string;
      verdict: RequestItemVerdictValue;
      reason?: string;
    }[],
  ) => Promise<void>;
  onSubmitInteractionDecision: (
    interaction: RequestDecisionViewInteraction,
    decision: { value: unknown; summary: string },
  ) => Promise<void>;
  onAcceptRoutineTemplateOffer: (
    interaction: RecommendRoutineTemplateInteraction,
    body: AcceptRoutineTemplateOfferInput,
  ) => Promise<RoutineTemplateOfferAcceptedSummary | void>;
  onDeclineRoutineTemplateOffer: (
    interaction: RecommendRoutineTemplateInteraction,
    body?: DeclineRoutineTemplateOfferInput,
  ) => Promise<void>;
  onUndoDeclineRoutineTemplateOffer: (
    interaction: RecommendRoutineTemplateInteraction,
  ) => Promise<void>;
  assigneeUserId: string | null;
  onResumeFromBacklog?: () => Promise<void> | void;
  resumeFromBacklogPending?: boolean;
  onResumeAssignee?: () => Promise<void> | void;
  resumeAssigneePending?: boolean;
  onTryAgainNoLiveExecutionPath?: () => Promise<void> | void;
  tryAgainNoLiveExecutionPathPending?: boolean;
  externalReferences?: MarkdownExternalReferenceMap;
  emailThreadEnabled?: boolean;
  embeddedPanel?: boolean;
};

const IssueDetailChatTab = memo(function IssueDetailChatTab({
  executionBlocked,
  interruption,
  retryPreparing,
  queryIssueId,
  hasLiveConnection,
  browsers,
  onOpenBrowser,
  onOpenSkill,
  emailThreadEnabled = true,
  embeddedPanel = false,
  issueId,
  companyId,
  projectId,
  issueWorkMode,
  issueStatus,
  issueAssigneeAgentId,
  executionRunId,
  blockedBy,
  liveIssueIds,
  blockerAttention,
  stalledDependencies,
  successfulRunHandoff,
  scheduledRetry,
  recoveryAction,
  onResolveRecoveryAction,
  onReissueIsolatedRecoveryAction,
  reissueIsolatedRecoveryActionPending,
  onReconcileForwardRecoveryAction,
  onBreakGlassOverrideRecoveryAction,
  onQuarantineRestoreRecoveryAction,
  quarantineRestoreRecoveryActionPending,
  canBreakGlassRecoveryAction,
  reconcileRecoveryActionPending,
  canFalsePositiveRecoveryAction,
  legacyRecoverySourceIssue,
  comments,
  commentsInitialLoading = false,
  historyExpanded = true,
  onExpandHistory,
  hasEarlierMessages = false,
  initialHistoryPending = false,
  preferImmediateReveal = false,
  initialMetadataPending = false,
  initialHistoryError = false,
  onRetryInitialHistory,
  locallyQueuedCommentRunIds,
  sentWhileIdleCommentIds,
  sendingComments,
  interactions,
  documents,
  createdTasks,
  workProducts,
  attachments,
  hasOlderComments,
  commentsLoadingOlder,
  commentsOlderError = false,
  onLoadOlderComments,
  onRefreshLatestComments,
  onWorkModeChange,
  composerRef,
  composerAccessory,
  threadHeader,
  startAtTitle,
  issueBrief,
  footer,
  feedbackVotes,
  feedbackDataSharingPreference,
  feedbackTermsUrl,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
  draftKey,
  reassignOptions,
  currentAssigneeValue,
  assigneeAdapterOverrides,
  suggestedAssigneeValue,
  mentions,
  conversationMode,
  secondaryQueriesReady = true,
  onboardingAnalyticsUserId,
  composerPause,
  composerDisabledReason,
  composerHint,
  queuedCommentReason,
  onVote,
  onAdd,
  onImageUpload,
  onAttachImage,
  onInterruptQueued,
  onRemoveCommentFromCache,
  onDeleteComment,
  onPauseWorkRun,
  onStopResponse,
  onStopStartingResponse,
  stopResponsePending,
  pauseWorkPending,
  pauseWorkScope,
  runFinalizationActions,
  onCancelQueued,
  interruptingQueuedRunId,
  pausingWorkRunId,
  onImageClick,
  onAcceptInteraction,
  onRejectInteraction,
  onSubmitInteractionAnswers,
  onCancelInteraction,
  onSkipInteraction,
  onDismissInteraction,
  onSubmitInteractionVerdicts,
  onSubmitInteractionDecision,
  onAcceptRoutineTemplateOffer,
  onDeclineRoutineTemplateOffer,
  onUndoDeclineRoutineTemplateOffer,
  assigneeUserId,
  onResumeFromBacklog,
  resumeFromBacklogPending,
  onResumeAssignee,
  resumeAssigneePending,
  onTryAgainNoLiveExecutionPath,
  tryAgainNoLiveExecutionPathPending,
  externalReferences,
}: IssueDetailChatTabProps) {
  const welcome = useContext(OnboardingWelcomeContext);
  const welcomeChoice = welcome ? interactions.find(isOnboardingWelcomeChoice) : undefined;
  const firstUserComment = welcome ? comments.find(comment =>
    comment.authorType === "user" && !comment.deletedAt && !comment.createdByRunId) : undefined;
  const animateWelcome = Boolean(welcome?.animate && !firstUserComment);
  const awaitingWelcomeReceipt = animateWelcome && !welcomeChoice && !welcome?.runId;
  const welcomeComment = welcome && comments.find(comment => !comment.deletedAt && (
    welcomeChoice?.sourceCommentId === comment.id ||
    (comment.authorType === "system" && comment.metadata?.onboardingWelcomeAgentId) ||
    (comment.authorType === "agent" && (awaitingWelcomeReceipt || (welcome.runId != null && comment.createdByRunId === welcome.runId)))
  ));
  const welcomeRunId = welcomeComment ? welcomeComment.createdByRunId ?? welcome?.runId : welcome?.runId;
  const onboardingWelcomeAnimation: WelcomeAnimation | undefined = animateWelcome && welcomeComment && welcome
    ? { phase: "welcome", commentId: welcomeComment.id, onComplete: welcome.completeAnimation }
    : welcome?.revealingChoices && !firstUserComment
      ? { phase: "choices", onComplete: welcome.completeChoices }
      : undefined;
  const presentedInteractions = useMemo(() => interactions.filter(interaction =>
    !isOnboardingWelcomeChoice(interaction) || interaction.status !== "pending"
      || (!animateWelcome && !firstUserComment)), [interactions, animateWelcome, firstUserComment]);
  // Preserve master's Classic Task Interface seam: Streamlined UI changes the
  // TaskChatThread presentation but never swaps it for IssueChatThread.
  // Embedded right-panel tasks always use the chat shell so the thread owns its own scroller.
  const { classicTaskInterfaceEnabled, streamlinedTaskDetailEnabled } =
    useTaskDetailInterfaceMode(!!conversationMode, Boolean(embeddedPanel));
  const ThreadComponent = classicTaskInterfaceEnabled
    ? LazyIssueChatThread
    : TaskChatThread;
  const queryClient = useQueryClient();
  const issueQueryRef = queryIssueId ?? issueId;
  const scrollLocation = useLocation();
  const scrollNavigationType = useNavigationType();
  const { pushToast } = useToastActions();
  const {
    data: activity,
    isPending: activityPending,
    isError: activityError,
    refetch: refetchActivity,
  } = useQuery({
    ...getIssueThreadActivityQueryOptions(queryClient, issueQueryRef, historyExpanded, issueId),
    enabled: !!issueId,
  });
  const inputCommentIds = issueInputCommentIds(comments);
  const inputFacts = useIssueIdBatches(
    issueCommentInputFactsQueryKey(issueQueryRef), inputCommentIds,
    ids => readFromIssueChatBootstrap(
      queryClient,
      [...issueCommentInputFactsQueryKey(issueQueryRef), "batch", ids],
      issueQueryRef,
      // The bootstrap answers exactly the saved recent-window comments.
      (item) => sameIds(issueInputCommentIds(item.recentComments.comments), ids) ? item.commentInputFacts : undefined,
      () => activityApi.inputFactsForIssue(issueQueryRef, ids),
    ), !!issueId && !historyExpanded,
    { staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS },
  );
  const {
    data: liveRuns,
    isFetched: liveRunsFetched,
    isError: liveRunsError,
    refetch: refetchLiveRuns,
  } = useQuery({
    queryKey: queryKeys.issues.liveRuns(issueQueryRef),
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKeys.issues.liveRuns(issueQueryRef), issueQueryRef, (item) => item.liveRuns, () => heartbeatsApi.liveRunsForIssue(issueQueryRef)),
    enabled: !!issueId,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    refetchInterval: (query) => liveRunRefetchInterval(hasLiveConnection, query.state, 1000),
    placeholderData:
      keepPreviousDataForSameQueryTail<LiveRunForIssue[]>(issueQueryRef),
  });
  const resolvedLiveRuns = liveRuns ?? [];
  const liveRunCount = resolvedLiveRuns.length;
  const activeRunQueryEnabled =
    !!executionRunId || issueStatus === "in_progress";
  const {
    data: activeRun = null,
    isFetched: activeRunFetched,
    isError: activeRunError,
    refetch: refetchActiveRun,
  } = useQuery({
    queryKey: queryKeys.issues.activeRun(issueQueryRef),
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKeys.issues.activeRun(issueQueryRef), issueQueryRef, (item) => item.activeRun, () => heartbeatsApi.activeRunForIssue(issueQueryRef)),
    enabled: activeRunQueryEnabled,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    refetchInterval: (query) => liveRunCount > 0 ? false : liveRunRefetchInterval(hasLiveConnection, query.state, 1000),
    placeholderData: keepPreviousDataForSameQueryTail<ActiveRunForIssue | null>(
      issueQueryRef,
    ),
  });
  const resolvedActiveRun = useMemo(
    () =>
      resolveIssueActiveRun({ status: issueStatus, executionRunId }, activeRun, liveRuns),
    [activeRun, executionRunId, issueStatus, liveRuns],
  );
  const assigneeUsesPaperclipRunner = Boolean(
    issueAssigneeAgentId &&
    agentMap.get(issueAssigneeAgentId)?.adapterType === "paperclip_runner",
  );
  const liveRuntimeRun =
    resolvedActiveRun ??
    resolvedLiveRuns.find(
      (run) => run.status === "running" || run.status === "queued",
    ) ??
    null;
  // Do not briefly select queue behavior from the current assignee while the
  // authoritative active-run lookup is still loading. The active runtime owns
  // the protocol: native Paperclip turns can steer in place, while legacy
  // adapters expose the same composer queue with an interrupt fallback.
  const runtimeSelectionKnown =
    liveRunsFetched && (!activeRunQueryEnabled || activeRunFetched);
  const hasActiveQueuedCommentNeed = Boolean(
    liveRuntimeRun || locallyQueuedCommentRunIds.size > 0,
  );
  const queuedCommentQueueEnabled =
    !classicTaskInterfaceEnabled &&
    runtimeSelectionKnown &&
    Boolean(issueId) &&
    !issueId.startsWith("chat:") &&
    Boolean(issueAssigneeAgentId || hasActiveQueuedCommentNeed) &&
    (!conversationMode || hasActiveQueuedCommentNeed || secondaryQueriesReady);
  const { data: authoritativeQueuedCommentQueue } = useQuery({
    queryKey: queryKeys.issues.queuedComments(issueId),
    queryFn: async () =>
      normalizeIssueQueuedCommentQueue(
        await issuesApi.getQueuedComments(issueId),
        issueId,
      ),
    enabled: queuedCommentQueueEnabled,
    refetchInterval: (query) => {
      if (!queuedCommentQueueEnabled) return false;
      if (query.state.data?.entries.length && query.state.data.protocol === "paperclip_runner_v1" &&
        query.state.data.steeringDisposition === "temporarily_unavailable") return 1500;
      const hasPendingEntries =
        (query.state.data?.entries.length ?? 0) > 0 || locallyQueuedCommentRunIds.size > 0;
      if (hasLiveConnection) {
        return hasPendingEntries ? CONNECTED_ACTIVE_RUN_REFETCH_MS : false;
      }
      return liveRuntimeRun || hasPendingEntries ? 1000 : false;
    },
  });
  const [consumedQueuedCommentIds, setConsumedQueuedCommentIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [discardedQueuedCommentIds, setDiscardedQueuedCommentIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [localSteeringPlacements, setLocalSteeringPlacements] = useState<
    ReadonlyMap<
      string,
      {
        targetRunId: string;
        anchorAt: string;
        sequence: number;
        comment?: IssueDetailComment;
      }
    >
  >(() => new Map());
  const [editingQueuedCommentId, setEditingQueuedCommentId] = useState<string | null>(null);
  const liveSteering = useLiveSteeringState(issueId, authoritativeQueuedCommentQueue,
    conversationMode ? CONVERSATION_LIVE_STEERING_GRACE_MS : LIVE_STEERING_GRACE_MS);
  const [localInterruptPlacements, setLocalInterruptPlacements] = useState<
    ReadonlyMap<
      string,
      { anchorAt: string; sequence: number; comment?: IssueDetailComment }
    >
  >(() => new Map());
  const [classicQueuedDeliveryError, setClassicQueuedDeliveryError] =
    useState<string | null>(null);
  useEffect(() => {
    setConsumedQueuedCommentIds(new Set());
    setDiscardedQueuedCommentIds(new Set());
  }, [issueId]);
  useEffect(() => {
    setLocalSteeringPlacements(new Map());
    setLocalInterruptPlacements(new Map());
    setClassicQueuedDeliveryError(null);
  }, [issueId]);
  const hasLiveRuns = liveRunCount > 0 || !!resolvedActiveRun;
  const linkedRunsKey = historyExpanded
    ? queryKeys.issues.runs(issueQueryRef)
    : recentIssueRunWindowQueryKey(issueQueryRef);
  const {
    data: linkedRunHistory,
    isPending: linkedRunsPending,
    isError: linkedRunsError,
    refetch: refetchLinkedRuns,
  } = useQuery<RunForIssue[] | RecentIssueRunWindow>({
    queryKey: linkedRunsKey,
    queryFn: () => historyExpanded
      ? activityApi.runsForIssue(issueQueryRef)
      : fetchRecentIssueRunWindow(queryClient, issueQueryRef, { conversationMode }),
    enabled: !!issueId,
    ...(historyExpanded ? {} : { staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS }),
    refetchInterval: !(hasLiveRuns || issueStatus === "in_progress")
      ? false
      : !hasLiveConnection
        ? 1000
        : hasLiveRuns
          ? CONNECTED_ACTIVE_RUN_REFETCH_MS
          : false,
    placeholderData: historyExpanded ? queryClient.getQueryData<RecentIssueRunWindow>([...queryKeys.issues.runs(issueQueryRef), "recent-window"])?.runs : undefined,
  });
  const observedRunIds = useMemo(() => [...new Set([
    ...comments.flatMap(comment => [comment.createdByRunId, comment.derivedCreatedByRunId]),
    ...(inputFacts.data ?? []).flatMap(event => [event.runId, event.details?.targetRunId]),
  ].filter((id): id is string => typeof id === "string" && isUuidLike(id)))].sort(), [comments, inputFacts.data]);
  const knownRecentRuns = useMemo(
    () =>
      Array.isArray(linkedRunHistory)
        ? linkedRunHistory
        : knownRecentIssueRuns(linkedRunHistory),
    [linkedRunHistory],
  );
  const loadedRecentRunIds = useMemo(
    () => new Set(knownRecentRuns.map((run) => run.runId)),
    [knownRecentRuns],
  );
  const missingObservedRunIds = useMemo(
    () => observedRunIds.filter((id) => !loadedRecentRunIds.has(id)),
    [observedRunIds, loadedRecentRunIds],
  );
  const includeCommentRuns = useMemo(() => !historyExpanded && (
    conversationMode || comments.some(comment => comment.origin === "fast_response")
  ), [historyExpanded, conversationMode, comments]);
  // Wait until both the recent run window and comment input facts have settled
  // so commentRuns never races ahead to fetch runs already in chat-bootstrap /
  // recent-window or splits into multiple `/runs?runIds=...` batches.
  const commentRunsEnabled =
    !!issueId &&
    includeCommentRuns &&
    linkedRunHistory !== undefined &&
    !inputFacts.isPending &&
    (!conversationMode || secondaryQueriesReady);
  const commentRuns = useIssueIdBatches(
    [...queryKeys.issues.runs(issueQueryRef), "comment-window"],
    missingObservedRunIds,
    ids => activityApi.runsByIdsForIssue(issueQueryRef, ids),
    commentRunsEnabled,
    { staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS },
  );
  const linkedRuns = useMemo(() => {
    const baseRuns = Array.isArray(linkedRunHistory) ? linkedRunHistory : linkedRunHistory?.runs ?? [];
    if (!includeCommentRuns) return baseRuns;
    const observedSet = new Set(observedRunIds);
    const matchedKnownRecent = knownRecentRuns.filter((run) => observedSet.has(run.runId));
    return [...new Map([
      ...baseRuns,
      ...matchedKnownRecent,
      ...(commentRuns.data ?? []),
    ].map(run => [run.runId, run])).values()];
  }, [linkedRunHistory, includeCommentRuns, observedRunIds, knownRecentRuns, commentRuns.data]);
  const earlierRun = Array.isArray(linkedRunHistory) ? undefined : linkedRunHistory?.earlierRun;
  const hasEarlierRuns = !Array.isArray(linkedRunHistory) && linkedRunHistory?.hasEarlierRuns === true && !(
    earlierRun?.status === "succeeded" && hasVisibleRunAnswer(comments, earlierRun.runId, earlierRun.resultJson)
  );
  const resolvedActivity = useMemo(
    () => [...new Map([...(activity ?? []), ...(inputFacts.data ?? [])].map((event) => [event.id, event])).values()],
    [activity, inputFacts.data],
  );
  const resolvedLinkedRuns = linkedRuns ?? [];
  useEffect(() => {
    if (embeddedPanel) return;
    recordIssueDetailReadiness({ activity: !activityPending, "linked-runs": !linkedRunsPending, runtime: runtimeSelectionKnown });
  }, [embeddedPanel, issueId, issueQueryRef, activityPending, linkedRunsPending, runtimeSelectionKnown]);
  const retryFailedRun = useMutation({
    mutationFn: async (runId: string) => {
      const failedRun = resolvedLinkedRuns.find((run) => run.runId === runId);
      if (!failedRun) throw new Error("Failed run is no longer available.");
      return agentsApi.retryFailedRun(
        failedRun.agentId,
        failedRun.runId,
        companyId,
      );
    },
    onSuccess: (result) => {
      if (!result.runId) {
        pushToast({
          title: "Retry queued",
          body: "The exact request will retry when this task is ready.",
          tone: "success",
        });
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.runs(issueQueryRef),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.liveRuns(issueQueryRef),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.activeRun(issueQueryRef),
      });
    },
    onError: (error, runId) => {
      const failedRun = resolvedLinkedRuns.find((run) => run.runId === runId);
      pushToast(modelStillUnavailableToast(error, failedRun ? agentMap.get(failedRun.agentId) : undefined) ?? {
        title: "Run retry failed",
        body: error instanceof Error ? error.message : "Unable to retry run",
        tone: "error",
      });
    },
  });

  const interruptibleIssueRun = useMemo(
    () => resolveInterruptibleIssueRun(resolvedActiveRun, resolvedLiveRuns),
    [resolvedActiveRun, resolvedLiveRuns],
  );
  const currentRunAgent = interruptibleIssueRun ? agentMap.get(interruptibleIssueRun.agentId) : null;
  const grokWork = currentRunAgent?.adapterType === "paperclip_runner" && currentRunAgent.adapterConfig.provider === "grok_bot";
  const stopGrokWork = useMutation({
    mutationFn: (run: { id: string; agentId: string }) => grokBotApi.stop(companyId, run.agentId, run.id),
    onSettled: (_data, _error, run) => Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(issueId) }),
      queryClient.invalidateQueries({ queryKey: ["grok-binding", companyId, run.agentId] }),
    ]),
  });
  const liveRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of resolvedLiveRuns) ids.add(run.id);
    if (resolvedActiveRun) ids.add(resolvedActiveRun.id);
    return ids;
  }, [resolvedActiveRun, resolvedLiveRuns]);
  const timelineRuns = useMemo(() => {
    const historicalRuns =
      liveRunIds.size === 0
        ? resolvedLinkedRuns
        : resolvedLinkedRuns.filter((run) => !liveRunIds.has(run.runId));
    return historicalRuns.filter((run) => !isRunUndone(run)).map((run) => ({
      ...run,
      adapterType: run.adapterType,
      hasStoredOutput: (run.logBytes ?? 0) > 0,
    }));
  }, [liveRunIds, resolvedLinkedRuns]);
  const runUsuallySteers = useCallback((runId: string) => {
    const run = resolvedActiveRun?.id === runId ? resolvedActiveRun : resolvedLiveRuns.find((candidate) => candidate.id === runId);
    return run ? run.adapterType === "paperclip_runner" && agentUsuallySteers(agentMap.get(run.agentId))
      : agentUsuallySteers(agentMap.get(issueAssigneeAgentId ?? ""));
  }, [agentMap, issueAssigneeAgentId, resolvedActiveRun, resolvedLiveRuns]);
  const joiningPlacements = useMemo(() => !queuedCommentQueueEnabled ? new Map<string, LivePlacement>() :
    liveSteeringPlacements({
      comments,
      queue: authoritativeQueuedCommentQueue,
      locallyQueuedRunIds: locallyQueuedCommentRunIds,
      activeRun: interruptibleIssueRun,
      currentUserId,
      liveRunIds,
      expectsSteering: runUsuallySteers,
      failedKeys: liveSteering.failedKeys,
      endedKeys: liveSteering.endedKeys,
      editingCommentId: editingQueuedCommentId,
      graceExpired: liveSteering.graceExpired,
    }), [authoritativeQueuedCommentQueue, comments, currentUserId, editingQueuedCommentId, interruptibleIssueRun, liveRunIds, runUsuallySteers,
    liveSteering.endedKeys, liveSteering.failedKeys, liveSteering.graceExpired, locallyQueuedCommentRunIds, queuedCommentQueueEnabled]);
  const withdrawnCommentIds = useMemo(() => new Set(resolvedActivity.flatMap((event) =>
    (event.action === "issue.queued_comment_discarded" || event.action === "issue.comment_cancelled") &&
      typeof event.details?.commentId === "string" ? [event.details.commentId] : [])), [resolvedActivity]);
  const livePlacements = useTurnHandover({
    issueId, placements: joiningPlacements, liveRunIds, queue: authoritativeQueuedCommentQueue, discardedIds: withdrawnCommentIds,
  });
  const startedRuns = useStartedRuns(issueId, resolvedActiveRun, resolvedLiveRuns);
  const commentsWithRunMeta = useMemo<IssueDetailComment[]>(() => {
    const activeRunStartedAt =
      interruptibleIssueRun?.startedAt ??
      interruptibleIssueRun?.createdAt ??
      null;
    const runMetaByCommentId = new Map<
      string,
      {
        runId: string;
        runAgentId: string | null;
        interruptedRunId: string | null;
      }
    >();
    const followUpCommentIds = new Set<string>();
    const agentIdByRunId = new Map<string, string>();
    const inputPlacementByCommentId = new Map<
      string,
      {
        runId: string;
        anchorAt: string;
        sequence: number;
        anchorMs: number;
        kind: "run_start" | "steer";
        acknowledged?: boolean;
        queueIds: Set<string>;
      }
    >();

    for (const run of resolvedLinkedRuns) {
      agentIdByRunId.set(run.runId, run.agentId);
      if (run.status === "queued" || !run.startedAt) continue;
      const batchedIds = Array.isArray(run.wakeCommentIds)
        ? run.wakeCommentIds.filter(
            (value): value is string =>
              typeof value === "string" && value.length > 0,
          )
        : [];
      const fallbackId =
        typeof run.wakeCommentId === "string" && run.wakeCommentId.length > 0
          ? run.wakeCommentId
          : typeof run.contextCommentId === "string" &&
              run.contextCommentId.length > 0
            ? run.contextCommentId
            : null;
      // Messages posted while the run was starting, which its first turn took.
      const firstTurnIds = Array.isArray(run.firstTurnCommentIds)
        ? run.firstTurnCommentIds.filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          )
        : [];
      const inputIds = [...new Set([
        ...(batchedIds.length > 0 ? batchedIds : fallbackId ? [fallbackId] : []),
        ...firstTurnIds,
      ])];
      const anchorAt = run.startedAt ?? run.createdAt;
      const anchorMs = new Date(anchorAt).getTime();
      inputIds.forEach((commentId, sequence) => {
        const existing = inputPlacementByCommentId.get(commentId);
        const queueIds = existing?.queueIds ?? new Set<string>();
        if (run.wakeupRequestId) queueIds.add(run.wakeupRequestId);
        if (Array.isArray(run.queuedCommentSourceWakeIds)) {
          for (const queueId of run.queuedCommentSourceWakeIds) queueIds.add(queueId);
        }
        if (existing && existing.anchorMs <= anchorMs) return;
        inputPlacementByCommentId.set(commentId, {
          runId: run.runId,
          anchorAt,
          sequence,
          anchorMs,
          kind: "run_start",
          queueIds,
        });
      });
    }
    for (const run of startedRuns) {
      if (!run.startedAt) continue;
      const anchorAt = new Date(run.startedAt).toISOString();
      for (const commentId of [run.contextCommentId, run.contextWakeCommentId]) {
        if (!commentId) continue;
        const existing = inputPlacementByCommentId.get(commentId);
        const queueIds = existing?.queueIds ?? new Set<string>();
        if (run.wakeupRequestId) queueIds.add(run.wakeupRequestId);
        if (Array.isArray(run.queuedCommentSourceWakeIds)) {
          for (const queueId of run.queuedCommentSourceWakeIds) queueIds.add(queueId);
        }
        if (existing) continue;
        inputPlacementByCommentId.set(commentId, {
          runId: run.id,
          anchorAt,
          sequence: 0,
          anchorMs: new Date(anchorAt).getTime(),
          kind: "run_start",
          queueIds,
        });
      }
    }
    // Same-turn steering has a durable PRP acknowledgement and a matching
    // activity fact keyed by commentId/targetRunId. A message that joined the
    // turn right away keeps its submission slot; one that waited in the queue
    // takes the acknowledgement time, its causal conversation slot. Use only the first acknowledgement; an idempotent replay emits a diagnostic
    // activity row with duplicate=true but must not move the message later.
    const steeringEvents = resolvedActivity
      .filter((evt) => evt.action === "issue.queued_comment_steered")
      .sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );
    const steeringSequenceByRunId = new Map<string, number>();
    const sentAtByCommentId = new Map(comments.map((comment) => [comment.id, comment.createdAt]));
    for (const evt of steeringEvents) {
      const details = evt.details ?? {};
      if (details["duplicate"] === true) continue;
      const commentId =
        typeof details["commentId"] === "string" ? details["commentId"] : null;
      const targetRunId =
        typeof details["targetRunId"] === "string"
          ? details["targetRunId"]
          : null;
      if (!commentId || !targetRunId) continue;
      if (!Number.isFinite(new Date(evt.createdAt).getTime())) continue;
      const anchorAt = steeredMessageAnchorAt(evt.createdAt, sentAtByCommentId.get(commentId));
      const anchorMs = new Date(anchorAt).getTime();
      const sequence = steeringSequenceByRunId.get(targetRunId) ?? 0;
      steeringSequenceByRunId.set(targetRunId, sequence + 1);
      inputPlacementByCommentId.set(commentId, {
        runId: targetRunId,
        anchorAt,
        sequence,
        anchorMs,
        kind: "steer",
        acknowledged: true,
        queueIds: inputPlacementByCommentId.get(commentId)?.queueIds ?? new Set(),
      });
    }
    // A run that is still starting (a booting sandbox, say) cannot be steered,
    // but its first turn takes these messages. They are sent: show them at
    // their submission time in the conversation, not in the queue.
    const firstTurnRunId = authoritativeQueuedCommentQueue?.targetRunId ?? null;
    if (firstTurnRunId) {
      authoritativeQueuedCommentQueue?.firstTurnCommentIds?.forEach((commentId, sequence) => {
        const createdAt = sentAtByCommentId.get(commentId);
        if (inputPlacementByCommentId.has(commentId) || !createdAt) return;
        const anchorAt = new Date(createdAt).toISOString();
        inputPlacementByCommentId.set(commentId, {
          runId: firstTurnRunId,
          anchorAt,
          sequence,
          anchorMs: new Date(anchorAt).getTime(),
          kind: "run_start",
          queueIds: new Set(authoritativeQueuedCommentQueue.queueId ? [authoritativeQueuedCommentQueue.queueId] : []),
        });
      });
    }
    for (const [commentId, placement] of [...localSteeringPlacements, ...livePlacements]) {
      if (inputPlacementByCommentId.has(commentId)) continue;
      inputPlacementByCommentId.set(commentId, {
        runId: placement.targetRunId,
        anchorAt: placement.anchorAt,
        sequence: placement.sequence,
        anchorMs: new Date(placement.anchorAt).getTime(),
        kind: "steer",
        queueIds: new Set(),
      });
    }
    for (const evt of resolvedActivity) {
      if (evt.action !== "issue.comment_added" || !evt.runId) continue;
      const details = evt.details ?? {};
      const commentId =
        typeof details["commentId"] === "string" ? details["commentId"] : null;
      if (!commentId || runMetaByCommentId.has(commentId)) continue;
      const interruptedRunId =
        typeof details["interruptedRunId"] === "string"
          ? details["interruptedRunId"]
          : null;
      runMetaByCommentId.set(commentId, {
        runId: evt.runId,
        runAgentId: evt.agentId ?? agentIdByRunId.get(evt.runId) ?? null,
        interruptedRunId,
      });
    }
    for (const evt of resolvedActivity) {
      if (evt.action !== "issue.comment_added") continue;
      const details = evt.details ?? {};
      const commentId =
        typeof details["commentId"] === "string" ? details["commentId"] : null;
      if (!commentId) continue;
      if (
        details["followUpRequested"] === true ||
        details["resumeIntent"] === true
      ) {
        followUpCommentIds.add(commentId);
      }
    }

    // The queue can contain a saved message outside the loaded history page.
    // Keep its optimistic bubble until the canonical comment is available.
    const commentsToProject = [...comments];
    const loadedCommentIds = new Set(comments.map((comment) => comment.id));
    for (const placement of [
      ...localSteeringPlacements.values(),
      ...livePlacements.values(),
      ...localInterruptPlacements.values(),
    ]) {
      if (placement.comment && !loadedCommentIds.has(placement.comment.id)) {
        commentsToProject.push(placement.comment);
        loadedCommentIds.add(placement.comment.id);
      }
    }
    const projectedComments = commentsToProject.map((comment) => {
      if (comment.authorType === "system" && conversationMode && comment.metadata?.onboardingWelcomeAgentId) {
        return { ...comment, authorType: "agent" as const, authorAgentId: comment.metadata.onboardingWelcomeAgentId, runId: null };
      }
      if (comment.metadata?.chatMessage) return { ...comment, runId: null };
      const activityMeta = runMetaByCommentId.get(comment.id);
      // Internal run finalization can persist a reply without a separate
      // comment_added activity row. Its durable authoring run is stronger
      // evidence than activity projection, and lets the transcript's chosen
      // completion comment own the answer after a refresh.
      const authoredRunId =
        comment.authorType === "agent" && comment.authorAgentId
          ? comment.createdByRunId
          : null;
      const meta = authoredRunId
        ? {
            runId: authoredRunId,
            runAgentId: comment.authorAgentId,
            interruptedRunId:
              activityMeta?.runId === authoredRunId
                ? activityMeta.interruptedRunId
                : null,
          }
        : activityMeta;
      const inputPlacement = comment.id === welcomeChoice?.sourceCommentId
        ? undefined
        : inputPlacementByCommentId.get(comment.id);
      const submittedAtMs = new Date(comment.createdAt).getTime();
      // Older activity rows may predate the explicit followUpRequested flag.
      // A run-start input is a provable queued follow-up only when it was
      // submitted during a completed run for this issue and the same agent,
      // before the target run consumed it. Merely overlapping any linked run
      // is not enough: issue activity can link otherwise unrelated runs.
      const targetRun =
        inputPlacement?.kind === "run_start"
          ? resolvedLinkedRuns.find((run) => run.runId === inputPlacement.runId)
          : undefined;
      const targetStartedAtMs = targetRun
        ? new Date(targetRun.startedAt ?? targetRun.createdAt).getTime()
        : Number.NaN;
      const submittedDuringSourceRun = Boolean(
        targetRun?.contextIssueId === issueId &&
        Number.isFinite(targetStartedAtMs) &&
        Number.isFinite(submittedAtMs) &&
        resolvedLinkedRuns.some((run) => {
          if (
            run.runId === targetRun.runId ||
            run.agentId !== targetRun.agentId ||
            run.contextIssueId !== issueId ||
            !run.finishedAt
          ) {
            return false;
          }
          const startedAtMs = new Date(
            run.startedAt ?? run.createdAt,
          ).getTime();
          const finishedAtMs = new Date(run.finishedAt).getTime();
          return (
            Number.isFinite(startedAtMs) &&
            Number.isFinite(finishedAtMs) &&
            startedAtMs <= submittedAtMs &&
            submittedAtMs <= finishedAtMs &&
            finishedAtMs <= targetStartedAtMs
          );
        }),
      );
      const nextComment: IssueDetailComment = {
        ...comment,
        ...(meta ?? {}),
        ...(inputPlacement
          ? {
              consumedByRunId: inputPlacement.runId,
              consumedQueueIds: [...inputPlacement.queueIds],
              ...(inputPlacement.kind === "steer"
                ? { steeredIntoRunId: inputPlacement.runId, steeringAcknowledged: inputPlacement.acknowledged === true }
                : {}),
              conversationAnchorAt: inputPlacement.anchorAt,
              conversationAnchorSequence: inputPlacement.sequence,
            }
          : {}),
      };
      if (followUpCommentIds.has(comment.id) || submittedDuringSourceRun) {
        nextComment.followUpRequested = true;
      }
      const queuedTargetRunId =
        locallyQueuedCommentRunIds.get(comment.id) ??
        nextComment.queueTargetRunId ??
        null;
      if (inputPlacement) {
        return {
          ...nextComment,
          clientStatus: undefined,
          queueState: undefined,
          queueTargetRunId: null,
          queueReason: undefined,
        };
      }
      const locallyQueuedComment = applyLocalQueuedIssueCommentState(
        nextComment,
        {
          queuedTargetRunId,
          targetRunIsLive: queuedTargetRunId
            ? liveRunIds.has(queuedTargetRunId)
            : false,
          runningRunId: interruptibleIssueRun?.id ?? null,
        },
      );
      if (locallyQueuedComment !== nextComment) {
        return locallyQueuedComment;
      }
      // A queued target is fixed when the message is submitted. If that run
      // settles while the request is still in flight, do not rebind the
      // message's Interrupt action to an unrelated run that became live later.
      if (queuedTargetRunId) {
        return nextComment;
      }
      if (
        isQueuedIssueComment({
          comment: nextComment,
          activeRunStartedAt,
          activeRunAgentId: interruptibleIssueRun?.agentId ?? null,
          activeRunCommentId: interruptibleIssueRun?.contextCommentId ?? null,
          activeRunWakeCommentId:
            interruptibleIssueRun?.contextWakeCommentId ?? null,
          runId: meta?.runId ?? nextComment.runId ?? null,
          interruptedRunId:
            meta?.interruptedRunId ?? nextComment.interruptedRunId ?? null,
        })
      ) {
        return {
          ...nextComment,
          queueState: "queued" as const,
          queueTargetRunId: interruptibleIssueRun?.id ?? null,
          queueReason: queuedCommentReason,
        };
      }
      return nextComment;
    });
    const questionDeliveryByInteractionId = new Map<
      string,
      { targetRunId: string; deliveryMode: string | null }
    >();
    for (const event of resolvedActivity) {
      if (event.action !== "issue.question_response_delivered") continue;
      const details = event.details ?? {};
      const interactionId =
        typeof details["interactionId"] === "string"
          ? details["interactionId"]
          : null;
      const targetRunId =
        typeof details["targetRunId"] === "string"
          ? details["targetRunId"]
          : null;
      if (
        !interactionId ||
        !targetRunId ||
        questionDeliveryByInteractionId.has(interactionId)
      ) {
        continue;
      }
      questionDeliveryByInteractionId.set(interactionId, {
        targetRunId,
        deliveryMode:
          typeof details["deliveryMode"] === "string"
            ? details["deliveryMode"]
            : null,
      });
    }
    const responseComments = classicTaskInterfaceEnabled
      ? []
      : interactions.flatMap((interaction): IssueDetailComment[] => {
          const answeredQuestions =
            interaction.kind === "ask_user_questions" &&
            interaction.status === "answered";
          const resolvedPlanDecision =
            isPlanConfirmationInteraction(interaction) &&
            (interaction.status === "accepted" ||
              interaction.status === "rejected");
          if (
            (!answeredQuestions && !resolvedPlanDecision) ||
            !interaction.resolvedAt
          ) {
            return [];
          }
          const resolvedAt =
            interaction.resolvedAt instanceof Date
              ? interaction.resolvedAt
              : new Date(interaction.resolvedAt);
          if (Number.isNaN(resolvedAt.getTime())) return [];
          const delivery = answeredQuestions
            ? (questionDeliveryByInteractionId.get(interaction.id) ?? null)
            : null;
          const queuedTargetRunId =
            interaction.sourceRunId &&
            interruptibleIssueRun?.id === interaction.sourceRunId &&
            interruptibleIssueRun.adapterType !== "paperclip_runner"
              ? interaction.sourceRunId
              : null;
          const body =
            interaction.kind === "ask_user_questions"
              ? buildAnsweredQuestionsDeliveryText(interaction)
              : isPlanConfirmationInteraction(interaction)
                ? buildPlanDecisionResponseText(interaction)
                : "";
          return [
            {
              id: `interaction-response:${interaction.id}`,
              ...(interaction.kind === "ask_user_questions" ? { questionReceipt: interaction } : {}),
              companyId: interaction.companyId,
              issueId: interaction.issueId,
              authorType: interaction.resolvedByAgentId ? "agent" : "user",
              authorAgentId: interaction.resolvedByAgentId ?? null,
              authorUserId: interaction.resolvedByUserId ?? null,
              createdByRunId: interaction.resolvedByRunId ?? null,
              body,
              presentation: null,
              metadata: null,
              createdAt: resolvedAt,
              updatedAt: resolvedAt,
              consumedByRunId: delivery?.targetRunId ?? null,
              ...(delivery?.deliveryMode === "steered"
                ? { steeredIntoRunId: delivery.targetRunId }
                : {}),
              conversationAnchorAt: resolvedAt,
              conversationAnchorSequence: 0,
              ...(queuedTargetRunId
                ? {
                    queueState: "queued" as const,
                    queueTargetRunId: queuedTargetRunId,
                    queueReason: queuedCommentReason,
                  }
                : {}),
            },
          ];
        });
    return [...projectedComments, ...responseComments];
  }, [
    conversationMode,
    welcomeChoice?.sourceCommentId,
    authoritativeQueuedCommentQueue,
    comments,
    classicTaskInterfaceEnabled,
    interactions,
    liveRunIds,
    livePlacements,
    localSteeringPlacements,
    localInterruptPlacements,
    locallyQueuedCommentRunIds,
    queuedCommentReason,
    resolvedActivity,
    resolvedLinkedRuns,
    startedRuns,
    interruptibleIssueRun,
  ]);
  const pendingSendIds = useMemo(
    () => pendingSendEntryIds(authoritativeQueuedCommentQueue, sendingComments),
    [authoritativeQueuedCommentQueue, sendingComments]);
  const startingCommentIds = useMemo(() => {
    const sent = new Set([...sentWhileIdleCommentIds, ...pendingSendIds]);
    const answersSent = [interruptibleIssueRun?.contextCommentId, interruptibleIssueRun?.contextWakeCommentId]
      .some((id) => id != null && sent.has(id));
    return startingQueuedCommentIds(authoritativeQueuedCommentQueue, resolvedLinkedRuns,
      interruptibleIssueRun?.status === "running" && !answersSent ? undefined : sent);
  }, [authoritativeQueuedCommentQueue, interruptibleIssueRun, pendingSendIds, resolvedLinkedRuns, sentWhileIdleCommentIds]);
  const effectiveQueuedCommentQueue = useMemo(() => {
    if (!queuedCommentQueueEnabled) return null;
    const deliveredCommentRunIds = new Map<string, string>();
    const deliveredCommentQueueIds = new Map<string, string[]>();
    for (const comment of commentsWithRunMeta) {
      if (comment.consumedByRunId) {
        deliveredCommentRunIds.set(comment.id, comment.consumedByRunId);
        deliveredCommentQueueIds.set(comment.id, comment.consumedQueueIds ?? []);
      }
    }
    const visibleAuthoritativeQueue = authoritativeQueuedCommentQueue
      ? {
          ...authoritativeQueuedCommentQueue,
          entries: authoritativeQueuedCommentQueue.entries.filter(
            (entry) =>
              !consumedQueuedCommentIds.has(entry.comment.id) &&
              !discardedQueuedCommentIds.has(entry.comment.id) &&
              !livePlacements.has(entry.comment.id) &&
              !deliveredCommentQueueIds.get(entry.comment.id)?.includes(
                authoritativeQueuedCommentQueue.queueId ?? "",
              ) &&
              deliveredCommentRunIds.get(entry.comment.id) !==
                authoritativeQueuedCommentQueue.targetRunId,
          ),
        }
      : null;
    const pendingComments = commentsWithRunMeta.flatMap((comment) => {
      if (
        consumedQueuedCommentIds.has(comment.id) ||
        deliveredCommentRunIds.has(comment.id) ||
        discardedQueuedCommentIds.has(comment.id) ||
        comment.steeredIntoRunId
      ) {
        return [];
      }
      const targetRunId =
        locallyQueuedCommentRunIds.get(comment.id) ??
        ("clientStatus" in comment && comment.clientStatus === "queued"
          ? (comment.queueTargetRunId ?? null)
          : comment.queueState === "queued"
            ? (comment.queueTargetRunId ?? null)
            : null);
      // A saved message the server queue never listed (a run's first turn
      // took it) is not pending once that run settles. Keeping it would
      // withhold the queue id, and with it Steer and Discard, from every
      // later message. A request still in flight keeps its original target.
      if (targetRunId && !liveRunIds.has(targetRunId) && !comment.id.startsWith("optimistic-")) return [];
      return targetRunId ? [{ comment, targetRunId }] : [];
    });
    const fallbackProtocol =
      liveRuntimeRun?.adapterType === "paperclip_runner" ||
      (!liveRuntimeRun && assigneeUsesPaperclipRunner)
        ? "paperclip_runner_v1"
        : "legacy";
    return mergePendingIssueQueuedComments({
      issueId,
      authoritativeQueue: visibleAuthoritativeQueue,
      pendingComments,
      fallbackProtocol,
    });
  }, [
    authoritativeQueuedCommentQueue,
    commentsWithRunMeta,
    consumedQueuedCommentIds,
    discardedQueuedCommentIds,
    issueId,
    livePlacements,
    liveRunIds,
    liveRuntimeRun,
    assigneeUsesPaperclipRunner,
    locallyQueuedCommentRunIds,
    queuedCommentQueueEnabled,
  ]);
  const visibleQueuedCommentQueue = useMemo(() => {
    if (!effectiveQueuedCommentQueue) return null;
    const entries = effectiveQueuedCommentQueue.entries
      .filter(entry => !startingCommentIds.has(entry.comment.id))
      .map((entry, position) => ({ ...entry, position }));
    return entries.length ? { ...effectiveQueuedCommentQueue, entries } : null;
  }, [effectiveQueuedCommentQueue, startingCommentIds]);
  const commentsForThread = useMemo(
    () =>
      [...commentsWithRunMeta, ...(authoritativeQueuedCommentQueue?.entries ?? [])
        .filter(entry => startingCommentIds.has(entry.comment.id) && !pendingSendIds.has(entry.comment.id) &&
          !commentsWithRunMeta.some(comment => comment.id === entry.comment.id))
        .map((entry): IssueDetailComment => entry.comment)].flatMap((comment) => {
        if (discardedQueuedCommentIds.has(comment.id) || comment.undoneAt) return [];
        if (!consumedQueuedCommentIds.has(comment.id) && !startingCommentIds.has(comment.id)) return [comment];
        return [
          {
            ...comment,
            ...(!comment.consumedByRunId && localInterruptPlacements.has(comment.id)
              ? {
                  conversationAnchorAt: localInterruptPlacements.get(comment.id)!.anchorAt,
                  conversationAnchorSequence: localInterruptPlacements.get(comment.id)!.sequence,
                }
              : {}),
            clientStatus: undefined,
            queueState: undefined,
            queueTargetRunId: null,
            queueReason: undefined,
          },
        ];
      }),
    [
      commentsWithRunMeta,
      consumedQueuedCommentIds,
      discardedQueuedCommentIds,
      localInterruptPlacements,
      authoritativeQueuedCommentQueue,
      pendingSendIds,
      startingCommentIds,
    ],
  );

  const threadInteractions = useMemo(() => {
    const undoneFrom = new Map(resolvedLinkedRuns.flatMap((run) => run.undoneFrom ? [[run.runId, new Date(run.undoneFrom)] as const] : []));
    if (undoneFrom.size === 0) return presentedInteractions;
    return presentedInteractions.filter((interaction) => {
      const from = interaction.sourceRunId ? undoneFrom.get(interaction.sourceRunId) : undefined;
      return !from || new Date(interaction.createdAt) < from;
    });
  }, [presentedInteractions, resolvedLinkedRuns]);
  const undoIssueRefs = useMemo(
    (): [string, ...string[]] => issueQueryRef === issueId ? [issueId] : [issueId, issueQueryRef],
    [issueId, issueQueryRef],
  );
  const messageThread = useMessageThreadControl({ issueRefs: undoIssueRefs, currentUserId, agentMap, userLabelMap, scope: draftKey,
    threadHref: embeddedPanel ? createIssueDetailPath(issueQueryRef) : undefined });
  const addMessage = useCallback(async (...args: Parameters<typeof onAdd>) => {
    const attemptId = args[4] ??= createUuid();
    args[7] = messageThread.draft.begin(attemptId);
    try {
      await onAdd(...args);
    } catch (error) {
      if (classifySendFailure(error) === "rejected") messageThread.draft.fail(attemptId);
      throw error;
    }
  }, [messageThread, onAdd]);
  const undoableId = useMemo(
    () => authoritativeQueuedCommentQueue?.entries.length ? null : undoableMessageId(commentsForThread, interactions, currentUserId),
    [commentsForThread, currentUserId, interactions, authoritativeQueuedCommentQueue],
  );

  const storeQueuedCommentQueue = useCallback(
    (value: unknown) => {
      const queue = normalizeIssueQueuedCommentQueue(value, issueId);
      queryClient.setQueryData(queryKeys.issues.queuedComments(issueId), queue);
      return queue;
    },
    [issueId, queryClient],
  );

  const refreshQueueAfterConflict = useCallback(
    async (error: unknown) => {
      if (error instanceof ApiError && error.status === 409) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.issues.queuedComments(issueId),
        });
      }
      throw error;
    },
    [issueId, queryClient],
  );

  const editQueuedComment = useCallback(
    async (commentId: string, body: string, revision: string) => {
      const queueId = effectiveQueuedCommentQueue?.queueId;
      if (!queueId)
        throw new Error(
          "The queued message is awaiting server acknowledgement.",
        );
      try {
        storeQueuedCommentQueue(
          await issuesApi.editQueuedComment(issueId, commentId, {
            body,
            queueId,
            revision,
          }),
        );
        await queryClient.invalidateQueries({
          queryKey: queryKeys.issues.comments(issueId),
        });
      } catch (error) {
        await refreshQueueAfterConflict(error);
      }
    },
    [
      effectiveQueuedCommentQueue?.queueId,
      issueId,
      queryClient,
      refreshQueueAfterConflict,
      storeQueuedCommentQueue,
    ],
  );

  const reorderQueuedComments = useCallback(
    async (orderedCommentIds: string[], revision: string) => {
      const queueId = effectiveQueuedCommentQueue?.queueId;
      if (!queueId)
        throw new Error(
          "The queued messages are awaiting server acknowledgement.",
        );
      try {
        // The server orders its whole queue. Messages this view hides (inputs
        // a starting run already admitted, or ones its first turn takes) keep
        // their place; the person reorders only the rest.
        const firstTurnIds = new Set(authoritativeQueuedCommentQueue?.firstTurnCommentIds ?? []);
        const hidden = (id: string) => startingCommentIds.has(id) || firstTurnIds.has(id);
        const serverEntries = authoritativeQueuedCommentQueue?.queueId === queueId
          ? authoritativeQueuedCommentQueue.entries
          : effectiveQueuedCommentQueue.entries;
        let nextPosition = 0;
        const fullOrder = serverEntries.map(entry =>
          hidden(entry.comment.id) ? entry.comment.id : orderedCommentIds[nextPosition++]!);
        storeQueuedCommentQueue(
          await issuesApi.reorderQueuedComments(issueId, {
            orderedCommentIds: fullOrder,
            queueId,
            revision,
          }),
        );
      } catch (error) {
        await refreshQueueAfterConflict(error);
      }
    },
    [
      authoritativeQueuedCommentQueue,
      effectiveQueuedCommentQueue,
      startingCommentIds,
      issueId,
      refreshQueueAfterConflict,
      storeQueuedCommentQueue,
    ],
  );

  const steerQueuedComment = useCallback(
    async (commentId: string, revision: string, liveQueue?: IssueQueuedCommentQueue) => {
      const queue = liveQueue ?? effectiveQueuedCommentQueue;
      const queueId = queue?.queueId;
      const targetRunId = queue?.targetRunId;
      if (!queueId || !targetRunId)
        throw new Error(
          "The queued message no longer has an active run target.",
        );
      const comment = queue.entries.find((entry) => entry.comment.id === commentId)?.comment;
      const anchorAt = (liveQueue && comment ? new Date(comment.createdAt) : new Date()).toISOString();
      setLocalSteeringPlacements((current) => {
        const next = new Map(current);
        const sequence = [...current.values()].filter(
          (placement) => placement.targetRunId === targetRunId,
        ).length;
        next.set(commentId, {
          targetRunId,
          anchorAt,
          sequence,
          comment,
        });
        return next;
      });
      setConsumedQueuedCommentIds((current) => new Set(current).add(commentId));
      try {
        const nextQueue = await issuesApi.steerQueuedComment(
          issueId,
          commentId,
          {
            queueId,
            targetRunId,
            revision,
          },
        );
        // The local placement bridges the durable receipt refresh. Release the
        // control as soon as delivery is acknowledged, even on a slow refetch.
        storeQueuedCommentQueue(nextQueue);
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.issues.queuedComments(issueId) }),
          invalidateCommentInputFacts(queryClient, issueQueryRef, commentId),
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.comments(issueId),
          }),
          Promise.resolve(invalidateIssueActivity(queryClient, [issueQueryRef, issueId])),
        ]);
      } catch (error) {
        setConsumedQueuedCommentIds((current) => {
          const next = new Set(current);
          next.delete(commentId);
          return next;
        });
        setLocalSteeringPlacements((current) => {
          const next = new Map(current);
          next.delete(commentId);
          return next;
        });
        await refreshQueueAfterConflict(error);
      }
    },
    [
      effectiveQueuedCommentQueue,
      issueId,
      issueQueryRef,
      queryClient,
      refreshQueueAfterConflict,
      storeQueuedCommentQueue,
    ],
  );

  useLiveSteeringDelivery({
    enabled: queuedCommentQueueEnabled,
    queue: authoritativeQueuedCommentQueue,
    failedKeys: liveSteering.failedKeys,
    consumedIds: consumedQueuedCommentIds,
    editingCommentId: editingQueuedCommentId,
    steer: (entry, queue) => steerQueuedComment(entry.comment.id, queue.revision, queue),
    fail: liveSteering.fail,
  });

  const interruptQueuedComments = useCallback(
    async (runId: string | null) => {
      const queuedComments = effectiveQueuedCommentQueue?.targetRunId === runId
        ? effectiveQueuedCommentQueue.entries.map((entry) => entry.comment)
        : commentsWithRunMeta.filter(
            (comment) => comment.queueState === "queued" && comment.queueTargetRunId === runId,
          );
      const ids = queuedComments.map((comment) => comment.id);
      const anchorAt = new Date().toISOString();
      setClassicQueuedDeliveryError(null);
      setConsumedQueuedCommentIds((current) => new Set([...current, ...ids]));
      setLocalInterruptPlacements((current) => {
        const next = new Map(current);
        queuedComments.forEach((comment, sequence) => {
          next.set(comment.id, { anchorAt, sequence, comment });
        });
        return next;
      });
      try {
        const updatedQueue = await onInterruptQueued(runId);
        if (updatedQueue?.state === "deferred" && !isQueuedInterruptHandoff(updatedQueue)) {
          const remaining = new Set(updatedQueue.entries.map(entry => entry.comment.id));
          setConsumedQueuedCommentIds(current => new Set([...current].filter(id => !remaining.has(id))));
          setLocalInterruptPlacements(current => new Map([...current].filter(([id]) => !remaining.has(id))));
          storeQueuedCommentQueue(updatedQueue);
          if (classicTaskInterfaceEnabled) setClassicQueuedDeliveryError(updatedQueue.executionWait?.message ?? "Messages are still queued.");
        }
        return updatedQueue;
      } catch (error) {
        setConsumedQueuedCommentIds((current) => {
          const next = new Set(current);
          for (const id of ids) next.delete(id);
          return next;
        });
        setLocalInterruptPlacements((current) => {
          const next = new Map(current);
          for (const id of ids) next.delete(id);
          return next;
        });
        if (classicTaskInterfaceEnabled) {
          setClassicQueuedDeliveryError("Couldn’t interrupt. Message is still queued.");
          return;
        }
        await refreshQueueAfterConflict(error);
        throw error;
      }
    },
    [
      effectiveQueuedCommentQueue,
      commentsWithRunMeta,
      onInterruptQueued,
      storeQueuedCommentQueue,
      refreshQueueAfterConflict,
      classicTaskInterfaceEnabled,
    ],
  );

  const discardQueuedComment = useCallback(
    async (commentId: string, revision: string) => {
      const queueId = effectiveQueuedCommentQueue?.queueId;
      try {
        if (queueId) {
          storeQueuedCommentQueue(
            await issuesApi.discardQueuedComment(issueId, commentId, {
              queueId,
              revision,
            }),
          );
        } else {
          await issuesApi.cancelComment(issueId, commentId);
        }
        setDiscardedQueuedCommentIds((current) =>
          new Set(current).add(commentId),
        );
        if (!queueId) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.issues.queuedComments(issueId),
          });
        }
        // Discard deletes the persisted comment. Update both history caches
        // and task aliases so the row stays removed after this view unmounts.
        await onRemoveCommentFromCache(commentId);
        await queryClient.invalidateQueries({
          queryKey: queryKeys.issues.comments(issueId),
        });
      } catch (error) {
        const responseBody =
          error instanceof ApiError &&
          typeof error.body === "object" &&
          error.body !== null
            ? (error.body as { code?: unknown; details?: unknown })
            : null;
        const details =
          responseBody &&
          typeof responseBody.details === "object" &&
          responseBody.details !== null
            ? (responseBody.details as { code?: unknown })
            : null;
        const code =
          typeof details?.code === "string"
            ? details.code
            : typeof responseBody?.code === "string"
              ? responseBody.code
              : null;
        if (code === "queued_comment_already_dispatching") {
          pushToast({
            title: "Message is already being sent",
            body: "The continuation started before the discard was confirmed, so Paperclip could not unsend it.",
            tone: "error",
            ttlMs: 15_000,
            dedupeKey: `queued-comment-already-dispatching:${issueId}:${commentId}`,
          });
        }
        await refreshQueueAfterConflict(error);
      }
    },
    [
      effectiveQueuedCommentQueue?.queueId,
      issueId,
      onRemoveCommentFromCache,
      pushToast,
      queryClient,
      refreshQueueAfterConflict,
      storeQueuedCommentQueue,
    ],
  );

  const timelineEvents = useMemo(
    () => extractIssueTimelineEvents(resolvedActivity),
    [resolvedActivity],
  );
  const workModeChanges = useMemo(
    () => extractIssueWorkModeChanges(resolvedActivity),
    [resolvedActivity],
  );
  const timerIssueId = issueId && !issueId.startsWith("chat:") ? issueId : "";
  const issueTimersQuery = useIssueTimers(timerIssueId, {
    includeCompleted: true,
    enabled: Boolean(timerIssueId) && (!conversationMode || secondaryQueriesReady),
  });
  const issueTimerMutations = useIssueTimerMutations(timerIssueId);
  const issueTimersBusy =
    issueTimerMutations.cancelMutation.isPending ||
    issueTimerMutations.rescheduleMutation.isPending;

  const scrollingHistory = conversationMode ? {
    hasMore: !!hasOlderComments,
    loading: commentsLoadingOlder,
    error: commentsOlderError,
    load: onLoadOlderComments,
  } : undefined;
  const loadOlderButton = !conversationMode && hasOlderComments ? (
    <div className="flex justify-center">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={commentsLoadingOlder}
        onClick={onLoadOlderComments}
      >
        {commentsLoadingOlder
          ? "Loading earlier comments..."
          : "Load earlier comments"}
      </Button>
    </div>
  ) : null;

  const replyDisplayRef = useOnboardingReplyDisplay(onboardingAnalyticsUserId, issueId, linkedRuns, comments, welcomeChoice);
  const savedThread = (
    <div
      ref={replyDisplayRef}
      className={
        classicTaskInterfaceEnabled
          ? "space-y-3"
          : "flex min-h-0 flex-1 flex-col"
      }
    >
      {/* Chat-style: the button rides inside the thread's scroll viewport with
          the header so nothing sits above the thread in the page flow. */}
      {classicTaskInterfaceEnabled ? loadOlderButton : null}
      {classicTaskInterfaceEnabled &&
      commentsInitialLoading &&
      commentsWithRunMeta.length === 0 &&
      interactions.length === 0 ? (
        <IssueChatSkeleton />
      ) : (
        <TaskChatScrollNavigation.Provider
          value={embeddedPanel ? {
            key: `right-task:${issueId}`,
            hash: "",
            restore: false,
            startAtTitle: false,
          } : {
            ...taskChatScrollEntry(scrollLocation),
            restore: scrollNavigationType === "POP",
            startAtTitle,
          }}
        >
          <EmailThreadProvider
            companyId={companyId}
            issueId={emailThreadEnabled && !issueId.startsWith("chat:") ? issueId : ""}
          >
          <TaskTranscriptAgents.Provider value={conversationMode ? null : agentMap}>
          <Suspense fallback={null}>
          <MessageThreadProvider control={messageThread}>
          <UndoMessageProvider
            issueRefs={undoIssueRefs}
            messageId={undoableId}
            messageBody={undoableId ? commentsForThread.find((comment) => comment.id === undoableId)?.body ?? null : null}
            attachments={attachments}
            agentWorking={liveRunIds.size > 0}
            draftKey={draftKey}
            onRemoveMessage={onRemoveCommentFromCache}
          >
          <ThreadComponent
            {...(!classicTaskInterfaceEnabled ? {
              compactHistory: !historyExpanded,
              secondaryQueriesReady: conversationMode ? secondaryQueriesReady : true,
              onExpandHistory: conversationMode ? undefined : onExpandHistory,
              scrollingHistory,
              reportPagePaint: !embeddedPanel,
              historyControl: conversationMode ? null : !historyExpanded && (hasEarlierMessages || hasEarlierRuns) ? (
                <Button type="button" variant="ghost" size="sm" onClick={onExpandHistory}>
                  More messages
                </Button>
              ) : null,
            } : {})}
            executionBlocked={executionBlocked}
            interruption={interruption}
            retryPreparing={retryPreparing}
            key={conversationMode ? draftKey : issueId}
            {...(!classicTaskInterfaceEnabled ? { creationActivity: resolvedActivity, createdTasks } : {})}
            onOpenSkill={onOpenSkill}
            browsers={browsers}
            onOpenBrowser={onOpenBrowser}
            issueTimers={issueTimersQuery.data}
            issueTimersBusy={issueTimersBusy}
            issueTimerErrors={issueTimerMutations.actionErrors}
            onCancelTimer={
              timerIssueId
                ? (timerId) => issueTimerMutations.cancelMutation.mutateAsync(timerId)
                : undefined
            }
            onRescheduleTimer={
              timerIssueId
                ? (timerId, fireAt) =>
                    issueTimerMutations.rescheduleMutation.mutateAsync({ timerId, fireAt })
                : undefined
            }
            hasOlderComments={hasOlderComments}
            preferImmediateReveal={preferImmediateReveal}
            initialHistoryPending={!!issueId && (
              initialHistoryPending ||
              commentsInitialLoading ||
              // These responses add rows or change the composer takeover.
              // Coordinate the first reveal so each response does not move a
              // conversation the reader has already started looking at.
              initialMetadataPending ||
              activityPending ||
              linkedRunsPending ||
              (includeCommentRuns && !conversationMode && !preferImmediateReveal && missingObservedRunIds.length > 0 && commentRuns.isPending) ||
              inputFacts.isLoading ||
              !runtimeSelectionKnown)
            }
            initialHistoryError={
              initialHistoryError ||
              activityError ||
              (!historyExpanded && inputFacts.isError) ||
              linkedRunsError ||
              (includeCommentRuns && commentRuns.isError) ||
              liveRunsError ||
              (activeRunQueryEnabled && activeRunError)
            }
            onRetryInitialHistory={() => {
              onRetryInitialHistory?.();
              void refetchActivity();
              if (!historyExpanded && inputCommentIds.length) void inputFacts.refetch();
              void refetchLinkedRuns();
              if (includeCommentRuns && missingObservedRunIds.length) void commentRuns.refetch();
              void refetchLiveRuns();
              if (activeRunQueryEnabled) void refetchActiveRun();
            }}
            composerRef={composerRef}
            composerAccessory={<><WorkspaceRetryControl />{composerAccessory}</>}
            threadHeader={
              !classicTaskInterfaceEnabled &&
              (threadHeader || loadOlderButton) ? (
                <>
                  {threadHeader}
                  {loadOlderButton}
                </>
              ) : null
            }
            issueBrief={issueBrief}
            comments={commentsForThread}
            interactions={threadInteractions}
            {...(onboardingWelcomeAnimation ? { onboardingWelcomeAnimation } : {})}
            documents={documents}
            workProducts={workProducts}
            attachments={attachments}
            feedbackVotes={feedbackVotes}
            feedbackDataSharingPreference={feedbackDataSharingPreference}
            feedbackTermsUrl={feedbackTermsUrl}
            linkedRuns={welcomeRunId ? timelineRuns.filter(run => run.runId !== welcomeRunId) : timelineRuns}
            onRetryFailedRun={(runId) =>
              retryFailedRun.mutateAsync(runId).then(() => undefined)
            }
            retryFailedRunId={
              retryFailedRun.isPending ? retryFailedRun.variables : null
            }
            timelineEvents={timelineEvents}
            workModeChanges={workModeChanges}
            liveRuns={welcomeRunId ? resolvedLiveRuns.filter(run => run.id !== welcomeRunId) : resolvedLiveRuns}
            activeRun={welcomeRunId && resolvedActiveRun?.id === welcomeRunId ? null : resolvedActiveRun}
            issueId={issueId}
            blockedBy={blockedBy ?? []}
            liveIssueIds={liveIssueIds}
            blockerAttention={blockerAttention}
            stalledDependencies={stalledDependencies}
            successfulRunHandoff={successfulRunHandoff}
            scheduledRetry={scheduledRetry}
            recoveryAction={isPreviousServerStopCause(recoveryAction?.cause) ? null : recoveryAction ?? null}
            onResolveRecoveryAction={onResolveRecoveryAction}
            onReissueIsolatedRecoveryAction={onReissueIsolatedRecoveryAction}
            reissueIsolatedRecoveryActionPending={
              reissueIsolatedRecoveryActionPending
            }
            onReconcileForwardRecoveryAction={onReconcileForwardRecoveryAction}
            onBreakGlassOverrideRecoveryAction={
              onBreakGlassOverrideRecoveryAction
            }
            onQuarantineRestoreRecoveryAction={
              onQuarantineRestoreRecoveryAction
            }
            quarantineRestoreRecoveryActionPending={
              quarantineRestoreRecoveryActionPending
            }
            canBreakGlassRecoveryAction={canBreakGlassRecoveryAction}
            reconcileRecoveryActionPending={reconcileRecoveryActionPending}
            canFalsePositiveRecoveryAction={canFalsePositiveRecoveryAction}
            legacyRecoverySourceIssue={legacyRecoverySourceIssue ?? null}
            companyId={companyId}
            projectId={projectId}
            issueStatus={issueStatus}
            issueAssigneeAgentId={issueAssigneeAgentId}
            agentMap={agentMap}
            currentUserId={currentUserId}
            userLabelMap={userLabelMap}
            userProfileMap={userProfileMap}
            draftKey={draftKey}
            conversationMode={conversationMode}
            enableReassign={!conversationMode}
            reassignOptions={reassignOptions}
            currentAssigneeValue={currentAssigneeValue}
            assigneeAdapterOverrides={assigneeAdapterOverrides}
            suggestedAssigneeValue={suggestedAssigneeValue}
            mentions={mentions}
            composerPause={composerPause}
            composerDisabledReason={composerDisabledReason}
            composerHint={composerHint}
            onVote={onVote}
            onAdd={addMessage}
            imageUploadHandler={onImageUpload}
            onAttachImage={onAttachImage}
            onInterruptQueued={interruptQueuedComments}
            queuedCommentQueue={visibleQueuedCommentQueue}
            onEditQueuedComment={editQueuedComment}
            onReorderQueuedComments={reorderQueuedComments}
            onSteerQueuedComment={steerQueuedComment}
            onQueuedCommentEditingChange={setEditingQueuedCommentId}
            onDiscardQueuedComment={discardQueuedComment}
            onDeleteComment={onDeleteComment}
            onCancelQueued={onCancelQueued}
            interruptingQueuedRunId={interruptingQueuedRunId}
            stoppingRunId={
              stopGrokWork.isPending ? stopGrokWork.variables.id : pauseWorkPending
                ? (pausingWorkRunId ?? interruptibleIssueRun?.id ?? null)
                : pausingWorkRunId
            }
            onStopRun={
              grokWork || onPauseWorkRun
                ? async (runId) => {
                    const selectedRun = resolvedLiveRuns.find(run => run.id === runId)
                      ?? (resolvedActiveRun?.id === runId ? resolvedActiveRun : null);
                    const selectedAgent = selectedRun ? agentMap.get(selectedRun.agentId) : null;
                    if (selectedRun && selectedAgent?.adapterType === "paperclip_runner" && selectedAgent.adapterConfig.provider === "grok_bot") {
                      await stopGrokWork.mutateAsync(selectedRun).catch(() => undefined);
                    } else if (onPauseWorkRun) {
                      await onPauseWorkRun(runId).catch(() => undefined);
                    }
                  }
                : undefined
            }
            stopRunLabel={grokWork ? "Stop Paperclip work" : "Pause work"}
            stoppingRunLabel={grokWork ? "Stopping Paperclip work…" : "Pausing..."}
            stopRunVariant={grokWork ? "stop" : "pause"}
            runFinalizationActions={runFinalizationActions}
            onAcceptInteraction={onAcceptInteraction}
            onRejectInteraction={onRejectInteraction}
            onSubmitInteractionAnswers={(interaction, answers) =>
              onSubmitInteractionAnswers(interaction, answers)
            }
            onCancelInteraction={onCancelInteraction}
            onSkipInteraction={onSkipInteraction}
            onDismissInteraction={onDismissInteraction}
            onSubmitInteractionVerdicts={onSubmitInteractionVerdicts}
            onSubmitInteractionDecision={onSubmitInteractionDecision}
            onAcceptRoutineTemplateOffer={onAcceptRoutineTemplateOffer}
            onDeclineRoutineTemplateOffer={onDeclineRoutineTemplateOffer}
            onUndoDeclineRoutineTemplateOffer={onUndoDeclineRoutineTemplateOffer}
            issueWorkMode={issueWorkMode}
            onWorkModeChange={onWorkModeChange}
            stopPending={grokWork ? stopGrokWork.isPending : stopResponsePending}
            onCancelRun={
              grokWork && interruptibleIssueRun
                ? () => stopGrokWork.mutateAsync(interruptibleIssueRun).then(() => undefined)
                : interruptibleIssueRun && onStopResponse
                  ? () => onStopResponse(interruptibleIssueRun.id)
                  : onStopStartingResponse
            }
            onImageClick={onImageClick}
            onRefreshLatestComments={onRefreshLatestComments}
            assigneeUserId={assigneeUserId}
            onResumeFromBacklog={onResumeFromBacklog}
            resumeFromBacklogPending={resumeFromBacklogPending}
            onResumeAssignee={onResumeAssignee}
            resumeAssigneePending={resumeAssigneePending}
            onTryAgainNoLiveExecutionPath={onTryAgainNoLiveExecutionPath}
            tryAgainNoLiveExecutionPathPending={
              tryAgainNoLiveExecutionPathPending
            }
            footer={grokWork || stopGrokWork.error || classicQueuedDeliveryError ? <>
              {grokWork && <p className="text-xs text-muted-foreground">Runs in Grok Bot · Usage not reported. Stop Paperclip work revokes this session’s authority; remote execution may continue. {interruptibleIssueRun?.status === "running" ? GROK_BOT_APPROVAL_GUIDANCE : "Open the Grok Bot desktop app to inspect it."}</p>}
              {stopGrokWork.error && <p role="alert" className="text-sm text-destructive">{describeError(stopGrokWork.error).body}</p>}
              {classicQueuedDeliveryError && <p role="status" className="text-sm text-destructive">{classicQueuedDeliveryError}</p>}
              {footer}
            </> : footer}
            externalReferences={externalReferences}
          />
          </UndoMessageProvider>
          </MessageThreadProvider>
          </Suspense>
          </TaskTranscriptAgents.Provider>
          </EmailThreadProvider>
        </TaskChatScrollNavigation.Provider>
      )}
    </div>
  );

  return savedThread;
});

type IssueDetailActivityTabProps = {
  issue: Issue;
  issueId: string;
  queryIssueId?: string;
  companyId: string;
  issueStatus: Issue["status"];
  childIssues: Issue[];
  agentMap: Map<string, Agent>;
  hasLiveRuns: boolean;
  currentUserId: string | null;
  userProfileMap: Map<
    string,
    import("../lib/company-members").CompanyUserProfile
  >;
  pendingApprovalAction: {
    approvalId: string;
    action: "approve" | "reject";
  } | null;
  onApprovalAction: (approvalId: string, action: "approve" | "reject") => void;
  handoffFocusSignal?: number;
  externalReferences?: MarkdownExternalReferenceMap;
};

function IssueDetailActivityTab({
  issue,
  issueId,
  queryIssueId,
  companyId,
  issueStatus,
  childIssues,
  agentMap,
  hasLiveRuns,
  currentUserId,
  userProfileMap,
  pendingApprovalAction,
  onApprovalAction,
  handoffFocusSignal = 0,
  externalReferences,
}: IssueDetailActivityTabProps) {
  const queryClient = useQueryClient();
  const { data: activity, isLoading: activityLoading } = useQuery({
    ...getIssueActivityQueryOptions(queryClient, issueId, queryIssueId),
    placeholderData: keepPreviousDataForSameQueryTail<ActivityEvent[]>(issueId),
  });
  const { data: linkedRuns, isLoading: linkedRunsLoading } = useQuery({
    queryKey: queryKeys.issues.runs(issueId),
    queryFn: () => activityApi.runsForIssue(issueId),
    placeholderData: keepPreviousDataForSameQueryTail<RunForIssue[]>(issueId),
  });
  const { data: linkedApprovals } = useQuery({
    queryKey: queryKeys.issues.approvals(issueId),
    queryFn: () => issuesApi.listApprovals(issueId),
    placeholderData:
      keepPreviousDataForSameQueryTail<
        Awaited<ReturnType<typeof issuesApi.listApprovals>>
      >(issueId),
  });
  const { data: continuationHandoff } = useQuery({
    queryKey: queryKeys.issues.document(
      issueId,
      ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
    ),
    queryFn: async () => {
      try {
        return await issuesApi.getDocument(
          issueId,
          ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    placeholderData: keepPreviousDataForSameQueryTail<Awaited<
      ReturnType<typeof issuesApi.getDocument>
    > | null>(issueId),
  });
  const { data: issueTreeCostSummary } = useQuery({
    queryKey: queryKeys.issues.costSummary(issueId),
    queryFn: () => issuesApi.getCostSummary(issueId),
    placeholderData:
      keepPreviousDataForSameQueryTail<
        Awaited<ReturnType<typeof issuesApi.getCostSummary>>
      >(issueId),
  });
  const initialLoading =
    (activityLoading && activity === undefined) ||
    (linkedRunsLoading && linkedRuns === undefined);
  const issueCostSummary = useMemo(() => {
    let input = 0;
    let output = 0;
    let cached = 0;
    let totalTokens = 0;
    let cost = 0;
    let runtimeMs = 0;
    let runCount = 0;
    let hasCost = false;
    let hasTokens = false;
    const nowMs = Date.now();

    for (const run of linkedRuns ?? []) {
      const usage = asRecord(run.usageJson);
      const result = asRecord(run.resultJson);
      const runInput = usageNumber(usage, "inputTokens", "input_tokens");
      const runOutput = usageNumber(usage, "outputTokens", "output_tokens");
      const runCached = usageNumber(
        usage,
        "cachedInputTokens",
        "cached_input_tokens",
        "cache_read_input_tokens",
      );
      const runCost = visibleRunCostUsd(usage, result);
      if (runCost > 0) hasCost = true;
      if (runInput + runOutput + runCached > 0) hasTokens = true;
      input += runInput;
      output += runOutput;
      cached += runCached;
      totalTokens += visibleRunTokenTotal(usage);
      cost += runCost;

      if (run.startedAt) {
        const startMs = new Date(run.startedAt).getTime();
        const endMs = run.finishedAt
          ? new Date(run.finishedAt).getTime()
          : nowMs;
        if (
          Number.isFinite(startMs) &&
          Number.isFinite(endMs) &&
          endMs >= startMs
        ) {
          runtimeMs += endMs - startMs;
          runCount += 1;
        }
      }
    }

    return {
      input,
      output,
      cached,
      cost,
      totalTokens,
      hasCost,
      hasTokens,
      runtimeMs,
      runCount,
      hasRuntime: runtimeMs > 0,
    };
  }, [linkedRuns]);
  const issueTreeCostTokens =
    (issueTreeCostSummary?.inputTokens ?? 0) +
    (issueTreeCostSummary?.cachedInputTokens ?? 0) +
    (issueTreeCostSummary?.outputTokens ?? 0);
  const hasIssueTreeCost =
    !!issueTreeCostSummary &&
    (issueTreeCostSummary.costCents > 0 ||
      issueTreeCostTokens > 0 ||
      issueTreeCostSummary.cachedInputTokens > 0 ||
      issueTreeCostSummary.runtimeMs > 0 ||
      issueTreeCostSummary.issueCount > 1);
  const shouldShowCostSummary =
    (linkedRuns && linkedRuns.length > 0) || hasIssueTreeCost;

  if (initialLoading) {
    return <IssueSectionSkeleton titleWidth="w-20" rows={4} />;
  }

  return (
    <>
      {shouldShowCostSummary && (
        <div className="mb-3 px-3 py-2 rounded-lg border border-border">
          <div className="text-sm font-medium text-muted-foreground mb-1">
            Cost Summary
          </div>
          {!issueCostSummary.hasCost &&
          !issueCostSummary.hasTokens &&
          !hasIssueTreeCost ? (
            <div className="text-xs text-muted-foreground">
              No cost data yet.
            </div>
          ) : (
            <div className="space-y-1 text-xs text-muted-foreground tabular-nums">
              <div className="flex flex-wrap gap-3">
                <span className="font-medium text-foreground">This task</span>
                {issueCostSummary.hasCost ? (
                  <span className="font-medium text-foreground">
                    ${issueCostSummary.cost.toFixed(4)}
                  </span>
                ) : null}
                {issueCostSummary.hasTokens ? (
                  <span>
                    Tokens {formatTokens(issueCostSummary.totalTokens)}
                    {issueCostSummary.cached > 0
                      ? ` (in ${formatTokens(issueCostSummary.input)}, out ${formatTokens(issueCostSummary.output)}, cached ${formatTokens(issueCostSummary.cached)})`
                      : ` (in ${formatTokens(issueCostSummary.input)}, out ${formatTokens(issueCostSummary.output)})`}
                  </span>
                ) : null}
                {issueCostSummary.hasRuntime ? (
                  <span>
                    Runtime {formatDurationMs(issueCostSummary.runtimeMs)}
                    {` (${issueCostSummary.runCount} run${issueCostSummary.runCount === 1 ? "" : "s"})`}
                  </span>
                ) : null}
                {!issueCostSummary.hasCost &&
                !issueCostSummary.hasTokens &&
                !issueCostSummary.hasRuntime ? (
                  <span>No direct cost data.</span>
                ) : null}
              </div>
              {hasIssueTreeCost && issueTreeCostSummary ? (
                <div className="flex flex-wrap gap-3">
                  <span className="font-medium text-foreground">
                    Including sub-tasks{" "}
                    {(issueTreeCostSummary.costCents / 100).toLocaleString(
                      undefined,
                      {
                        style: "currency",
                        currency: "USD",
                        minimumFractionDigits: 4,
                        maximumFractionDigits: 4,
                      },
                    )}
                  </span>
                  <span>
                    Tokens {formatTokens(issueTreeCostTokens)}
                    {issueTreeCostSummary.cachedInputTokens > 0
                      ? ` (in ${formatTokens(issueTreeCostSummary.inputTokens)}, out ${formatTokens(issueTreeCostSummary.outputTokens)}, cached ${formatTokens(issueTreeCostSummary.cachedInputTokens)})`
                      : ` (in ${formatTokens(issueTreeCostSummary.inputTokens)}, out ${formatTokens(issueTreeCostSummary.outputTokens)})`}
                  </span>
                  {issueTreeCostSummary.runCount > 0 ? (
                    <span>
                      Runtime {formatDurationMs(issueTreeCostSummary.runtimeMs)}
                      {` (${issueTreeCostSummary.runCount} run${issueTreeCostSummary.runCount === 1 ? "" : "s"})`}
                    </span>
                  ) : null}
                  <span>
                    {issueTreeCostSummary.issueCount} task
                    {issueTreeCostSummary.issueCount === 1 ? "" : "s"}
                  </span>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
      <div className="mb-3">
        <Suspense fallback={null}>
        <LazyIssueRunLedger
          issueId={issueId}
          companyId={companyId}
          issueStatus={issueStatus}
          childIssues={childIssues}
          agentMap={agentMap}
          hasLiveRuns={hasLiveRuns}
          activityEvents={activity ?? []}
          resolveUserLabel={(userId) =>
            userProfileMap.get(userId)?.label ?? null
          }
          renderActivityEvent={(evt) => {
            const tone = successfulRunHandoffActivityTone(evt.action);
            const isHandoffWarning =
              evt.action === SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION ||
              evt.action === SUCCESSFUL_RUN_HANDOFF_ESCALATED_ACTION;
            return (
              <div
                className={cn(
                  "space-y-1.5 rounded-lg border px-3 py-2 text-xs",
                  tone.className,
                )}
              >
                <div className="flex items-center gap-1.5">
                  {isHandoffWarning ? (
                    <AlertTriangle
                      className={cn("h-3.5 w-3.5 shrink-0", tone.iconClassName)}
                    />
                  ) : null}
                  <ActorIdentity
                    evt={evt}
                    agentMap={agentMap}
                    userProfileMap={userProfileMap}
                  />
                  <span>
                    {formatIssueActivityAction(evt.action, evt.details, {
                      agentMap,
                      userProfileMap,
                      currentUserId,
                    })}
                  </span>
                  <span className="ml-auto shrink-0">
                    {relativeTime(evt.createdAt)}
                  </span>
                </div>
                <IssueReferenceActivitySummary event={evt} />
                {/* Field-level who/what/why receipt for agent and board edits alike. */}
                <IssueFieldChangeReceipt
                  event={evt}
                  resolveAgentLabel={(agentId) =>
                    agentMap.get(agentId)?.name ?? null
                  }
                  resolveUserLabel={(userId) =>
                    userProfileMap.get(userId)?.label ?? null
                  }
                />
                {/* A refused write explains itself here, not just in the API error. */}
                {(() => {
                  const denial = issueWriteDenialForActivity(
                    evt.action,
                    evt.details,
                    {
                      actorLabel: evt.agentId
                        ? (agentMap.get(evt.agentId)?.name ?? null)
                        : null,
                      responsibleUserName: evt.responsibleUserId
                        ? (userProfileMap.get(evt.responsibleUserId)?.label ??
                          null)
                        : null,
                    },
                  );
                  return denial ? (
                    <IssueWriteDenialNotice
                      code={denial.code}
                      context={denial.context}
                    />
                  ) : null;
                })()}
              </div>
            );
          }}
        />
        </Suspense>
      </div>
      {continuationHandoff ? (
        <Suspense fallback={null}>
          <LazyIssueContinuationHandoff
            document={continuationHandoff}
            focusSignal={handoffFocusSignal}
            externalReferences={externalReferences}
          />
        </Suspense>
      ) : null}
      {linkedApprovals && linkedApprovals.length > 0 && (
        <div className="mb-3 space-y-3">
          <Suspense fallback={null}>
            {linkedApprovals.map((approval) => (
              <LazyApprovalCard
                key={approval.id}
                approval={approval}
                requesterAgent={
                  approval.requestedByAgentId
                    ? (agentMap.get(approval.requestedByAgentId) ?? null)
                    : null
                }
                onApprove={() => onApprovalAction(approval.id, "approve")}
                onReject={() => onApprovalAction(approval.id, "reject")}
                detailLink={`/approvals/${approval.id}`}
                isPending={pendingApprovalAction?.approvalId === approval.id}
                pendingAction={
                  pendingApprovalAction?.approvalId === approval.id
                    ? pendingApprovalAction.action
                    : null
                }
              />
            ))}
          </Suspense>
        </div>
      )}
      {issue.scheduledRetry ? (
        <Suspense fallback={null}>
          <LazyIssueScheduledRetryCard
            issueId={issue.id}
            scheduledRetry={issue.scheduledRetry}
          />
        </Suspense>
      ) : null}
      {/* Waiting-monitor state now lives in the pinned top banner (IssueMonitorBanner) — PAP-14557 decision 1. */}
    </>
  );
}

export function IssueDetail({ tasksTab }: { tasksTab?: TaskSidePanelProps["tasksTab"] }) { return <TaskDetailSurface tasksTab={tasksTab} />; }

/** One controller and surface for task URLs, agent conversations, and embedded right-panel tasks. */
export function TaskDetailSurface({ conversation, tasksTab, embeddedPanel }: {
  tasksTab?: TaskSidePanelProps["tasksTab"];
  conversation?: {
    agent: Agent; issue: Issue | null; userId?: string | null; ensureIssue: () => Promise<Issue>;
    onReady?: () => void;
    projectId?: string | null;
    pageContext?: MinichatPageContextPayload | null;
    suppressBreadcrumbs?: boolean;
    lane?: string;
    ownsPage?: boolean;
    onTakePage?: () => void;
    onFocusComposer?: () => void;
  };
  embeddedPanel?: EmbeddedTaskPanelHost;
}) {
  const { issueId: routeIssueId, companyPrefix } = useParams<{ issueId: string; companyPrefix: string }>();
  const isEmbeddedPanel = Boolean(embeddedPanel);
  const behindPage = conversation?.ownsPage === false;
  const takePage = conversation?.onTakePage;
  const focusConversationComposer = conversation?.onFocusComposer;
  const embeddedPanelRef = useRef(embeddedPanel);
  embeddedPanelRef.current = embeddedPanel;
  const embeddedRootRef = useRef<HTMLDivElement | null>(null);
  const issueId = embeddedPanel ? embeddedPanel.taskRef : conversation ? conversation.issue?.id : routeIssueId;
  const isAgentChatRoute = Boolean(conversation);
  const persistedAgentChat = Boolean(conversation?.issue);
  const [loadingTitleIssueId, setLoadingTitleIssueId] = useState<string | null>(null);
  useEffect(() => setLoadingTitleIssueId(null), [issueId, companyPrefix]);
  const [draftWorkMode, setDraftWorkMode] = useState<IssueWorkMode>("standard");
  const draftIssue = useMemo(() => conversation ? agentChatDraft(conversation.agent, draftWorkMode, conversation.projectId ?? null) : undefined, [conversation?.agent, conversation?.projectId, draftWorkMode]);
  const pendingDraftWorkMode = useRef<IssueWorkMode | null>(null);
  const { companies, selectedCompanyId } = useCompany();
  // Classic Task Interface remains the sole task-chat-vs-pre-chat switch from
  // master. Streamlined UI only layers the new task-detail presentation onto
  // master's default task-chat shell.
  const {
    classicTaskInterfaceEnabled,
    taskChatShellEnabled,
    streamlinedTaskDetailEnabled,
    streamlinedUiEnabled,
    loaded: taskInterfaceSettingsLoaded,
    coordinatorWorkspaceEnabled,
  } = useTaskDetailInterfaceMode(isAgentChatRoute, isEmbeddedPanel);
  const designSandbox = useDesignSandbox();
  // Chat-style: the page wrapper spans the full center pane so the thread's
  // scroll viewport (and its scrollbar) reaches the properties-pane border;
  // every non-thread section re-centers itself at the 60rem shell cap instead.
  const shellSectionClass = taskChatShellEnabled
    ? "mx-auto w-full max-w-(--tc-shell-max-w)"
    : undefined;
  const { openNewIssue } = useDialogActions();
  const {
    openPanel,
    closePanel,
    panelVisible,
    setPanelVisible,
    setPanelShowsArtifact,
    setPanelVisibilityScope,
    clearPanelVisibilityScope,
    requestPanelMaximize,
    clearPanelMaximizeRequest,
  } = usePanel();
  const {
    setBreadcrumbs,
    setBreadcrumbToolbar,
    setBreadcrumbPanelControl,
    setMobileToolbar,
  } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const location = useLocation();
  const { pushToast } = useToastActions();
  const { isMobile } = useSidebar();
  const [moreOpen, setMoreOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [mobilePropsOpen, setMobilePropsOpen] = useState(false);
  const [artifactsOpenRequest, setArtifactsOpenRequest] = useState<{
    issueId: string;
    requestId: number;
    handled?: boolean;
  } | null>(null);
  const [openAttachment, setOpenAttachment] = useState<{ issueId: string; id: string; title: string; requestId: number } | null>(null);
  const [openRecord, setOpenRecord] = useState<{ issueId: string; id: string; title?: string; requestId: number } | null>(null);
  const [openPanelTask, setOpenPanelTask] = useState<{ issueId: string; taskRef: string; title?: string | null; requestId: number } | null>(null);
  const [openSkill, setOpenSkill] = useState<{ id: string; name: string } | null>(null);
  const handleSkillOpened = useCallback((skillId: string) => {
    setOpenSkill((current) => current?.id === skillId ? null : current);
  }, []);
  const [documentDeepLink, setDocumentDeepLink] = useState<
    (IssuePropertiesDocumentDeepLink & { issueId: string; focusActivePlan?: boolean }) | null
  >(null);
  const [fileViewerPromptOpen, setFileViewerPromptOpen] = useState(false);
  const [detailTab, setDetailTab] = useState("chat");
  // Redesign: the center tab strip is hidden, so chat is the only surface —
  // deep links that would switch tabs (e.g. #document- hashes) stay on chat.
  const resolvedDetailTab = taskChatShellEnabled ? "chat" : detailTab;
  const [handoffFocusSignal, setHandoffFocusSignal] = useState(0);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<{
    approvalId: string;
    action: "approve" | "reject";
  } | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentDragActive, setAttachmentDragActive] = useState(false);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [galleryIndex, setGalleryIndex] = useState(0);
  const [treeControlOpen, setTreeControlOpen] = useState(false);
  const [treeControlWakeWarning, setTreeControlWakeWarning] = useState<
    string | null
  >(null);
  const [treeControlMode, setTreeControlMode] =
    useState<Exclude<IssueTreeControlMode, "pause">>("resume");
  const [treeControlWakeAgentsOnResume, setTreeControlWakeAgentsOnResume] =
    useState(false);
  const [optimisticComments, setOptimisticComments] = useState<
    OptimisticIssueComment[]
  >([]);
  const [sentWhileIdleCommentIds, markSentWhileIdle] = useSentWhileIdle();
  const [locallyQueuedCommentRunIds, setLocallyQueuedCommentRunIds] = useState<
    Map<string, string>
  >(() => new Map());
  const [pendingCommentComposerFocusKey, setPendingCommentComposerFocusKey] =
    useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const readReceiptRef = useRef<{
    issueId: string;
    companyId: string;
    account: ReturnType<typeof bindAccount>;
    attemptedSessionAt?: number;
    confirmed: boolean;
  } | null>(null);
  const pendingReadReceiptsRef = useRef(new Map<string, NonNullable<typeof readReceiptRef.current>>());
  const [readReceiptRevision, setReadReceiptRevision] = useState(0);
  const lastScrollIssueIdRef = useRef<string | undefined>(undefined);
  const commentComposerRef = useRef<IssueChatComposerHandle | null>(null);
  const cancelledQueuedOptimisticCommentIdsRef = useRef(new Set<string>());
  const commentRenderKeys = useRef(new Map<string, string>());
  const resolvedIssueDetailState = useMemo(
    () =>
      readIssueDetailLocationState(issueId, location.state, location.search),
    [issueId, location.state, location.search],
  );
  const relationIssueLinkState = useMemo(() => {
    const sourceState = resolvedIssueDetailState ?? location.state;
    if (!streamlinedTaskDetailEnabled) return sourceState;
    if (typeof sourceState !== "object" || sourceState === null)
      return sourceState;
    return {
      ...sourceState,
      // The inbox `y` shortcut is intentionally armed only for the selected
      // inbox row. Preserve the origin/breadcrumb when opening a related task,
      // but do not let that one-row archive affordance leak to the relation.
      issueDetailInboxQuickArchiveArmed: false,
    };
  }, [location.state, resolvedIssueDetailState, streamlinedTaskDetailEnabled]);
  const preferInboxHistoryBack = useMemo(
    () =>
      readIssueDetailLocationState(null, location.state)?.issueDetailSource ===
      "inbox",
    [location.state],
  );
  const issueHeaderSeed = useMemo(
    () =>
      isEmbeddedPanel
        ? null
        : readIssueDetailHeaderSeed(location.state) ??
          readIssueDetailHeaderSeed(resolvedIssueDetailState),
    [isEmbeddedPanel, location.state, resolvedIssueDetailState],
  );

  // A cold open sends one bootstrap request for everything the chat's first
  // frame needs; the reads below wait for its answer instead of fanning out.
  // A task preloaded by the list is already cached, so this is a no-op. A task
  // restored from the saved read cache shows its header at once but has no
  // chat history saved, so it opens like a cold one.
  const bootstrapCompanyId = companies.find((company) => company.issuePrefix === companyPrefix?.toUpperCase())?.id ?? selectedCompanyId;
  const coreIssueKey = issueId ? [...queryKeys.issues.detail(issueId), "core"] : null;
  const earlyConversationBootstrapInFlight = Boolean(
    conversation &&
      !conversation.projectId &&
      registerEarlyAgentChatBootstrapAliases(
        queryClient,
        [
          issueId,
          conversation.issue?.id,
          conversation.issue?.identifier,
          issueHeaderSeed?.id,
          issueHeaderSeed?.identifier,
        ],
        {
          companyPrefix,
          agentRefs: [conversation.agent.id, agentRouteRef(conversation.agent)],
        },
      ),
  );
  if (issueId && coreIssueKey && !earlyConversationBootstrapInFlight) {
    const cachedCoreIssue = queryClient.getQueryData<Issue>(coreIssueKey);
    const bootstrapAliases = [
      cachedCoreIssue?.id,
      cachedCoreIssue?.identifier,
      issueHeaderSeed?.id,
      issueHeaderSeed?.identifier,
      conversation?.issue?.id,
      conversation?.issue?.identifier,
    ];
    if (isColdIssueChat(queryClient, [issueId, ...bootstrapAliases])) {
      startIssueChatBootstrap(queryClient, bootstrapCompanyId, issueId, bootstrapAliases);
    }
  }
  // The core issue keeps its own small, fast read so the header never waits
  // for the larger chat bootstrap; a preloaded task already has it cached.
  const coreIssueQuery = useQuery({
    ...getIssueCoreQueryOptions(queryClient, issueId!),
    enabled: !!issueId,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
  });
  const { historyExpanded, expandHistory, recent: recentComments, retainComment, acknowledgedComments } = useIssueHistoryWindow(
    issueId,
    // Classic settings can resolve before the personal workspace preference.
    // Do not persist full-history expansion for a surface we have not chosen.
    Boolean(!conversation && !coreIssueQuery.data?.conversationAgentId && taskInterfaceSettingsLoaded && classicTaskInterfaceEnabled),
    coreIssueQuery.data,
    Boolean(conversation || coreIssueQuery.data?.conversationAgentId),
  );
  const paginatedConversation = Boolean(conversation || coreIssueQuery.data?.conversationAgentId);
  const { contentPaintedAt, navigationGeneration } = useIssueDetailNavigationPaint(issueId, !isEmbeddedPanel);
  const [postPaintFallbackIssueId, setPostPaintFallbackIssueId] = useState<string | null>(null);
  const postPaintFallbackReady = Boolean(issueId && postPaintFallbackIssueId === issueId);
  useEffect(() => {
    if (isEmbeddedPanel || !issueId || contentPaintedAt !== null) {
      setPostPaintFallbackIssueId(null);
      return;
    }
    const targetIssueId = issueId;
    const timer = window.setTimeout(() => setPostPaintFallbackIssueId(targetIssueId), 1500);
    return () => window.clearTimeout(timer);
  }, [isEmbeddedPanel, issueId, contentPaintedAt]);
  const postPaintReady = isEmbeddedPanel || !taskChatShellEnabled || contentPaintedAt !== null || postPaintFallbackReady;
  const [conversationSecondaryReadyIssueId, setConversationSecondaryReadyIssueId] = useState<string | null>(null);
  useEffect(() => {
    if (!paginatedConversation || !issueId || !postPaintReady) {
      setConversationSecondaryReadyIssueId(null);
      return;
    }
    const targetIssueId = issueId;
    let settled = false;
    let cancel = () => {};
    let timer = 0;
    const done = () => {
      if (settled) return;
      settled = true;
      cancel();
      window.clearTimeout(timer);
      setConversationSecondaryReadyIssueId(targetIssueId);
    };
    cancel = whenPageSettles(queryClient, done);
    timer = window.setTimeout(done, 1_500);
    return () => {
      settled = true;
      cancel();
      window.clearTimeout(timer);
    };
  }, [paginatedConversation, issueId, postPaintReady, queryClient]);
  const conversationSecondaryReady =
    !paginatedConversation || (Boolean(issueId) && conversationSecondaryReadyIssueId === issueId);
  const secondaryQueriesReady = postPaintReady && conversationSecondaryReady;
  const cachedRecentRunWindow = issueId
    ? queryClient.getQueryData<RecentIssueRunWindow>(recentIssueRunWindowQueryKey(issueId))
    : undefined;
  const cachedLiveRuns = issueId
    ? queryClient.getQueryData<LiveRunForIssue[]>(queryKeys.issues.liveRuns(issueId))
    : undefined;
  const cachedActiveRun = issueId
    ? queryClient.getQueryData<ActiveRunForIssue | null>(queryKeys.issues.activeRun(issueId))
    : undefined;
  const isRecoveryRunStatus = (status: string | undefined) =>
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled" ||
    status === "scheduled_retry";
  const hasActiveRunNeedingRecovery =
    Boolean(cachedActiveRun && isRecoveryRunStatus(cachedActiveRun.status)) ||
    Boolean(cachedLiveRuns?.some((run) => isRecoveryRunStatus(run.status))) ||
    knownRecentIssueRuns(cachedRecentRunWindow).some(
      (run) => run.status === "scheduled_retry" || Boolean(run.scheduledRetryAt),
    );
  const hasHistoricalFailedRecentRun = knownRecentIssueRuns(cachedRecentRunWindow).some(
    (run) =>
      run.status === "failed" ||
      run.status === "timed_out" ||
      run.status === "cancelled" ||
      Boolean(run.errorCode),
  );
  const freshNonBlockedConversation =
    paginatedConversation &&
    Boolean(issueId) &&
    coreIssueQuery.isFetched &&
    !coreIssueQuery.isStale &&
    coreIssueQuery.data?.status !== "blocked" &&
    !hasActiveRunNeedingRecovery &&
    !queryClient.getQueryState(queryKeys.issues.detail(issueId!))?.isInvalidated;
  const skipFullDetailForFreshConversation =
    freshNonBlockedConversation && !hasHistoricalFailedRecentRun;
  const deferFullDetailUntilConversationSettled =
    freshNonBlockedConversation && hasHistoricalFailedRecentRun;
  const issueQuery = useQuery({
    ...getIssueDetailQueryOptions(queryClient, issueId!, {
      placeholderIssue: issueHeaderSeed
        ? {
            id: issueHeaderSeed.id,
            identifier: issueHeaderSeed.identifier,
          }
        : null,
    }),
    enabled:
      !!issueId &&
      postPaintReady &&
      !skipFullDetailForFreshConversation &&
      (!deferFullDetailUntilConversationSettled || conversationSecondaryReady) &&
      (coreIssueQuery.isFetched || !!queryClient.getQueryData(queryKeys.issues.detail(issueId))),
  });
  const {
    data: queriedIssue,
    isLoading,
    isPlaceholderData,
    error,
    refetch: refetchIssueDetail,
  } = issueQuery;
  // A header seed is a placeholder, not loaded data: it must not count as
  // content worth keeping on screen through a failure.
  const issueView = useQueryView(isPlaceholderData ? { ...issueQuery, data: undefined } : issueQuery);
  const coreIssueView = useQueryView(coreIssueQuery);
  useEffect(() => {
    if (issueId && historyExpanded) void prefetchIssueThread(queryClient, issueId);
  }, [issueId, historyExpanded, queryClient]);
  const accessError = [error, coreIssueQuery.error].find((value) =>
    value instanceof ApiError && [401, 403, 404].includes(value.status),
  );
  const issue = accessError ? undefined : queriedIssue ?? coreIssueQuery.data ?? conversation?.issue ?? draftIssue;
  const isConversationMode = Boolean(conversation || issue?.conversationAgentId);
  const loadingTitleOwner = issue?.id;
  const handleLoadingTitleEditingChange = useCallback((editing: boolean) => {
    if (!loadingTitleOwner) return;
    setLoadingTitleIssueId((current) => editing ? loadingTitleOwner : current === loadingTitleOwner ? null : current);
  }, [loadingTitleOwner]);
  const taskRetry = useTaskRetry(issue ?? undefined);
  const resolveWritableIssueId = async () => {
    if (!conversation) return issueId!;
    const resolved = await conversation.ensureIssue();
    const requestedMode = pendingDraftWorkMode.current;
    if (requestedMode !== null && requestedMode !== resolved.workMode) {
      await issuesApi.update(resolved.id, { workMode: requestedMode });
    }
    pendingDraftWorkMode.current = null;
    return resolved.id;
  };
  // A cached header seed can paint during navigation, but must not redirect
  // or upload against the previous task while the requested task is loading.
  // A failed refetch of an already loaded task does not unload it.
  const loadedIssue =
    !isPlaceholderData &&
    !(error && !queriedIssue && !coreIssueQuery.data) &&
    issue &&
    issueId &&
    (issue.id.toLowerCase() === issueId.toLowerCase() ||
      issue.identifier?.toLowerCase() === issueId.toLowerCase())
      ? issue
      : null;
  const openedIssueId =
    loadedIssue && !conversation && !loadedIssue.conversationAgentId
      ? loadedIssue.id
      : null;
  const openedIssueIdentifier =
    loadedIssue && !conversation && !loadedIssue.conversationAgentId
      ? loadedIssue.identifier
      : null;
  useEffect(() => {
    if (openedIssueId) {
      recordTaskOpen(queryClient, { id: openedIssueId });
      rememberIssueChatBackgroundWarm(queryClient, [openedIssueId, openedIssueIdentifier]);
    }
  }, [queryClient, openedIssueId, openedIssueIdentifier]);
  const loadedIssueCompany = loadedIssue
    ? companies.find((company) => company.id === loadedIssue.companyId)
    : undefined;
  const taskRouteReady = Boolean(conversation || isEmbeddedPanel || (
    loadedIssue &&
    issueId === (loadedIssue.identifier ?? loadedIssue.id) &&
    (!loadedIssueCompany || companyPrefix === loadedIssueCompany.issuePrefix) &&
    !hasLegacyIssueDetailQuery(location.search)
  ));
  const resolvedCompanyId = issue?.companyId ?? selectedCompanyId;
  const hasLiveConnection = useTaskRunLiveUpdates({ companyId: resolvedCompanyId, issueId: issue?.id ?? issueId, issueQueryRef: issueId ?? "pending", assigneeAgentId: issue?.assigneeAgentId });
  const externalObjectsState = useIssueExternalObjects(
    conversation && !conversation.issue
      ? null
      : secondaryQueriesReady
        ? (issue?.id ?? null)
        : null,
  );
  // A closed isolated workspace no longer blocks the composer. The server reopens
  // the workspace when the next comment or resume arrives, so the composer stays
  // enabled and a hint tells the user what happens.
  const closedIsolatedWorkspaceReopenPending = useMemo(
    () =>
      Boolean(
        issue?.currentExecutionWorkspace &&
        isClosedIsolatedExecutionWorkspace(issue.currentExecutionWorkspace),
      ),
    [issue?.currentExecutionWorkspace],
  );

  const {
    data: commentPages,
    isLoading: commentsLoading,
    isError: commentsError,
    isFetchingNextPage: commentsLoadingOlder,
    hasNextPage: hasOlderComments,
    fetchNextPage: fetchOlderComments,
    refetch: refetchComments,
  } = useInfiniteQuery({
    queryKey: queryKeys.issues.comments(issueId!),
    queryFn: ({ pageParam }) =>
      issuesApi.listComments(issueId!, {
        order: "desc",
        limit: ISSUE_COMMENT_PAGE_SIZE,
        ...(pageParam ? { after: pageParam } : {}),
      }),
    enabled: !!issueId && historyExpanded,
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      getNextIssueCommentPageParam(lastPage, ISSUE_COMMENT_PAGE_SIZE),
    placeholderData: keepPreviousDataForSameQueryTail<
      InfiniteData<IssueComment[], string | null>
    >(issueId ?? "pending"),
  });
  const earlierChatComments = useConversationHistoryPages(issueId, paginatedConversation, recentComments.data?.oldestCommentId, recentComments.data?.comments ?? []);
  const commentAnchor = !isEmbeddedPanel && !behindPage && location.hash.startsWith("#comment-")
    ? location.hash.slice("#comment-".length)
    : null;
  const linkedCommentId = commentAnchor && isUuidLike(commentAnchor) ? commentAnchor.trim() : null;
  const windowComments = useMemo(
    () => mergeWindowComments(recentComments.data?.comments ?? [], paginatedConversation
      ? earlierChatComments.data?.pages.flatMap(page => page.comments) ?? []
      : flattenIssueCommentPages(commentPages?.pages), acknowledgedComments),
    [paginatedConversation, earlierChatComments.data?.pages, commentPages?.pages, recentComments.data?.comments, acknowledgedComments],
  );
  const linkedComment = useQuery({
    queryKey: [...queryKeys.issues.comments(issueId!), "linked", linkedCommentId],
    queryFn: ({ signal }) => issuesApi.getComment(issue!.id, linkedCommentId!, { signal }),
    enabled: !!issue && !!linkedCommentId && !historyExpanded && !windowComments.some(comment => comment.id === linkedCommentId),
  });
  useEffect(() => {
    const target = linkedComment.data;
    if (!target || !recentComments.data) return;
    // A document click changes the hash, not the reader's conversation. Keep
    // every fetched target in the observed window so that click cannot remove
    // its source row. The preview cursor still belongs to the latest reply.
    queryClient.setQueryData<IssueRecentComments>(
      [...queryKeys.issues.comments(issueId!), "recent"],
      current => !current || current.comments.some(comment => comment.id === target.id)
        ? current
        : { ...current, comments: mergeWindowComments([target], current.comments) },
    );
  }, [issueId, linkedComment.data, recentComments.data, queryClient]);
  const comments = useMemo(
    () => mergeWindowComments(linkedComment.data ? [linkedComment.data] : [], windowComments),
    [linkedComment.data, windowComments],
  );

  useIssueDetailPageReadiness({
    issueId,
    contentPaintedAt,
    navigationGeneration,
    fallbackReady: Boolean(accessError) || (coreIssueView.kind === "error" && !issue),
    onReady: conversation?.onReady,
    enabled: !isEmbeddedPanel && !behindPage,
  });

  useEffect(() => {
    if (isEmbeddedPanel || !(import.meta.env.DEV || import.meta.env.MODE === "qa")) return;
    return reportIssueDetailWebVitals();
  }, [isEmbeddedPanel, issueId]);

  useEffect(() => {
    if (isEmbeddedPanel || !issue || !taskInterfaceSettingsLoaded || !taskRouteReady) return;
    scheduleIssueDetailPaintMeasure(
      ISSUE_DETAIL_HEADER_PAINT_MARK,
      ISSUE_DETAIL_HEADER_MEASURE,
    );
  }, [isEmbeddedPanel, issue?.id, taskInterfaceSettingsLoaded, taskRouteReady]);

  useScheduleIssueDetailContentPaint(Boolean(!isEmbeddedPanel && classicTaskInterfaceEnabled && issue && !commentsLoading));
  const linkedCommentPending = Boolean(
    linkedCommentId &&
    !comments.some((comment) => comment.id === linkedCommentId) &&
    !(historyExpanded ? commentsError : linkedComment.isError) &&
    (historyExpanded ? commentsLoading || hasOlderComments : linkedComment.isPending),
  );
  const shouldPrefetchOlderComments = useMemo(
    () =>
      historyExpanded && shouldAutoloadOlderIssueComments({
        activeDetailTab: detailTab,
        hasOlderComments: hasOlderComments ?? false,
        loadedCommentCount: comments.length,
        initialPageLoading: commentsLoading,
        olderPageLoading: commentsLoadingOlder,
        autoLoadLimit: ISSUE_COMMENT_AUTOLOAD_LIMIT,
      }),
    [
      comments.length,
      commentsLoading,
      commentsLoadingOlder,
      historyExpanded,
      detailTab,
      hasOlderComments,
    ],
  );
  const {
    data: interactions = [],
    isLoading: interactionsLoading,
    isError: interactionsError,
    refetch: refetchInteractions,
  } = useQuery({
    queryKey: queryKeys.issues.interactions(issueId!),
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKeys.issues.interactions(issueId!), issueId!, (item) => item.interactions, () => issuesApi.listInteractions(issueId!)),
    enabled: !!issueId,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    // A review can be committed between the initial fetch and live-socket
    // subscription. Reconcile even after its originating run has ended.
    refetchInterval: (query) => interactionReadinessRefetchInterval(query.state.data, 20_000),
    placeholderData: keepPreviousDataForSameQueryTail<IssueThreadInteraction[]>(
      issueId ?? "pending",
    ),
  });

  const {
    data: attachments,
    isLoading: attachmentsLoading,
    isError: attachmentsError,
    refetch: refetchAttachments,
  } = useQuery({
    queryKey: queryKeys.issues.attachments(issueId!),
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKeys.issues.attachments(issueId!), issueId!, (item) => item.attachments, () => issuesApi.listAttachments(issueId!)),
    enabled: !!issueId,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    placeholderData: keepPreviousDataForSameQueryTail<IssueAttachment[]>(
      issueId ?? "pending",
    ),
  });

  const {
    data: workProducts,
    isLoading: workProductsLoading,
    isError: workProductsError,
    refetch: refetchWorkProducts,
  } = useIssueWorkProducts(issueId, { enableProviderRefresh: secondaryQueriesReady });
  useEffect(() => {
    if (isEmbeddedPanel) return;
    recordIssueDetailReadiness({ issue: !!loadedIssue, comments: !commentsLoading, interactions: !interactionsLoading, attachments: !attachmentsLoading, "work-products": !workProductsLoading });
  }, [isEmbeddedPanel, issueId, loadedIssue, commentsLoading, interactionsLoading, attachmentsLoading, workProductsLoading]);

  const { data: liveRunSummary = EMPTY_LIVE_RUN_SUMMARY } = useQuery<LiveRunForIssue[], Error, LiveRunSummary>(
    {
      queryKey: queryKeys.issues.liveRuns(issueId!),
      // Shares the chat's read: whichever observer mounts first must not send
      // its own request while the page's bootstrap is loading.
      queryFn: () => readFromIssueChatBootstrap(queryClient, queryKeys.issues.liveRuns(issueId!), issueId!, (item) => item.liveRuns, () => heartbeatsApi.liveRunsForIssue(issueId!)),
      enabled: !!issueId,
      staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
      refetchInterval: (query) => liveRunRefetchInterval(hasLiveConnection, query.state, 3000),
      select: summarizeLiveRuns,
      placeholderData: keepPreviousDataForSameQueryTail<LiveRunForIssue[]>(
        issueId ?? "pending",
      ),
    },
  );

  const liveRunCount = liveRunSummary.count;
  const { data: activeRunSummary = EMPTY_LIVE_RUN_SUMMARY } = useQuery<
    ActiveRunForIssue | null,
    Error,
    LiveRunSummary
  >({
    queryKey: queryKeys.issues.activeRun(issueId!),
    queryFn: () =>
      readFromIssueChatBootstrap(
        queryClient,
        queryKeys.issues.activeRun(issueId!),
        issueId!,
        (item) => item.activeRun,
        () => heartbeatsApi.activeRunForIssue(issueId!),
      ),
    enabled:
      !!issueId && (!!issue?.executionRunId || issue?.status === "in_progress"),
    refetchInterval: (query) => liveRunCount > 0 ? false : liveRunRefetchInterval(hasLiveConnection, query.state, 3000),
    select: (run) => summarizeLiveRuns(run ? [run] : []),
    placeholderData: keepPreviousDataForSameQueryTail<ActiveRunForIssue | null>(
      issueId ?? "pending",
    ),
  });
  const hasActiveRun = activeRunSummary.count > 0;
  const resolvedHasActiveRun = issue
    ? shouldTrackIssueActiveRun(issue) && hasActiveRun
    : hasActiveRun;
  const hasLiveRuns = liveRunCount > 0 || resolvedHasActiveRun;
  // Every live run is still waiting to start: say so instead of "Live".
  const headerWaiting = hasLiveRuns
    && (liveRunCount === 0 || liveRunSummary.waitingOnly)
    && (!resolvedHasActiveRun || activeRunSummary.waitingOnly);
  const headerAgentQueue = liveRunSummary.agentQueue ?? (resolvedHasActiveRun ? activeRunSummary.agentQueue : null);
  useEffect(() => {
    if (!hasLiveRuns && locallyQueuedCommentRunIds.size > 0) {
      setLocallyQueuedCommentRunIds(new Map());
    }
  }, [hasLiveRuns, locallyQueuedCommentRunIds.size]);
  const sourceBreadcrumb = useMemo(
    () =>
      readIssueDetailBreadcrumb(issueId, location.state, location.search) ?? {
        label: "Tasks",
        href: "/issues",
      },
    [issueId, location.state, location.search],
  );

  const {
    data: rawChildIssuesData,
    isLoading: childIssuesLoading,
    isPending: childIssuesPending,
    isError: childIssuesError,
    refetch: refetchChildIssues,
  } = useQuery({
    queryKey:
      issue?.id && resolvedCompanyId
        ? queryKeys.issues.listByDescendantRoot(resolvedCompanyId, issue.id)
        : ["issues", "parent", "pending"],
    queryFn: ({ signal }) =>
      issuesApi.listAll(
        resolvedCompanyId!,
        {
          descendantOf: issue!.id,
          includeBlockedBy: true,
          includeTaskGroup: true,
        },
        { signal },
      ),
    enabled: !!resolvedCompanyId && !!issue?.id && !issue.id.startsWith("chat:") && secondaryQueriesReady,
    staleTime: ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS,
    placeholderData: keepPreviousDataForSameQueryTail<Issue[]>(
      issue?.id ?? "pending",
    ),
  });
  const rawChildIssues: Issue[] = rawChildIssuesData ?? EMPTY_ISSUES;
  const createdTasksQuery = useQuery({
    queryKey: queryKeys.issues.listCreatedFromIssue(
      resolvedCompanyId ?? "pending",
      issue?.id ?? "pending",
    ),
    queryFn: ({ signal }) =>
      issuesApi.listAll(
        resolvedCompanyId!,
        {
          createdFromIssueId: issue!.id,
          includeRoutineExecutions: true,
          includeTaskGroup: true,
        },
        { signal },
      ),
    enabled: !!resolvedCompanyId && !!issue?.id && !issue.id.startsWith("chat:") && postPaintReady
      && !conversation && !issue.conversationAgentId
      && (taskChatShellEnabled || (streamlinedTaskDetailEnabled && !tasksTab)),
    staleTime: ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS,
  });

  const {
    data: rawSiblingIssuesData,
    isLoading: siblingIssuesLoading,
    isError: siblingIssuesError,
  } = useQuery({
    queryKey:
      issue?.parentId && resolvedCompanyId
        ? queryKeys.issues.listByParent(resolvedCompanyId, issue.parentId)
        : ["issues", "siblings", "pending"],
    queryFn: () =>
      issuesApi.list(resolvedCompanyId!, {
        parentId: issue!.parentId!,
        includeBlockedBy: true,
      }),
    enabled: !!resolvedCompanyId && !!issue?.parentId && postPaintReady && !isConversationMode,
    staleTime: ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS,
  });
  const rawSiblingIssues: Issue[] = rawSiblingIssuesData ?? EMPTY_ISSUES;
  const companyLiveRunsQueryKey = resolvedCompanyId
    ? queryKeys.liveRuns(resolvedCompanyId)
    : (["live-runs", "pending"] as const);
  const sharedCompanyLiveRuns = useSharedPollingQuery<LiveRunForIssue[]>({
    companyId: resolvedCompanyId,
    resourceKey: "live-runs",
    queryKey: companyLiveRunsQueryKey,
    enabled: !!resolvedCompanyId,
    // Event-sourced via LiveUpdatesProvider (GitHub issue 9627); no interval poll needed.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: companyLiveRuns, dataUpdatedAt: companyLiveRunsUpdatedAt } =
    useQuery({
      queryKey: companyLiveRunsQueryKey,
      queryFn: () => heartbeatsApi.liveRunsForCompany(resolvedCompanyId!),
      enabled: sharedCompanyLiveRuns.enabled,
      refetchInterval: sharedCompanyLiveRuns.refetchInterval,
      placeholderData: keepPreviousDataForSameQueryTail<LiveRunForIssue[]>(
        resolvedCompanyId ?? "pending",
      ),
    });
  usePublishSharedQueryData(
    sharedCompanyLiveRuns,
    companyLiveRuns,
    companyLiveRunsUpdatedAt,
  );

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: companyMembers } = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId!),
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  // Bounded pool of recently-updated issues to back the `@task` reference picker.
  // The picker filters this list client-side by identifier/title. It is a large
  // read (full rows) that never affects the first chat frame, so it starts once
  // the page's own reads have finished.
  const mentionPoolReady = usePageSettled();
  const { data: mentionIssues = EMPTY_COMPACT_ISSUES } = useQuery({
    ...mentionPoolIndexQuery(resolvedCompanyId),
    enabled: !!resolvedCompanyId && mentionPoolReady,
  });

  const { data: session, isFetched: sessionResolved, dataUpdatedAt: sessionUpdatedAt } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const productAnalyticsActive = useSyncExternalStore(
    subscribeFeatureFlags,
    hasProductAnalyticsClient,
    () => false,
  );

  const { data: projects = EMPTY_PROJECTS } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const currentUserId = session?.user?.id ?? session?.session?.userId ?? conversation?.userId ?? null;
  const chatPanelScopeUserKnown = sessionResolved || conversation?.userId !== undefined;
  const chatPanelCompanyId = conversation?.agent.companyId ?? null;
  const chatPanelAgentId = conversation?.agent.id ?? null;
  const chatPanelProjectScoped = Boolean(conversation?.projectId);
  useLayoutEffect(() => {
    if (
      isEmbeddedPanel ||
      chatPanelProjectScoped ||
      !chatPanelCompanyId ||
      !chatPanelAgentId ||
      !chatPanelScopeUserKnown
    ) {
      return;
    }
    const scopeKey = agentChatPanelScopeKey(chatPanelCompanyId, currentUserId, chatPanelAgentId);
    setPanelVisibilityScope?.({
      key: scopeKey,
      read: () => readAgentChatPanelVisible(chatPanelCompanyId, currentUserId, chatPanelAgentId),
      write: (visible) => writeAgentChatPanelVisible(chatPanelCompanyId, currentUserId, chatPanelAgentId, visible),
    });
    return () => {
      clearPanelVisibilityScope?.(scopeKey);
    };
  }, [
    isEmbeddedPanel,
    chatPanelProjectScoped,
    chatPanelCompanyId,
    chatPanelAgentId,
    currentUserId,
    chatPanelScopeUserKnown,
    setPanelVisibilityScope,
    clearPanelVisibilityScope,
  ]);
  const canTrackRecents =
    (streamlinedUiEnabled || coordinatorWorkspaceEnabled)
    && sessionResolved
    && !conversation;
  const recordLocalTaskActivity = useCallback(
    (target: Issue | null | undefined, activityAt = Date.now()) => {
      if (!canTrackRecents || !target) return;
      recordRecentTask(target, currentUserId, activityAt);
    },
    [canTrackRecents, currentUserId],
  );
  const resolveMutationActivityTarget = (
    expectedIssueId: string,
    capturedIssue: Issue | null | undefined,
  ): Issue | null =>
    capturedIssue?.id === expectedIssueId
      ? capturedIssue
      : issue?.id === expectedIssueId
        ? issue
        : null;
  useEffect(() => {
    if (!canTrackRecents || !loadedIssue || !isEligibleRecentTask(loadedIssue) || !postPaintReady) return;
    // Opening a task seeds it but never moves an existing row to the top.
    recordRecentTask(loadedIssue, currentUserId);
  }, [canTrackRecents, loadedIssue, currentUserId, postPaintReady]);
  const { data: boardAccess } = useQuery(
    currentBoardAccessQueryOptions({ enabled: !!session?.user?.id }),
  );
  const canManageTreeControl = Boolean(
    selectedCompanyId && boardAccess?.companyIds?.includes(selectedCompanyId),
  );
  const canResolveBoardRecoveryAction = canBoardResolveRecoveryAction(
    selectedCompanyId,
    boardAccess,
  );
  const canConfirmOwnerStop = canBoardConfirmOwnerStop(selectedCompanyId, boardAccess);
  // Retained-file recovery reports whether it offers its own control. The task's
  // Retry stays visible whenever it does not, so a retryable hold never dead-ends.
  const [retainedRecoveryOwnsRetry, setRetainedRecoveryOwnsRetry] = useState(true);
  // The break-glass override reconcile is `runtime:manage`-gated server-side, not gated on the
  // recovery-resolution permission — so hide its affordance behind the matching client check.
  const canManageBoardRuntime = canBoardManageRuntime(
    selectedCompanyId,
    boardAccess,
  );
  const { data: feedbackVotes } = useQuery({
    queryKey: queryKeys.issues.feedbackVotes(issueId!),
    queryFn: () => issuesApi.listFeedbackVotes(issueId!),
    enabled: !!issueId && !!currentUserId && secondaryQueriesReady,
  });
  const { data: instanceGeneralSettings } = useQuery({
    queryKey: queryKeys.instance.generalSettings,
    queryFn: () => instanceSettingsApi.getGeneral(),
    enabled: !!issueId,
  });
  const { data: instanceExperimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
    enabled: !!issueId,
  });
  const cloudTrial = useCloudTrialStatus(issue?.companyId ?? selectedCompanyId);
  const feedbackDataSharingPreference =
    instanceGeneralSettings?.feedbackDataSharingPreference ?? "prompt";
  const showPlanDecompositionsSection =
    instanceExperimentalSettings?.enableIssuePlanDecompositions === true;
  const fileViewerEnabled =
    instanceExperimentalSettings?.enableExperimentalFileViewer === true;
  const { orderedProjects } = useProjectOrder({
    projects,
    companyId: selectedCompanyId,
    userId: currentUserId,
  });
  const { slots: issuePluginDetailSlots } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "issue",
    companyId: resolvedCompanyId,
    enabled: !!resolvedCompanyId,
  });
  const issuePluginTabItems = useMemo(
    () =>
      issuePluginDetailSlots.map((slot) => ({
        value: `plugin:${slot.pluginKey}:${slot.id}`,
        label: slot.displayName,
        slot,
      })),
    [issuePluginDetailSlots],
  );
  const activePluginTab =
    issuePluginTabItems.find((item) => item.value === detailTab) ?? null;
  const {
    data: treeControlPreview,
    isFetching: treeControlPreviewLoading,
    error: treeControlPreviewError,
    refetch: refetchTreeControlPreview,
  } = useQuery({
    queryKey: [
      "issues",
      "tree-control-preview",
      issueId ?? "pending",
      treeControlMode,
    ],
    queryFn: () =>
      issuesApi.previewTreeControl(issueId!, {
        mode: treeControlMode,
        releasePolicy: {
          strategy: "manual",
        },
      }),
    enabled: treeControlOpen && !!issueId && canManageTreeControl,
    staleTime: 0,
  });
  const { data: treeControlState, error: treeControlStateError } = useQuery({
    queryKey: ["issues", "tree-control-state", issueId ?? "pending"],
    queryFn: () => issuesApi.getTreeControlState(issueId!),
    enabled: !!issueId && secondaryQueriesReady,
  });
  const { data: activeRootPauseHolds = [] } = useQuery({
    queryKey: [
      "issues",
      "tree-holds",
      issueId ?? "pending",
      "active-pause-with-members",
    ],
    queryFn: () =>
      issuesApi.listTreeHolds(issueId!, {
        status: "active",
        mode: "pause",
        includeMembers: true,
      }),
    enabled: !!issueId && postPaintReady && !isConversationMode && treeControlState?.activePauseHold?.isRoot === true,
  });
  const { data: activeCancelHolds = [] } = useQuery({
    queryKey: ["issues", "tree-holds", issueId ?? "pending", "active-cancel"],
    queryFn: () =>
      issuesApi.listTreeHolds(issueId!, {
        status: "active",
        mode: "cancel",
      }),
    enabled: !!issueId && canManageTreeControl && postPaintReady && !isConversationMode,
  });

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents ?? []) map.set(a.id, a);
    return map;
  }, [agents]);
  const userProfileMap = useMemo(
    () => buildCompanyUserProfileMap(companyMembers?.users),
    [companyMembers?.users],
  );
  const userLabelMap = useMemo(
    () => buildCompanyUserLabelMap(companyMembers?.users),
    [companyMembers?.users],
  );
  const canManagePrivacy = canManageIssuePrivacy(issue, currentUserId, boardAccess);
  // Role-based principals for the share sheet's implicit rows (no revoke).
  const privacyImplicitPrincipals = useMemo<ShareSheetImplicitPrincipal[]>(() => {
    if (!issue) return [];
    const list: ShareSheetImplicitPrincipal[] = [];
    const seen = new Set<string>();
    const pushUser = (userId: string | null, roleLabel: string) => {
      if (!userId || seen.has(`user:${userId}`)) return;
      seen.add(`user:${userId}`);
      const profile = userProfileMap.get(userId);
      list.push({
        id: `user:${userId}`,
        displayName: profile?.label ?? userId.slice(0, 5),
        roleLabel,
        avatarUrl: profile?.image ?? null,
      });
    };
    const pushAgent = (agentId: string | null, roleLabel: string) => {
      if (!agentId || seen.has(`agent:${agentId}`)) return;
      seen.add(`agent:${agentId}`);
      const agent = agentMap.get(agentId);
      list.push({
        id: `agent:${agentId}`,
        displayName: agent?.name ?? agentId.slice(0, 8),
        roleLabel,
      });
    };
    pushUser(issue.responsibleUserId, "Owner");
    pushAgent(issue.assigneeAgentId, "Assignee");
    pushUser(issue.assigneeUserId, "Assignee");
    return list;
  }, [issue, userProfileMap, agentMap]);
  const mentionOptions = useMemo<MentionOption[]>(() => {
    return buildMarkdownMentionOptions({
      agents,
      projects: orderedProjects,
      members: companyMembers?.users,
      issues: mentionIssues,
    });
  }, [agents, companyMembers?.users, orderedProjects, mentionIssues]);

  const resolvedProject = useMemo(
    () =>
      issue?.projectId
        ? (orderedProjects.find((project) => project.id === issue.projectId) ??
          issue.project ??
          null)
        : null,
    [issue?.project, issue?.projectId, orderedProjects],
  );
  const childIssues = useMemo(() => {
    const descendants = issue?.id
      ? filterIssueDescendants(issue.id, rawChildIssues)
      : rawChildIssues;
    return [...descendants].sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }, [issue?.id, rawChildIssues]);
  const threadCreatedTasks = useMemo(() => [
    ...childIssues.filter((task) => task.parentId === issue?.id),
    ...(createdTasksQuery.data ?? EMPTY_ISSUES),
  ], [childIssues, createdTasksQuery.data, issue?.id]);
  const hasConversationProp = Boolean(conversation);
  const resolvedTasksTab = useMemo(() => {
    if (tasksTab) return tasksTab;
    if (!streamlinedTaskDetailEnabled || !issue) return undefined;
    const createdTasks = createdTasksQuery.data ?? EMPTY_ISSUES;
    const hasError = createdTasksQuery.isError || childIssuesError;
    const isPendingRelated = !issue.id.startsWith("chat:")
      && (childIssuesPending || (!hasConversationProp && !issue.conversationAgentId && createdTasksQuery.isPending));
    return {
      count: new Set([
        ...(issue?.createdFrom ? [issue.createdFrom.issue] : []),
        ...(issue?.ancestors ?? []),
        ...childIssues,
        ...createdTasks,
      ].map((task) => task.id)).size,
      hasError,
      isLoading: isPendingRelated,
      content: (
        <Suspense fallback={null}>
        <LazyTaskPanelIndex
          task={issue}
          ancestors={issue?.ancestors}
          createdFrom={issue?.createdFrom}
          issueLinkState={resolvedIssueDetailState ?? location.state}
          subtasks={childIssues}
          createdTasks={createdTasks}
          projects={projects}
          viewerUserId={currentUserId}
          isLoading={createdTasksQuery.isLoading || childIssuesLoading}
          hasError={hasError}
          onRetry={() => {
            void createdTasksQuery.refetch();
            void refetchChildIssues();
          }}
        />
        </Suspense>
      ),
    };
  }, [
    tasksTab,
    issue?.id,
    issue?.identifier,
    issue?.companyId,
    issue?.ancestors,
    issue?.createdFrom,
    issue?.conversationAgentId,
    hasConversationProp,
    currentUserId,
    resolvedIssueDetailState,
    location.state,
    streamlinedTaskDetailEnabled,
    childIssues,
    childIssuesLoading,
    childIssuesPending,
    childIssuesError,
    refetchChildIssues,
    projects,
    createdTasksQuery.data,
    createdTasksQuery.isError,
    createdTasksQuery.isLoading,
    createdTasksQuery.isPending,
    createdTasksQuery.refetch,
  ]);
  const liveIssueIds = useMemo(
    () =>
      collectLiveIssueIds(
        companyLiveRuns,
        issue ? [issue, ...childIssues] : childIssues,
      ),
    [childIssues, companyLiveRuns, issue],
  );
  const issuePanelKey = useMemo(
    () => buildIssuePropertiesPanelKey(issue ?? null, childIssues),
    [childIssues, issue],
  );
  const panelIssue = useMemo(() => issue ?? null, [issue?.id, issuePanelKey]);
  const panelChildIssues = useMemo(() => childIssues, [issuePanelKey]);
  // Planning tasks start as chat-only until a plan exists, then reveal the
  // sidebar already on the Plan tab. The onboarding first task keeps the same
  // behavior even if its work mode changes. We gate the panel *mount* (withhold
  // the panel content) rather than flipping the global `panelVisible` preference
  // — that preference persists to localStorage and would leak "hidden" into every
  // other task. The user can still opt in early via the "Show properties" header
  // button, which sets a per-issue override (keyed on the issue id so it resets
  // across navigations).
  const isOnboardingFirstTask =
    taskChatShellEnabled &&
    issue?.originKind === ONBOARDING_FIRST_TASK_ORIGIN_KIND;
  const shouldDeferPanelUntilPlan =
    taskChatShellEnabled &&
    (isOnboardingFirstTask || issue?.workMode === "planning");
  const hasPendingPlanConfirmation = interactions.some(interaction =>
    interaction.status === "pending" && interaction.kind === "request_confirmation"
    && interaction.payload.target?.type === "issue_document" && interaction.payload.target.key === "plan");
  const { data: deferredPanelPlanDoc } = useIssuePlanDocument(
    shouldDeferPanelUntilPlan || hasPendingPlanConfirmation ? issue?.id : null,
  );
  const hasPendingInteraction = interactions.some(interaction =>
    interaction.status === "pending" && !isDeferredConversationInteraction(interaction)
    && !isOutdatedPlanConfirmation(interaction, deferredPanelPlanDoc));
  const [panelBeforePlanOverrideIssueId, setPanelBeforePlanOverrideIssueId] =
    useState<string | null>(null);
  const panelBeforePlanOverride =
    panelBeforePlanOverrideIssueId !== null &&
    panelBeforePlanOverrideIssueId === issue?.id;
  const suppressPanelUntilPlan =
    shouldDeferPanelUntilPlan &&
    shouldSuppressTaskPanelUntilPlan({
      deferredPlanAvailable: Boolean(deferredPanelPlanDoc),
      panelBeforePlanOverride,
    });
  const openTaskSidePanel = useCallback(() => {
    takePage?.();
    if (suppressPanelUntilPlan && issue?.id) {
      setPanelBeforePlanOverrideIssueId(issue.id);
    }
    setPanelVisible(true);
  }, [issue?.id, setPanelVisible, suppressPanelUntilPlan, takePage]);
  const handleAttachmentOpened = useCallback(() => setOpenAttachment(null), []);
  const handleRecordOpened = useCallback(() => setOpenRecord(null), []);
  const handleOpenRecordInPanel = useCallback((id: string, title?: string) => {
    if (!issue?.id) return;
    if (embeddedPanelRef.current) {
      embeddedPanelRef.current.onOpenPanelView({ kind: "record", recordId: id, label: title?.trim() || "Record" });
      return;
    }
    setOpenRecord({ issueId: issue.id, id, title, requestId: Date.now() });
    if (isMobile) setMobilePropsOpen(true);
    else openTaskSidePanel();
  }, [issue?.id, openTaskSidePanel, isMobile]);
  const handlePanelTaskOpened = useCallback(() => setOpenPanelTask(null), []);
  const handleOpenTaskInPanel = useCallback((target: TaskPanelPeekTarget) => {
    if (!issue?.id) return;
    if (embeddedPanelRef.current) {
      embeddedPanelRef.current.onOpenPanelView({ kind: "task", taskRef: target.taskRef, title: target.title });
      return;
    }
    setOpenPanelTask({ issueId: issue.id, taskRef: target.taskRef, title: target.title, requestId: Date.now() });
    if (isMobile) setMobilePropsOpen(true);
    else openTaskSidePanel();
  }, [issue?.id, openTaskSidePanel, isMobile]);
  const tasksOpenInSidePanel = isEmbeddedPanel
    ? embeddedPanel?.opensTasksOnClick !== false
    : true;
  const pageTaskPeek = useMemo<TaskPanelPeek | null>(() => (
    streamlinedTaskDetailEnabled && issue?.id
      ? {
          open: handleOpenTaskInPanel,
          isOpen: () => false,
          opensOnClick: tasksOpenInSidePanel,
          currentTaskRefs: [issue.id, ...(issue.identifier ? [issue.identifier] : [])],
        }
      : null
  ), [streamlinedTaskDetailEnabled, issue?.id, issue?.identifier, handleOpenTaskInPanel, tasksOpenInSidePanel]);
  const handleOpenTextAttachment = useCallback((id: string, title: string) => {
    if (!issue?.id) return;
    if (embeddedPanelRef.current) {
      embeddedPanelRef.current.onOpenPanelView({ kind: "attachment", attachmentId: id, label: title || "Attachment" });
      return;
    }
    setOpenAttachment({ issueId: issue.id, id, title, requestId: Date.now() });
    if (isMobile) setMobilePropsOpen(true);
    else openTaskSidePanel();
  }, [issue?.id, openTaskSidePanel, isMobile]);
  const decisionAttachmentOpened = useRef<string | null>(null);
  useEffect(() => {
    if (isEmbeddedPanel || behindPage || !coordinatorWorkspaceEnabled || !issue?.id) return;
    const params = new URLSearchParams(location.hash.split("&").slice(1).join("&"));
    const attachmentId = params.get("attachment") ?? new URLSearchParams(location.search).get("attachmentId");
    if (!attachmentId) { decisionAttachmentOpened.current = null; return; }
    const key = `${issue.id}:${location.key}:${attachmentId}`;
    if (decisionAttachmentOpened.current === key) return;
    const attachment = attachments?.find(item => item.id === attachmentId);
    if (!attachment) return;
    decisionAttachmentOpened.current = key;
    handleOpenTextAttachment(attachment.id, attachment.originalFilename ?? "Attachment");
  }, [isEmbeddedPanel, behindPage, coordinatorWorkspaceEnabled, issue?.id, location.hash, location.search, location.key, attachments, handleOpenTextAttachment]);

  // History links restore the exact point of decision while its artifact opens
  // in the side pane. Wait for the real thread to mount, without guessing a row.
  useEffect(() => {
    if (isEmbeddedPanel || behindPage || !issue?.id) return;
    const anchor = taskChatHashAnchor(location.hash);
    if (!anchor || (!anchor.startsWith("interaction-") && !anchor.startsWith("decision-"))) return;
    if (!coordinatorWorkspaceEnabled && !anchor.startsWith("decision-")) return;
    const focusDecision = () => {
      const target = document.getElementById(anchor);
      if (!target) return false;
      target.tabIndex = -1;
      target.scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
      return true;
    };
    if (focusDecision()) return;
    const observer = new MutationObserver(() => { if (focusDecision()) observer.disconnect(); });
    observer.observe(document.getElementById("main-content") ?? document.body, { subtree: true, childList: true });
    const timeout = window.setTimeout(() => observer.disconnect(), 10_000);
    return () => { observer.disconnect(); window.clearTimeout(timeout); };
  }, [behindPage, coordinatorWorkspaceEnabled, issue?.id, location.hash, location.key]);
  const taskPanelAccountScope = coordinatorWorkspaceEnabled ? `coordinator:${currentUserId ?? "anonymous"}` : currentUserId ?? "anonymous";
  const { panels: pluginPanels, isLoading: pluginPanelsLoading } = useTaskPluginPanels(issue, taskChatShellEnabled && postPaintReady, issueId);
  const dockablePluginPanelIds = useMemo(
    () => new Set(pluginPanels.map((panel) => taskPluginPanelId(panel))),
    [pluginPanels],
  );
  const [activeSidePanelPluginId, setActiveSidePanelPluginId] = useState<string | null>(null);
  const nextOpenPluginPanelRequestId = useRef(0);
  const nextClosePluginPanelRequestId = useRef(0);
  const [openPluginPanelRequest, setOpenPluginPanelRequest] = useState<{ issueId: string; panelId: string; requestId: number } | null>(null);
  const [closePluginPanelRequest, setClosePluginPanelRequest] = useState<{ issueId: string; panelId: string; requestId: number } | null>(null);
  const handleDockPluginPanelToSidePanel = useCallback((panelId: string) => {
    if (!issue?.id) return;
    if (embeddedPanelRef.current) {
      const panel = pluginPanels.find((candidate) => taskPluginPanelId(candidate) === panelId);
      embeddedPanelRef.current.onOpenPanelView({
        kind: "plugin-panel",
        panelId,
        label: panel?.slot.displayName ?? "App panel",
      });
      return;
    }
    nextOpenPluginPanelRequestId.current += 1;
    setOpenPluginPanelRequest({ issueId: issue.id, panelId, requestId: nextOpenPluginPanelRequestId.current });
    if (isMobile) setMobilePropsOpen(true);
    else openTaskSidePanel();
  }, [issue?.id, isMobile, openTaskSidePanel, pluginPanels]);
  const handlePluginPanelRequestHandled = useCallback((requestId: number) => {
    setOpenPluginPanelRequest((prev) => (prev?.requestId === requestId ? null : prev));
  }, []);
  const handleReturnPluginPanelToChat = useCallback((panelId: string) => {
    if (!issue?.id) return;
    if (embeddedPanelRef.current) {
      embeddedPanelRef.current.onClosePluginPanel?.(panelId);
      return;
    }
    nextClosePluginPanelRequestId.current += 1;
    setClosePluginPanelRequest({ issueId: issue.id, panelId, requestId: nextClosePluginPanelRequestId.current });
    if (isMobile) setMobilePropsOpen(false);
  }, [issue?.id, isMobile]);
  const handleClosePluginPanelRequestHandled = useCallback((requestId: number) => {
    setClosePluginPanelRequest((prev) => (prev?.requestId === requestId ? null : prev));
  }, []);
  const revealedPluginPanels = useRef(new Set<string>());
  const openedPluginPanelKeys = useRef(new Set<string>());
  const dismissedPluginPanelKeys = useRef(new Set<string>());
  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    for (const panel of pluginPanels) {
      if (!panel.autoOpen || !panel.runId) continue;
      const key = taskPluginPanelActivationKey(panel, taskPanelAccountScope, issue!);
      if (revealedPluginPanels.current.has(key)) continue;
      revealedPluginPanels.current.add(key);
      if (dismissedPluginPanelKeys.current.has(key)) continue;
      if (isMobile) setMobilePropsOpen(true);
      else openTaskSidePanel();
    }
  }, [isEmbeddedPanel, behindPage, pluginPanels, taskPanelAccountScope, issue?.companyId, issue?.id, openTaskSidePanel, isMobile]);
  const browserQuery = useTaskBrowsers(postPaintReady ? issue?.id : undefined, postPaintReady ? issue?.companyId : undefined);
  const { openBrowserId, openBrowser: setOpenBrowserId, acknowledgeBrowserOpened: handleBrowserOpened } =
    useBrowserArrivals(currentUserId ?? "anonymous", isEmbeddedPanel ? undefined : issue?.id, browserQuery.data);
  useEffect(() => {
    if (isEmbeddedPanel || behindPage || !openBrowserId) return;
    if (isMobile) setMobilePropsOpen(true);
    else openTaskSidePanel();
  }, [isEmbeddedPanel, behindPage, openBrowserId, openTaskSidePanel, isMobile]);
  const handleOpenSkill = useCallback((skillId: string, name: string) => {
    if (embeddedPanelRef.current) {
      embeddedPanelRef.current.onOpenPanelView({ kind: "skill", skillId, label: name || "Skill" });
      return;
    }
    const next = openSkillPanelState(
      { panelBeforePlanOverrideIssueId },
      { id: skillId, name }, issue?.id ?? null, suppressPanelUntilPlan,
    );
    setOpenSkill(next.skill);
    setPanelBeforePlanOverrideIssueId(next.panelBeforePlanOverrideIssueId);
    takePage?.();
    if (isMobile) setMobilePropsOpen(true);
    else setPanelVisible(true);
  }, [takePage, isMobile, issue?.id, panelBeforePlanOverrideIssueId, setPanelVisible, suppressPanelUntilPlan]);
  const registerArtifactTab = useCallback(() => {
    if (!issue?.id) return;
    setArtifactsOpenRequest((previous) => ({
      issueId: issue.id,
      requestId: (previous?.requestId ?? 0) + 1,
    }));
  }, [issue?.id]);
  const handleArtifactsOpened = useCallback((requestId: number) => {
    setArtifactsOpenRequest((request) => request?.requestId === requestId
      ? { ...request, handled: true } : request);
  }, []);
  useTaskArtifactArrival({
    issueId: taskChatShellEnabled ? issue?.id : undefined,
    attachments,
    workProducts,
    documents: issue?.documentSummaries,
    onArrival: registerArtifactTab,
  });
  const toggleTaskSidePanel = useCallback(() => {
    if (isMobile) {
      setMobilePropsOpen((open) => !open);
      return;
    }
    if (!panelVisible || suppressPanelUntilPlan) {
      openTaskSidePanel();
      return;
    }
    setPanelVisible(false);
  }, [
    isMobile,
    openTaskSidePanel,
    panelVisible,
    setPanelVisible,
    suppressPanelUntilPlan,
  ]);
  const showRichSubIssuesSection = shouldRenderRichSubIssuesSection(
    childIssuesLoading,
    childIssues.length,
  );
  const siblingNavigation = useMemo(
    () =>
      issue &&
      !childIssuesLoading &&
      !siblingIssuesLoading &&
      !siblingIssuesError
        ? buildIssueSiblingNavigation(issue, rawSiblingIssues, childIssues)
        : null,
    [
      childIssues,
      childIssuesLoading,
      issue,
      rawSiblingIssues,
      siblingIssuesError,
      siblingIssuesLoading,
    ],
  );
  const openNewSubIssue = useCallback(() => {
    if (!issue) return;
    openNewIssue(buildSubIssueDefaultsForViewer(issue, currentUserId));
  }, [currentUserId, issue, openNewIssue]);

  const commentReassignOptions = useMemo(() => {
    const options: Array<{ id: string; label: string; searchText?: string }> =
      [];
    options.push(
      ...buildCompanyUserInlineOptions(companyMembers?.users, {
        excludeUserIds: [currentUserId],
      }),
    );
    const activeAgents = [...(agents ?? [])]
      .filter(isAgentTaskTarget)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const agent of activeAgents) {
      options.push({ id: `agent:${agent.id}`, label: agent.name });
    }
    if (currentUserId) {
      options.push({ id: `user:${currentUserId}`, label: "Me" });
    }
    return options;
  }, [agents, companyMembers?.users, currentUserId]);

  const actualAssigneeValue = useMemo(
    () => assigneeValueFromSelection(issue ?? {}),
    [issue],
  );

  const assignmentActivityRef = issue?.id ?? issueId ?? "";
  const { data: assignmentActivity } = useQuery({
    ...getIssueActivityQueryOptions(queryClient, assignmentActivityRef, issueId),
    enabled: Boolean(assignmentActivityRef && currentUserId && issue?.assigneeUserId === currentUserId && mentionPoolReady),
  });

  const suggestedAssigneeValue = useMemo(
    () =>
      suggestedCommentAssigneeValue(
        issue ?? {},
        mergeIssueComments(comments ?? [], optimisticComments),
        currentUserId,
        undefined,
        assignmentActivity,
      ),
    [issue, comments, optimisticComments, currentUserId, assignmentActivity],
  );

  const threadComments = useMemo(
    () =>
      mergeIssueComments(comments ?? [], optimisticComments)
      .filter(comment => !(comment.authorType === "system" && comment.metadata?.recoveryResponsibility === "system"))
      .map((comment) => {
        if ("clientId" in comment && comment.clientId)
          commentRenderKeys.current.set(comment.id, comment.clientId);
        const clientId = commentRenderKeys.current.get(comment.id);
        return clientId ? { ...comment, clientId } : comment;
      }),
    [comments, optimisticComments],
  );
  const animateTaskHeader = uiRefresh && !isMobile && streamlinedTaskDetailEnabled &&
    !isAgentChatRoute && !issue?.conversationAgentId && (isEmbeddedPanel || sourceBreadcrumb.label === "Tasks");
  const proposedTaskHeader = (designSandbox || coordinatorWorkspaceEnabled || animateTaskHeader) && streamlinedTaskDetailEnabled;
  const taskHeader = useMemo(() => animateTaskHeader && !isEmbeddedPanel ? createTaskHeaderMotion() : null, [animateTaskHeader, isEmbeddedPanel, issueId]);
  const breadcrumbTitle = issue?.title ?? issueHeaderSeed?.title ?? "";
  const breadcrumbIdentifier =
    issue?.identifier ?? issueHeaderSeed?.identifier ?? (issueId && /^[a-z0-9]+-\d+$/i.test(issueId) ? issueId : issue?.id.slice(0, 8));
  const breadcrumbStatus = issue?.status ?? issueHeaderSeed?.status;
  const breadcrumbBlockerAttention = issue?.blockerAttention;
  // Stable identity for the breadcrumb status glyph. The glyph's shape/colour
  // depend on status (+ covered state), and its accessible label is derived
  // from the blocker counts — so the key signs over the full blockerAttention,
  // not just `state`, to avoid a stale label when counts change.
  const breadcrumbStatusKey = breadcrumbStatus
    ? `${breadcrumbStatus}|${issue?.displayStatus ?? issueHeaderSeed?.displayStatus ?? ""}|${issue?.externalConversationState ?? ""}|${JSON.stringify(breadcrumbBlockerAttention ?? null)}`
    : "loading-task-status";
  const breadcrumbStatusEditable = Boolean(issue?.id);
  const breadcrumbStatusChangeRef = useRef<(status: string) => void>(() => {});
  const handleBreadcrumbStatusChange = useCallback(
    (status: string) => breadcrumbStatusChangeRef.current(status),
    [],
  );
  const breadcrumbStatusLeading = useMemo(
    () =>
      breadcrumbStatus ? (
        <StatusIcon
          status={breadcrumbStatus}
          displayStatus={issue?.displayStatus ?? issueHeaderSeed?.displayStatus}
          externalConversationState={issue?.externalConversationState}
          className={animateTaskHeader ? undefined : "size-3"}
          blockerAttention={breadcrumbBlockerAttention}
          onChange={breadcrumbStatusEditable ? handleBreadcrumbStatusChange : undefined}
        />
      ) : <span aria-hidden="true" className="size-3 shrink-0" />,
    // `breadcrumbStatusKey` + `breadcrumbStatusEditable` sign over the inputs below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [breadcrumbStatusKey, breadcrumbStatusEditable, animateTaskHeader],
  );
  const issueCacheRefs = useMemo(() => {
    const refs = new Set<string>();
    if (issueId) refs.add(issueId);
    if (issue?.id) refs.add(issue.id);
    if (issue?.identifier) refs.add(issue.identifier);
    return [...refs];
  }, [issue?.id, issue?.identifier, issueId]);

  const invalidateIssueDetail = useCallback(() => {
    for (const ref of issueCacheRefs) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.activity(ref),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.interactions(ref),
      });
    }
  }, [issueCacheRefs, queryClient]);
  // A response given while a turn runs waits in the message queue. An empty queue is not polled while live updates
  // are connected, so read it again once the server has saved the response; otherwise its Interrupt never appears.
  const refreshAfterInteractionResponse = useCallback(() => {
    invalidateIssueDetail();
    for (const ref of issueCacheRefs) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.queuedComments(ref) });
    }
  }, [invalidateIssueDetail, issueCacheRefs, queryClient]);
  const invalidateIssueThreadLazily = useCallback(() => {
    for (const ref of issueCacheRefs) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.detail(ref),
        refetchType: "inactive",
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.activity(ref),
        refetchType: "inactive",
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.interactions(ref),
        refetchType: "inactive",
      });
    }
  }, [issueCacheRefs, queryClient]);

  const invalidateIssueRunState = useCallback(() => {
    for (const ref of issueCacheRefs) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(ref) });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.liveRuns(ref),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.activeRun(ref),
      });
    }
  }, [issueCacheRefs, queryClient]);

  const invalidateIssueDocumentAnnotationState = useCallback(() => {
    queryClient.invalidateQueries({
      queryKey: ["issues", "document-annotations", issueId!],
    });
    queryClient.invalidateQueries({
      queryKey: queryKeys.issues.documents(issueId!),
    });
  }, [issueId, queryClient]);

  const removeCommentFromCache = useCallback(
    async (commentId: string) => {
      // Cancel reads started before deletion so they cannot restore stale rows.
      await Promise.all(issueCacheRefs.map((ref) =>
        queryClient.cancelQueries({ queryKey: queryKeys.issues.comments(ref) }),
      ));
      for (const ref of issueCacheRefs) {
        queryClient.setQueryData<IssueComment | null>(
          [...queryKeys.issues.comments(ref), "linked", commentId],
          current => current ? null : current,
        );
        queryClient.setQueryData<InfiniteData<IssueComment[], string | null>>(
          queryKeys.issues.comments(ref),
          (current) => current && { ...current, pages: removeIssueCommentFromPages(current.pages, commentId) },
        );
        queryClient.setQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref), current =>
          current?.filter(comment => comment.id !== commentId),
        );
        queryClient.setQueryData<InfiniteData<ConversationHistoryPage, string | null>>(
          queryKeys.issues.earlierComments(ref), current => current && {
            ...current, pages: current.pages.map(page => ({ ...page, comments: page.comments.filter(comment => comment.id !== commentId) })),
          },
        );
        queryClient.setQueryData<IssueRecentComments>(
          [...queryKeys.issues.comments(ref), "recent"],
          (current) => {
            if (!current) return current;
            const comments = mergeWindowComments(current.comments.filter((comment) => comment.id !== commentId));
            return {
              ...current,
              comments,
              latestCommentId: current.latestCommentId === commentId
                ? comments.at(-1)?.id ?? null
                : current.latestCommentId,
            };
          },
        );
      }
    },
    [issueCacheRefs, queryClient],
  );

  const clearCommentHashIfCurrent = useCallback(
    (commentId: string) => {
      if (isEmbeddedPanel || typeof window === "undefined") return;
      if (window.location.hash !== `#comment-${commentId}`) return;
      window.history.replaceState(
        null,
        "",
        `${location.pathname}${location.search}`,
      );
    },
    [isEmbeddedPanel, location.pathname, location.search],
  );

  const upsertCommentInCache = useCallback(
    async (comment: IssueComment) => {
      await Promise.all(issueCacheRefs.map((ref) =>
        queryClient.cancelQueries({ queryKey: queryKeys.issues.comments(ref) }),
      ));
      for (const ref of issueCacheRefs) {
        queryClient.setQueryData<IssueComment | null>(
          [...queryKeys.issues.comments(ref), "linked", comment.id],
          current => current ? comment : current,
        );
        queryClient.setQueryData<
          InfiniteData<IssueComment[], string | null> | undefined
        >(queryKeys.issues.comments(ref), (current) =>
          current
            ? {
                ...current,
                pages: upsertIssueCommentInPages(current.pages, comment),
              }
            : current,
        );
        queryClient.setQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref), current =>
          current?.map(existing => existing.id === comment.id ? comment : existing),
        );
        queryClient.setQueryData<InfiniteData<ConversationHistoryPage, string | null>>(
          queryKeys.issues.earlierComments(ref), current => current && {
            ...current, pages: current.pages.map(page => ({ ...page, comments: page.comments.map(existing => existing.id === comment.id ? comment : existing) })),
          },
        );
        queryClient.setQueryData<IssueRecentComments>(
          [...queryKeys.issues.comments(ref), "recent"],
          (current) => current && {
            ...current,
            comments: current.comments.map((existing) => existing.id === comment.id ? comment : existing),
          },
        );
      }
    },
    [issueCacheRefs, queryClient],
  );

  const restoreQueuedCommentDraft = useCallback((body: string) => {
    commentComposerRef.current?.restoreDraft(body);
  }, []);

  const invalidateIssueCollections = useCallback(() => {
    if (selectedCompanyId) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.list(selectedCompanyId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.listMineByMe(selectedCompanyId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.listUnreadTouchedByMe(selectedCompanyId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.sidebarBadges(selectedCompanyId),
      });
    }
  }, [queryClient, selectedCompanyId]);
  const upsertInteractionInCache = useCallback(
    (interaction: IssueThreadInteraction) => {
      invalidateInteractionRecordViews(queryClient, interaction.companyId, interaction);
      queryClient.setQueryData<IssueThreadInteraction[] | undefined>(
        queryKeys.issues.interactions(issueId!),
        (current) => {
          const existing = current ?? [];
          const next = existing.filter((entry) => entry.id !== interaction.id);
          next.push(interaction);
          next.sort((left, right) => {
            const createdAtDelta =
              new Date(left.createdAt).getTime() -
              new Date(right.createdAt).getTime();
            return createdAtDelta === 0
              ? left.id.localeCompare(right.id)
              : createdAtDelta;
          });
          return next;
        },
      );
    },
    [issueId, queryClient],
  );

  const mergeIssueResponseIntoCaches = useCallback(
    (refs: Iterable<string>, nextIssue: Issue) => {
      queryClient.setQueriesData<Issue>(
        { queryKey: ["issues", "detail"] },
        (cached) =>
          cached && matchesIssueRef(cached, refs)
            ? { ...cached, ...nextIssue }
            : cached,
      );

      if (!selectedCompanyId) return;
      queryClient.setQueryData<Issue[] | undefined>(
        queryKeys.issues.list(selectedCompanyId),
        (cached) =>
          cached?.map((item) =>
            matchesIssueRef(item, refs) ? { ...item, ...nextIssue } : item,
          ),
      );
    },
    [queryClient, selectedCompanyId],
  );

  const readCurrentIssueText = useCallback(
    async (target: Issue, field: "title" | "description") => {
      const account = bindAccount(queryClient);
      const cacheConfirmedText = startConfirmedIssueTextRead(queryClient, target, field);
      const current = await issuesApi.getCore(target.id, { cache: "no-store", fresh: true });
      if (account.isCurrentAccount()) cacheConfirmedText(current[field]);
      return current[field] ?? "";
    },
    [queryClient],
  );

  const markIssueRead = useAccountBoundMutation({
    mutationFn: (receipt: NonNullable<typeof readReceiptRef.current>) => {
      receipt.attemptedSessionAt = queryClient.getQueryState(queryKeys.auth.session)?.dataUpdatedAt ?? 0;
      return issuesApi.markRead(receipt.issueId);
    },
    onSuccess: (_data, receipt) => {
      receipt.confirmed = true;
      // The saved read makes an opened automatic task eligible for Recents.
      // A late receipt belongs to its original company, even after navigation.
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.summaries(receipt.companyId) });
      if (selectedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.listMineByMe(selectedCompanyId),
        });
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId),
        });
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.listUnreadTouchedByMe(selectedCompanyId),
        });
        queryClient.invalidateQueries({
          queryKey: queryKeys.sidebarBadges(selectedCompanyId),
        });
      }
    },
    onFinished: (receipt) => {
      pendingReadReceiptsRef.current.delete(receipt.issueId);
      // An older read can settle after navigation has changed the mutation observer.
      if (readReceiptRef.current === receipt) setReadReceiptRevision(revision => revision + 1);
    },
  });

  const updateIssueMutation = useUpdateIssueMutation({
    companyId: selectedCompanyId,
    onSuccess: ({
      comment,
      changes: _changes,
      blockedByIssueIds: _blockedByIssueIds,
      ...nextIssue
    }, { data }) => {
      if (Object.prototype.hasOwnProperty.call(data, "projectId")) {
        trackRecentProject(nextIssue.projectId ?? "", nextIssue.companyId);
      }
      const issueRefs = new Set<string>([issueId!, nextIssue.id]);
      if (nextIssue.identifier) issueRefs.add(nextIssue.identifier);
      mergeIssueResponseIntoCaches(issueRefs, nextIssue);
      recordLocalTaskActivity(nextIssue);
      if (comment) {
        retainComment(comment);
        for (const ref of issueRefs) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.comments(ref),
          });
        }
      }
      invalidateIssueActivity(queryClient, issueCacheRefs);
      if (selectedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.attention(selectedCompanyId),
        });
      }
      invalidateIssueCollections();
    },
  });
  // This page always updates its own issue.
  const updateIssue = useMemo(() => ({
    mutate: (data: Record<string, unknown>, options?: Parameters<typeof updateIssueMutation.mutate>[1]) =>
      updateIssueMutation.mutate({ id: issueId!, data }, options),
    mutateAsync: (data: Record<string, unknown>) =>
      updateIssueMutation.mutateAsync({ id: issueId!, data }),
    isPending: updateIssueMutation.isPending,
    variables: updateIssueMutation.variables?.data,
  }), [issueId, updateIssueMutation]);
  const pendingExecutionStage = useMemo(
    () => (issue ? getPendingExecutionStageForUser(issue, currentUserId) : null),
    [issue, currentUserId],
  );
  const executionStageDecisionNoteRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingFocusDecisionOnSheetCloseRef = useRef(false);
  const externalComposerDraftRef = useRef<ExternalComposerDraft | null>(null);
  const focusExecutionStageDecision = useCallback(() => {
    pendingFocusDecisionOnSheetCloseRef.current = true;
    setMobilePropsOpen(false);
    setDetailTab("chat");
    const focusNote = () => {
      const target = executionStageDecisionNoteRef.current;
      if (!target) return false;
      target.scrollIntoView?.({ block: "nearest" });
      target.focus();
      return true;
    };
    const focusedNow = focusNote();
    // Re-apply focus after the current commit/frame so closing a mobile
    // properties Sheet or switching tabs cannot steal focus back.
    requestAnimationFrame(() => {
      pendingFocusDecisionOnSheetCloseRef.current = false;
      if (!focusNote() && !focusedNow) {
        pushToast({
          title: "Decision note required",
          body: "Add a decision note to record your decision for this stage.",
          tone: "info",
        });
      }
    });
  }, [pushToast]);
  const handleExecutionStageDecisionSubmit = useCallback(
    async (data: Record<string, unknown>): Promise<boolean> => {
      try {
        await updateIssue.mutateAsync(data);
        return true;
      } catch {
        return false;
      }
    },
    [updateIssue],
  );
  const handleIssueStatusChange = useCallback(
    (status: string) => {
      if (statusRequiresExecutionStageDecision(status, pendingExecutionStage)) {
        focusExecutionStageDecision();
        return;
      }
      updateIssue.mutate({ status });
    },
    [pendingExecutionStage, focusExecutionStageDecision, updateIssue],
  );
  breadcrumbStatusChangeRef.current = handleIssueStatusChange;
  const resolveRecoveryAction = useMutation({
    mutationFn: (data: {
      actionId?: string;
      outcome: ResolveRecoveryActionOutcome;
      sourceIssueStatus: "todo" | "done" | "in_review" | "blocked";
      resolutionNote?: string | null;
    }) => issuesApi.resolveRecoveryAction(issueId!, data),
    onSuccess: ({ issue: nextIssue }) => {
      const issueRefs = new Set<string>([issueId!, nextIssue.id]);
      if (nextIssue.identifier) issueRefs.add(nextIssue.identifier);
      mergeIssueResponseIntoCaches(issueRefs, nextIssue);
      invalidateIssueActivity(queryClient, issueCacheRefs);
      invalidateIssueCollections();
    },
    onError: (err) => {
      pushToast({
        title: "Recovery resolution failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to resolve recovery action",
        tone: "error",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.detail(issueId!),
      });
      if (selectedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.list(selectedCompanyId),
        });
      }
    },
  });
  // The inline notice owns feedback; do not also emit a global error toast.
  const retryDispositionRecovery = useMutation({
    mutationFn: async (actionId: string) => {
      const result = await issuesApi.resolveRecoveryAction(issueId!, {
        actionId,
        outcome: "restored",
        sourceIssueStatus: "todo",
      });
      if (
        result.issue.status !== "todo" ||
        result.issue.assigneeAgentId !== result.recoveryAction.returnOwnerAgentId
      ) {
        throw new Error("The task’s state has changed. Refresh to see its current state.");
      }
      return result;
    },
    onSuccess: ({ issue: nextIssue }) => {
      const issueRefs = new Set<string>([issueId!, nextIssue.id]);
      if (nextIssue.identifier) issueRefs.add(nextIssue.identifier);
      mergeIssueResponseIntoCaches(issueRefs, nextIssue);
      invalidateIssueCollections();
    },
    onSettled: () => {
      for (const queryKey of [
        queryKeys.issues.detail(issueId!),
        queryKeys.issues.runs(issueId!),
        queryKeys.issues.liveRuns(issueId!),
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
      invalidateIssueActivity(queryClient, issueCacheRefs);
    },
  });
  const executeTreeControl = useMutation({
    onMutate: () => setTreeControlWakeWarning(null),
    mutationFn: async ({
      mode,
      scope,
      runId,
      wakeAgents = false,
    }: {
      mode: IssueTreeControlMode;
      scope: "leaf" | "subtree";
      runId?: string;
      wakeAgents?: boolean;
      feedback?: "composer";
    }) => {
      if (mode === "resume") {
        const pauseHoldId = treeControlState?.activePauseHold?.holdId;
        if (!pauseHoldId) {
          throw new Error(
            "No active subtree pause hold is available to resume.",
          );
        }
        const releasedHold = await issuesApi.releaseTreeHold(
          issueId!,
          pauseHoldId,
          {
            reason: null,
            metadata: {
              wakeAgents,
            },
          },
        );
        return { kind: "release" as const, hold: releasedHold };
      }
      const created = await issuesApi.createTreeHold(issueId!, {
        mode,
        reason: null,
        releasePolicy: {
          strategy: "manual",
          ...(mode === "pause"
            ? {
                note: scope === "leaf" ? "leaf_pause" : "full_pause",
              }
            : {}),
        },
        ...(runId
          ? { metadata: { source: "issue_active_run_control", runId } }
          : {}),
        ...(mode === "restore" ? { metadata: { wakeAgents } } : {}),
      });
      if (mode === "pause") {
        // Show the hold promptly; keep Stop pending until termination is verified.
        void queryClient.invalidateQueries({
          queryKey: ["issues", "tree-control-state", issueId ?? "pending"],
        });
        await waitForStoppedRuns(
          created.preview.activeRuns.map((run) => run.id),
        );
      }
      return {
        kind: "create" as const,
        hold: created.hold,
        preview: created.preview,
      };
    },
    onSuccess: (result) => {
      if (result.kind === "release" && result.hold.wakeFailures?.length) {
        setTreeControlWakeWarning(
          `Pause released, but ${result.hold.wakeFailures.length} ${result.hold.wakeFailures.length === 1 ? "task" : "tasks"} could not start. ${result.hold.wakeFailures[0].message} Check the affected agents and try starting them again.`,
        );
      }
      setTreeControlOpen(false);
      setTreeControlWakeAgentsOnResume(false);
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.detail(issueId!),
        }),
        Promise.resolve(invalidateIssueActivity(queryClient, issueCacheRefs)),
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.liveRuns(issueId!),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.activeRun(issueId!),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.runs(issueId!),
        }),
        queryClient.invalidateQueries({
          queryKey: ["issues", "tree-control-state", issueId ?? "pending"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["issues", "tree-holds", issueId ?? "pending"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["issues", "tree-control-preview", issueId ?? "pending"],
        }),
      ]);
      if (selectedCompanyId) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.issues.list(selectedCompanyId),
          }),
          ...(issue?.id
            ? [
                queryClient.invalidateQueries({
                  queryKey: queryKeys.issues.listByParent(
                    selectedCompanyId,
                    issue.id,
                  ),
                }),
                queryClient.invalidateQueries({
                  queryKey: queryKeys.issues.listByDescendantRoot(
                    selectedCompanyId,
                    issue.id,
                  ),
                }),
              ]
            : []),
        ]);
      }
    },
  });
  const stopResponse = useMutation({
    mutationFn: async (runId: string) => {
      const stoppedRun = await heartbeatsApi.cancel(runId);
      await waitForStoppedRuns([runId], { initialRuns: [stoppedRun] });
    },
    onSettled: () => Promise.all(
      issueCacheRefs.flatMap((ref) => [
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(ref) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) }),
      ]),
    ),
  });
  const pendingCommentSubmissionRef = useRef<Promise<unknown> | null>(null);
  const pendingCommentIssueIdRef = useRef<string | null>(null);
  const stopStartingResponse = useStopStartingRun({
    queryClient,
    issue,
    issueId,
    issueCacheRefs,
    agentMap,
    pendingCommentSubmissionRef,
    pendingCommentIssueIdRef,
    stopRun: stopResponse.mutateAsync,
    invalidateIssueRunState,
  });
  const cancelTask = useTaskCancellation();
  const stopAndFinalizeRun = useMutation({
    mutationFn: async ({
      runId,
      status,
    }: {
      runId: string;
      status: "cancelled" | "done";
    }) => {
      if (status === "cancelled") {
        let stopped = false;
        try {
          return await cancelTask(issueId!, { status }, async () => {
            await heartbeatsApi.cancel(runId);
            stopped = true;
          });
        } catch (err) {
          if (err instanceof TaskCancellationDismissedError || err instanceof SubtaskCancellationError) throw err;
          throw stopped ? createRunCancelledStatusUpdateError(err) : err;
        }
      }
      await heartbeatsApi.cancel(runId);
      try {
        return await issuesApi.update(issueId!, { status });
      } catch (err) {
        throw createRunCancelledStatusUpdateError(err);
      }
    },
    onSuccess: ({ comment: _comment, ...nextIssue }, { status }) => {
      const issueRefs = new Set<string>([issueId!, nextIssue.id]);
      if (nextIssue.identifier) issueRefs.add(nextIssue.identifier);
      mergeIssueResponseIntoCaches(issueRefs, nextIssue);
      invalidateIssueActivity(queryClient, issueCacheRefs);
      invalidateIssueRunState();
      invalidateIssueCollections();
      pushToast({
        title:
          status === "done"
            ? "Run stopped and task done"
            : "Run stopped and task cancelled",
        tone: "success",
      });
    },
    onError: (err, { status }) => {
      if (err instanceof TaskCancellationDismissedError) return;
      if (err instanceof SubtaskCancellationError) {
        invalidateIssueRunState();
        pushToast({ title: "Some subtasks could not be canceled", body: err.message, tone: "error" });
        return;
      }
      const runWasStopped = didRunCancelBeforeStatusUpdateFail(err);
      pushToast({
        title: runWasStopped
          ? "Run stopped; task update failed"
          : status === "done"
            ? "Stop and done failed"
            : "Stop and cancel failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to stop the run and update the task",
        tone: "error",
      });
    },
    onSettled: (_data, err) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.detail(issueId!),
      });
      if (err) invalidateIssueRunState();
      if (selectedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.list(selectedCompanyId),
        });
      }
    },
  });
  const handleIssuePropertiesUpdate = useCallback(
    (data: Record<string, unknown>) => {
      if (!data.comment && statusRequiresExecutionStageDecision(data.status, pendingExecutionStage)) {
        focusExecutionStageDecision();
        return;
      }
      updateIssue.mutate(data);
    },
    [pendingExecutionStage, focusExecutionStageDecision, updateIssue.mutate],
  );

  const updateChildIssue = useUpdateIssueMutation({
    companyId: resolvedCompanyId,
    onSuccess: () => {
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: ["issues", resolvedCompanyId],
        });
        queryClient.invalidateQueries({
          queryKey: queryKeys.sidebarBadges(resolvedCompanyId),
        });
      }
    },
  });
  const handleChildIssueUpdate = useCallback(
    (id: string, data: Record<string, unknown>) => {
      updateChildIssue.mutate({ id, data });
    },
    [updateChildIssue.mutate],
  );

  const subTasksTree = useMemo(
    () =>
      taskChatShellEnabled &&
      !streamlinedTaskDetailEnabled &&
      issue &&
      showRichSubIssuesSection ? (
        <Suspense fallback={null}>
          <LazyIssuesList
            issues={childIssues}
            isLoading={childIssuesLoading}
            agents={agents}
            projects={projects}
            liveIssueIds={liveIssueIds}
            projectId={issue.projectId ?? undefined}
            viewStateKey={`paperclip:issue-detail:${issue.id}:subissues-view`}
            issueLinkState={resolvedIssueDetailState ?? location.state}
            searchFilters={{ descendantOf: issue.id, includeBlockedBy: true }}
            searchWithinLoadedIssues
            baseCreateIssueDefaults={buildSubIssueDefaultsForViewer(
              issue,
              currentUserId,
            )}
            createIssueLabel="Sub-task"
            showChecklist
            showProgressSummary
            parentIssueIdForCostSummary={issue.id}
            onUpdateIssue={handleChildIssueUpdate}
          />
        </Suspense>
      ) : null,
    [
      taskChatShellEnabled,
      streamlinedTaskDetailEnabled,
      issue,
      showRichSubIssuesSection,
      childIssues,
      childIssuesLoading,
      agents,
      projects,
      liveIssueIds,
      resolvedIssueDetailState,
      location.state,
      currentUserId,
      handleChildIssueUpdate,
    ],
  );

  const cancelIssueMonitor = useMutation({
    mutationKey: ["cancel-issue-monitor", issueId],
    mutationFn: async () => {
      const current = await issuesApi.get(issueId!);
      const { monitor: _monitor, ...policy } = current.executionPolicy ?? { mode: "normal" as const, commentRequired: true, stages: [] };
      return issuesApi.update(current.id, {
        expectedExecutionPolicy: current.executionPolicy ?? null,
        executionPolicy: {
          ...policy,
          mode: policy.mode ?? "normal",
          commentRequired: policy.commentRequired ?? true,
          stages: policy.stages ?? [],
        },
      });
    },
    onSuccess: () => {
      invalidateIssueDetail();
      invalidateIssueRunState();
      invalidateIssueCollections();
    },
  });

  const checkIssueMonitorNow = useMutation({
    mutationKey: ["check-issue-monitor-now", issueId],
    mutationFn: async (source: "monitor" | "scheduled-retry") => source === "scheduled-retry"
      ? issuesApi.retryScheduledRetryNow(issueId!)
      : issuesApi.checkMonitorNow(issueId!),
    onSuccess: (result) => {
      invalidateIssueDetail();
      invalidateIssueRunState();
      invalidateIssueCollections();
      pushToast({
        title: "outcome" in result ? result.message : "Monitor check queued",
        tone: "outcome" in result && result.outcome !== "promoted" && result.outcome !== "already_promoted" ? "info" : "success",
      });
    },
    onError: (err, source) => {
      pushToast({
        title: source === "scheduled-retry" ? "Couldn’t start the retry" : "Monitor check failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to trigger the monitor right now",
        tone: "error",
      });
    },
  });

  const approvalDecision = useMutation({
    mutationFn: async ({
      approvalId,
      action,
    }: {
      approvalId: string;
      action: "approve" | "reject";
    }) => {
      if (action === "approve") {
        return approvalsApi.approve(approvalId);
      }
      return approvalsApi.reject(approvalId);
    },
    onMutate: ({ approvalId, action }) => {
      setPendingApprovalAction({ approvalId, action });
      return { targetIssue: loadedIssue };
    },
    onSuccess: (_approval, variables, context) => {
      recordLocalTaskActivity(context?.targetIssue);
      invalidateIssueDetail();
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.approvals(issueId!),
      });
      invalidateIssueCollections();
      queryClient.invalidateQueries({
        queryKey: queryKeys.approvals.detail(variables.approvalId),
      });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.approvals.list(resolvedCompanyId),
        });
      }
      pushToast({
        title:
          variables.action === "approve"
            ? "Approval approved"
            : "Approval rejected",
        tone: "success",
      });
    },
    onError: (err, variables) => {
      pushToast({
        title:
          variables.action === "approve"
            ? "Approval failed"
            : "Rejection failed",
        body: err instanceof Error ? err.message : "Unable to update approval",
        tone: "error",
      });
    },
    onSettled: () => {
      setPendingApprovalAction(null);
    },
  });

  const addComment = useAccountBoundMutation({
    mutationFn: async ({ body, reopen, interrupt, attachmentIds, clientRequestId, runSettings, nativeCommand, replyToCommentId }: {
      body: string; reopen?: boolean; interrupt?: boolean; attachmentIds?: string[]; clientRequestId?: string; runSettings?: ComposerRunSettings; nativeCommand?: "swarm"; replyToCommentId?: string;
    }, { assertCurrentAccount }) => {
      if (issue?.conversationAgentId) clearLegacyChatMessageRequests(`${issue.companyId}:${currentUserId}:${issue.conversationAgentId}`);
      const writableIssueId = await resolveWritableIssueId();
      pendingCommentIssueIdRef.current = writableIssueId;
      assertCurrentAccount();
      // Conversation messages use the ordered, idempotent comments endpoint.
      // Save the conversation's run preferences before admitting the next message.
      if (runSettings && issue?.conversationAgentId) {
        // Persisted task data contains display fields only. Read the complete
        // overrides before replacing them so unrelated options survive a send.
        const freshIssue = await issuesApi.getCore(writableIssueId, { cache: "no-store", fresh: true });
        assertCurrentAccount();
        const updated = await issuesApi.update(writableIssueId, {
          assigneeAdapterOverrides: mergeComposerRunSettings(
            freshIssue.assigneeAdapterOverrides,
            (conversation?.agent ?? agentMap.get(issue.conversationAgentId))?.adapterType,
            runSettings,
          ),
        });
        assertCurrentAccount();
        queryClient.setQueryData(queryKeys.issues.detail(writableIssueId), updated);
      }
      return issuesApi.addComment(
        writableIssueId,
        body,
        reopen,
        interrupt,
        attachmentIds,
        clientRequestId ?? createUuid(),
        nativeCommand,
        conversation?.pageContext ?? null,
        replyToCommentId,
      );
    },
    onMutate: async ({ body, reopen, interrupt, replyToCommentId }) => {
      // Start cache cancellation immediately but do not put it in front of the
      // optimistic echo. The new-runner startup placeholder must paint in the
      // same frame as send, even when an in-flight comments query is slow to
      // cancel.
      const cancelComments = queryClient.cancelQueries({
        queryKey: queryKeys.issues.comments(issueId!),
      });
      const cancelIssue = queryClient.cancelQueries({
        queryKey: queryKeys.issues.detail(issueId!),
      });

      const previousIssue = queryClient.getQueryData<Issue>(
        queryKeys.issues.detail(issueId!),
      );
      const queuedComment = !interrupt
        ? readIssueRunStateFromCache(queryClient, issueId!, issue)
            .interruptibleIssueRun
        : null;
      const optimisticComment = issue
        ? createOptimisticIssueComment({
            companyId: issue.companyId,
            issueId: issue.id,
            body,
            authorUserId: currentUserId,
            clientStatus: queuedComment ? "queued" : "pending",
            queueTargetRunId: queuedComment?.id ?? null,
            replyToCommentId,
            pageContext: conversation?.pageContext ?? null,
          })
        : null;

      if (optimisticComment) {
        setOptimisticComments((current) => [...current, optimisticComment]);
      }
      if (previousIssue) {
        queryClient.setQueryData(
          queryKeys.issues.detail(issueId!),
          applyOptimisticIssueCommentUpdate(previousIssue, { reopen }),
        );
      }

      await Promise.all([cancelComments, cancelIssue]);

      return {
        optimisticCommentId: optimisticComment?.clientId ?? null,
        queuedCommentTargetRunId: queuedComment?.id ?? null,
        previousIssue,
        targetIssue: loadedIssue ?? previousIssue ?? null,
      };
    },
    onSuccess: async (comment, _variables, context) => {
      if (
        context?.optimisticCommentId &&
        cancelledQueuedOptimisticCommentIdsRef.current.has(
          context.optimisticCommentId,
        )
      ) {
        cancelledQueuedOptimisticCommentIdsRef.current.delete(
          context.optimisticCommentId,
        );
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
        try {
          await issuesApi.cancelComment(comment.issueId, comment.id);
          await removeCommentFromCache(comment.id);
          invalidateIssueDetail();
          invalidateIssueThreadLazily();
          invalidateIssueCollections();
          return;
        } catch (err) {
          pushToast({
            title: "Cancel failed",
            body:
              err instanceof Error
                ? err.message
                : "Unable to cancel the queued comment",
            tone: "error",
          });
        }
      }
      if (context?.queuedCommentTargetRunId) {
        setLocallyQueuedCommentRunIds((current) => {
          const next = new Map(current);
          next.set(comment.id, context.queuedCommentTargetRunId!);
          return next;
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.issues.queuedComments(issueId ?? comment.issueId),
        });
      } else if (context?.optimisticCommentId) markSentWhileIdle(comment.id);
      if (issue?.conversationAgentId) {
        captureAgentChatMessageSent(
          issue.originKind === "onboarding_chat" ? "onboarding_chat" : "agent_chat",
          { companyId: comment.companyId, chatId: comment.issueId, messageId: comment.id },
        );
      }
      if (context?.optimisticCommentId) {
        commentRenderKeys.current.set(comment.id, context.optimisticCommentId);
      }
      if (paginatedConversation) retainComment(comment);
      queryClient.setQueryData<InfiniteData<IssueComment[], string | null>>(
        queryKeys.issues.comments(issueId ?? comment.issueId),
        (current) =>
          current
            ? {
                ...current,
                pages: upsertIssueCommentInPages(current.pages, comment),
              }
            : {
                pageParams: [null],
                pages: upsertIssueCommentInPages(undefined, comment),
              },
      );
      // A locally seeded page is not a complete history page. Expansion must
      // fetch the real first page even within the normal cache freshness window.
      if (!historyExpanded) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId ?? comment.issueId), exact: true, refetchType: "none" });
      }
      if (context?.optimisticCommentId) {
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
      }
      recordLocalTaskActivity(
        resolveMutationActivityTarget(comment.issueId, context?.targetIssue),
        new Date(comment.createdAt).getTime(),
      );
      for (const ref of new Set([...issueCacheRefs, comment.issueId])) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) });
      }
    },
    onError: (err, _variables, context) => {
      if (context?.optimisticCommentId) {
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
      }
      if (context?.previousIssue) {
        queryClient.setQueryData(
          queryKeys.issues.detail(issueId!),
          context.previousIssue,
        );
      }
      // A comment that is not known to be saved stays in the composer and
      // resends with the same request ID; its notice replaces this toast.
      if (classifySendFailure(err) === "pending") return;
      const { title, body } = describeError(err, { action: "post the comment" });
      pushToast({ title, body, tone: "error" });
    },
    onFinished: (_variables, context) => {
      if (context?.optimisticCommentId) setOptimisticComments(current =>
        current.filter(entry => entry.clientId !== context.optimisticCommentId));
    },
    onSettled: (result, _error, variables) => {
      if (result && !issueId) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(result.issueId) });
      if (_error) void queryClient.invalidateQueries({ queryKey: ["issues", "tree-control-state"] });
      invalidateIssueThreadLazily();
      // Binding happens when the comment saves, after the upload's earlier
      // refetch. Refresh even after an unknown response: the write may exist.
      if (variables.attachmentIds?.length) {
        for (const ref of issueCacheRefs) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.issues.attachments(ref),
          });
        }
      }
      if (variables.interrupt) {
        invalidateIssueRunState();
      }
      if (variables.reopen) {
        invalidateIssueCollections();
      }
    },
  });
  // Resolutions may resend across an outage: the server refuses a second
  // resolution, and the API treats that refusal of our own earlier answer as
  // success.
  const acceptInteraction = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: ({
      interaction,
      selectedClientKeys,
      selectedOptionIds,
      rememberAction,
    }: {
      interaction: ActionableIssueThreadInteraction;
      selectedClientKeys?: string[];
      selectedOptionIds?: string[];
      rememberAction?: boolean;
    }) =>
      issuesApi.acceptInteraction(issueId!, interaction.id, {
        selectedClientKeys,
        selectedOptionIds,
        rememberAction,
      }),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, _variables, context) => {
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      if (
        interaction.kind === "suggest_tasks" &&
        resolvedCompanyId &&
        issue?.id
      ) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.issues.listByParent(resolvedCompanyId, issue.id),
        });
      }
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
      const createdCount =
        interaction.kind === "suggest_tasks"
          ? (interaction.result?.createdTasks?.length ?? 0)
          : 0;
      const skippedCount =
        interaction.kind === "suggest_tasks"
          ? (interaction.result?.skippedClientKeys?.length ?? 0)
          : 0;
      pushToast({
        title:
          interaction.kind === "request_confirmation"
            ? "Request confirmed"
            : interaction.kind === "request_checkbox_confirmation"
              ? "Selection confirmed"
              : skippedCount > 0
                ? `Accepted ${createdCount} draft${createdCount === 1 ? "" : "s"} and skipped ${skippedCount}`
                : "Suggested tasks accepted",
        tone: "success",
      });
    },
    onError: (err) => {
      if (describeInteractionResolutionFailure(err).kind === "settled") invalidateIssueDetail();
      pushToast({
        title: "Accept failed",
        body: interactionResolutionErrorMessage(err),
        tone: "error",
      });
    },
  });
  const rejectInteraction = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: ({
      interaction,
      reason,
    }: {
      interaction: ActionableIssueThreadInteraction;
      reason?: string;
    }) => issuesApi.rejectInteraction(issueId!, interaction.id, reason),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, _variables, context) => {
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
      pushToast({
        title:
          interaction.kind === "request_confirmation"
            ? buildIssueThreadInteractionSummary(interaction)
            : "Suggestion rejected",
        tone: "success",
      });
    },
    onError: (err) => {
      if (describeInteractionResolutionFailure(err).kind === "settled") invalidateIssueDetail();
      pushToast({
        title: "Reject failed",
        body: interactionResolutionErrorMessage(err),
        tone: "error",
      });
    },
  });
  const answerInteraction = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: ({
      interaction,
      answers,
    }: {
      interaction: IssueThreadInteraction;
      answers: AskUserQuestionsAnswer[];
    }) => issuesApi.respondToInteraction(issueId!, interaction.id, { answers }),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, _variables, context) => {
      if (issue?.originKind === "onboarding_chat" && issue.id === interaction.issueId
        && currentUserId && issue.conversationUserId === currentUserId && interaction.resolvedByUserId === currentUserId
        && interaction.status === "answered" && isOnboardingWelcomeChoice(interaction)) {
        captureAgentChatMessageSent("onboarding_chat", {
          companyId: interaction.companyId, chatId: interaction.issueId, messageId: interaction.id,
        });
      }
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
      pushToast({
        title: "Answers submitted",
        tone: "success",
      });
    },
    onError: (err) => {
      pushToast({
        title: "Submit failed",
        body: interactionResolutionErrorMessage(err),
        tone: "error",
      });
    },
  });

  const submitInteractionVerdicts = useMutation({
    mutationFn: ({
      interaction,
      verdicts,
    }: {
      interaction: RequestItemVerdictsInteraction;
      verdicts: {
        id: string;
        verdict: RequestItemVerdictValue;
        reason?: string;
      }[];
    }) =>
      issuesApi.submitInteractionVerdicts(issueId!, interaction.id, verdicts),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, variables, context) => {
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
      const applied = variables.verdicts.length;
      const complete =
        interaction.kind === "request_item_verdicts"
          ? (interaction.result?.complete ?? false)
          : false;
      pushToast({
        title: complete
          ? "All verdicts applied"
          : `Applied ${applied} decision${applied === 1 ? "" : "s"}`,
        tone: "success",
      });
    },
    onError: (err) => {
      pushToast({
        title: "Apply failed",
        body:
          err instanceof Error ? err.message : "Unable to apply the verdicts",
        tone: "error",
      });
    },
  });

  const submitInteractionDecision = useMutation({
    mutationFn: ({
      interaction,
      decision,
    }: {
      interaction: RequestDecisionViewInteraction;
      decision: { value: unknown; summary: string };
    }) => issuesApi.submitInteractionDecision(issueId!, interaction.id, decision),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, _variables, context) => {
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
    },
    onError: (err) => {
      pushToast({
        title: "Submit failed",
        body: interactionResolutionErrorMessage(err),
        tone: "error",
      });
    },
  });

  const acceptRoutineTemplateOffer = useMutation({
    mutationFn: ({
      interaction,
      body,
    }: {
      interaction: RecommendRoutineTemplateInteraction;
      body: AcceptRoutineTemplateOfferInput;
    }) => issuesApi.acceptRoutineTemplateOffer(interaction.issueId, interaction.id, body),
    onSuccess: async (response) => {
      upsertInteractionInCache(response.interaction);
      const companyId = response.interaction.companyId || resolvedCompanyId;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] }),
        ...(companyId
          ? [
              queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(companyId) }),
              queryClient.invalidateQueries({
                queryKey: queryKeys.routineTemplates.company(companyId),
              }),
            ]
          : []),
      ]);
      invalidateIssueDetail();
    },
  });

  const declineRoutineTemplateOffer = useMutation({
    mutationFn: ({
      interaction,
      body,
    }: {
      interaction: RecommendRoutineTemplateInteraction;
      body?: DeclineRoutineTemplateOfferInput;
    }) => issuesApi.declineRoutineTemplateOffer(interaction.issueId, interaction.id, body),
    onSuccess: async (updated) => {
      upsertInteractionInCache(updated);
      await queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] });
      invalidateIssueDetail();
    },
  });

  const undoDeclineRoutineTemplateOffer = useMutation({
    mutationFn: ({
      interaction,
    }: {
      interaction: RecommendRoutineTemplateInteraction;
    }) => issuesApi.undoDeclineRoutineTemplateOffer(interaction.issueId, interaction.id),
    onSuccess: async (updated) => {
      upsertInteractionInCache(updated);
      await queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] });
      invalidateIssueDetail();
    },
  });

  const cancelInteraction = useMutation({
    mutationFn: ({
      interaction,
    }: {
      interaction: AskUserQuestionsInteraction | RequestDecisionViewInteraction;
    }) => issuesApi.cancelInteraction(issueId!, interaction.id),
    onMutate: () => ({ targetIssue: loadedIssue ?? issue ?? null }),
    onSuccess: (interaction, _variables, context) => {
      upsertInteractionInCache(interaction);
      recordLocalTaskActivity(
        resolveMutationActivityTarget(interaction.issueId, context?.targetIssue),
      );
      invalidateIssueDetail();
      invalidateIssueCollections();
      pushToast({
        title: "Question cancelled",
        tone: "success",
      });
    },
    onError: (err) => {
      pushToast({
        title: "Cancel failed",
        body:
          err instanceof Error ? err.message : "Unable to cancel the question",
        tone: "error",
      });
    },
  });

  const dismissInteraction = useMutation({
    mutationFn: (interaction: IssueThreadInteraction) => issuesApi.dismissInteraction(issueId!, interaction.id),
    onSuccess: (interaction) => {
      upsertInteractionInCache(interaction);
      invalidateIssueDetail();
      invalidateIssueCollections();
    },
  });

  const skipInteraction = useMutation({
    mutationFn: ({ interaction }: { interaction: IssueThreadInteraction }) =>
      issuesApi.skipInteraction(issueId!, interaction.id),
    onSuccess: (interaction) => {
      upsertInteractionInCache(interaction);
      refreshAfterInteractionResponse();
      invalidateIssueCollections();
    },
    onError: (err) => {
      pushToast({
        title: "Skip failed",
        body:
          err instanceof Error ? err.message : "Unable to skip this request",
        tone: "error",
      });
    },
  });

  const addCommentAndReassign = useAccountBoundMutation({
    mutationFn: async ({
      body,
      reopen,
      interrupt,
      reassignment,
      attachmentIds,
      clientRequestId,
      runSettings,
      replyToCommentId,
    }: {
      body: string;
      reopen?: boolean;
      interrupt?: boolean;
      reassignment?: CommentReassignment;
      attachmentIds?: string[];
      clientRequestId?: string;
      runSettings?: ComposerRunSettings;
      replyToCommentId?: string;
    }, { assertCurrentAccount }) => {
      const freshIssue = runSettings && !reassignment
        ? await issuesApi.getCore(issueId!, { cache: "no-store", fresh: true })
        : issue;
      assertCurrentAccount();
      return issuesApi.update(issueId!, {
        comment: body,
        commentClientRequestId: clientRequestId,
        ...(replyToCommentId ? { replyToCommentId } : {}),
        ...(attachmentIds?.length ? { attachmentIds } : {}),
        ...(reassignment ? {
          assigneeAgentId: reassignment.assigneeAgentId,
          assigneeUserId: reassignment.assigneeUserId,
        } : {}),
        ...(runSettings || reassignment ? {
          assigneeAdapterOverrides: runSettings
            ? mergeComposerRunSettings(
                freshIssue?.assigneeAdapterOverrides,
                agentMap.get(reassignment?.assigneeAgentId ?? freshIssue?.assigneeAgentId ?? "")?.adapterType,
                runSettings,
                Boolean(reassignment),
              )
            : null,
        } : {}),
        ...(reopen ? { status: "todo" } : {}),
        ...(interrupt ? { interrupt } : {}),
      });
    },
    onMutate: async ({ body, reopen, reassignment, interrupt, replyToCommentId }) => {
      // Cache cancellation can wait on an active request for several seconds.
      // Start it now, but paint the optimistic echo before awaiting it so a
      // reassignment never clears the composer into an empty thread.
      const cancelComments = queryClient.cancelQueries({
        queryKey: queryKeys.issues.comments(issueId!),
      });
      const cancelIssue = queryClient.cancelQueries({
        queryKey: queryKeys.issues.detail(issueId!),
      });

      const previousIssue = queryClient.getQueryData<Issue>(
        queryKeys.issues.detail(issueId!),
      );
      const queuedComment = !interrupt
        ? readIssueRunStateFromCache(queryClient, issueId!, issue)
            .interruptibleIssueRun
        : null;
      const optimisticComment = issue
        ? createOptimisticIssueComment({
            companyId: issue.companyId,
            issueId: issue.id,
            body,
            authorUserId: currentUserId,
            clientStatus: queuedComment ? "queued" : "pending",
            queueTargetRunId: queuedComment?.id ?? null,
            replyToCommentId,
            pageContext: conversation?.pageContext ?? null,
          })
        : null;

      if (optimisticComment) {
        setOptimisticComments((current) => [...current, optimisticComment]);
      }
      if (previousIssue) {
        queryClient.setQueryData(
          queryKeys.issues.detail(issueId!),
          applyOptimisticIssueCommentUpdate(previousIssue, {
            reopen,
            reassignment,
          }),
        );
      }

      await Promise.all([cancelComments, cancelIssue]);

      return {
        optimisticCommentId: optimisticComment?.clientId ?? null,
        queuedCommentTargetRunId: queuedComment?.id ?? null,
        previousIssue,
      };
    },
    onSuccess: async (result, _variables, context) => {
      const { comment, ...nextIssue } = result;
      queryClient.setQueryData(queryKeys.issues.detail(issueId!), nextIssue);
      if (
        comment &&
        context?.optimisticCommentId &&
        cancelledQueuedOptimisticCommentIdsRef.current.has(
          context.optimisticCommentId,
        )
      ) {
        cancelledQueuedOptimisticCommentIdsRef.current.delete(
          context.optimisticCommentId,
        );
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
        try {
          await issuesApi.cancelComment(issueId!, comment.id);
          await removeCommentFromCache(comment.id);
          invalidateIssueDetail();
          invalidateIssueThreadLazily();
          invalidateIssueCollections();
          return;
        } catch (err) {
          pushToast({
            title: "Cancel failed",
            body:
              err instanceof Error
                ? err.message
                : "Unable to cancel the queued comment",
            tone: "error",
          });
        }
      }
      if (comment && context?.queuedCommentTargetRunId) {
        setLocallyQueuedCommentRunIds((current) => {
          const next = new Map(current);
          next.set(comment.id, context.queuedCommentTargetRunId!);
          return next;
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.issues.queuedComments(issueId!),
        });
      } else if (comment && context?.optimisticCommentId) markSentWhileIdle(comment.id);
      if (comment) {
        if (paginatedConversation) retainComment(comment);
        if (context?.optimisticCommentId)
          commentRenderKeys.current.set(
            comment.id,
            context.optimisticCommentId,
          );
        queryClient.setQueryData<InfiniteData<IssueComment[], string | null>>(
          queryKeys.issues.comments(issueId!),
          (current) =>
            current
              ? {
                  ...current,
                  pages: upsertIssueCommentInPages(current.pages, comment),
                }
              : {
                  pageParams: [null],
                  pages: upsertIssueCommentInPages(undefined, comment),
                },
        );
        if (!historyExpanded) {
          await queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId!), exact: true, refetchType: "none" });
        }
        recordLocalTaskActivity(nextIssue, new Date(comment.createdAt).getTime());
      }
      if (context?.optimisticCommentId) {
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
      }
      for (const ref of new Set([...issueCacheRefs, nextIssue.id])) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) });
      }
    },
    onError: (err, _variables, context) => {
      if (context?.optimisticCommentId) {
        setOptimisticComments((current) =>
          current.filter(
            (entry) => entry.clientId !== context.optimisticCommentId,
          ),
        );
      }
      if (context?.previousIssue) {
        queryClient.setQueryData(
          queryKeys.issues.detail(issueId!),
          context.previousIssue,
        );
      }
      // A comment that is not known to be saved stays in the composer and
      // resends with the same request ID; its notice replaces this toast.
      if (classifySendFailure(err) === "pending") return;
      const { title, body } = describeError(err, { action: "post the comment" });
      pushToast({ title, body, tone: "error" });
    },
    onSettled: (_result, _error, variables) => {
      if (_error) void queryClient.invalidateQueries({ queryKey: ["issues", "tree-control-state"] });
      invalidateIssueThreadLazily();
      if (variables.attachmentIds?.length) {
        for (const ref of issueCacheRefs) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.issues.attachments(ref),
          });
        }
      }
      if (variables.interrupt) {
        invalidateIssueRunState();
      }
      invalidateIssueCollections();
    },
  });

  const interruptQueuedComment = useMutation({
    mutationFn: (runId: string | null) => issuesApi.interruptLatestQueuedComments(issueId!, runId),
    onSuccess: () => {
      invalidateIssueDetail();
      invalidateIssueRunState();
    },
    onError: () => {
      invalidateIssueDetail();
      invalidateIssueRunState();
    },
  });

  const cancelQueuedComment = useMutation({
    mutationFn: async ({ commentId }: { commentId: string }) =>
      issuesApi.cancelComment(issueId!, commentId),
    onSuccess: async (comment) => {
      setLocallyQueuedCommentRunIds((current) => {
        if (!current.has(comment.id)) return current;
        const next = new Map(current);
        next.delete(comment.id);
        return next;
      });
      await removeCommentFromCache(comment.id);
      restoreQueuedCommentDraft(comment.body);
      invalidateIssueDetail();
      invalidateIssueThreadLazily();
      invalidateIssueCollections();
      pushToast({
        title: "Queued comment canceled",
        body: "The queued message was restored to the composer.",
        tone: "success",
      });
    },
    onError: (err) => {
      pushToast({
        title: "Cancel failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to cancel the queued comment",
        tone: "error",
      });
    },
  });

  const deleteComment = useMutation({
    mutationFn: async ({ commentId }: { commentId: string }) =>
      issuesApi.deleteComment(issueId!, commentId),
    onSuccess: async (comment) => {
      await upsertCommentInCache(comment);
      clearCommentHashIfCurrent(comment.id);
      invalidateIssueDetail();
      invalidateIssueThreadLazily();
      invalidateIssueCollections();
      invalidateIssueDocumentAnnotationState();
      pushToast({
        title: "Comment deleted",
        body: "The thread now shows a deleted-comment marker.",
        tone: "success",
      });
    },
    onError: (err) => {
      pushToast({
        title: "Delete failed",
        body:
          err instanceof Error ? err.message : "Unable to delete the comment",
        tone: "error",
      });
    },
  });

  const handleCancelQueuedComment = useCallback(
    (commentId: string) => {
      if (commentId.startsWith("optimistic-")) {
        cancelledQueuedOptimisticCommentIdsRef.current.add(commentId);
        let cancelledCommentBody: string | null = null;
        setOptimisticComments((current) => {
          const next = takeOptimisticIssueComment(current, commentId);
          cancelledCommentBody = next.comment?.body ?? null;
          return next.comments;
        });
        if (cancelledCommentBody) {
          restoreQueuedCommentDraft(cancelledCommentBody);
          pushToast({
            title: "Queued comment canceled",
            body: "The queued message was restored to the composer.",
            tone: "success",
          });
        }
        return;
      }

      void cancelQueuedComment.mutateAsync({ commentId });
    },
    [cancelQueuedComment, restoreQueuedCommentDraft, pushToast],
  );

  const feedbackVoteMutation = useMutation({
    mutationFn: (variables: {
      targetType: "issue_comment" | "issue_document_revision";
      targetId: string;
      vote: "up" | "down";
      reason?: string;
      allowSharing?: boolean;
      sharingPreferenceAtSubmit: "allowed" | "not_allowed" | "prompt";
    }) =>
      issuesApi.upsertFeedbackVote(issueId!, {
        targetType: variables.targetType,
        targetId: variables.targetId,
        vote: variables.vote,
        ...(variables.reason ? { reason: variables.reason } : {}),
        ...(variables.allowSharing ? { allowSharing: true } : {}),
      }),
    onMutate: async (variables) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.issues.feedbackVotes(issueId!),
      });
      const previousVotes = queryClient.getQueryData<FeedbackVote[]>(
        queryKeys.issues.feedbackVotes(issueId!),
      );
      queryClient.setQueryData<FeedbackVote[]>(
        queryKeys.issues.feedbackVotes(issueId!),
        mergeOptimisticFeedbackVote(
          previousVotes,
          {
            issueId: issueId!,
            targetType: variables.targetType,
            targetId: variables.targetId,
            vote: variables.vote,
            reason: variables.reason,
          },
          currentUserId,
        ),
      );
      return { previousVotes };
    },
    onSuccess: (_savedVote, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.feedbackVotes(issueId!),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      queryClient.invalidateQueries({
        queryKey: queryKeys.instance.generalSettings,
      });
      pushToast({
        title:
          variables.sharingPreferenceAtSubmit === "prompt"
            ? variables.allowSharing
              ? "Feedback saved. Future votes will share"
              : "Feedback saved. Future votes will stay local"
            : variables.allowSharing
              ? "Feedback saved and sharing enabled"
              : "Feedback saved",
        tone: "success",
      });
    },
    onError: (err, _variables, context) => {
      if (context?.previousVotes) {
        queryClient.setQueryData(
          queryKeys.issues.feedbackVotes(issueId!),
          context.previousVotes,
        );
      }
      pushToast({
        title: "Failed to save feedback",
        body: err instanceof Error ? err.message : "Unknown error",
        tone: "error",
      });
    },
  });

  // issueLevel marks files attached to the task itself (picker, description,
  // documents). Comment-composer uploads stay unmarked until sent.
  const uploadAttachment = useMutation({
    mutationFn: async ({ file, issueLevel = false }: { file: File; issueLevel?: boolean }) => {
      if (conversation) {
        return issuesApi.uploadAttachment(conversation.agent.companyId, await resolveWritableIssueId(), file, null, { issueLevel });
      }
      if (!loadedIssue)
        throw new Error("Task details are still loading. Please try again.");
      return issuesApi.uploadAttachment(
        loadedIssue.companyId,
        loadedIssue.id,
        file,
        null,
        { issueLevel },
      );
    },
    onSuccess: (result) => {
      setAttachmentError(null);
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.attachments(issueId ?? result.issueId),
      });
      invalidateIssueDetail();
      if (!issueId) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(result.issueId) });
    },
    onError: (err) => {
      setAttachmentError(err instanceof Error ? err.message : "Upload failed");
    },
  });

  const importMarkdownDocument = useMutation({
    mutationFn: async (file: File) => {
      const baseName = fileBaseName(file.name);
      const key = slugifyDocumentKey(baseName);
      const existing =
        (issue?.documentSummaries ?? []).find((doc) => doc.key === key) ?? null;
      const body = await file.text();
      const inferredTitle = titleizeFilename(baseName);
      const nextTitle = existing?.title ?? inferredTitle ?? null;
      return issuesApi.upsertDocument(await resolveWritableIssueId(), key, {
        title: key === "plan" ? null : nextTitle,
        format: "markdown",
        body,
        baseRevisionId: existing?.latestRevisionId ?? null,
      });
    },
    onSuccess: (result) => {
      setAttachmentError(null);
      invalidateIssueDetail();
      if (!issueId) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(result.issueId) });
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.documents(issueId ?? result.issueId),
      });
    },
    onError: (err) => {
      setAttachmentError(
        err instanceof Error ? err.message : "Document import failed",
      );
    },
  });

  const deleteAttachment = useMutation({
    mutationFn: (attachmentId: string) =>
      issuesApi.deleteAttachment(attachmentId),
    onSuccess: () => {
      setAttachmentError(null);
      queryClient.invalidateQueries({
        queryKey: queryKeys.issues.attachments(issueId!),
      });
      invalidateIssueDetail();
    },
    onError: (err) => {
      setAttachmentError(err instanceof Error ? err.message : "Delete failed");
    },
  });

  const archiveFromInbox = useAccountBoundMutation({
    mutationFn: (id: string) => issuesApi.archiveFromInbox(id),
    onMutate: async (id) => {
      if (!selectedCompanyId)
        return { previousData: [] as InboxIssueCacheSnapshot };
      const account = bindAccount(queryClient);
      const release = beginLocalInboxArchive(selectedCompanyId, id);
      try {
        await cancelInboxIssueQueries(queryClient, selectedCompanyId);
      } catch (error) {
        release();
        throw error;
      }
      if (!account.isCurrentScope()) {
        release();
        return { companyId: selectedCompanyId, previousData: [] as InboxIssueCacheSnapshot, account, release };
      }
      const previousData = snapshotInboxIssueCaches(
        queryClient,
        selectedCompanyId,
      );
      removeIssueFromInboxCaches(queryClient, selectedCompanyId, id);
      return { companyId: selectedCompanyId, previousData, account, release };
    },
    onSuccess: (_data, id) => {
      if (selectedCompanyId) {
        removeIssueFromInboxCaches(queryClient, selectedCompanyId, id);
      }
      invalidateIssueCollections();
      if (!isEmbeddedPanel) {
        navigate(
          sourceBreadcrumb.href.startsWith("/inbox")
            ? sourceBreadcrumb.href
            : "/inbox",
          { replace: true },
        );
      }
    },
    onError: (err, id, context) => {
      context?.release?.();
      if (context?.previousData) {
        restoreIssueToInboxCaches(queryClient, context.previousData, id);
      }
      pushToast({
        title: "Archive failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to archive this task from the inbox",
        tone: "error",
      });
    },
    onFinished: (_id, context) => {
      if (context?.account && !context.account.isCurrentScope()) context.release();
    },
    onSettled: async (_data, error, id, context) => {
      if (!context?.companyId) return;
      if (!error) boundLocalInboxArchive(context.companyId, id);
      try {
        await invalidateInboxIssueQueries(queryClient, context.companyId);
        if (!error && context.account?.isCurrentScope()) {
          const presence = getIssuePresenceInActiveInboxCaches(
            queryClient,
            context.companyId,
            id,
          );
          if (presence !== "unknown")
            confirmLocalInboxArchive(context.companyId, id);
        }
      } finally {
        if (context.account && !context.account.isCurrentScope()) context.release();
      }
    },
  });

  const conversationAgent = conversation?.agent ?? agents?.find(agent => agent.id === issue?.conversationAgentId);
  const conversationAgentName = conversationAgent?.name?.trim();
  const breadcrumbParent = issue?.ancestors?.[0];
  const breadcrumbParentRef = breadcrumbParent && !isLockedIssueStub(breadcrumbParent)
    ? breadcrumbParent.identifier ?? breadcrumbParent.id
    : null;
  const rememberBreadcrumbParent = useCallback(() => {
    if (!breadcrumbParentRef) return;
    rememberIssueDetailLocationState(
      breadcrumbParentRef,
      resolvedIssueDetailState ?? location.state,
      location.search,
    );
  }, [breadcrumbParentRef, resolvedIssueDetailState, location.state, location.search]);
  const showLiveInBar = Boolean(taskHeader && hasLiveRuns && !headerWaiting);
  useLayoutEffect(() => {
    if (isEmbeddedPanel) return;
    if (isAgentChatRoute) {
      if (conversation?.suppressBreadcrumbs) return;
      setBreadcrumbs([
        {
          label: "Chat",
          documentTitle: conversationAgentName
            ? `${conversationAgentName}${DOCUMENT_TITLE_SEPARATOR}Chat`
            : undefined,
        },
      ]);
      return;
    }
    setBreadcrumbs([
      sourceBreadcrumb,
      ...(breadcrumbParent ? [{
        label: isLockedIssueStub(breadcrumbParent) ? "Private task" : breadcrumbParent.title,
        href: isLockedIssueStub(breadcrumbParent)
          ? undefined
          : createIssueDetailPath(breadcrumbParent.identifier ?? breadcrumbParent.id),
        onClick: isLockedIssueStub(breadcrumbParent) ? undefined : rememberBreadcrumbParent,
        control: isLockedIssueStub(breadcrumbParent)
          ? <LockedIssueChip identifier={null} />
          : undefined,
        controlKey: isLockedIssueStub(breadcrumbParent) ? "private-parent" : undefined,
      }] : []),
      {
        taskHeaderRef: taskHeader?.destination,
        trailing: showLiveInBar ? <TaskLiveBadge motionSafe /> : undefined,
        trailingKey: showLiveInBar ? "live" : undefined,
        label: breadcrumbTitle,
        identifier: breadcrumbIdentifier,
        leading: breadcrumbStatusLeading,
        leadingKey: `${breadcrumbStatusKey}|${breadcrumbStatusEditable ? "editable" : "static"}`,
      },
    ]);
  }, [
    isEmbeddedPanel,
    isAgentChatRoute,
    conversation?.suppressBreadcrumbs,
    conversationAgentName,
    coordinatorWorkspaceEnabled,
    breadcrumbTitle,
    breadcrumbIdentifier,
    breadcrumbParent,
    rememberBreadcrumbParent,
    taskHeader,
    showLiveInBar,
    setBreadcrumbs,
    sourceBreadcrumb.href,
    sourceBreadcrumb.label,
    breadcrumbStatusLeading,
    breadcrumbStatusKey,
    breadcrumbStatusEditable,
  ]);

  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    if ((!streamlinedTaskDetailEnabled && !isAgentChatRoute) || !taskChatShellEnabled || !issue?.id) {
      setBreadcrumbPanelControl(null);
      return;
    }

    setBreadcrumbPanelControl({
      open: isMobile ? mobilePropsOpen : panelVisible && !suppressPanelUntilPlan,
      onToggle: toggleTaskSidePanel,
    });

    return () => setBreadcrumbPanelControl(null);
  }, [
    isEmbeddedPanel,
    behindPage,
    isAgentChatRoute,
    isMobile,
    issue?.id,
    mobilePropsOpen,
    panelVisible,
    setBreadcrumbPanelControl,
    streamlinedTaskDetailEnabled,
    suppressPanelUntilPlan,
    taskChatShellEnabled,
    toggleTaskSidePanel,
  ]);

  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    const showTaskPanelLauncher =
      taskChatShellEnabled &&
      !streamlinedTaskDetailEnabled &&
      !isMobile &&
      Boolean(issue?.id) &&
      (!panelVisible || suppressPanelUntilPlan);

    const showConversationTimersPill =
      isConversationMode &&
      Boolean(issue?.id) &&
      !issue!.id.startsWith("chat:") &&
      secondaryQueriesReady;

    setBreadcrumbToolbar(
      showTaskPanelLauncher || showConversationTimersPill ? (
        <div className="flex items-center gap-1.5">
          {showConversationTimersPill ? (
            <IssueTimersHeaderPill issueId={issue!.id} />
          ) : null}
          {showTaskPanelLauncher ? (
            <TooltipProvider>
              <SidePanelToggleButton
                open={false}
                onToggle={openTaskSidePanel}
                shortcut="]"
                className="shrink-0"
              />
            </TooltipProvider>
          ) : null}
        </div>
      ) : null,
    );

    return () => setBreadcrumbToolbar(null);
  }, [
    isConversationMode,
    isEmbeddedPanel,
    behindPage,
    isMobile,
    issue?.id,
    openTaskSidePanel,
    panelVisible,
    secondaryQueriesReady,
    setBreadcrumbToolbar,
    streamlinedTaskDetailEnabled,
    suppressPanelUntilPlan,
    taskChatShellEnabled,
  ]);

  const isFromInbox = !isEmbeddedPanel && resolvedIssueDetailState?.issueDetailSource === "inbox";

  // Scroll to top on forward navigation (PUSH/REPLACE) so issue doesn't
  // inherit the inbox/issues-list scroll position on mobile.
  useEffect(() => {
    if (isEmbeddedPanel) return;
    const previousIssueId = lastScrollIssueIdRef.current;
    lastScrollIssueIdRef.current = issueId;
    if (
      !shouldScrollIssueDetailToTopOnNavigation({
        previousIssueId,
        nextIssueId: issueId,
        navigationType,
      })
    )
      return;
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    const main = document.getElementById("main-content");
    if (main) main.scrollTop = 0;
  }, [isEmbeddedPanel, issueId, navigationType]);

  // Resolve external UUID links and wrong-prefix task links from the loaded
  // task's company, not the organization that happened to be selected first.
  useEffect(() => {
    if (conversation || isEmbeddedPanel || !loadedIssue) return;
    const nextState = resolvedIssueDetailState ?? location.state;
    const taskCompany = loadedIssueCompany;
    const canonicalRef = loadedIssue.identifier ?? loadedIssue.id;
    const companyMismatch =
      taskCompany && companyPrefix !== taskCompany.issuePrefix;
    const legacyQuery = hasLegacyIssueDetailQuery(location.search);
    if (issueId !== canonicalRef || companyMismatch || legacyQuery) {
      rememberIssueDetailLocationState(
        canonicalRef,
        nextState,
        location.search,
      );
      const taskPath = createIssueDetailPath(canonicalRef);
      navigate(
        {
          pathname: taskCompany
            ? `/${taskCompany.issuePrefix}${taskPath}`
            : taskPath,
          search: legacyQuery ? "" : location.search,
          hash: location.hash,
        },
        {
          replace: true,
          state: nextState,
        },
      );
    }
  }, [
    conversation,
    loadedIssue,
    loadedIssueCompany,
    companyPrefix,
    issueId,
    navigate,
    location.state,
    location.search,
    location.hash,
    resolvedIssueDetailState,
  ]);

  useEffect(() => {
    if (!issueId || !issue?.id || !postPaintReady) return;
    if (issue.conversationAgentId) return;
    const receipt = readReceiptRef.current?.issueId === issue.id
      ? readReceiptRef.current
      : (readReceiptRef.current = pendingReadReceiptsRef.current.get(issue.id)
        ?? { issueId: issue.id, companyId: issue.companyId, account: bindAccount(queryClient), confirmed: false });
    if (receipt.confirmed || pendingReadReceiptsRef.current.has(issue.id) || !receipt.account.isCurrentScope()) return;
    // Retry after a successful session read, without looping on a failed check.
    if (receipt.attemptedSessionAt === sessionUpdatedAt) return;
    receipt.attemptedSessionAt = sessionUpdatedAt;
    pendingReadReceiptsRef.current.set(issue.id, receipt);
    markIssueRead.mutate(receipt);
  }, [issueId, issue?.id, issue?.conversationAgentId, sessionUpdatedAt, readReceiptRevision, postPaintReady]); // eslint-disable-line react-hooks/exhaustive-deps

  const mediaGalleryItems = useMemo<GalleryMediaItem[]>(
    () => buildIssueMediaGalleryItems(attachments, workProducts),
    [attachments, workProducts],
  );

  const openIssueGallery = useCallback(
    (src: string) => {
      // Match content and preview URLs in either relative or absolute form.
      const absoluteUrl = (path: string) => {
        try {
          return new URL(path, window.location.origin).href;
        } catch {
          return path;
        }
      };
      const requestedUrl = absoluteUrl(src);
      let idx = mediaGalleryItems.findIndex(
        (a) =>
          absoluteUrl(a.contentPath) === requestedUrl ||
          (a.openPath && absoluteUrl(a.openPath) === requestedUrl),
      );
      if (idx < 0) {
        // Try matching by asset ID extracted from /api/assets/{assetId}/content URLs
        const assetMatch = src.match(/\/api\/assets\/([^/]+)\/content/);
        if (assetMatch) {
          idx = mediaGalleryItems.findIndex(
            (a) => "assetId" in a && a.assetId === assetMatch[1],
          );
        }
      }
      if (idx >= 0) {
        setGalleryIndex(idx);
        setGalleryOpen(true);
        return true;
      }
      return false;
    },
    [mediaGalleryItems],
  );

  const handleChatImageClick = useCallback(
    (src: string) => {
      if (!openIssueGallery(src)) openSafeUrl(src);
    },
    [openIssueGallery],
  );

  const taskDocumentEditor = useMemo<NonNullable<TaskSidePanelProps["documentEditor"]>>(() => ({
    feedbackVotes,
    feedbackDataSharingPreference,
    feedbackTermsUrl: FEEDBACK_TERMS_URL,
    mentions: mentionOptions,
    externalReferences: externalObjectsState.isEnabled ? externalObjectsState.markdownReferences : undefined,
    imageUploadHandler: async (file) => (await uploadAttachment.mutateAsync({ file, issueLevel: true })).contentPath,
    onVote: async (revisionId, vote, options) => {
      await feedbackVoteMutation.mutateAsync({
        targetType: "issue_document_revision", targetId: revisionId, vote,
        reason: options?.reason, allowSharing: options?.allowSharing,
        sharingPreferenceAtSubmit: feedbackDataSharingPreference,
      });
    },
    agentMap,
    userProfileMap,
  }), [feedbackVotes, feedbackDataSharingPreference, mentionOptions, externalObjectsState.isEnabled,
    externalObjectsState.markdownReferences, uploadAttachment.mutateAsync, feedbackVoteMutation.mutateAsync, agentMap, userProfileMap]);

  const [desktopPanelActivated, setDesktopPanelActivated] = useState(panelVisible);
  useEffect(() => {
    if (panelVisible && !desktopPanelActivated) {
      setDesktopPanelActivated(true);
    }
  }, [panelVisible, desktopPanelActivated]);

  const { data: embeddedPlanDocument } = useIssuePlanDocument(isEmbeddedPanel ? panelIssue?.id : null);
  const onSubPanelContextChange = embeddedPanel?.onSubPanelContextChange;
  const embeddedTaskRef = embeddedPanel?.taskRef ?? "";
  useEffect(() => {
    if (!isEmbeddedPanel || !onSubPanelContextChange) return;
    if (!panelIssue) {
      onSubPanelContextChange(null);
      return;
    }
    const ctx: EmbeddedTaskSubPanelContext = {
      taskRef: embeddedTaskRef,
      issue: panelIssue,
      childIssues: panelChildIssues,
      issueLinkState: streamlinedTaskDetailEnabled ? relationIssueLinkState : undefined,
      onAddSubIssue: openNewSubIssue,
      onUpdate: handleIssuePropertiesUpdate,
      onFocusExecutionDecision: focusExecutionStageDecision,
      hasActiveRun: resolvedHasActiveRun,
      documentEditor: taskDocumentEditor,
      documents: panelIssue.documentSummaries ?? [],
      planDocument: embeddedPlanDocument,
      pluginPanels,
      browsers: browserQuery.data ?? [],
      browsersError: browserQuery.isError,
      tasksTab: resolvedTasksTab,
      externalObjects: externalObjectsState.isEnabled ? externalObjectsState.groups : undefined,
      externalObjectsLoading: externalObjectsState.isEnabled ? externalObjectsState.isLoading : undefined,
      externalObjectsError: externalObjectsState.isEnabled ? externalObjectsState.isError : undefined,
      onRetryExternalObjects: externalObjectsState.isEnabled ? externalObjectsState.refetch : undefined,
      onCheckMonitorNow: () => checkIssueMonitorNow.mutate("monitor"),
      checkingMonitorNow: checkIssueMonitorNow.isPending,
      fileTabsEnabled: fileViewerEnabled,
      openIssueGallery,
    };
    onSubPanelContextChange(ctx);
  }, [
    isEmbeddedPanel,
    onSubPanelContextChange,
    embeddedTaskRef,
    panelIssue,
    panelChildIssues,
    streamlinedTaskDetailEnabled,
    relationIssueLinkState,
    openNewSubIssue,
    handleIssuePropertiesUpdate,
    focusExecutionStageDecision,
    resolvedHasActiveRun,
    taskDocumentEditor,
    embeddedPlanDocument,
    pluginPanels,
    browserQuery.data,
    browserQuery.isError,
    resolvedTasksTab,
    externalObjectsState.isEnabled,
    externalObjectsState.groups,
    externalObjectsState.isLoading,
    externalObjectsState.isError,
    externalObjectsState.refetch,
    checkIssueMonitorNow.mutate,
    checkIssueMonitorNow.isPending,
    fileViewerEnabled,
    openIssueGallery,
  ]);
  useEffect(() => {
    if (!isEmbeddedPanel || !onSubPanelContextChange) return;
    return () => onSubPanelContextChange(null);
  }, [isEmbeddedPanel, onSubPanelContextChange]);

  const embeddedFileViewerHandler = useMemo<EmbeddedFileViewerHandler | undefined>(() => {
    if (!isEmbeddedPanel) return undefined;
    return {
      openFile: (ref) => {
        embeddedPanelRef.current?.onOpenPanelView({
          kind: "workspace-file",
          label: ref.path.split("/").filter(Boolean).at(-1) ?? ref.path,
          path: ref.path,
          workspace: ref.workspace,
          projectId: ref.projectId,
          workspaceId: ref.workspaceId,
          line: ref.line,
          column: ref.column,
        });
      },
      openBrowse: (opts) => {
        embeddedPanelRef.current?.onOpenPanelView({
          kind: "files-browser",
          label: "Files",
          query: opts?.q ?? null,
          folderPath: opts?.folderPath ?? null,
          projectId: opts?.projectId ?? null,
          workspaceId: opts?.workspaceId ?? null,
        });
      },
    };
  }, [isEmbeddedPanel]);

  useLayoutEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    // An unsaved chat has no issue to edit, so its panel lists tasks only.
    if (taskInterfaceSettingsLoaded && conversation && !conversation.issue && taskChatShellEnabled && !isMobile) {
      if (!panelVisible && !desktopPanelActivated) {
        openPanel(<div aria-hidden="true" />);
        return () => closePanel();
      }
      openPanel(
        <Suspense fallback={null}>
          <LazyAgentChatDraftTasksPanel
            companyId={conversation.agent.companyId}
            agentId={conversation.agent.id}
            projectId={conversation.projectId}
            conversationScoped={coordinatorWorkspaceEnabled}
          />
        </Suspense>,
      );
      return () => closePanel();
    }
    if (!taskInterfaceSettingsLoaded || !panelIssue || suppressPanelUntilPlan || (conversation && !conversation.issue) || (taskChatShellEnabled && isMobile)) {
      closePanel();
      return;
    }
    if (Boolean(conversation) && !panelVisible && !desktopPanelActivated) {
      openPanel(
        <div aria-hidden="true" />,
        taskChatShellEnabled ? { contentMode: "full-bleed" } : undefined,
      );
      return () => closePanel();
    }
    const sharedProps = {
      issue: panelIssue,
      childIssues: panelChildIssues,
      issueLinkState: streamlinedTaskDetailEnabled
        ? relationIssueLinkState
        : undefined,
      onAddSubIssue: openNewSubIssue,
      onUpdate: handleIssuePropertiesUpdate,
      onFocusExecutionDecision: focusExecutionStageDecision,
      hasActiveRun: resolvedHasActiveRun,
      externalObjects: externalObjectsState.isEnabled
        ? externalObjectsState.groups
        : undefined,
      externalObjectsLoading: externalObjectsState.isEnabled
        ? externalObjectsState.isLoading
        : undefined,
      externalObjectsError: externalObjectsState.isEnabled
        ? externalObjectsState.isError
        : undefined,
      onRetryExternalObjects: externalObjectsState.isEnabled
        ? externalObjectsState.refetch
        : undefined,
      onCheckMonitorNow: () => checkIssueMonitorNow.mutate("monitor"),
      checkingMonitorNow: checkIssueMonitorNow.isPending,
      documentDeepLink:
        documentDeepLink?.issueId === panelIssue.id ? documentDeepLink : null,
      onAttachmentOpened: handleAttachmentOpened,
      openAttachment: !isMobile && openAttachment?.issueId === panelIssue.id ? openAttachment : null,
      openRecord: !isMobile && openRecord?.issueId === panelIssue.id ? openRecord : null,
      onRecordOpened: handleRecordOpened,
      openSkillId: openSkill?.id ?? null,
      openSkillName: openSkill?.name ?? null,
      onSkillOpened: handleSkillOpened,
      openTask: !isMobile && openPanelTask?.issueId === panelIssue.id ? openPanelTask : null,
      onTaskOpened: handlePanelTaskOpened,
      taskPeekEnabled: streamlinedTaskDetailEnabled,
    };
    if (taskChatShellEnabled) {
      openPanel(
        <IssueGalleryContext.Provider value={openIssueGallery}>
          <Suspense fallback={null}>
          <LazyTaskSidePanel
            documentEditor={taskDocumentEditor}
            projectId={conversation?.projectId}
            pluginPanels={pluginPanels}
            pluginPanelsLoading={pluginPanelsLoading}
            openedPluginPanelKeys={openedPluginPanelKeys.current}
            dismissedPluginPanelKeys={dismissedPluginPanelKeys.current}
            openPluginPanelRequest={!isMobile && openPluginPanelRequest?.issueId === panelIssue.id ? openPluginPanelRequest : null}
            onPluginPanelRequestHandled={handlePluginPanelRequestHandled}
            closePluginPanelRequest={!isMobile && closePluginPanelRequest?.issueId === panelIssue.id ? closePluginPanelRequest : null}
            onClosePluginPanelRequestHandled={handleClosePluginPanelRequestHandled}
            visible={!isMobile && panelVisible}
            onActivePluginPanelChange={!isMobile ? setActiveSidePanelPluginId : undefined}
            openBrowserId={openBrowserId}
            onBrowserOpened={handleBrowserOpened}
            key={panelIssue.id}
            {...sharedProps}
            showDocumentSourceTask={persistedAgentChat}
            onArtifactVisibilityChange={persistedAgentChat ? setPanelShowsArtifact : undefined}
            accountScope={taskPanelAccountScope}
            fileTabsEnabled={fileViewerEnabled}
            streamlinedTabs={streamlinedTaskDetailEnabled}
            showSubtasksTab={streamlinedTaskDetailEnabled}
            tasksTab={resolvedTasksTab}
            artifactsOpenRequestId={!isMobile && !artifactsOpenRequest?.handled && artifactsOpenRequest?.issueId === panelIssue.id
              ? artifactsOpenRequest.requestId : undefined}
            onArtifactsOpened={handleArtifactsOpened}
          />
          </Suspense>
        </IssueGalleryContext.Provider>,
        { contentMode: "full-bleed" },
      );
    } else {
      openPanel(
        <IssueGalleryContext.Provider value={openIssueGallery}>
          <Suspense fallback={null}>
            <LazyIssueProperties {...sharedProps} />
          </Suspense>
        </IssueGalleryContext.Provider>,
      );
    }
    return () => closePanel();
  }, [
    isEmbeddedPanel,
    behindPage,
    pluginPanels,
    pluginPanelsLoading,
    openPluginPanelRequest,
    handlePluginPanelRequestHandled,
    closePluginPanelRequest,
    handleClosePluginPanelRequestHandled,
    panelVisible,
    desktopPanelActivated,
    isMobile,
    taskPanelAccountScope,
    openBrowserId,
    handleBrowserOpened,
    closePanel,
    openIssueGallery,
    handleIssuePropertiesUpdate,
    focusExecutionStageDecision,
    issuePanelKey,
    openNewSubIssue,
    openPanel,
    openAttachment,
    handleAttachmentOpened,
    openRecord,
    handleRecordOpened,
    openPanelTask,
    handlePanelTaskOpened,
    openSkill,
    handleSkillOpened,
    panelChildIssues,
    panelIssue,
    persistedAgentChat,
    setPanelShowsArtifact,
    suppressPanelUntilPlan,
    relationIssueLinkState,
    streamlinedTaskDetailEnabled,
    resolvedHasActiveRun,
    checkIssueMonitorNow.isPending,
    checkIssueMonitorNow.mutate,
    externalObjectsState.isEnabled,
    externalObjectsState.groups,
    externalObjectsState.isLoading,
    externalObjectsState.isError,
    externalObjectsState.refetch,
    documentDeepLink,
    taskInterfaceSettingsLoaded,
    taskChatShellEnabled,
    conversation?.projectId,
    taskDocumentEditor,
    currentUserId,
    coordinatorWorkspaceEnabled,
    fileViewerEnabled,
    resolvedTasksTab,
    artifactsOpenRequest,
    handleArtifactsOpened,
    isMobile,
    conversation?.issue,
    conversation?.agent.companyId,
    conversation?.agent.id,
  ]);

  const goToInboxShortcutArmedRef = useRef(false);
  const goToInboxShortcutTimeoutRef = useRef<number | null>(null);
  const canQuickArchiveFromInbox = !issue?.hiddenAt;

  useEffect(() => {
    if (isEmbeddedPanel || behindPage || !issue?.id || !canQuickArchiveFromInbox) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const action = resolveInboxQuickArchiveKeyAction({
        armed: canQuickArchiveFromInbox,
        defaultPrevented: event.defaultPrevented,
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        target: event.target,
        hasOpenDialog: isShortcutBlockedByDialog(event.target),
      });

      if (action !== "archive") return;

      event.preventDefault();
      if (!archiveFromInbox.isPending) {
        archiveFromInbox.mutate(issue.id);
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isEmbeddedPanel, behindPage, archiveFromInbox, canQuickArchiveFromInbox, issue?.id]);

  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    const clearArmTimeout = () => {
      if (goToInboxShortcutTimeoutRef.current !== null) {
        window.clearTimeout(goToInboxShortcutTimeoutRef.current);
        goToInboxShortcutTimeoutRef.current = null;
      }
    };

    const disarm = () => {
      goToInboxShortcutArmedRef.current = false;
      clearArmTimeout();
    };

    const arm = () => {
      goToInboxShortcutArmedRef.current = true;
      clearArmTimeout();
      goToInboxShortcutTimeoutRef.current = window.setTimeout(() => {
        goToInboxShortcutArmedRef.current = false;
        goToInboxShortcutTimeoutRef.current = null;
      }, 1200);
    };

    const handlePointerDown = () => {
      disarm();
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (
        event.target instanceof HTMLElement &&
        event.target !== document.body
      ) {
        disarm();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const action = resolveIssueDetailGoKeyAction({
        armed: goToInboxShortcutArmedRef.current,
        defaultPrevented: event.defaultPrevented,
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        target: event.target,
        hasOpenDialog: isShortcutBlockedByDialog(event.target),
      });

      if (action === "ignore") return;
      if (action === "arm") {
        arm();
        return;
      }

      disarm();
      if (action === "navigate_inbox") {
        event.preventDefault();
        event.stopPropagation();
        navigate(
          sourceBreadcrumb.href.startsWith("/inbox")
            ? sourceBreadcrumb.href
            : "/inbox",
        );
        return;
      }
      if (action === "focus_comment") {
        event.preventDefault();
        event.stopPropagation();
        if (focusConversationComposer) {
          focusConversationComposer();
          return;
        }
        setDetailTab("chat");
        setPendingCommentComposerFocusKey((current) => current + 1);
      }
      if (action === "open_file_viewer") {
        if (!fileViewerEnabled) return;
        event.preventDefault();
        event.stopPropagation();
        setFileViewerPromptOpen(true);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      disarm();
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [
    isEmbeddedPanel,
    behindPage,
    focusConversationComposer,
    fileViewerEnabled,
    navigate,
    sourceBreadcrumb.href,
  ]);

  // One maximize request per issue + `viewer=full` hash: routing re-runs
  // whenever a callback dependency changes identity, and re-requesting then
  // would re-maximize a pane the user deliberately restored. The key carries
  // the issue param so navigating to another issue with an identical hash
  // still maximizes the destination pane.
  const lastMaximizeRequestKeyRef = useRef<string | null>(null);
  const planExpandNavigation = useRef<{ pathname: string; hash: string } | null>(null);
  const routeIssueDocumentDeepLink = useCallback(
    (hash: string, focusActivePlan = false) => {
      const resolvedRoute = resolveIssueDocumentDeepLink(hash);
      // A handoff is a saved document too. Opening it must not switch the
      // conversation to full activity just because it has a legacy hash.
      const route = resolvedRoute?.kind === "continuation-summary" && taskChatShellEnabled
        ? { kind: "properties-pane" as const, tab: "document" as const, documentKey: "continuation-summary", maximize: false }
        : resolvedRoute;
      if (!route) return false;

      if (route.kind === "continuation-summary") {
        setDocumentDeepLink(null);
        setDetailTab("activity");
        setHandoffFocusSignal((current) => current + 1);
        return true;
      }

      // The classic interface owns document links in its center-column
      // Documents section. Do not open its tab-less properties panel.
      if (!taskInterfaceSettingsLoaded || !taskChatShellEnabled) return false;

      if (isMobile) {
        setMobilePropsOpen(true);
      } else {
        if (suppressPanelUntilPlan && issue?.id) {
          setPanelBeforePlanOverrideIssueId(issue.id);
        }
        setPanelVisible(true);
        // `viewer=full` (LOOA-2181): external links (Slack approval cards)
        // land with the pane maximized. Mobile uses the sheet, which is
        // already full-screen, so the request is desktop-only.
        if (route.maximize) {
          const requestKey = `${issueId ?? ""}::${hash}`;
          if (lastMaximizeRequestKeyRef.current !== requestKey) {
            lastMaximizeRequestKeyRef.current = requestKey;
            requestPanelMaximize();
          }
        }
      }
      const targetIssueId = issue?.id ?? issueId ?? "";
      setDocumentDeepLink((current) => ({
        issueId: targetIssueId,
        tab: route.tab,
        documentKey: route.documentKey,
        focusActivePlan,
        requestId:
          current?.issueId === targetIssueId ? current.requestId + 1 : 1,
      }));
      return true;
    },
    [
      taskInterfaceSettingsLoaded,
      isMobile,
      issue?.id,
      issueId,
      setPanelVisible,
      requestPanelMaximize,
      suppressPanelUntilPlan,
      taskChatShellEnabled,
    ],
  );

  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    const expand = planExpandNavigation.current;
    planExpandNavigation.current = null;
    if (!routeIssueDocumentDeepLink(location.hash, expand?.pathname === location.pathname && expand.hash === location.hash)) {
      setDocumentDeepLink(null);
      // The deep link ended (hash cleared or issue changed): drop any
      // maximize request the panel never consumed so it cannot maximize a
      // later, unrelated panel, and re-arm for the next viewer=full hash.
      lastMaximizeRequestKeyRef.current = null;
      clearPanelMaximizeRequest();
    }
  }, [
    isEmbeddedPanel,
    behindPage,
    issueId,
    location.hash,
    location.pathname,
    routeIssueDocumentDeepLink,
    clearPanelMaximizeRequest,
  ]);

  // Leaving the issue page entirely also ends the deep link's lifetime.
  useEffect(
    () => () => {
      if (!isEmbeddedPanel) clearPanelMaximizeRequest();
    },
    [isEmbeddedPanel, clearPanelMaximizeRequest],
  );

  // Keep first and repeated document clicks inside the mounted task and its
  // query cache. Native anchors reset thread scroll or reload alias URLs.
  useEffect(() => {
    const handleDocumentClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (isEmbeddedPanel) {
        if (!embeddedRootRef.current?.contains(target)) return;
      } else if (target.closest('[data-right-task-panel="true"]')) {
        return;
      }
      const clickedLane = target.closest<HTMLElement>("[data-project-chat-lane]")?.dataset.projectChatLane;
      if (clickedLane && conversation?.lane ? clickedLane !== conversation.lane : behindPage) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref) return;

      const embeddedPrefix = loadedIssueCompany?.issuePrefix ?? companyPrefix ?? null;
      const currentUrl = isEmbeddedPanel
        ? new URL(
            applyCompanyPrefix(
              createIssueDetailPath(issue?.identifier ?? issueId ?? ""),
              embeddedPrefix,
            ),
            window.location.origin,
          )
        : new URL(`${location.pathname}${location.search}${location.hash}`, window.location.origin);
      const issueReferences = [issue?.id, issue?.identifier, issueId].filter((id): id is string => !!id);
      const hash = !isEmbeddedPanel && persistedAgentChat && anchor.hasAttribute("data-sidebar-document-link")
        ? chatSidebarDocumentHash(rawHref, currentUrl, issueReferences)
        : sameIssueDocumentHash(rawHref, currentUrl, issueReferences);
      if (!hash) return;
      const route = resolveIssueDocumentDeepLink(hash);
      if (!route) return;
      if (isEmbeddedPanel) {
        event.preventDefault();
        const documentKey = route.kind === "continuation-summary" ? "continuation-summary" : route.documentKey;
        const parsedTarget = parseDocumentAnnotationHash(hash);
        const docTarget = parsedTarget?.documentKey === documentKey ? parsedTarget : null;
        const documentIssueId = docTarget?.documentIssueId && docTarget.documentIssueId !== issue?.id ? docTarget.documentIssueId : undefined;
        const docSummary = !documentIssueId
          ? (issue?.documentSummaries ?? []).find((candidate) => candidate.key === documentKey)
          : undefined;
        const label = docSummary
          ? documentDisplayTitle(docSummary)
          : documentKey === "plan"
            ? "Plan"
            : documentKey;
        embeddedPanelRef.current?.onOpenPanelView({
          kind: "issue-document",
          documentKey,
          label,
          ...(docTarget?.revisionId ? { revisionId: docTarget.revisionId } : {}),
          ...(docTarget?.revisionNumber != null ? { revisionNumber: docTarget.revisionNumber } : {}),
          ...(documentIssueId ? { documentIssueId } : {}),
          ...(docTarget?.threadId ? { threadId: docTarget.threadId } : {}),
          ...(docTarget?.commentId ? { commentId: docTarget.commentId } : {}),
        });
        return;
      }
      if (route.kind === "properties-pane" && (!taskInterfaceSettingsLoaded || !taskChatShellEnabled)) return;
      event.preventDefault();
      takePage?.();
      // Let link handlers close any hovered task preview. Router links and
      // popover triggers honor defaultPrevented and skip their navigation.
      const focusActivePlan = anchor.hasAttribute("data-plan-expand") && !isMobile && panelVisible && !suppressPanelUntilPlan;
      if (hash === location.hash) {
        routeIssueDocumentDeepLink(hash, focusActivePlan);
      } else {
        planExpandNavigation.current = focusActivePlan ? { pathname: location.pathname, hash } : null;
        navigate(`${location.pathname}${location.search}${hash}`, {
          preventScrollReset: true,
          state: {
            ...(location.state && typeof location.state === "object" ? location.state : {}),
            taskDocumentScrollEntry: taskChatScrollEntry(location),
          },
        });
      }
    };

    document.addEventListener("click", handleDocumentClick, true);
    return () =>
      document.removeEventListener("click", handleDocumentClick, true);
  }, [
    isEmbeddedPanel,
    behindPage,
    takePage,
    conversation?.lane,
    issue?.id,
    issue?.identifier,
    issue?.documentSummaries,
    issueId,
    persistedAgentChat,
    isMobile,
    panelVisible,
    suppressPanelUntilPlan,
    navigate,
    location.hash,
    location.key,
    location.pathname,
    location.search,
    location.state,
    taskChatShellEnabled,
    taskInterfaceSettingsLoaded,
    routeIssueDocumentDeepLink,
  ]);

  // Scroll + briefly highlight work-product / direct-attachment anchors so the
  // company Artifacts page (PAP-10359) can deep-link to a specific artifact in
  // its issue context. Retries while the section data loads in.
  useEffect(() => {
    if (isEmbeddedPanel) return;
    const match = location.hash.match(/^#(work-product|attachment)-(.+)$/);
    if (!match) return;
    const targetId = `${match[1]}-${decodeURIComponent(match[2]!)}`;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tryScroll = () => {
      if (cancelled) return;
      const element = document.getElementById(targetId);
      if (!element) {
        if (attempts < 30) {
          attempts += 1;
          timer = setTimeout(tryScroll, 100);
        }
        return;
      }
      element.scrollIntoView({ behavior: "smooth", block: "center" });
      element.classList.add("ring-2", "ring-primary/50", "transition-shadow");
      timer = setTimeout(
        () =>
          element.classList.remove(
            "ring-2",
            "ring-primary/50",
            "transition-shadow",
          ),
        3000,
      );
    };
    tryScroll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isEmbeddedPanel, location.hash, workProducts, attachments]);

  useEffect(() => {
    if (pendingCommentComposerFocusKey === 0) return;
    if (detailTab !== "chat") return;
    commentComposerRef.current?.focus();
  }, [detailTab, pendingCommentComposerFocusKey]);

  useEffect(() => {
    if (isEmbeddedPanel || behindPage || !fileViewerEnabled) return;
    const handleOpenFileViewer = () => {
      setFileViewerPromptOpen(true);
    };
    window.addEventListener(
      "paperclip:open-file-viewer",
      handleOpenFileViewer as EventListener,
    );
    return () => {
      window.removeEventListener(
        "paperclip:open-file-viewer",
        handleOpenFileViewer as EventListener,
      );
    };
  }, [isEmbeddedPanel, behindPage, fileViewerEnabled]);

  const promotedOutputAttachmentIds = useMemo(
    () => getPromotedOutputAttachmentIds(workProducts),
    [workProducts],
  );
  const attachmentList = useMemo(
    () =>
      (attachments ?? []).filter(
        (attachment) => !promotedOutputAttachmentIds.has(attachment.id),
      ),
    [attachments, promotedOutputAttachmentIds],
  );
  const copyIssueToClipboard = async () => {
    if (!issue) return;
    const decodeEntities = (text: string) => {
      const el = document.createElement("textarea");
      el.innerHTML = text;
      return el.value;
    };
    const title = decodeEntities(issue.title);
    const body = decodeEntities(issue.description ?? "");
    const md = `# ${issue.identifier}: ${title}\n\n${body}`.trimEnd();
    try {
      await copyTextToClipboard(md);
      setCopied(true);
      pushToast({ title: "Copied to clipboard", tone: "success" });
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      pushToast({
        title: "Copy failed",
        body:
          error instanceof Error
            ? error.message
            : "Unable to copy task markdown",
        tone: "error",
      });
    }
  };

  // Gmail-style mobile toolbar when viewing an issue from inbox.
  // Callbacks are stored in a ref so the effect deps stay stable and
  // don't trigger an infinite render loop (useMutation results and
  // non-memoized functions change identity every render).
  const inboxToolbarCallbacksRef = useRef({
    onArchive: () => {
      if (!archiveFromInbox.isPending && issue?.id)
        archiveFromInbox.mutate(issue.id);
    },
    onCopy: () => copyIssueToClipboard(),
    onProperties: () => setMobilePropsOpen(true),
    onHide: () => {
      updateIssue.mutate(
        { hiddenAt: new Date().toISOString() },
        {
          onSuccess: () => {
            if (isEmbeddedPanel) {
              embeddedPanelRef.current?.onTaskHidden?.();
              return;
            }
            navigate("/issues/all");
          },
        },
      );
    },
  });
  inboxToolbarCallbacksRef.current = {
    onArchive: () => {
      if (!archiveFromInbox.isPending && issue?.id)
        archiveFromInbox.mutate(issue.id);
    },
    onCopy: () => copyIssueToClipboard(),
    onProperties: () => setMobilePropsOpen(true),
    onHide: () => {
      updateIssue.mutate(
        { hiddenAt: new Date().toISOString() },
        {
          onSuccess: () => {
            if (isEmbeddedPanel) {
              embeddedPanelRef.current?.onTaskHidden?.();
              return;
            }
            navigate("/issues/all");
          },
        },
      );
    },
  };

  const backHref = sourceBreadcrumb.href ?? "/inbox";
  const showInboxToolbar = isMobile && isFromInbox;
  const archivePending = archiveFromInbox.isPending;
  const issueHidden = !!issue?.hiddenAt;
  const canArchiveFromInbox = isFromInbox && !!issue?.id && !issueHidden;

  useEffect(() => {
    if (isEmbeddedPanel || behindPage) return;
    if (!showInboxToolbar) {
      setMobileToolbar(null);
      return;
    }

    setMobileToolbar(
      <InboxMobileToolbar
        backHref={backHref}
        preferHistoryBack={streamlinedUiEnabled ? preferInboxHistoryBack : true}
        issueId={issue?.id}
        issueHidden={issueHidden}
        archivePending={archivePending}
        onArchive={() => inboxToolbarCallbacksRef.current.onArchive()}
        onCopy={() => inboxToolbarCallbacksRef.current.onCopy()}
        onProperties={() => inboxToolbarCallbacksRef.current.onProperties()}
        onHide={() => inboxToolbarCallbacksRef.current.onHide()}
      />,
    );

    return () => setMobileToolbar(null);
  }, [
    isEmbeddedPanel,
    behindPage,
    showInboxToolbar,
    backHref,
    preferInboxHistoryBack,
    streamlinedUiEnabled,
    issue?.id,
    issueHidden,
    archivePending,
    setMobileToolbar,
  ]);

  const attachmentsInitialLoading =
    attachmentsLoading && attachments === undefined;
  const loadOlderComments = useCallback(() => paginatedConversation
    ? earlierChatComments.load() : fetchOlderComments(), [paginatedConversation, earlierChatComments.load, fetchOlderComments]);
  const refetchLatestComments = useCallback(async () => {
    // Submission reconciliation needs the current admission receipt as well as comments.
    void refetchIssueDetail();
    if (paginatedConversation) {
      await recentComments.refetch();
      return;
    }
    // Refetch page 0 first so comments that arrived after initial load are
    // visible, then load every remaining older page. The chat thread is
    // paginated and virtualized, so "latest" must be resolved against the
    // complete comment set rather than the current loaded window.
    const refreshed = await refetchComments();
    const loaded = await loadRemainingIssueCommentPages<IssueComment>({
      pages: refreshed.data?.pages,
      pageParams: refreshed.data?.pageParams as
        Array<string | null> | undefined,
      pageSize: ISSUE_COMMENT_PAGE_SIZE,
      maxPages: JUMP_TO_LATEST_MAX_COMMENT_PAGES,
      fetchPage: (afterCommentId) =>
        issuesApi.listComments(issueId!, {
          order: "desc",
          limit: ISSUE_COMMENT_PAGE_SIZE,
          after: afterCommentId,
        }),
    });
    queryClient.setQueryData<InfiniteData<IssueComment[], string | null>>(
      queryKeys.issues.comments(issueId!),
      loaded,
    );
    await new Promise<void>((resolve) => {
      if (typeof window === "undefined") {
        resolve();
        return;
      }
      window.requestAnimationFrame(() => resolve());
    });
  }, [issueId, queryClient, refetchIssueDetail, refetchComments, paginatedConversation, recentComments.refetch]);
  useEffect(() => {
    if (
      !shouldPrefetchOlderComments &&
      !(historyExpanded && linkedCommentPending && hasOlderComments && !commentsLoadingOlder)
    )
      return;
    void fetchOlderComments();
  }, [
    fetchOlderComments,
    shouldPrefetchOlderComments,
    historyExpanded,
    linkedCommentPending,
    hasOlderComments,
    commentsLoadingOlder,
  ]);
  const handleCommentVote = useCallback(
    async (
      commentId: string,
      vote: "up" | "down",
      options?: { allowSharing?: boolean; reason?: string },
    ) => {
      await feedbackVoteMutation.mutateAsync({
        targetType: "issue_comment",
        targetId: commentId,
        vote,
        reason: options?.reason,
        allowSharing: options?.allowSharing,
        sharingPreferenceAtSubmit: feedbackDataSharingPreference,
      });
    },
    [feedbackDataSharingPreference, feedbackVoteMutation],
  );
  const handleChatAdd = useCallback(
    async (
      body: string,
      reopen?: boolean,
      reassignment?: CommentReassignment,
      attachmentIds?: string[],
      clientRequestId?: string,
      runSettings?: ComposerRunSettings,
      nativeCommand?: "swarm",
      replyToCommentId?: string,
    ) => {
      // A swarm request always uses the comments endpoint, which checks it.
      const submission = nativeCommand
        ? addComment.mutateAsync({ body, reopen, attachmentIds, clientRequestId, nativeCommand, replyToCommentId })
        : !issue?.conversationAgentId && (reassignment || runSettings)
          ? addCommentAndReassign.mutateAsync({
              body,
              reopen,
              reassignment,
              attachmentIds,
              clientRequestId,
              runSettings,
              replyToCommentId,
            })
          : addComment.mutateAsync({ body, reopen, attachmentIds, clientRequestId, runSettings, replyToCommentId });
      pendingCommentSubmissionRef.current = submission;
      try {
        await submission;
      } finally {
        if (pendingCommentSubmissionRef.current === submission) {
          pendingCommentSubmissionRef.current = null;
        }
      }
    },
    [addComment, addCommentAndReassign, issue?.conversationAgentId],
  );
  const handleCommentImageUpload = useCallback(
    async (file: File) => {
      const attachment = await uploadAttachment.mutateAsync({ file });
      return attachment.contentPath;
    },
    [uploadAttachment],
  );
  const handleCommentAttachImage = useCallback(
    async (file: File) => {
      return uploadAttachment.mutateAsync({ file });
    },
    [uploadAttachment],
  );
  const handleInterruptQueuedRun = useCallback(
    async (runId: string | null) => {
      return interruptQueuedComment.mutateAsync(runId);
    },
    [interruptQueuedComment],
  );
  const runFinalizationActions = useMemo<
    readonly IssueChatRunFinalizationAction[]
  >(
    () => [
      {
        id: "cancel",
        label: "Stop and cancel",
        pendingLabel: "Stopping and cancelling...",
        isPending:
          stopAndFinalizeRun.isPending &&
          stopAndFinalizeRun.variables?.status === "cancelled",
        disabled: stopAndFinalizeRun.isPending,
        onSelect: (runId) =>
          stopAndFinalizeRun.mutateAsync({ runId, status: "cancelled" }).then(
            () => undefined,
            () => undefined,
          ),
      },
      {
        id: "done",
        label: "Stop and done",
        pendingLabel: "Stopping and marking done...",
        isPending:
          stopAndFinalizeRun.isPending &&
          stopAndFinalizeRun.variables?.status === "done",
        disabled: stopAndFinalizeRun.isPending,
        onSelect: (runId) =>
          stopAndFinalizeRun.mutateAsync({ runId, status: "done" }).then(
            () => undefined,
            () => undefined,
          ),
      },
    ],
    [
      stopAndFinalizeRun.isPending,
      stopAndFinalizeRun.mutateAsync,
      stopAndFinalizeRun.variables?.status,
    ],
  );
  const handleAcceptInteraction = useCallback(
    async (
      interaction: ActionableIssueThreadInteraction,
      selectedClientKeys?: string[],
      selectedOptionIds?: string[],
      rememberAction?: boolean,
    ) => {
      await acceptInteraction.mutateAsync({
        interaction,
        selectedClientKeys,
        selectedOptionIds,
        rememberAction,
      });
    },
    [acceptInteraction],
  );
  const handleRejectInteraction = useCallback(
    async (interaction: ActionableIssueThreadInteraction, reason?: string) => {
      await rejectInteraction.mutateAsync({ interaction, reason });
    },
    [rejectInteraction],
  );
  const handleSubmitInteractionAnswers = useCallback(
    async (
      interaction: IssueThreadInteraction,
      answers: AskUserQuestionsAnswer[],
    ) => {
      await answerInteraction.mutateAsync({ interaction, answers });
    },
    [answerInteraction],
  );
  const handleCancelInteraction = useCallback(
    async (interaction: AskUserQuestionsInteraction | RequestDecisionViewInteraction) => {
      await cancelInteraction.mutateAsync({ interaction });
    },
    [cancelInteraction],
  );
  const handleSkipInteraction = useCallback(
    async (interaction: IssueThreadInteraction) => {
      await skipInteraction.mutateAsync({ interaction });
    },
    [skipInteraction],
  );
  const handleSubmitInteractionVerdicts = useCallback(
    async (
      interaction: RequestItemVerdictsInteraction,
      verdicts: {
        id: string;
        verdict: RequestItemVerdictValue;
        reason?: string;
      }[],
    ) => {
      await submitInteractionVerdicts.mutateAsync({ interaction, verdicts });
    },
    [submitInteractionVerdicts],
  );
  const handleSubmitInteractionDecision = useCallback(
    async (
      interaction: RequestDecisionViewInteraction,
      decision: { value: unknown; summary: string },
    ) => {
      await submitInteractionDecision.mutateAsync({ interaction, decision });
    },
    [submitInteractionDecision],
  );
  const handleAcceptRoutineTemplateOffer = useCallback(
    async (
      interaction: RecommendRoutineTemplateInteraction,
      body: AcceptRoutineTemplateOfferInput,
    ): Promise<RoutineTemplateOfferAcceptedSummary | void> => {
      const response = await acceptRoutineTemplateOffer.mutateAsync({ interaction, body });
      const installed = response.installed;
      const routine = installed?.routine ?? response.routine;
      const routineId = routine?.id ?? response.interaction.result?.routineId;
      if (!routineId) return undefined;
      const isPaused =
        installed?.startPaused ??
        response.startPaused ??
        response.interaction.result?.startPaused ??
        routine?.status === "paused";
      return {
        routineId,
        routineTitle:
          routine?.title ??
          response.interaction.result?.routineTitle ??
          body.title ??
          interaction.payload.recommendedTitle,
        cadenceLabel:
          installed?.cadenceLabel ??
          response.cadenceLabel ??
          response.interaction.result?.cadenceLabel ??
          interaction.payload.cadenceLabel,
        status: isPaused ? "paused" : "active",
      };
    },
    [acceptRoutineTemplateOffer],
  );
  const handleDeclineRoutineTemplateOffer = useCallback(
    async (
      interaction: RecommendRoutineTemplateInteraction,
      body?: DeclineRoutineTemplateOfferInput,
    ) => {
      await declineRoutineTemplateOffer.mutateAsync({ interaction, body });
    },
    [declineRoutineTemplateOffer],
  );
  const handleUndoDeclineRoutineTemplateOffer = useCallback(
    async (interaction: RecommendRoutineTemplateInteraction) => {
      await undoDeclineRoutineTemplateOffer.mutateAsync({ interaction });
    },
    [undoDeclineRoutineTemplateOffer],
  );
  const canResumeFromBacklog =
    issue?.status === "backlog" &&
    Boolean(issue.assigneeAgentId || issue.assigneeUserId);
  const handleResumeFromBacklog = useCallback(async () => {
    await updateIssue.mutateAsync({ status: "todo" });
  }, [updateIssue.mutateAsync]);
  // Resume a paused assignee agent straight from the thread notice: a paused
  // assignee silently drops every assignment wake, so the fix belongs next to
  // the explanation.
  const issueAssigneeAgentIdForResume = issue?.assigneeAgentId ?? null;
  const issueCompanyIdForResume = issue?.companyId ?? null;
  const issueStatusForResume = issue?.status ?? null;
  const issueIdForResume = issue?.id ?? null;
  const resumeAssigneeAgent = useMutation({
    mutationFn: async () => {
      if (!issueAssigneeAgentIdForResume) throw new Error("No assignee agent");
      await agentsApi.resume(
        issueAssigneeAgentIdForResume,
        issueCompanyIdForResume ?? undefined,
      );
      // The pause silently dropped this issue's assignment wake, so resuming
      // alone would leave the task idle until some other trigger fires.
      // Re-issue the wake for executable statuses; best-effort — the agent is
      // resumed either way and the next comment or timer also wakes it.
      if (
        issueIdForResume &&
        (issueStatusForResume === "todo" ||
          issueStatusForResume === "in_progress")
      ) {
        try {
          await agentsApi.wakeup(
            issueAssigneeAgentIdForResume,
            {
              source: "assignment",
              reason: "Assignee resumed from the task page",
              payload: {
                issueId: issueIdForResume,
                mutation: "assignee_resumed",
              },
            },
            issueCompanyIdForResume ?? undefined,
          );
        } catch {
          // Non-fatal: the resume succeeded; the wake retries on the next trigger.
        }
      }
    },
    onSuccess: async () => {
      if (issueCompanyIdForResume) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.agents.list(issueCompanyIdForResume),
        });
      }
    },
  });
  const handleResumeAssignee = useCallback(async () => {
    await resumeAssigneeAgent.mutateAsync();
  }, [resumeAssigneeAgent.mutateAsync]);
  const activeRecoveryActionId = issue?.activeRecoveryAction?.id;
  const handleResolveRecoveryAction = useCallback(
    (
      outcome: import("../components/IssueRecoveryActionCard").RecoveryResolveOutcome,
    ) => {
      const actionId = activeRecoveryActionId;
      if (!actionId) return;
      switch (outcome) {
        case "todo":
          void resolveRecoveryAction.mutateAsync({
            actionId,
            outcome: "restored",
            sourceIssueStatus: "todo",
          });
          return;
        case "done":
          void resolveRecoveryAction.mutateAsync({
            actionId,
            outcome: "restored",
            sourceIssueStatus: "done",
          });
          return;
        case "in_review":
          void resolveRecoveryAction.mutateAsync({
            actionId,
            outcome: "restored",
            sourceIssueStatus: "in_review",
          });
          return;
        case "false_positive_done":
          void resolveRecoveryAction.mutateAsync({
            actionId,
            outcome: "false_positive",
            sourceIssueStatus: "done",
          });
          return;
        case "false_positive_in_review":
          void resolveRecoveryAction.mutateAsync({
            actionId,
            outcome: "false_positive",
            sourceIssueStatus: "in_review",
          });
          return;
      }
    },
    [activeRecoveryActionId, resolveRecoveryAction.mutateAsync],
  );
  const handleTryAgainNoLiveExecutionPath = useCallback(() => {
    handleResolveRecoveryAction("todo");
  }, [handleResolveRecoveryAction]);

  // Action 3 (workspace_validation): one-click re-issue of the stalled task on a fresh isolated
  // git worktree based on the live (diverged) branch. Composes the existing safe issue-creation
  // endpoint — it never mutates the current workspace, so the operator's commits are preserved.
  const reissueIsolatedRecoveryAction = useMutation({
    mutationFn: async (
      request: import("../components/IssueRecoveryActionCard").RecoveryReissueRequest,
    ) => {
      if (!issue) throw new Error("Task is not loaded yet.");
      const sourceLabel = issue.identifier ?? "the stalled task";
      const descriptionLines = [
        `Re-issued from ${sourceLabel} on an isolated git worktree after a workspace branch divergence.`,
        "",
        `- Base ref (live branch): \`${request.baseRef}\``,
        ...(request.expectedBranch
          ? [`- Recorded branch: \`${request.expectedBranch}\``]
          : []),
        "",
        "---",
        "",
        issue.description ?? "",
      ];
      return issuesApi.create(issue.companyId, {
        title: `Re-issue (isolated): ${issue.title ?? sourceLabel}`,
        description: descriptionLines.join("\n"),
        priority: issue.priority,
        projectId: issue.projectId ?? null,
        parentId: issue.parentId ?? null,
        assigneeAgentId:
          issue.activeRecoveryAction?.returnOwnerAgentId ??
          issue.activeRecoveryAction?.previousOwnerAgentId ??
          issue.assigneeAgentId ??
          null,
        executionWorkspacePreference: "isolated_workspace",
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree", baseRef: request.baseRef },
        },
      });
    },
    onSuccess: (created) => {
      recordLocalTaskActivity(created);
      invalidateIssueCollections();
      pushToast({
        title: "Isolated re-issue created",
        body: created.identifier
          ? `${created.identifier} will run on a fresh isolated workspace.`
          : "A fresh isolated re-issue was created.",
        tone: "success",
      });
      if (created.identifier) {
        navigate(createIssueDetailPath(created.identifier));
      }
    },
    onError: (err) => {
      pushToast({
        title: "Re-issue failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to create an isolated re-issue.",
        tone: "error",
      });
    },
  });
  const handleReissueIsolatedRecoveryAction = useCallback(
    (
      request: import("../components/IssueRecoveryActionCard").RecoveryReissueRequest,
    ) => {
      void reissueIsolatedRecoveryAction.mutateAsync(request);
    },
    [reissueIsolatedRecoveryAction.mutateAsync],
  );

  // Actions 1 & 2 (workspace_validation): reconcile the recorded workspace branch to the live one
  // via the S4 (PAP-1586) op. `forward` is the ancestry-proven safe path (server re-verifies);
  // `override` is the audited, permission-gated break-glass carrying the operator's reason. Both
  // resolve the matching recovery action server-side, so the task resumes via the existing flow.
  const reconcileRecoveryAction = useMutation({
    // The target workspace id is captured at click time (see the handlers below) and threaded
    // through as an explicit argument, so the in-flight mutation always reconciles the workspace
    // the operator saw on the card — never a value re-read from a `issue` snapshot that may have
    // been refetched to a different `executionWorkspaceId` while the request was pending.
    mutationFn: async (
      input:
        | { workspaceId: string; mode: "forward" }
        | { workspaceId: string; mode: "override"; reason: string }
        | { workspaceId: string; mode: "quarantine_restore" },
    ) => {
      const { workspaceId, ...body } = input;
      return executionWorkspacesApi.reconcile(workspaceId, body);
    },
    onSuccess: (_result, variables) => {
      // Refresh the detail card itself (not just the list collections): a successful reconcile
      // clears the active recovery action, so the card must re-fetch to stop showing stale actions.
      invalidateIssueDetail();
      invalidateIssueCollections();
      pushToast(
        variables.mode === "quarantine_restore"
          ? {
              title: "Workspace repaired",
              body: "Dirty changes were quarantined onto a rescue branch and the recorded branch restored; the task will resume.",
              tone: "success",
            }
          : {
              title: "Workspace branch reconciled",
              body: "The recorded branch now matches the live branch; the task will resume.",
              tone: "success",
            },
      );
    },
    onError: (err) => {
      pushToast({
        title: "Reconcile failed",
        body:
          err instanceof Error
            ? err.message
            : "Unable to reconcile the workspace branch.",
        tone: "error",
      });
    },
  });
  // Bind the workspace id at the moment the operator clicks, from the same render that produced the
  // visible recovery card, rather than re-reading it inside the async mutation body. The target is
  // the workspace pinned by the recovery action's evidence — the workspace that actually diverged —
  // not the page-level `issue.executionWorkspaceId`, which can drift (e.g. a re-issue rebinds the
  // issue to a new workspace) while the card still shows the older action. Fall back to the
  // page-level id only when the action carries no workspace reference.
  const reconcileExecutionWorkspaceId =
    readRecoveryReconcileWorkspaceId(issue?.activeRecoveryAction) ??
    issue?.executionWorkspaceId ??
    null;
  const handleReconcileForwardRecoveryAction = useCallback(() => {
    if (!reconcileExecutionWorkspaceId) {
      pushToast({
        title: "Reconcile failed",
        body: "This task has no execution workspace to reconcile.",
        tone: "error",
      });
      return;
    }
    void reconcileRecoveryAction.mutateAsync({
      workspaceId: reconcileExecutionWorkspaceId,
      mode: "forward",
    });
  }, [
    reconcileExecutionWorkspaceId,
    reconcileRecoveryAction.mutateAsync,
    pushToast,
  ]);
  const handleBreakGlassOverrideRecoveryAction = useCallback(
    (reason: string) => {
      if (!reconcileExecutionWorkspaceId) {
        pushToast({
          title: "Reconcile failed",
          body: "This task has no execution workspace to reconcile.",
          tone: "error",
        });
        return;
      }
      void reconcileRecoveryAction.mutateAsync({
        workspaceId: reconcileExecutionWorkspaceId,
        mode: "override",
        reason,
      });
    },
    [
      reconcileExecutionWorkspaceId,
      reconcileRecoveryAction.mutateAsync,
      pushToast,
    ],
  );
  // Repair action (workspace_validation, dirty divergence): quarantine the dirty worktree onto a
  // rescue branch and restore the recorded branch. Lossless — no reason required.
  const handleQuarantineRestoreRecoveryAction = useCallback(() => {
    if (!reconcileExecutionWorkspaceId) {
      pushToast({
        title: "Repair failed",
        body: "This task has no execution workspace to repair.",
        tone: "error",
      });
      return;
    }
    void reconcileRecoveryAction.mutateAsync({
      workspaceId: reconcileExecutionWorkspaceId,
      mode: "quarantine_restore",
    });
  }, [
    reconcileExecutionWorkspaceId,
    reconcileRecoveryAction.mutateAsync,
    pushToast,
  ]);

  const treePreviewAffectedIssues = useMemo(
    () =>
      (treeControlPreview?.issues ?? []).filter(
        (candidate) => !candidate.skipped,
      ),
    [treeControlPreview],
  );
  const activePauseHold = treeControlState?.activePauseHold ?? null;
  const activeRootPauseHoldsForDisplay = useMemo(
    () => (activePauseHold?.isRoot === true ? activeRootPauseHolds : []),
    [activePauseHold?.isRoot, activeRootPauseHolds],
  );
  const heldIssueIds = useMemo(() => {
    const ids = new Set<string>();
    for (const hold of activeRootPauseHoldsForDisplay) {
      for (const member of hold.members ?? []) {
        if (member.skipped) continue;
        ids.add(member.issueId);
      }
    }
    return ids;
  }, [activeRootPauseHoldsForDisplay]);
  const mutedChildIssueIds = useMemo(() => {
    const ids = new Set<string>();
    for (const child of childIssues) {
      if (heldIssueIds.has(child.id)) ids.add(child.id);
    }
    return ids;
  }, [childIssues, heldIssueIds]);
  const childPauseBadgeById = useMemo(() => {
    const badges = new Map<string, string>();
    for (const child of childIssues) {
      if (!heldIssueIds.has(child.id)) continue;
      badges.set(child.id, "Paused");
    }
    return badges;
  }, [childIssues, heldIssueIds]);
  const activePauseHoldRoot = useMemo(() => {
    if (!activePauseHold) return null;
    if (activePauseHold.rootIssueId === issue?.id) return issue ?? null;
    return (
      issue?.ancestors?.find(
        (ancestor) => ancestor.id === activePauseHold.rootIssueId,
      ) ?? null
    );
  }, [activePauseHold, issue]);

  // The loaded task stays on screen while a refetch fails (the connection
  // banner explains the outage); the skeleton covers an outage before the
  // first load; only a real failure replaces the pane.
  if (
    (!issue && !accessError && (isLoading || coreIssueQuery.isPending || coreIssueView.kind === "reconnecting")) ||
    (issueView.kind === "reconnecting" && (!issue || (isPlaceholderData && !coreIssueQuery.data)))
  )
    return <IssueDetailLoadingState headerSeed={issueHeaderSeed} />;
  if (!issue || (issueView.kind === "error" && isPlaceholderData && !coreIssueQuery.data)) {
    const pageError = accessError ?? error ?? coreIssueQuery.error;
    if (pageError) {
      return (
        <QueryErrorState
          size="page"
          error={pageError}
          action="load this task"
          onRetry={coreIssueQuery.error ? coreIssueView.retry : issueView.retry}
          retrying={issueView.isFetching || coreIssueView.isFetching}
        />
      );
    }
  }
  if (!issue) return null;
  // Do not expose a file chooser on the outgoing UUID/company/interface
  // branch: its input can be detached before the chosen file is returned.
  // Keep the existing metadata/header skeleton until the canonical view owns
  // the interaction; comments may then load without another route-key change.
  // Finishing presentation preferences must not detach an input the person
  // already opened in the loading header. Complete the handoff when that edit
  // saves or is left unchanged/cancelled; failed saves keep their editor.
  if (!taskRouteReady || !taskInterfaceSettingsLoaded || loadingTitleIssueId === issue.id)
    return (
      <IssueDetailLoadingState
        titleEditor={taskRouteReady && currentUserId && !issue.conversationAgentId ? (
          // The known account can edit the title without choosing a task
          // presentation before its workspace preference has loaded.
          <InlineEditor
            key={issue.id}
            value={issue.title}
            replayContent="work"
            onSave={(title) => updateIssue.mutateAsync({ title })}
            onEditingChange={handleLoadingTitleEditingChange}
            draftKey={`issue:${issue.id}:title`}
            readCurrentValue={() => readCurrentIssueText(issue, "title")}
            as="h2"
            className="text-xl font-semibold leading-normal"
          />
        ) : undefined}
        headerSeed={
          loadedIssue
            ? readIssueDetailHeaderSeed(
                withIssueDetailHeaderSeed(null, loadedIssue),
              )
            : issueHeaderSeed
        }
      />
    );

  // Ancestors are returned oldest-first from the server (root at end, immediate parent at start)
  const ancestors = issue.ancestors ?? [];
  const legacyRecoverySourceIssue = (() => {
    if (
      issue.originKind !== "stranded_issue_recovery" &&
      issue.originKind !== "stale_active_run_evaluation"
    ) {
      return null;
    }
    const parent = ancestors.length > 0 ? ancestors[0] : null;
    if (!parent || isLockedIssueStub(parent)) return null;
    const ref = parent.identifier ?? parent.id;
    return {
      identifier: parent.identifier ?? null,
      title: parent.title ?? null,
      href: createIssueDetailPath(ref),
    };
  })();
  const handleFilePicked = async (evt: ChangeEvent<HTMLInputElement>) => {
    const files = evt.target.files;
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      if (isMarkdownFile(file)) {
        await importMarkdownDocument.mutateAsync(file);
      } else {
        await uploadAttachment.mutateAsync({ file, issueLevel: true });
      }
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleAttachmentDrop = async (evt: DragEvent<HTMLDivElement>) => {
    evt.preventDefault();
    setAttachmentDragActive(false);
    const files = evt.dataTransfer.files;
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      if (isMarkdownFile(file)) {
        await importMarkdownDocument.mutateAsync(file);
      } else {
        await uploadAttachment.mutateAsync({ file, issueLevel: true });
      }
    }
  };

  const hasAttachments = attachmentList.length > 0;
  const canShowSubtreeControls = canManageTreeControl && childIssues.length > 0;
  const canResumeSubtree =
    canShowSubtreeControls && activePauseHold?.isRoot === true;
  const canRestoreSubtree =
    canShowSubtreeControls && activeCancelHolds.length > 0;
  const isTerminalIssue =
    issue.status === "done" || issue.status === "cancelled";
  const isAgentOwnedNonTerminalIssue =
    Boolean(issue.assigneeAgentId) && !isTerminalIssue;
  const canPauseLeafWork =
    canManageTreeControl &&
    childIssues.length === 0 &&
    !activePauseHold &&
    !isTerminalIssue;
  const canResumeLeafWork =
    canManageTreeControl &&
    childIssues.length === 0 &&
    activePauseHold?.isRoot === true;
  const treeControlScope: "leaf" | "subtree" =
    childIssues.length === 0 ? "leaf" : "subtree";
  const previewAffectedIssueCount = treePreviewAffectedIssues.length;
  const previewAffectedAgentCount =
    treeControlPreview?.totals.affectedAgents ?? 0;
  const reopenComposerHint = closedIsolatedWorkspaceReopenPending
    ? "This issue's isolated workspace was archived. Your next comment or resume reopens it and rebuilds the worktree."
    : null;
  const composerHint = activePauseHold ? null : reopenComposerHint;
  const queuedCommentReason: "hold" | "active_run" | "other" = activePauseHold
    ? "hold"
    : "active_run";
  const canApplyTreeControl =
    Boolean(treeControlPreview) &&
    !treeControlPreviewLoading &&
    !treeControlPreviewError;
  const attachmentUploadButton = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        onChange={handleFilePicked}
        multiple
      />
      <Button
        variant="outline"
        size="sm"
        onClick={() => fileInputRef.current?.click()}
        disabled={
          uploadAttachment.isPending || importMarkdownDocument.isPending
        }
        className={cn(
          "shadow-none",
          attachmentDragActive && "border-primary bg-primary/5",
        )}
      >
        <Paperclip className="h-3.5 w-3.5 mr-1.5" />
        {uploadAttachment.isPending || importMarkdownDocument.isPending ? (
          "Uploading..."
        ) : (
          <>
            <span className="hidden sm:inline">Upload attachment</span>
            <span className="sm:hidden">Upload</span>
          </>
        )}
      </Button>
    </>
  );

  // Task Chat Redesign ("not sticky" header): the parent breadcrumb, the
  // title/badge block, and the plugin toolbars render INSIDE the thread's
  // scroll viewport, so they scroll away with the messages and the composer
  // stays near the viewport bottom. Flag OFF renders the same nodes in the
  // page flow, in their original order relative to the alert banners.
  const ancestorsNav =
    !streamlinedTaskDetailEnabled && ancestors.length > 0 ? (
      <nav
        className={cn(
          "flex items-center gap-1 text-xs text-muted-foreground flex-wrap",
          shellSectionClass,
        )}
      >
        {[...ancestors].reverse().map((ancestor, i) => (
          <span key={ancestor.id} className="flex items-center gap-1">
            {i > 0 && <ChevronRight className="h-3 w-3 shrink-0" />}
            {isLockedIssueStub(ancestor) ? <LockedIssueChip identifier={ancestor.identifier} /> : <Link
              to={createIssueDetailPath(ancestor.identifier ?? ancestor.id)}
              state={resolvedIssueDetailState ?? location.state}
              onClickCapture={() =>
                rememberIssueDetailLocationState(
                  ancestor.identifier ?? ancestor.id,
                  resolvedIssueDetailState ?? location.state,
                  location.search,
                )
              }
              className={cn("hover:text-foreground transition-colors truncate max-w-(--sz-200px)", ANALYTICS_WORK_CONTENT_CLASS)}
              title={ancestor.title}
            >
              {ancestor.title}
            </Link>}
          </span>
        ))}
        <ChevronRight className="h-3 w-3 shrink-0" />
        <span className={cn("text-foreground/60 truncate max-w-(--sz-200px)", ANALYTICS_WORK_CONTENT_CLASS)}>
          {issue.title}
        </span>
      </nav>
    ) : null;
  // Creation provenance ("Created from PAP-168 by Paperclip QA"). Distinct from
  // the parent chain above; the streamlined Tasks tab renders it instead.
  const createdFromNote =
    !streamlinedTaskDetailEnabled && issue.createdFrom ? (
      <IssueCreatedFromNote
        createdFrom={issue.createdFrom}
        issueLinkState={resolvedIssueDetailState ?? location.state}
        className={shellSectionClass}
      />
    ) : null;

  const originRoutineId = issueOriginRoutineId(issue);
  const issueStatusControl = (
    <StatusIcon
      {...taskStatusIconProps(issue)}
      size={proposedTaskHeader && !animateTaskHeader ? "md" : "lg"}
      blockerAttention={issue.blockerAttention}
      onChange={handleIssueStatusChange}
    />
  );

  const issueHeaderBlock = issue.conversationAgentId ? null : (
    <div
      ref={taskHeader?.source}
      data-testid="issue-detail-header"
      className={cn(
        streamlinedTaskDetailEnabled ? "relative space-y-2" : "space-y-3",
        shellSectionClass,
      )}
    >
      {streamlinedTaskDetailEnabled ? (
        <div
          className={cn(
            "flex min-w-0 items-start gap-2 md:items-center md:pr-8",
            !(isMobile && isFromInbox) ? "pr-16" : "pr-8",
          )}
        >
          {!proposedTaskHeader ? (
            <div className="hidden md:block">{issueStatusControl}</div>
          ) : null}
          <div
            data-slot="task-detail-title"
            className={cn("flex min-w-0 flex-1 gap-2", animateTaskHeader ? "items-start focus-within:visible" : "items-baseline")}
          >
            {animateTaskHeader && <span className="mt-1.5 flex shrink-0">{issueStatusControl}</span>}
            <InlineEditor
              value={issue.title}
              replayContent="work"
              onSave={(title) => updateIssue.mutateAsync({ title })}
              draftKey={`issue:${issue.id}:title`}
              readCurrentValue={() => readCurrentIssueText(issue, "title")}
              as="h2"
              className={cn(
                "min-w-0",
                proposedTaskHeader
                  ? detailTitleClassName("page")
                  : "text-xl font-semibold text-balance leading-normal",
              )}
            />
            {!proposedTaskHeader ? (
              <span
                data-slot="task-title-identifier"
                className="hidden shrink-0 font-mono text-sm text-muted-foreground md:inline"
              >
                {issue.identifier ?? issue.id.slice(0, 8)}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        data-slot={animateTaskHeader ? "task-detail-metadata" : undefined}
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-2",
          animateTaskHeader && "pl-7",
          streamlinedTaskDetailEnabled &&
            (proposedTaskHeader ? "gap-x-6 gap-y-2" : "gap-x-3 gap-y-2 md:gap-x-6 md:pl-7"),
        )}
      >
        {proposedTaskHeader ? (
          <div
            data-slot={animateTaskHeader ? "task-detail-identity" : undefined}
            className={cn("flex shrink-0 items-center", animateTaskHeader ? "gap-6" : "gap-2")}
          >
            {!animateTaskHeader && issueStatusControl}
            <span data-slot="task-title-identifier" className="font-mono text-sm text-muted-foreground">
              {issue.identifier ?? issue.id.slice(0, 8)}
            </span>
            {showLiveInBar && <TaskLiveBadge motionSafe />}
          </div>
        ) : null}
        {streamlinedTaskDetailEnabled && !proposedTaskHeader ? (
          <div className="md:hidden">{issueStatusControl}</div>
        ) : null}
        {streamlinedTaskDetailEnabled && !proposedTaskHeader ? (
          <span className="shrink-0 font-mono text-sm text-muted-foreground md:hidden">
            {issue.identifier ?? issue.id.slice(0, 8)}
          </span>
        ) : null}
        {!streamlinedTaskDetailEnabled ? issueStatusControl : null}
        {/* PAP-411: priority UI hidden behind SHOW_TASK_PRIORITY_UI. */}
        {SHOW_TASK_PRIORITY_UI && (
          <PriorityIcon
            priority={issue.priority}
            onChange={(priority) => updateIssue.mutate({ priority })}
          />
        )}
        {!streamlinedTaskDetailEnabled ? (
          <span className="shrink-0 font-mono text-sm text-muted-foreground">
            {issue.identifier ?? issue.id.slice(0, 8)}
          </span>
        ) : null}
        {headerWaiting ? (
          <span className="shrink-0" data-testid="issue-header-waiting">
            <AgentQueueWaitChip queue={headerAgentQueue} />
          </span>
        ) : hasLiveRuns && !showLiveInBar && (
          <TaskLiveBadge motionSafe={false} />
        )}

        {originRoutineId && (
          <Link
            to={routinePath(originRoutineId)}
            className={`inline-flex items-center gap-1 rounded-full ${uiStyle("bg-violet-500/10 border border-violet-500/30 px-2 py-0.5 text-(length:--text-nano) font-medium text-violet-600 dark:text-violet-400 shrink-0 hover:bg-violet-500/20", "bg-review-surface border border-review/30 px-2 py-0.5 text-(length:--text-nano) font-medium text-review shrink-0 hover:bg-review/15")} transition-colors`}
            title={`Routine execution from routine ${originRoutineId}`}
          >
            <Repeat className="h-3 w-3" />
            Routine
          </Link>
        )}

        {issue.originKind === "task_watchdog" ? (
          <Badge
            variant="outline"
            className={uiStyle("border-sky-500/40 bg-sky-500/10 text-(length:--text-nano) text-sky-700 dark:text-sky-300", "border-info/30 bg-info-surface text-(length:--text-nano) text-info")}
            title="This task is a generated watchdog task. It verifies whether stopped work in the watched task tree is legitimate."
          >
            <ScanEye className="h-3 w-3" />
            Watchdog
          </Badge>
        ) : null}

        {/* Task Chat Redesign: no mode chip in the header — mode is a
              per-request choice made in the composer, and each agent reply
              carries its own mode chip; a header chip would misread as a
              task-global setting. Flag OFF keeps the legacy badge. */}
        {!taskChatShellEnabled &&
        (issue.workMode === "ask" || issue.workMode === "planning")
          ? (() => {
              const workModeMeta = workModeMetaFor(issue.workMode);
              const WorkModeIcon = workModeMeta.icon;
              return (
                <Badge
                  variant="outline"
                  className={cn(
                    "text-(length:--text-nano)",
                    workModeMeta.classes.badge,
                  )}
                  title={`This task is in ${workModeMeta.label.toLowerCase()}.`}
                >
                  <WorkModeIcon className="h-3 w-3" aria-hidden />
                  {workModeMeta.label}
                </Badge>
              );
            })()
          : null}

        {hasAssignedBacklogBlocker(issue.blockedBy) ? (
          <Badge
            variant="outline"
            data-testid="issue-detail-parked-blocker"
            className={uiStyle("border-amber-500/60 bg-amber-500/15 text-(length:--text-nano) text-amber-700 dark:text-amber-300", "border-warning/30 bg-warning-surface text-(length:--text-nano) text-warning")}
            title="Blocked by parked work — at least one assigned blocker is in backlog and will not wake its assignee."
          >
            <Flag className="h-3 w-3" />
            Blocked by parked work
          </Badge>
        ) : null}

        {/* Project reads as a tile plus a name, matching the project rows in
              the sidebar and the Projects list rather than a bare outline
              glyph. The tile stays neutral here on purpose: the eyebrow already
              carries the status glyph's colour, and a second tinted swatch
              beside it competes with the one signal that means something.
              Project colour still identifies the project on project-native
              surfaces. */}
        {issue.projectId ? (
          <Link
            to={`/projects/${issue.projectId}`}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors rounded px-1 -mx-1 py-0.5 min-w-0"
          >
            <ProjectTile
              size="xs"
              icon={resolvedProject?.icon ?? issue.project?.icon}
            />
            <span className="truncate">
              {resolvedProject?.name ??
                issue.project?.name ??
                issue.projectId.slice(0, 8)}
            </span>
          </Link>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground opacity-50 px-1 -mx-1 py-0.5">
            <ProjectTile size="xs" />
            No project
          </span>
        )}

        <IssueAttributionByline
          issue={issue}
          agentMap={agentMap}
          userProfileMap={userProfileMap}
          userLabelMap={userLabelMap}
        />

        {!streamlinedTaskDetailEnabled && (issue.labels ?? []).length > 0 && (
          <div className="hidden sm:flex items-center gap-1">
            {(issue.labels ?? []).slice(0, 4).map((label) => (
              <Badge
                variant="outline"
                key={label.id}
                className="text-(length:--text-nano)"
                style={{
                  borderColor: label.color,
                  color: pickTextColorForPillBg(label.color, 0.12),
                  backgroundColor: `${label.color}1f`,
                }}
              >
                {label.name}
              </Badge>
            ))}
            {(issue.labels ?? []).length > 4 && (
              <span className="text-(length:--text-nano) text-muted-foreground">
                +{(issue.labels ?? []).length - 4}
              </span>
            )}
          </div>
        )}

        {!streamlinedTaskDetailEnabled && !(isMobile && isFromInbox) && (
          <div className="ml-auto flex items-center gap-0.5 md:hidden shrink-0">
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={copyIssueToClipboard}
              title="Copy task as markdown"
            >
              {copied ? (
                <Check className={uiStyle("h-4 w-4 text-green-500", "h-4 w-4 text-success")} />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => setMobilePropsOpen(true)}
              title="Properties"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </Button>
          </div>
        )}

        <div className="hidden md:flex items-center md:ml-auto shrink-0">
          {!streamlinedTaskDetailEnabled && canArchiveFromInbox && (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                if (!archivePending && issue?.id)
                  archiveFromInbox.mutate(issue.id);
              }}
              disabled={archivePending}
              title="Archive from inbox"
              aria-label="Archive from inbox"
            >
              <Archive className="h-4 w-4" />
            </Button>
          )}
          {fileViewerEnabled ? (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                if (isEmbeddedPanel) {
                  embeddedPanelRef.current?.onOpenPanelView({
                    kind: "files-browser",
                    label: "Files",
                    query: null,
                    folderPath: null,
                    projectId: null,
                    workspaceId: null,
                  });
                  return;
                }
                setFileViewerPromptOpen(true);
              }}
              title="Open file... (g f)"
              aria-label="Open file in this issue"
            >
              <FileCode2 className="h-4 w-4" />
            </Button>
          ) : null}
          {!streamlinedTaskDetailEnabled ? (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={copyIssueToClipboard}
              title="Copy task as markdown"
            >
              {copied ? (
                <Check className={uiStyle("h-4 w-4 text-green-500", "h-4 w-4 text-success")} />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </Button>
          ) : null}
          {!streamlinedTaskDetailEnabled &&
          !taskChatShellEnabled &&
          (!panelVisible || suppressPanelUntilPlan) ? (
            <TooltipProvider>
              <SidePanelToggleButton
                open={false}
                onToggle={openTaskSidePanel}
                shortcut="]"
                className="shrink-0"
              />
            </TooltipProvider>
          ) : null}
        </div>
        <div
          data-slot="task-title-actions"
          className={cn(
            "flex shrink-0 items-center gap-0.5",
            streamlinedTaskDetailEnabled
              ? "absolute right-0 top-0 h-7"
              : isMobile && isFromInbox
                ? "ml-auto md:ml-0"
                : undefined,
          )}
        >
          {streamlinedTaskDetailEnabled && !isEmbeddedPanel && !(isMobile && isFromInbox) ? (
            <Button
              variant="ghost"
              size="icon-xs"
              className="md:hidden shrink-0"
              onClick={() => setMobilePropsOpen(true)}
              aria-label="Properties"
              title="Properties"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </Button>
          ) : null}
          <IssueTimersHeaderPill issueId={issue.id} />
          <IssuePrivacyActions
                issue={issue}
                companyId={issue.companyId}
                canManage={canManagePrivacy}
                closeMenu={() => setMoreOpen(false)}
                implicitPrincipals={privacyImplicitPrincipals}
>
                {(privacyMenuItems) => (
            <Popover open={moreOpen} onOpenChange={setMoreOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0"
                  aria-label="More task actions"
                  title="More task actions"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setMoreOpen(true);
                    }
                  }}
                >
                  <MoreHorizontal className={proposedTaskHeader ? "h-3 w-3" : "h-4 w-4"} />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-52 p-1" align="end">
                {taskChatShellEnabled && !historyExpanded ? (
                  <button
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent/50"
                    onClick={() => {
                      expandHistory();
                      setMoreOpen(false);
                    }}
                  >
                    <ActivityIcon className="h-3 w-3" />
                    Show task activity
                  </button>
                ) : null}
                {streamlinedTaskDetailEnabled ? (
                  <>
                    <button
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent/50"
                      onClick={() => {
                        openNewSubIssue();
                        setMoreOpen(false);
                      }}
                    >
                      <Plus className="h-3 w-3" />
                      Add subtask
                    </button>
                    <button
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent/50"
                      onClick={() => {
                        void copyIssueToClipboard();
                        setMoreOpen(false);
                      }}
                    >
                      {copied ? (
                        <Check className="h-3 w-3" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      Copy as markdown
                    </button>
                    {canArchiveFromInbox ? (
                      <button
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent/50 disabled:opacity-50"
                        disabled={archivePending}
                        onClick={() => {
                          if (!archivePending && issue?.id)
                            archiveFromInbox.mutate(issue.id);
                          setMoreOpen(false);
                        }}
                      >
                        <Archive className="h-3 w-3" />
                        Archive from inbox
                      </button>
                    ) : null}
                  </>
                ) : null}
                {privacyMenuItems}
                <TaskTreeControlMenuItems
                  scope={treeControlScope}
                  canPause={
                    canPauseLeafWork ||
                    (canShowSubtreeControls &&
                      !activePauseHold &&
                      !isTerminalIssue)
                  }
                  canResume={canResumeLeafWork || canResumeSubtree}
                  canCancel={canShowSubtreeControls}
                  canRestore={canRestoreSubtree}
                  pending={executeTreeControl.isPending}
                  onPause={() => {
                    executeTreeControl.mutate({
                      mode: "pause",
                      scope: treeControlScope,
                    });
                    setMoreOpen(false);
                  }}
                  onResume={() => {
                    executeTreeControl.reset();
                    setTreeControlMode("resume");
                    setTreeControlWakeAgentsOnResume(
                      isAgentOwnedNonTerminalIssue || canShowSubtreeControls,
                    );
                    setTreeControlOpen(true);
                    setMoreOpen(false);
                  }}
                  onCancel={() => {
                    executeTreeControl.reset();
                    setTreeControlMode("cancel");
                    setTreeControlOpen(true);
                    setMoreOpen(false);
                  }}
                  onRestore={() => {
                    executeTreeControl.reset();
                    setTreeControlMode("restore");
                    setTreeControlWakeAgentsOnResume(false);
                    setTreeControlOpen(true);
                    setMoreOpen(false);
                  }}
                />
                <button
                  className="flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 text-destructive"
                  onClick={() => {
                    updateIssue.mutate(
                      { hiddenAt: new Date().toISOString() },
                      {
                        onSuccess: () => {
                          if (isEmbeddedPanel) {
                            embeddedPanelRef.current?.onTaskHidden?.();
                            return;
                          }
                          navigate("/issues/all");
                        },
                      },
                    );
                    setMoreOpen(false);
                  }}
                >
                  <EyeOff className="h-3 w-3" />
                  Hide this task
                </button>
              </PopoverContent>
            </Popover>
                )}
              </IssuePrivacyActions>
        </div>
      </div>

      {!streamlinedTaskDetailEnabled ? (
        <InlineEditor
          value={issue.title}
          replayContent="work"
          onSave={(title) => updateIssue.mutateAsync({ title })}
          draftKey={`issue:${issue.id}:title`}
          readCurrentValue={() => readCurrentIssueText(issue, "title")}
          as="h2"
          className={
            taskChatShellEnabled
              ? "text-base font-semibold"
              : "text-xl font-bold"
          }
        />
      ) : null}

      {taskChatShellEnabled && !streamlinedTaskDetailEnabled
        ? subTasksTree
        : null}

      {hasVisibleMonitorSurface(issue, hasLiveRuns) ? (
        <Suspense fallback={null}>
          <LazyIssueMonitorBanner
            key={issue.id}
            hasActiveRun={hasLiveRuns}
            onCancelMonitor={() => cancelIssueMonitor.mutateAsync()}
            issue={issue}
            workProducts={workProducts}
            checkError={checkIssueMonitorNow.error ? describeError(checkIssueMonitorNow.error, { action: "check the monitor" }).body : null}
            onCheckNow={(source) => checkIssueMonitorNow.mutate(source)}
            checkingNow={checkIssueMonitorNow.isPending}
          />
        </Suspense>
      ) : null}

      {taskChatShellEnabled ? null : (
        <>
          <InlineEditor
            value={issue.description ?? ""}
            onSave={(description) => updateIssue.mutateAsync({ description })}
            draftKey={`issue:${issue.id}:description`}
            readCurrentValue={() => readCurrentIssueText(issue, "description")}
            as="p"
            className="text-sm leading-7 text-foreground"
            placeholder="Add a description..."
            multiline
            foldable
            replayContent="work"
            mentions={mentionOptions}
            externalReferences={
              externalObjectsState.isEnabled
                ? externalObjectsState.markdownReferences
                : undefined
            }
            imageUploadHandler={async (file) => {
              const attachment = await uploadAttachment.mutateAsync({ file, issueLevel: true });
              return attachment.contentPath;
            }}
            onDropFile={async (file) => {
              await uploadAttachment.mutateAsync({ file, issueLevel: true });
            }}
          />
          <Suspense fallback={null}>
            <LazyStandaloneSchemaBlockList
              markdown={issue.description}
              schemaBlocks={issue.schemaBlocks}
            />
          </Suspense>
        </>
      )}
    </div>
  );

  const pluginOutletsBlock = (
    <>
      <PluginSlotOutlet
        slotTypes={["toolbarButton", "contextMenuItem"]}
        entityType="issue"
        context={{
          companyId: issue.companyId,
          projectId: issue.projectId ?? null,
          entityId: issue.id,
          entityType: "issue",
        }}
        className={cn("flex flex-wrap gap-2", shellSectionClass)}
        itemClassName="inline-flex"
        missingBehavior="placeholder"
      />

      <PluginLauncherOutlet
        placementZones={["toolbarButton"]}
        entityType="issue"
        context={{
          companyId: issue.companyId,
          projectId: issue.projectId ?? null,
          entityId: issue.id,
          entityType: "issue",
        }}
        className={cn("flex flex-wrap gap-2", shellSectionClass)}
        itemClassName="inline-flex"
      />

      <PluginSlotOutlet
        slotTypes={["taskDetailView"]}
        entityType="issue"
        context={{
          companyId: issue.companyId,
          projectId: issue.projectId ?? null,
          entityId: issue.id,
          entityType: "issue",
        }}
        className={cn("space-y-3", shellSectionClass)}
        itemClassName="rounded-lg border border-border p-3"
        missingBehavior="placeholder"
      />
    </>
  );

  const isInternalConversationTask = Boolean(conversation || issue.conversationAgentId);
  const isNonChannelSystemOrigin =
    issue.originKind === "routine_execution" ||
    issue.originKind === "onboarding_chat" ||
    issue.originKind === "onboarding_first_task" ||
    issue.originKind === "task_watchdog";
  const emailChannelDisabled =
    isInternalConversationTask ||
    isNonChannelSystemOrigin ||
    (issue.externalChannelBinding != null && issue.externalChannelBinding.provider !== "agentmail");

  const externallyConnectedBanner = (
    <Suspense fallback={null}>
      <LazyExternallyConnectedTaskBanner
        className={cn(shellSectionClass, !(taskChatShellEnabled && isMobile) && "mt-3")}
        key={issue.id}
        assigneeAgentId={issue.assigneeAgentId}
        attachments={attachments ?? []}
        companyId={issue.companyId}
        composerDraftRef={externalComposerDraftRef}
        issueId={issue.id}
        issueCacheRefs={issueCacheRefs}
        skipExternalBinding={isInternalConversationTask}
      />
    </Suspense>
  );

  const taskChatThreadHeader = taskChatShellEnabled ? (
    <>
      {isMobile ? externallyConnectedBanner : null}
      {ancestorsNav}
      {createdFromNote}
      {issueHeaderBlock}
      <Suspense fallback={null}>
        <LazyTaskDecisionRecord companyId={issue.companyId} issueId={issue.id} viewerId={currentUserId} agentMap={agentMap} />
      </Suspense>
      {pluginOutletsBlock}
    </>
  ) : undefined;

  const chatReadSource =
    conversation?.issue && conversation.issue.id === issue.id ? conversation.issue : issue;
  const chatIsUnreadForMe = chatReadSource.isUnreadForMe ?? issue.isUnreadForMe;
  const rawTouchAt = chatReadSource.myLastTouchAt ?? issue.myLastTouchAt ?? null;
  const rawExternalAt = chatReadSource.lastExternalCommentAt ?? issue.lastExternalCommentAt ?? null;
  const chatInitialLastReadAt = (() => {
    if (chatIsUnreadForMe !== false) return rawTouchAt;
    const touchMs = rawTouchAt ? new Date(rawTouchAt).getTime() : -Infinity;
    const extMs = rawExternalAt ? new Date(rawExternalAt).getTime() : -Infinity;
    if (Number.isFinite(extMs) && extMs > touchMs) return rawExternalAt;
    return rawTouchAt ?? rawExternalAt;
  })();

  return (
    <FileViewerProvider
      issueId={conversation && !conversation.issue ? "" : issue.id}
      enabled={fileViewerEnabled}
      embeddedHandler={embeddedFileViewerHandler}
      onOpen={takePage}
    >
      <AgentChatReadProvider
        issueId={issue.conversationAgentId && issue.conversationUserId === (currentUserId ?? "local-board") && (!conversation || conversation.issue) ? issue.id : undefined}
        companyId={issue.companyId}
        userId={currentUserId}
        isUnreadForMe={chatIsUnreadForMe}
        initialLastReadAt={chatInitialLastReadAt}
      >
      <TaskPanelPeekContext.Provider value={pageTaskPeek}><TaskRecordPanelContext.Provider value={taskChatShellEnabled ? handleOpenRecordInPanel : null}><TextAttachmentContext.Provider value={taskChatShellEnabled ? handleOpenTextAttachment : null}><IssueGalleryContext.Provider value={openIssueGallery}>
        <div
          ref={isEmbeddedPanel ? embeddedRootRef : bindTaskViewport}
          data-task-chat-shell={taskChatShellEnabled ? "" : undefined}
          data-classic-task-shell={!isMobile && !taskChatShellEnabled && resolvedDetailTab === "chat" ? "" : undefined}
          className={
            taskChatShellEnabled
              ? // Fill main exactly so the outer page never scrolls — the
                  // thread's own viewport is the only scroll surface.
                  // Keep status banners close to the transcript. A full section
                  // gap here shortens the pinned message viewport enough to
                  // leave its first visible bubble sliced at the top edge.
                  "flex h-full min-h-0 w-full flex-col gap-3"
              : "max-w-3xl space-y-6"
          }
        >
          {error && coreIssueQuery.data && !isTransientError(error) ? (
            <div className={cn("pt-4", shellSectionClass)}>
              <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/10 p-4 text-sm text-foreground">
                <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
                <span className="min-w-0 flex-1">Some task details could not be loaded.</span>
                <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => void refetchIssueDetail()}>Retry</Button>
              </div>
            </div>
          ) : null}
          {/* Parent chain breadcrumb (redesign: rendered inside the thread viewport) */}
          {taskChatShellEnabled ? null : ancestorsNav}
          {taskChatShellEnabled ? null : createdFromNote}

          {taskChatShellEnabled && isMobile ? null : externallyConnectedBanner}

          {resolvedDetailTab === "chat" &&
            issue.activeRecoveryAction &&
            !isWorkspaceExportRecoverySuperseded(issue.activeRecoveryAction, {
              issueStatus: issue.status,
              hasLiveRuns,
              liveRunIds: selectCurrentLiveRunIds({
                liveRunIds: liveRunSummary.runIds,
                activeRunIds: activeRunSummary.runIds,
                hasActiveRun: resolvedHasActiveRun,
                executionRunId: issue.executionRunId,
              }),
              executionRunId: issue.executionRunId,
              retryOptimistic: taskRetry.optimistic,
            }) && (
            <Suspense fallback={null}>
              <LazyWorkspaceExportRecovery key={`workspace-export:${issue.activeRecoveryAction.id}`}
                className={shellSectionClass}
                issueId={issue.id} companyId={issue.companyId}
                showStatus={!issue.interruption && !issue.executionBlocker?.workspaceRecovery}
                onRecoveryControlChange={setRetainedRecoveryOwnsRetry}
                action={issue.activeRecoveryAction} />
            </Suspense>
          )}
          {resolvedDetailTab === "chat" && (
            <Suspense fallback={null}>
              <LazyExecutionBlockerNotice className={shellSectionClass} presentation={issue.interruption} blockers={issue.blockedBy}
                issueId={issue.id} companyId={issue.companyId} agentName={agentMap.get(issue.assigneeAgentId ?? "")?.name}
                agentConfigHref={issue.assigneeAgentId && agentMap.get(issue.assigneeAgentId) ? agentDetailHref(agentRouteRef(agentMap.get(issue.assigneeAgentId)!), "runtime") : undefined}
                preconfiguredHome={agentMap.get(issue.assigneeAgentId ?? "")?.adapterConfig?.homeMode === "preconfigured"} projectName={issue.project?.name}
                canRetry={canResolveBoardRecoveryAction && !(issue.executionBlocker?.workspaceRepairRequired
                  && isRetainedWorkspaceExportCause(issue.executionBlocker.cause) && retainedRecoveryOwnsRetry)} onRetry={taskRetry.retry}
                optimistic={taskRetry.optimistic} takingLonger={taskRetry.takingLonger} error={taskRetry.error} />
            </Suspense>
          )}

          {issue.status === "in_review" && issue.externalConversationState === "waiting" && (
            <p role="status" className="text-sm text-muted-foreground">Reply sent. Send a message to continue.</p>
          )}

          {issue.hiddenAt && (
            <div
              className={cn(
                "flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive",
                shellSectionClass,
                taskChatShellEnabled && (isMobile ? "mt-4" : "mt-3"),
              )}
            >
              <EyeOff className="h-4 w-4 shrink-0" />
              This task is hidden
            </div>
          )}
          {treeControlWakeWarning ? (
            <div className={cn("pt-4", shellSectionClass)}>
              <div
                role="alert"
                className="flex items-center gap-3 rounded-lg border border-warning/25 bg-warning-surface p-4 text-sm text-foreground"
              >
                <AlertTriangle className="size-5 shrink-0 text-warning" aria-hidden="true" />
                <span className="min-w-0 flex-1">{treeControlWakeWarning}</span>
              </div>
            </div>
          ) : null}
          {executeTreeControl.error &&
            !treeControlOpen &&
            executeTreeControl.variables?.feedback !== "composer" && (
              <div className={cn("pt-4", shellSectionClass)}>
                <div
                  role="alert"
                  className="flex items-center gap-3 rounded-lg border border-destructive/25 bg-destructive/10 p-4 text-sm text-foreground"
                >
                  <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
                  <span className="min-w-0 flex-1">{describeError(executeTreeControl.error).body}</span>
                </div>
              </div>
            )}

          {taskChatShellEnabled ? null : issueHeaderBlock}
          {taskChatShellEnabled ? null : (
            <Suspense fallback={null}>
              <LazyTaskDecisionRecord companyId={issue.companyId} issueId={issue.id} viewerId={currentUserId} agentMap={agentMap} />
            </Suspense>
          )}

          {taskChatShellEnabled ? null : pluginOutletsBlock}

          {taskChatShellEnabled ? null : showRichSubIssuesSection ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium text-muted-foreground">
                  Sub-tasks
                </h3>
              </div>
              <Suspense fallback={null}>
                <LazyIssuesList
                  issues={childIssues}
                  isLoading={childIssuesLoading}
                  agents={agents}
                  projects={projects}
                  liveIssueIds={liveIssueIds}
                  mutedIssueIds={mutedChildIssueIds}
                  issueBadgeById={childPauseBadgeById}
                  projectId={issue.projectId ?? undefined}
                  viewStateKey={`paperclip:issue-detail:${issue.id}:subissues-view`}
                  issueLinkState={resolvedIssueDetailState ?? location.state}
                  searchFilters={{
                    descendantOf: issue.id,
                    includeBlockedBy: true,
                  }}
                  searchWithinLoadedIssues
                  baseCreateIssueDefaults={buildSubIssueDefaultsForViewer(
                    issue,
                    currentUserId,
                  )}
                  createIssueLabel="Sub-task"
                  showChecklist
                  showProgressSummary
                  parentIssueIdForCostSummary={issue.id}
                  onUpdateIssue={handleChildIssueUpdate}
                />
              </Suspense>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
              <Button
                variant="outline"
                size="sm"
                onClick={openNewSubIssue}
                className="shrink-0 shadow-none"
              >
                <Plus className="mr-1.5 h-3.5 w-3.5" />
                New Sub-task
              </Button>
            </div>
          )}

          {!taskChatShellEnabled && showPlanDecompositionsSection ? (
            <Suspense fallback={null}>
              <LazyIssuePlanDecompositionsSection
                issueId={issue.id}
                issueIdentifier={issue.identifier}
                agentMap={agentMap}
              />
            </Suspense>
          ) : null}

          {/* Flag ON: attachments/work products/workspace live in the properties
          pane (Artifacts tab) — the center column belongs to the thread. */}
          {taskChatShellEnabled ? null : (
            <Suspense fallback={null}>
              <LazyIssueDocumentsSection
                {...taskDocumentEditor}
                issue={issue}
                canDeleteDocuments={Boolean(session?.user?.id)}
                canManageDocumentLocks={Boolean(session?.user?.id)}
                extraActions={!hasAttachments ? attachmentUploadButton : null}
              />
            </Suspense>
          )}

          {taskChatShellEnabled ? null : (
            <Suspense fallback={null}>
              <LazyIssueOutputSection
                workProducts={workProducts}
                onMediaClick={(item) => {
                  const meta = item.metadata;
                  if (!meta) return;
                  const idx = mediaGalleryItems.findIndex(
                    (galleryItem) =>
                      galleryItem.contentPath === meta.contentPath ||
                      galleryItem.id === `work-product-${item.id}` ||
                      galleryItem.id === meta.attachmentId,
                  );
                  setGalleryIndex(idx >= 0 ? idx : 0);
                  setGalleryOpen(true);
                }}
              />
            </Suspense>
          )}

          {taskChatShellEnabled ? null : attachmentsInitialLoading ? (
            <IssueSectionSkeleton titleWidth="w-24" rows={2} />
          ) : hasAttachments ? (
            <Suspense fallback={null}>
              <LazyIssueAttachmentsSection
                attachments={attachmentList}
                uploadButton={attachmentUploadButton}
                error={attachmentError}
                dragActive={attachmentDragActive}
                deletePending={deleteAttachment.isPending}
                onDelete={(attachmentId) => deleteAttachment.mutate(attachmentId)}
                onImageClick={(attachment) => {
                  const idx = mediaGalleryItems.findIndex(
                    (a) => a.id === attachment.id,
                  );
                  setGalleryIndex(idx >= 0 ? idx : 0);
                  setGalleryOpen(true);
                }}
                onDragEnter={(evt) => {
                  evt.preventDefault();
                  setAttachmentDragActive(true);
                }}
                onDragOver={(evt) => {
                  evt.preventDefault();
                  setAttachmentDragActive(true);
                }}
                onDragLeave={(evt) => {
                  if (
                    evt.currentTarget.contains(evt.relatedTarget as Node | null)
                  )
                    return;
                  setAttachmentDragActive(false);
                }}
                onDrop={(evt) => void handleAttachmentDrop(evt)}
              />
            </Suspense>
          ) : null}

          {galleryOpen ? (
            <Suspense fallback={null}>
              <LazyImageGalleryModal
                items={mediaGalleryItems}
                initialIndex={galleryIndex}
                open={galleryOpen}
                onOpenChange={setGalleryOpen}
              />
            </Suspense>
          ) : null}

          {taskChatShellEnabled ? null : (
            <Suspense fallback={null}>
              <LazyIssueWorkspaceCard
                issue={issue}
                project={resolvedProject}
                onUpdate={(data) => updateIssue.mutate(data)}
                onBrowseFiles={
                  fileViewerEnabled
                    ? () => {
                        if (isEmbeddedPanel) {
                          embeddedPanelRef.current?.onOpenPanelView({
                            kind: "files-browser",
                            label: "Files",
                            query: null,
                            folderPath: null,
                            projectId: null,
                            workspaceId: null,
                          });
                          return;
                        }
                        setFileViewerPromptOpen(true);
                      }
                    : undefined
                }
                onOpenFileByPath={
                  fileViewerEnabled
                    ? () => {
                        if (isEmbeddedPanel) {
                          embeddedPanelRef.current?.onOpenPanelView({
                            kind: "files-browser",
                            label: "Files",
                            query: null,
                            folderPath: null,
                            projectId: null,
                            workspaceId: null,
                          });
                          return;
                        }
                        setFileViewerPromptOpen(true);
                      }
                    : undefined
                }
              />
            </Suspense>
          )}

          {!taskChatShellEnabled &&
            fileViewerEnabled &&
            issue.workProducts &&
            issue.workProducts.length > 0 &&
            (() => {
              const workProductsWithFileRefs = issue.workProducts
                .map((product) => ({
                  product,
                  fileRef: extractWorkspaceFileRefFromWorkProduct(product),
                }))
                .filter(({ fileRef }) => fileRef !== null);

              if (workProductsWithFileRefs.length === 0) return null;

              return (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-muted-foreground">
                      Artifacts
                    </h3>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {workProductsWithFileRefs.map(({ product, fileRef }) => (
                      <ArtifactFileChip
                        key={product.id}
                        workspaceFileRef={fileRef!}
                        title={product.title}
                      />
                    ))}
                  </div>
                </div>
              );
            })()}

          {taskChatShellEnabled ? null : (
            <Separator className={shellSectionClass} />
          )}

          <Tabs
            value={resolvedDetailTab}
            onValueChange={setDetailTab}
            className={
              taskChatShellEnabled
                ? "min-h-0 flex-1"
                : "space-y-3"
            }
          >
            {/* Redesign: the chat IS the page — the Chat/Activity/Related-work tab
            strip is hidden and the thread renders as the only surface. */}
            {taskChatShellEnabled ? null : (
              <TabsList
                variant="line"
                className={cn("w-full justify-start gap-1", shellSectionClass)}
              >
                <TabsTrigger value="chat" className="gap-1.5">
                  <MessageSquare className="h-3.5 w-3.5" />
                  Chat
                </TabsTrigger>
                <TabsTrigger value="activity" className="gap-1.5">
                  <ActivityIcon className="h-3.5 w-3.5" />
                  Activity
                </TabsTrigger>
                <TabsTrigger value="related-work" className="gap-1.5">
                  <ListTree className="h-3.5 w-3.5" />
                  Related work
                </TabsTrigger>
                {issuePluginTabItems.map((item) => (
                  <TabsTrigger key={item.value} value={item.value}>
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            )}

            {/* The chat shell keeps the page's responsive 16px/24px gutters so
            thread content and the composer do not touch either sidebar. */}
            <TabsContent
              data-testid="issue-detail-content"
              value="chat"
              className={
                taskChatShellEnabled
                  ? isMobile
                    ? streamlinedTaskDetailEnabled
                      ? "flex min-h-0 flex-1 flex-col"
                      : "-mx-4 flex min-h-0 flex-1 flex-col"
                    : streamlinedTaskDetailEnabled
                      ? "flex min-h-0 flex-col"
                      : "-mx-4 -mt-4 md:-mx-6 md:-mt-6 flex min-h-0 flex-col"
                  : undefined
              }
            >
              {resolvedDetailTab === "chat" ? (
                <WorkspaceBaseRefRecoveryProvider issue={issue} agentMap={agentMap} onRepaired={() => { invalidateIssueDetail(); invalidateIssueCollections(); }}
                  baseRefUnavailableReason={!canManageBoardRuntime ? "You don’t have permission to repair this task’s workspace." : null}
                  unavailableReason={!canResolveBoardRecoveryAction ? "You don’t have permission to retry this task."
                    : treeControlStateError ? "Couldn’t check whether this task is paused. Refresh to try again."
                    : activePauseHold ? "Resume the task before retrying."
                    : issue.project?.pausedAt ? "Resume the project before retrying."
                    : hasPendingInteraction ? "Respond to the pending question or confirmation before retrying." : null}>
                <DispositionRecoveryProvider value={{
                  issue,
                  agentMap,
                  hasPendingInteraction,
                  unavailableReason: boardAccess && !canResolveBoardRecoveryAction
                    ? "You don’t have permission to retry this recovery action."
                    : treeControlStateError
                    ? "Couldn’t check whether this task is paused. Refresh to try again."
                    : activePauseHold
                      ? "The task is paused. Resume it before retrying."
                      : issue.project?.pausedAt
                        ? "The project is paused. Resume it before retrying."
                        : null,
                  onRetry: (actionId) => retryDispositionRecovery.mutateAsync(actionId).then(() => undefined),
                }}>
                <Suspense fallback={null}>
                  <LazyNativeControllerContainmentRecovery key={`${issue.activeRecoveryAction?.id}:${JSON.stringify(issue.activeRecoveryAction?.evidence?.controllerAuthority)}`} issue={issue}
                    canManage={canConfirmOwnerStop} onRecorded={() => {
                      invalidateIssueCollections();
                      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId!) });
                      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(issueId!) });
                    }} />
                </Suspense>
                <PluginChatEmbedProvider
                  issue={issue}
                  issueQueryRef={issueId ?? issue.id}
                  enabled={taskChatShellEnabled && secondaryQueriesReady}
                  activeSidePanelPluginId={
                    isEmbeddedPanel
                      ? embeddedPanel?.activePluginPanelId ?? null
                      : (isMobile ? mobilePropsOpen : panelVisible) ? activeSidePanelPluginId : null
                  }
                  dockableSidePanelIds={dockablePluginPanelIds}
                  onDockToSidePanel={handleDockPluginPanelToSidePanel}
                  onReturnToChatFromSidePanel={handleReturnPluginPanelToChat}
                >
                <IssueDetailChatTab
                  embeddedPanel={isEmbeddedPanel}
                  startAtTitle={!isEmbeddedPanel && animateTaskHeader && navigationType === "PUSH" && !preferInboxHistoryBack &&
                    readIssueDetailHeaderSeed(location.state)?.id === issue.id}
                  executionBlocked={Boolean(issue.executionBlocker)}
                  interruption={issue.interruption}
                  retryPreparing={taskRetry.optimistic}
                  queryIssueId={issueId ?? issue.id}
                  hasLiveConnection={hasLiveConnection}
                  emailThreadEnabled={!emailChannelDisabled}
                  onOpenSkill={handleOpenSkill}
                  browsers={browserQuery.data}
                  onOpenBrowser={(id) => {
                    if (embeddedPanelRef.current) {
                      const browserIndex = (browserQuery.data ?? []).findIndex((b) => b.id === id || b.sessionId === id);
                      const browserLabel = browserIndex >= 0 && (browserQuery.data?.length ?? 0) > 1 ? `Browser ${browserIndex + 1}` : "Browser";
                      embeddedPanelRef.current.onOpenPanelView({ kind: "browser", browserId: id, label: browserLabel });
                      return;
                    }
                    setOpenBrowserId(id);
                    if (isMobile) setMobilePropsOpen(true);
                    else openTaskSidePanel();
                  }}
                  threadHeader={<>{taskChatThreadHeader}{!emailChannelDisabled && !issue.id.startsWith("chat:") && !(issue.externalChannelBinding != null && issue.externalChannelBinding.provider !== "agentmail") ? (
                    <Suspense fallback={null}>
                      <LazyEmailTaskActivity key={issue.id} companyId={issue.companyId} issueId={issue.id} externalChannelBinding={issue.externalChannelBinding} disabled={emailChannelDisabled} />
                    </Suspense>
                  ) : null}
                    {(childIssuesError || createdTasksQuery.isError) && (
                      <div className={cn("pt-4", shellSectionClass)}>
                        <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/10 p-4 text-sm text-foreground">
                          <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
                          <span className="min-w-0 flex-1">Could not load created tasks.</span>
                          <Button variant="outline" size="sm" className="shrink-0" onClick={() => {
                            void refetchChildIssues();
                            void createdTasksQuery.refetch();
                          }}>Retry</Button>
                        </div>
                      </div>
                    )}
                  </>}
                  issueBrief={
                    // Suppress the seeded-description bubble for the onboarding first
                    // task: its description is agent instructions, not something the
                    // user typed. The user lands on a seeded agent greeting instead.
                    taskChatShellEnabled && !issue.conversationAgentId &&
                    issue.originKind !== ONBOARDING_FIRST_TASK_ORIGIN_KIND
                      ? {
                          description: issue.description ?? "",
                          author: issue.createdByAgentId ? "agent" : "human",
                          authorName: issue.createdByAgentId
                            ? (agentMap.get(issue.createdByAgentId)?.name ??
                              "Agent")
                            : undefined,
                          agent: issue.createdByAgentId ? agentMap.get(issue.createdByAgentId) ?? { id: issue.createdByAgentId } : undefined,
                        agentIcon: issue.createdByAgentId
                            ? agentMap.get(issue.createdByAgentId)?.icon
                            : undefined,
                          createdAt: issue.createdAt,
                          onSave: (description) =>
                            updateIssue.mutateAsync({ description }),
                          mentions: mentionOptions,
                          schemaBlocks: issue.schemaBlocks,
                          externalReferences: externalObjectsState.isEnabled
                            ? externalObjectsState.markdownReferences
                            : undefined,
                          imageUploadHandler: async (file) => {
                            const attachment =
                              await uploadAttachment.mutateAsync({ file, issueLevel: true });
                            return attachment.contentPath;
                          },
                          onDropFile: async (file) => {
                            await uploadAttachment.mutateAsync({ file, issueLevel: true });
                          },
                        }
                      : undefined
                  }
                  issueId={conversation && !conversation.issue ? "" : issue.id}
                  companyId={issue.companyId}
                  projectId={issue.projectId ?? null}
                  issueStatus={issue.status}
                  issueAssigneeAgentId={issue.assigneeAgentId}
                  assigneeAdapterOverrides={issue.assigneeAdapterOverrides}
                  issueWorkMode={issue.workMode ?? "standard"}
                  executionRunId={issue.executionRunId ?? null}
                  blockedBy={issue.blockedBy ?? []}
                  liveIssueIds={liveIssueIds}
                  blockerAttention={issue.blockerAttention ?? null}
                  stalledDependencies={issue.stalledDependencies}
                  successfulRunHandoff={issue.successfulRunHandoff ?? null}
                  scheduledRetry={issue.scheduledRetry ?? null}
                  recoveryAction={issue.interruption?.responsibility === "system" || isPreviousServerStopCause(issue.activeRecoveryAction?.cause) ? null : issue.activeRecoveryAction ?? null}
                  onResolveRecoveryAction={handleResolveRecoveryAction}
                  onReissueIsolatedRecoveryAction={
                    handleReissueIsolatedRecoveryAction
                  }
                  reissueIsolatedRecoveryActionPending={
                    reissueIsolatedRecoveryAction.isPending
                  }
                  onReconcileForwardRecoveryAction={
                    handleReconcileForwardRecoveryAction
                  }
                  onBreakGlassOverrideRecoveryAction={
                    handleBreakGlassOverrideRecoveryAction
                  }
                  onQuarantineRestoreRecoveryAction={
                    handleQuarantineRestoreRecoveryAction
                  }
                  quarantineRestoreRecoveryActionPending={
                    reconcileRecoveryAction.isPending
                  }
                  canBreakGlassRecoveryAction={canManageBoardRuntime}
                  reconcileRecoveryActionPending={
                    reconcileRecoveryAction.isPending
                  }
                  canFalsePositiveRecoveryAction={canResolveBoardRecoveryAction}
                  legacyRecoverySourceIssue={legacyRecoverySourceIssue}
                  comments={threadComments}
                  commentsInitialLoading={historyExpanded ? commentsLoading : recentComments.isLoading}
                  historyExpanded={historyExpanded}
                  onExpandHistory={expandHistory}
                  hasEarlierMessages={recentComments.data?.hasMore ?? false}
                  preferImmediateReveal={
                    isEmbeddedPanel ||
                    location.key !== "default" ||
                    Boolean(
                      isConversationMode &&
                      issue?.id &&
                      hasFreshIssueChatFirstFrame(
                        queryClient,
                        [issue.id, issue.identifier].filter((ref): ref is string => Boolean(ref)),
                      ),
                    )
                  }
                  initialHistoryPending={linkedCommentPending}
                  initialMetadataPending={
                    interactionsLoading ||
                    attachmentsLoading ||
                    workProductsLoading
                  }
                  initialHistoryError={
                    (historyExpanded ? commentsError : recentComments.isError || linkedComment.isError) ||
                    interactionsError ||
                    attachmentsError ||
                    workProductsError
                  }
                  onRetryInitialHistory={() => {
                    void (historyExpanded ? refetchComments() : recentComments.refetch());
                    if (linkedCommentId && !historyExpanded) void linkedComment.refetch();
                    void refetchInteractions();
                    void refetchAttachments();
                    void refetchWorkProducts();
                  }}
                  locallyQueuedCommentRunIds={locallyQueuedCommentRunIds}
                  sentWhileIdleCommentIds={sentWhileIdleCommentIds}
                  sendingComments={optimisticComments}
                  interactions={interactions}
                  documents={issue.documentSummaries ?? []}
                  createdTasks={threadCreatedTasks}
                  workProducts={workProducts ?? issue.workProducts ?? []}
                  attachments={attachments ?? []}
                  hasOlderComments={paginatedConversation && !historyExpanded
                    ? (earlierChatComments.data ? earlierChatComments.hasNextPage : recentComments.data?.hasMore) ?? false
                    : hasOlderComments}
                  commentsOlderError={paginatedConversation && earlierChatComments.isError}
                  commentsLoadingOlder={paginatedConversation ? earlierChatComments.isFetching : commentsLoadingOlder}
                  onLoadOlderComments={loadOlderComments}
                  onRefreshLatestComments={refetchLatestComments}
                  composerRef={commentComposerRef}
                  composerAccessory={
                    <>
                      {pendingExecutionStage ? (
                        <Suspense fallback={null}>
                          <LazyExecutionStageDecisionCard
                            issue={issue}
                            currentUserId={currentUserId}
                            onSubmit={handleExecutionStageDecisionSubmit}
                            noteRef={executionStageDecisionNoteRef}
                            className="mb-2"
                          />
                        </Suspense>
                      ) : null}
                      {cloudTrial.llmBlocked && (issue?.companyId ?? selectedCompanyId) ? (
                        <TrialBlockedBannerSlot
                          companyId={issue?.companyId ?? selectedCompanyId ?? ""}
                          companyPrefix={
                            companies.find((c) => c.id === (issue?.companyId ?? selectedCompanyId))
                              ?.issuePrefix ?? null
                          }
                          gateReason={cloudTrial.gateReason}
                          heldIssues={cloudTrial.heldIssues}
                          canMigrate={cloudTrial.status?.canMigrate !== false}
                          onConnect={requestCloudTrialConnectModal}
                          className="mb-2"
                        />
                      ) : null}
                      {hasVisibleMonitorSurface(issue, hasLiveRuns) ? (
                        <Suspense fallback={null}>
                          <LazyIssueMonitorComposerStrip
                            issue={issue}
                            hasActiveRun={hasLiveRuns}
                            workProducts={workProducts}
                            checkError={checkIssueMonitorNow.error ? describeError(checkIssueMonitorNow.error, { action: "check the monitor" }).body : null}
                            onCheckNow={(source) => checkIssueMonitorNow.mutate(source)}
                            checkingNow={checkIssueMonitorNow.isPending}
                          />
                        </Suspense>
                      ) : null}
                    </>
                  }
                  footer={
                    !taskChatShellEnabled && siblingNavigation ? (
                      <Suspense fallback={null}>
                        <LazyIssueSiblingNavigation
                          navigation={siblingNavigation}
                          linkState={resolvedIssueDetailState ?? location.state}
                        />
                      </Suspense>
                    ) : null
                  }
                  feedbackVotes={feedbackVotes}
                  feedbackDataSharingPreference={feedbackDataSharingPreference}
                  feedbackTermsUrl={FEEDBACK_TERMS_URL}
                  agentMap={agentMap}
                  currentUserId={currentUserId}
                  userLabelMap={userLabelMap}
                  userProfileMap={userProfileMap}
                  draftKey={conversation?.projectId ? projectChatDraftKey({ companyId: issue.companyId, userId: currentUserId, projectId: conversation.projectId, recipient: `agent:${conversation.agent.id}` })
                    : conversationAgent ? `paperclip:agent-chat-draft:${issue.companyId}:${currentUserId}:${conversationAgent.id}` : `paperclip:issue-comment-draft:${issue.id}`}
                  reassignOptions={commentReassignOptions}
                  currentAssigneeValue={actualAssigneeValue}
                  suggestedAssigneeValue={suggestedAssigneeValue}
                  mentions={mentionOptions}
                  conversationMode={!!issue.conversationAgentId}
                  secondaryQueriesReady={isConversationMode ? secondaryQueriesReady : true}
                  onboardingAnalyticsUserId={conversation && session && productAnalyticsActive && issue.originKind === "onboarding_chat"
                    && issue.conversationUserId === session.session.userId ? session.session.userId : undefined}
                  composerPause={activePauseHold ? {
                    scope: activePauseHold.isRoot && childIssues.length === 0 ? "leaf" : "subtree",
                    pending: executeTreeControl.isPending && executeTreeControl.variables?.mode === "resume",
                    onResume: activePauseHold.isRoot && canManageTreeControl ? () => {
                      executeTreeControl.reset();
                      setTreeControlMode("resume");
                      setTreeControlWakeAgentsOnResume(isAgentOwnedNonTerminalIssue || canShowSubtreeControls);
                      setTreeControlOpen(true);
                    } : undefined,
                    resumeHref: !activePauseHold.isRoot ? createIssueDetailPath(activePauseHoldRoot?.identifier ?? activePauseHold.rootIssueId) : undefined,
                  } : null}
                  composerDisabledReason={
                    cloudTrial.llmBlocked
                      ? "Connect a model provider to send messages."
                      : treeControlStateError
                        ? "Couldn’t check whether this task is paused. Refresh to try again."
                        : null
                  }
                  composerHint={composerHint}
                  queuedCommentReason={queuedCommentReason}
                  onVote={handleCommentVote}
                  onAdd={handleChatAdd}
                  onImageUpload={handleCommentImageUpload}
                  onAttachImage={handleCommentAttachImage}
                  onInterruptQueued={handleInterruptQueuedRun}
                  onRemoveCommentFromCache={removeCommentFromCache}
                  onDeleteComment={(commentId) =>
                    deleteComment
                      .mutateAsync({ commentId })
                      .then(() => undefined)
                  }
                  onStopResponse={canManageTreeControl
                    ? (runId) => stopResponse.mutateAsync(runId)
                    : undefined}
                  onStopStartingResponse={canManageTreeControl
                    ? stopStartingResponse
                    : undefined}
                  stopResponsePending={stopResponse.isPending}
                  pauseWorkPending={
                    executeTreeControl.isPending &&
                    executeTreeControl.variables?.mode === "pause"
                  }
                  pauseWorkScope={treeControlScope}
                  onPauseWorkRun={
                    canManageTreeControl
                      ? (runId, feedback) =>
                          executeTreeControl
                            .mutateAsync({
                              mode: "pause",
                              feedback,
                              runId,
                              scope: treeControlScope,
                            })
                            .then(() => undefined)
                      : undefined
                  }
                  runFinalizationActions={runFinalizationActions}
                  onWorkModeChange={(nextMode) => {
                    const currentMode: IssueWorkMode =
                      issue.workMode ?? "standard";
                    if (currentMode === nextMode) return;
                    if (conversation && (!conversation.issue || pendingDraftWorkMode.current !== null)) { pendingDraftWorkMode.current = nextMode; setDraftWorkMode(nextMode); return; }
                    return updateIssue
                      .mutateAsync({ workMode: nextMode })
                      .then(() => undefined);
                  }}
                  onCancelQueued={handleCancelQueuedComment}
                  interruptingQueuedRunId={
                    interruptQueuedComment.isPending
                      ? (interruptQueuedComment.variables ?? null)
                      : null
                  }
                  pausingWorkRunId={
                    executeTreeControl.isPending &&
                    executeTreeControl.variables?.mode === "pause"
                      ? (executeTreeControl.variables?.runId ?? null)
                      : null
                  }
                  onImageClick={handleChatImageClick}
                  onAcceptInteraction={handleAcceptInteraction}
                  onRejectInteraction={handleRejectInteraction}
                  onSubmitInteractionAnswers={handleSubmitInteractionAnswers}
                  onCancelInteraction={handleCancelInteraction}
                  onSkipInteraction={handleSkipInteraction}
                  onDismissInteraction={async interaction => { await dismissInteraction.mutateAsync(interaction); }}
                  onSubmitInteractionVerdicts={handleSubmitInteractionVerdicts}
                  onSubmitInteractionDecision={handleSubmitInteractionDecision}
                  onAcceptRoutineTemplateOffer={handleAcceptRoutineTemplateOffer}
                  onDeclineRoutineTemplateOffer={handleDeclineRoutineTemplateOffer}
                  onUndoDeclineRoutineTemplateOffer={handleUndoDeclineRoutineTemplateOffer}
                  assigneeUserId={issue.assigneeUserId ?? null}
                  onResumeFromBacklog={
                    canResumeFromBacklog ? handleResumeFromBacklog : undefined
                  }
                  resumeFromBacklogPending={
                    updateIssue.isPending &&
                    updateIssue.variables?.status === "todo"
                  }
                  onResumeAssignee={
                    issue.assigneeAgentId ? handleResumeAssignee : undefined
                  }
                  resumeAssigneePending={resumeAssigneeAgent.isPending}
                  onTryAgainNoLiveExecutionPath={
                    issue.status === "blocked" && !issue.interruption && issue.activeRecoveryAction
                      ? handleTryAgainNoLiveExecutionPath
                      : undefined
                  }
                  tryAgainNoLiveExecutionPathPending={
                    resolveRecoveryAction.isPending &&
                    resolveRecoveryAction.variables?.sourceIssueStatus ===
                      "todo"
                  }
                  externalReferences={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.markdownReferences
                      : undefined
                  }
                />
                </PluginChatEmbedProvider>
                </DispositionRecoveryProvider>
                </WorkspaceBaseRefRecoveryProvider>
              ) : null}
            </TabsContent>

            <TabsContent value="activity" className={shellSectionClass}>
              {detailTab === "activity" ? (
                <IssueDetailActivityTab
                  issue={issue}
                  issueId={issue.id}
                  queryIssueId={issueId ?? issue.id}
                  companyId={issue.companyId}
                  issueStatus={issue.status}
                  childIssues={childIssues}
                  agentMap={agentMap}
                  hasLiveRuns={hasLiveRuns}
                  currentUserId={currentUserId}
                  userProfileMap={userProfileMap}
                  pendingApprovalAction={pendingApprovalAction}
                  handoffFocusSignal={handoffFocusSignal}
                  onApprovalAction={(approvalId, action) => {
                    approvalDecision.mutate({ approvalId, action });
                  }}
                  externalReferences={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.markdownReferences
                      : undefined
                  }
                />
              ) : null}
            </TabsContent>

            <TabsContent value="related-work" className={shellSectionClass}>
              <Suspense fallback={null}>
                <LazyIssueRelatedWorkPanel
                  relatedWork={issue.relatedWork}
                  externalObjectsEnabled={externalObjectsState.isEnabled}
                  externalObjects={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.groups
                      : undefined
                  }
                  externalObjectsLoading={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.isLoading
                      : undefined
                  }
                  externalObjectsError={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.isError
                      : undefined
                  }
                  onRetryExternalObjects={
                    externalObjectsState.isEnabled
                      ? externalObjectsState.refetch
                      : undefined
                  }
                />
              </Suspense>
            </TabsContent>

            {activePluginTab && (
              <TabsContent
                value={activePluginTab.value}
                className={shellSectionClass}
              >
                <PluginSlotMount
                  slot={activePluginTab.slot}
                  context={{
                    companyId: issue.companyId,
                    projectId: issue.projectId ?? null,
                    entityId: issue.id,
                    entityType: "issue",
                  }}
                  missingBehavior="placeholder"
                />
              </TabsContent>
            )}
          </Tabs>

          {treeControlOpen ? (
            <TaskTreeControlDialog
              open={treeControlOpen}
              onOpenChange={(open) => {
                setTreeControlOpen(open);
                if (!open) executeTreeControl.reset();
              }}
              mode={treeControlMode}
              scope={treeControlScope}
              affectedCount={previewAffectedIssueCount}
              affectedAgentCount={previewAffectedAgentCount}
              warnings={treeControlPreview?.warnings.map((warning) => warning.message)}
              loading={treeControlPreviewLoading}
              error={
                treeControlPreviewError
                  ? treeControlPreviewErrorCopy(treeControlPreviewError)
                  : executeTreeControl.error
                    ? describeError(executeTreeControl.error).body
                    : undefined
              }
              pending={executeTreeControl.isPending}
              valid={canApplyTreeControl}
              wakeAgents={treeControlWakeAgentsOnResume}
              onWakeAgentsChange={(wake) => {
                executeTreeControl.reset();
                setTreeControlWakeAgentsOnResume(wake);
              }}
              onRetry={() => {
                executeTreeControl.reset();
                void refetchTreeControlPreview();
              }}
              onApply={() =>
                executeTreeControl.mutate({
                  mode: treeControlMode,
                  scope: treeControlScope,
                  wakeAgents: treeControlWakeAgentsOnResume && previewAffectedAgentCount > 0,
                })
              }
            />
          ) : null}

          {/* Mobile properties drawer */}
          {!isEmbeddedPanel ? <Sheet open={mobilePropsOpen} onOpenChange={setMobilePropsOpen}>
            <SheetContent
              side={
                taskChatShellEnabled
                  ? "bottom"
                  : documentDeepLink?.documentKey === "plan"
                    ? "right"
                    : "bottom"
              }
              showCloseButton={!taskChatShellEnabled}
              onCloseAutoFocus={(event) => {
                if (pendingFocusDecisionOnSheetCloseRef.current) {
                  pendingFocusDecisionOnSheetCloseRef.current = false;
                  event.preventDefault();
                  executionStageDecisionNoteRef.current?.focus();
                }
              }}
              className={cn(
                taskChatShellEnabled
                  ? "mobile-task-side-panel inset-0 h-dvh max-h-dvh w-full max-w-none gap-0 border-0 p-0 pt-(--sz-safe-top) pb-(--sz-safe-bottom)"
                  : documentDeepLink?.documentKey === "plan"
                    ? "inset-0 h-dvh w-screen max-w-none gap-0 border-0 p-0 sm:max-w-none"
                    : "max-h-(--sz-85dvh) pb-(--sz-safe-bottom)",
              )}
              data-testid={
                taskChatShellEnabled
                  ? "mobile-task-side-panel"
                  : documentDeepLink?.documentKey === "plan"
                    ? "mobile-plan-panel"
                    : undefined
              }
            >
              {taskChatShellEnabled ? (
                <>
                  <SheetHeader className="sr-only">
                    <SheetTitle>Task side panel</SheetTitle>
                  </SheetHeader>
                  <Suspense fallback={null}>
                  <LazyTaskSidePanel
                    documentEditor={taskDocumentEditor}
                    projectId={conversation?.projectId}
                    pluginPanels={pluginPanels}
                    pluginPanelsLoading={pluginPanelsLoading}
                    openedPluginPanelKeys={openedPluginPanelKeys.current}
                    dismissedPluginPanelKeys={dismissedPluginPanelKeys.current}
                    openPluginPanelRequest={isMobile && openPluginPanelRequest?.issueId === issue.id ? openPluginPanelRequest : null}
                    onPluginPanelRequestHandled={handlePluginPanelRequestHandled}
                    closePluginPanelRequest={isMobile && closePluginPanelRequest?.issueId === issue.id ? closePluginPanelRequest : null}
                    onClosePluginPanelRequestHandled={handleClosePluginPanelRequestHandled}
                    visible={isMobile && mobilePropsOpen}
                    onActivePluginPanelChange={isMobile ? setActiveSidePanelPluginId : undefined}
                    openBrowserId={openBrowserId}
                    onBrowserOpened={handleBrowserOpened}
                    key={`${issue.id}:mobile`}
                    issue={issue}
                    showDocumentSourceTask={persistedAgentChat}
                    accountScope={taskPanelAccountScope}
                    childIssues={childIssues}
                    issueLinkState={
                      streamlinedTaskDetailEnabled
                        ? relationIssueLinkState
                        : undefined
                    }
                    onAddSubIssue={openNewSubIssue}
                    onUpdate={handleIssuePropertiesUpdate}
                    onFocusExecutionDecision={focusExecutionStageDecision}
                    inline
                    mobile
                    hasActiveRun={resolvedHasActiveRun}
                    externalObjects={
                      externalObjectsState.isEnabled
                        ? externalObjectsState.groups
                        : undefined
                    }
                    externalObjectsLoading={
                      externalObjectsState.isEnabled
                        ? externalObjectsState.isLoading
                        : undefined
                    }
                    externalObjectsError={
                      externalObjectsState.isEnabled
                        ? externalObjectsState.isError
                        : undefined
                    }
                    onRetryExternalObjects={
                      externalObjectsState.isEnabled
                        ? externalObjectsState.refetch
                        : undefined
                    }
                    onCheckMonitorNow={() => checkIssueMonitorNow.mutate("monitor")}
                    checkingMonitorNow={checkIssueMonitorNow.isPending}
                    fileTabsEnabled={fileViewerEnabled}
                    streamlinedTabs={streamlinedTaskDetailEnabled}
                    showSubtasksTab={streamlinedTaskDetailEnabled}
                    tasksTab={resolvedTasksTab}
                    artifactsOpenRequestId={isMobile && !artifactsOpenRequest?.handled && artifactsOpenRequest?.issueId === issue.id
                      ? artifactsOpenRequest.requestId : undefined}
                    onArtifactsOpened={handleArtifactsOpened}
                    onAttachmentOpened={handleAttachmentOpened}
                    openAttachment={openAttachment?.issueId === issue.id ? openAttachment : null}
                    openRecord={openRecord?.issueId === issue.id ? openRecord : null}
                    onRecordOpened={handleRecordOpened}
                    openSkillId={openSkill?.id ?? null}
                    openSkillName={openSkill?.name ?? null}
                    onSkillOpened={handleSkillOpened}
                    openTask={openPanelTask?.issueId === issue.id ? openPanelTask : null}
                    onTaskOpened={handlePanelTaskOpened}
                    taskPeekEnabled={streamlinedTaskDetailEnabled}
                    documentDeepLink={
                      documentDeepLink?.issueId === issue.id
                        ? documentDeepLink
                        : null
                    }
                    onRequestClose={() => setMobilePropsOpen(false)}
                  />
                  </Suspense>
                </>
              ) : (
                <>
                  <SheetHeader>
                    <SheetTitle className="text-sm">
                      {documentDeepLink?.documentKey === "plan"
                        ? "Plan"
                        : "Properties"}
                    </SheetTitle>
                  </SheetHeader>
                  <ScrollArea className="flex-1 overflow-y-auto">
                    <div className="px-4 pb-4">
                      <Suspense fallback={null}>
                      <LazyIssueProperties
                        issue={issue}
                        childIssues={childIssues}
                        issueLinkState={
                          streamlinedTaskDetailEnabled
                            ? relationIssueLinkState
                            : undefined
                        }
                        onAddSubIssue={openNewSubIssue}
                        onUpdate={handleIssuePropertiesUpdate}
                        onFocusExecutionDecision={focusExecutionStageDecision}
                        inline
                        hasActiveRun={resolvedHasActiveRun}
                        externalObjects={
                          externalObjectsState.isEnabled
                            ? externalObjectsState.groups
                            : undefined
                        }
                        externalObjectsLoading={
                          externalObjectsState.isEnabled
                            ? externalObjectsState.isLoading
                            : undefined
                        }
                        externalObjectsError={
                          externalObjectsState.isEnabled
                            ? externalObjectsState.isError
                            : undefined
                        }
                        onRetryExternalObjects={
                          externalObjectsState.isEnabled
                            ? externalObjectsState.refetch
                            : undefined
                        }
                        onCheckMonitorNow={() => checkIssueMonitorNow.mutate("monitor")}
                        checkingMonitorNow={checkIssueMonitorNow.isPending}
                        documentDeepLink={
                          documentDeepLink?.issueId === issue.id
                            ? documentDeepLink
                            : null
                        }
                      />
                      </Suspense>
                    </div>
                  </ScrollArea>
                </>
              )}
            </SheetContent>
          </Sheet> : null}
          {!isEmbeddedPanel && !behindPage && fileViewerEnabled ? (
            <IssueFileViewer
              issueId={issue.id}
              companyId={issue.companyId}
              promptOpen={fileViewerPromptOpen}
              onPromptOpenChange={setFileViewerPromptOpen}
              useSidePanel={taskChatShellEnabled}
            />
          ) : null}
          {!isEmbeddedPanel && !taskChatShellEnabled ? <ScrollToBottom /> : null}
        </div>
      </IssueGalleryContext.Provider></TextAttachmentContext.Provider></TaskRecordPanelContext.Provider></TaskPanelPeekContext.Provider>
      </AgentChatReadProvider>
    </FileViewerProvider>
  );
}

function IssueFileViewer({
  issueId,
  companyId,
  promptOpen,
  onPromptOpenChange,
  useSidePanel = false,
}: {
  issueId: string;
  companyId: string;
  promptOpen: boolean;
  onPromptOpenChange: (next: boolean) => void;
  useSidePanel?: boolean;
}) {
  const viewer = useRequiredFileViewer();

  useEffect(() => {
    if (!useSidePanel || !promptOpen) return;
    viewer.openBrowse();
    onPromptOpenChange(false);
  }, [onPromptOpenChange, promptOpen, useSidePanel, viewer]);

  const open = viewer.state !== null || viewer.browse || promptOpen;
  const showPromptWhenEmpty =
    (promptOpen || viewer.browse) && viewer.state === null;

  useEffect(() => {
    if (useSidePanel) return;
    if (!promptOpen) return;
    if (viewer.state === null && !viewer.browse) return;
    onPromptOpenChange(false);
  }, [
    onPromptOpenChange,
    promptOpen,
    useSidePanel,
    viewer.browse,
    viewer.state,
  ]);

  if (useSidePanel || !open) return null;

  return (
    <Suspense fallback={null}>
      <LazyFileViewerSheet
        issueId={issueId}
        companyId={companyId}
        open={open}
        showPromptWhenEmpty={showPromptWhenEmpty}
        onOpenChange={(next) => {
          if (!next) {
            onPromptOpenChange(false);
            // Clears any file view and browse state from the URL.
            viewer.close();
          }
        }}
      />
    </Suspense>
  );
}
