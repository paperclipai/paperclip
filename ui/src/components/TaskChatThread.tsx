import { ProjectChatActivity } from "@/components/project-chat/ProjectChatEntry";
import { useProjectChatLaneSlot } from "@/components/project-chat/project-chat-feed";
import { useProjectChatRecipient } from "@/components/project-chat/project-chat-room";
import { isReplyResult } from "@/lib/reply-result";
import { DuetRunPickup } from "./DuetRunPickup";
import { DUET_URL } from "@/lib/duet-setup-prompt";
import { grokChatWait } from "./task-chat/grok-chat-wait";
import { DotChatApprovalHint, DotRunPickup } from "./DotRunPickup";
import { MuseRunPickup } from "./MuseRunPickup";
import { compactWorkLabel } from "./task-chat/TaskChatRunnerTimeline";
import {
  hasIndexedVisibleRunAnswer,
  indexVisibleAgentCommentIdsByRun,
  LEGACY_WITHHELD_RUN_COMMENT,
  presentationDecisionCommentId,
  semanticProgressCommentIds,
} from "@/lib/run-answer-visibility";
import { preparationReceiptIds, runFileCardAttachments } from "./task-chat/image-resources";
import { RunFileCardsContext } from "./task-chat/RunFileCardsContext";
import { SteeringReceiptLabels, TailOpeningHeaderContext } from "./task-chat/TaskChatBubble";
import { steeringReceiptLabels } from "@/lib/steering-receipts";
import type { ScrollingHistory } from "@/components/task-chat/TaskMessageScroller";
import { useProgressiveHistoryItems } from "@/components/task-chat/useProgressiveHistoryItems";
import { TaskChatShimmerScope } from "@/components/task-chat/TaskChatShimmer";
import { useRunnerSubmission } from "@/hooks/useRunnerSubmission";
import { TaskChatLoadingShell } from "@/components/task-chat/TaskChatLoadingShell";
import {
  recordIssueDetailReadiness,
  useScheduleIssueDetailContentPaint,
} from "@/lib/issue-detail-performance";
import { markAgentChatPainted } from "@/hooks/useChatInitialLoadSettled";
import { aiConnectionRouterBindingSchema, hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { workspaceRestoreMarkerDetail } from "@/lib/workspace-restore-marker";
import { credentialAccessNotice } from "@/lib/credential-access-notice";
import type { ActivityEvent, Issue, IssueQueuedCommentQueue, IssueTimer, TaskBrowser } from "@paperclipai/shared";
import type { TranscriptEntry } from "@/adapters";
import { usePaperclipRunnerTaskCommentPresentation } from "@/adapters/paperclip-runner/task-comment-presentation";
import { useSettledLegacyRunTranscriptCache } from "@/lib/issueDetailCache";
import { useProjectCreatedItems } from "@/hooks/useProjectCreatedItems";
import { useRecordActivityItems } from "@/hooks/useRecordActivityItems";
import { useRoutineEditItems } from "@/hooks/useRoutineEditItems";
import { useThrottledRefetch } from "@/hooks/useThrottledRefetch";
import { skillCreatedItems } from "@/components/task-chat/skill-created-items";
import { taskCreatedItems } from "@/components/task-chat/task-created-items";
import { useCoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { useConnectivity } from "@/lib/connectivity";
import { CoordinatorChatHandoffStatus, standaloneChatHandoffs, useCoordinatorChatTaskHandoffs, useLiveChatHandoffIds } from "@/components/coordinator/CoordinatorChatTaskHandoffs";
import { CoordinatorChatReceiptStatus, useCoordinatorChatDecisionReceipts } from "@/components/coordinator/CoordinatorChatDecisionReceipts";
import { CoordinatorChatQuestionStatus, useCoordinatorChatPendingQuestions } from "@/components/coordinator/CoordinatorChatPendingQuestions";
import { requiresExecutionReconciliation } from "@paperclipai/shared";
import { useScopedCallbackProps, useStructurallyShared } from "@/hooks/useScopedCallbackProps";
import { TaskChatExpansionState } from "@/components/task-chat/expansion-state";
import { TaskChatScrollReady, taskChatHashAnchor, useTaskChatScrollNavigation } from "@/components/task-chat/scroll-navigation";
import {
  lazy,
  memo,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { IssueAssigneePausedNotice } from "@/components/IssueAssigneePausedNotice";
import type { IssueChatThread } from "@/components/IssueChatThread";
import {
  useLiveRunTranscripts,
  type RunTranscriptSource,
} from "@/components/transcript/useLiveRunTranscripts";
import { useNativeRunTranscripts } from "@/components/transcript/useNativeRunTranscripts";
import { TaskChatLiveTail } from "@/components/task-chat/TaskChatLiveTail";
import { McpAppIssueProvider } from "@/components/mcp-app/McpAppIssueContext";
import { ProviderToolIconsProvider } from "@/components/ProviderToolIcon";
import { McpAppTurnViews, mcpAppRunRefreshKey } from "@/components/mcp-app/McpAppTurnViews";
const LazyPluginChatTurnEmbeds = lazy(() =>
  import("@/components/plugin-chat-embed/PluginChatTurnEmbeds").then((m) => ({
    default: m.PluginChatTurnEmbeds,
  })),
);
import { ToolCallProgressProvider } from "@/components/task-chat/tool-call-progress";
import { providerStopGuidance, TaskChatRunnerHeader, TaskChatRunnerTurn, useRetainedRunnerFinalResponse } from "@/components/task-chat/TaskChatRunnerTurn";
import { partitionRunHealthItems } from "@/components/task-chat/TaskChatRunHealthBanner";
import {
  TaskChatTurnStatusIsland,
  taskChatTurnStatusModel,
} from "@/components/task-chat/TaskChatTurnStatusIsland";
import { runBeforeUndo, transcriptBeforeUndo } from "@/lib/undo-message";
import { commentsToTaskChatItems, groupFastReplies, replyCopyText } from "@/components/task-chat/task-chat-adapter";
import { chatCommentPositions } from "@/lib/chat-session-order";
import {
  taskChatStatusRelevance,
  withoutHistoricalRunStatus,
} from "@/components/task-chat/status-relevance";
import { selectBudgetedTranscriptRuns } from "@/components/task-chat/transcript-reveal-budget";
import {
  assembleThreadItems,
  attachSettledTurns,
  buildTurnSummary,
  coalesceSettledTurns,
  isTerminalRunStatus,
  embedPlanDocumentAtWriteBoundary,
  omitProgressRepeatedByResponseAcrossSegments,
  paperclipRunnerFinalResponse,
  paperclipRunnerAcceptedResponseWake,
  paperclipRunnerTimelineItems,
  prependIssueBrief,
  settledCompactionMarkers,
  settledRunChildren,
  splitTranscriptAtAnchors,
  steeredTimelineMs,
  unclassifiedTextAsProgress,
  transcriptToTaskChatItems,
  runtimeRequestSegmentContext,
  reconcileSegmentRuntimeRequests,
  type SettledTurnMergeMeta,
} from "@/components/task-chat/transcript-adapter";
import { withNewestRuntime } from "@/components/task-chat/newest-runtime";
import { TaskChatDescriptionBubble } from "@/components/task-chat/TaskChatDescriptionBubble";
import { TaskChatLiveRunPill,
  toolCountSummaryFromEntries,
} from "@/components/task-chat/TaskChatLiveRunPill";
import { TaskSuggestedSecretsCard } from "@/components/task-chat/SuggestedSecretsApprovalCard";
import type {
  TaskChatInteractionItem,
  TaskChatItem,
  TaskChatMessageItem,
  TaskChatPlanDocumentItem,
  TaskChatRuntimeRequestDecision,
  TaskChatRuntimeRequestItem,
  TaskChatTurnItem,
  TaskChatLinkedTask,
} from "@/components/task-chat/task-chat-model";
import {
  latestPendingRuntimeRequest,
  runtimeRequestReplacesComposerSkip,
} from "@/components/task-chat/task-chat-model";
type TaskChatInteractionCardComponent =
  typeof import("@/components/task-chat/TaskChatInteractionCard")["TaskChatInteractionCard"];
let resolvedTaskChatInteractionCard: TaskChatInteractionCardComponent | null = null;
let taskChatInteractionCardPromise: Promise<TaskChatInteractionCardComponent> | null = null;

export function loadTaskChatInteractionCard(): Promise<TaskChatInteractionCardComponent> {
  if (resolvedTaskChatInteractionCard) return Promise.resolve(resolvedTaskChatInteractionCard);
  if (!taskChatInteractionCardPromise) {
    taskChatInteractionCardPromise = import("@/components/task-chat/TaskChatInteractionCard").then(
      (m) => {
        resolvedTaskChatInteractionCard = m.TaskChatInteractionCard;
        return m.TaskChatInteractionCard;
      },
    );
  }
  return taskChatInteractionCardPromise;
}

const LazyTaskChatInteractionCard = lazy(() =>
  loadTaskChatInteractionCard().then((Component) => ({ default: Component })),
);
const LazyTaskChatProtocolCard = lazy(() =>
  loadTaskChatProtocolCard().then((Component) => ({ default: Component })),
);
import { TaskChatRequestHistoryContext } from "@/components/task-chat/TaskChatComposerTakeoverContext";
import {
  interactionThreadAnchorMs,
  isOutdatedPlanConfirmation,
  isSuppressedThreadInteraction,
} from "@/components/task-chat/interaction-thread-order";
import { SeenMessageProvider, showsOwnChatProgress } from "@/components/task-chat/SeenMessage";
import { linkTasksToMessages, messagedTasksByRun, reportedTasksByComment } from "@/components/task-chat/link-tasks-to-messages";
import { KnownTasksProvider } from "@/context/KnownTasksContext";
import { StartedTaskRows } from "@/components/task-chat/TaskLinkRows";
import { useChatTaskSummaries } from "@/components/task-chat/useChatTaskSummaries";
import { orderTaskCreationItems, taskCreationSourceRunId } from "@/components/task-chat/task-creation-order";
import {
  interactionReplacesComposerSkip,
  shouldHideInteractionCard,
} from "@/lib/issue-thread-interactions";
import { isOnboardingWelcomeChoice, isOverviewVerificationPlaceholder } from "@/lib/onboarding-chat";
import { markdownToPlainText } from "@/lib/markdown-plain-text";
import { ComposerReplyTarget, useThreadComposerRef } from "@/components/task-chat/MessageThreadControls";
import { TaskChatBubbleActions } from "@/components/task-chat/TaskChatBubbleActions";
import type {
  FeedbackVoteValue,
  IssueDocument,
  IssueThreadInteraction,
} from "@paperclipai/shared";
import {
  getResolvedTaskChatProtocolCard,
  getResolvedTaskChatRecordActivityCard,
  getResolvedTaskChatRoutineEditCard,
  loadTaskChatProtocolCard,
  loadTaskChatRecordActivityCard,
  loadTaskChatRoutineEditCard,
  TaskChatThreadView,
  taskChatContentKey,
} from "@/components/task-chat/TaskChatThreadView";
import {
  TaskChatComposer,
  type TaskChatComposerPendingItem,
} from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import {
  RunnerGoalWidget,
  useRunnerGoalControl,
} from "@/components/task-chat/RunnerGoalWidget";
type TaskChatQueuedMessagesComponent =
  typeof import("@/components/task-chat/TaskChatQueuedMessages")["TaskChatQueuedMessages"];
let resolvedTaskChatQueuedMessages: TaskChatQueuedMessagesComponent | null = null;
let taskChatQueuedMessagesPromise: Promise<TaskChatQueuedMessagesComponent> | null = null;

export function loadTaskChatQueuedMessages(): Promise<TaskChatQueuedMessagesComponent> {
  if (resolvedTaskChatQueuedMessages) return Promise.resolve(resolvedTaskChatQueuedMessages);
  if (!taskChatQueuedMessagesPromise) {
    taskChatQueuedMessagesPromise = import("@/components/task-chat/TaskChatQueuedMessages").then(
      (m) => {
        resolvedTaskChatQueuedMessages = m.TaskChatQueuedMessages;
        return m.TaskChatQueuedMessages;
      },
    );
  }
  return taskChatQueuedMessagesPromise;
}

const LazyTaskChatQueuedMessages = lazy(() =>
  loadTaskChatQueuedMessages().then((Component) => ({ default: Component })),
);
import { useSidebar } from "@/context/SidebarContext";
import { useStreamlinedUiEnabled } from "@/hooks/useStreamlinedUiEnabled";
import { useDismissedTaskQuestions } from "@/hooks/useDismissedTaskQuestions";
import { uiRefresh } from "@/lib/ui-refresh";
import { agentRouteRef, cn } from "@/lib/utils";
import { Link } from "@/lib/router";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { Button } from "@/components/ui/button";
import { useIssuePlanDocument } from "@/hooks/useIssuePlanDocument";
import { isRedundantAiRecoveryNotice, latestSameRunHandoffTimestamp } from "@/lib/issue-chat-messages";
import { isLiveIssueRun, isTerminalIssueStatus } from "@/lib/liveIssueIds";
import {
  resolveTaskChatBlockers,
  resolveTaskChatLiveWork,
  TaskChatBlockerLinks,
  TaskChatLiveWorkLinks,
} from "@/components/task-chat/TaskChatBlockerLinks";
import { buildDocumentThreadEntries } from "@/components/task-chat/document-revision-items";
import {
  selectAgentArtifactAttachments,
  workProductHref,
} from "@/lib/issue-artifacts";
import { heartbeatsApi, type RuntimeRequestResolution } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { replaceEqualDeep, useQueryClient } from "@tanstack/react-query";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import { isRunStopConfirmed } from "@/lib/wait-for-stopped-runs";
import { safeNavigableUrl } from "@/lib/safe-url";

const EMPTY_BROWSERS: TaskBrowser[] = [];
const NO_LINKED_TASKS: readonly TaskChatLinkedTask[] = [];
const EMPTY_TIMERS: IssueTimer[] = [];
const EMPTY_DOCUMENTS: NonNullable<TaskChatThreadProps["documents"]> = [];
const EMPTY_WORK_PRODUCTS: NonNullable<TaskChatThreadProps["workProducts"]> = [];
const EMPTY_ATTACHMENTS: NonNullable<TaskChatThreadProps["attachments"]> = [];
const EMPTY_BLOCKED_BY: NonNullable<TaskChatThreadProps["blockedBy"]> = [];
const COMPACT_RUN_LOG_READ_LIMIT_BYTES = 32_000;
const PICKUP_PROVIDER_NAMES = { openai_dot: "Dot", grok_bot: "Grok Bot", muse: "Muse", claude_duet: "Claude Duet" };

/** Mirrors task-interruption-presentation.ts: a swarm-route failure needs the person when Antigravity says so. */
function swarmFailureNeedsAction(resultJson: Record<string, unknown> | null | undefined): boolean {
  const failure = resultJson?.providerFailure;
  if (!failure || typeof failure !== "object" || Array.isArray(failure)) return false;
  const { provider, retryability } = failure as Record<string, unknown>;
  return provider === "antigravity" && retryability === "requires_action";
}

function toMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function normalizedMessageText(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ");
}

function formatResourceBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function interactionTargetsPlanRevision(
  interaction: IssueThreadInteraction,
  planDocument: IssueDocument,
): boolean {
  if (interaction.kind !== "request_confirmation") return false;
  const target = interaction.payload.target;
  if (target?.type !== "issue_document" || target.key !== "plan") return false;
  if (target.issueId && target.issueId !== planDocument.issueId) return false;
  if (planDocument.latestRevisionId) {
    return target.revisionId === planDocument.latestRevisionId;
  }
  return target.revisionNumber === planDocument.latestRevisionNumber;
}

function isResolvedPlanConfirmation(interaction: IssueThreadInteraction) {
  return (
    interaction.kind === "request_confirmation" &&
    (interaction.status === "accepted" || interaction.status === "rejected") &&
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.key === "plan"
  );
}

// A runner-authored plan review is only the lifecycle receipt. Its full plan
// preview already belongs to the source turn's write_document boundary, so
// resolving or expiring the review must not insert a second large block there.
function runnerTurnOwnsPlanPreview(
  interaction: IssueThreadInteraction,
  renderedRunIds: ReadonlySet<string>,
  tailRunId: string | null,
): boolean {
  if (!interaction.sourceRunId || interaction.kind !== "request_confirmation")
    return false;
  const target = interaction.payload.target;
  return (
    target?.type === "issue_document" &&
    target.key === "plan" &&
    (renderedRunIds.has(interaction.sourceRunId) ||
      tailRunId === interaction.sourceRunId)
  );
}

function threadOwnsPlanPreview(
  interaction: IssueThreadInteraction,
  planDocument: IssueDocument | null | undefined,
  planDocumentSourceRunId: string | null,
  renderedRunIds: ReadonlySet<string>,
  tailRunId: string | null,
): boolean {
  if (
    !planDocument ||
    !interactionTargetsPlanRevision(interaction, planDocument)
  )
    return false;
  // Plans without a native-run owner are canonical chronological thread
  // entries. In particular, legacy adapters write them through shell/API
  // tools rather than a semantic write_document boundary, so the pending
  // confirmation must not replace that durable timeline position.
  if (!planDocumentSourceRunId) return true;
  return runnerTurnOwnsPlanPreview(interaction, renderedRunIds, tailRunId);
}

function isRunnerResponseComment(params: {
  comment: TaskChatThreadProps["comments"][number];
  runId: string;
  runStartedAtMs: number | null;
  finalText: string | null;
  requireMatchingFinalText?: boolean;
}): boolean {
  const { comment, runId, runStartedAtMs, finalText, requireMatchingFinalText } = params;
  if (comment.deletedAt || comment.authorType === "user" || comment.origin === "fast_response") return false;
  if (comment.runId === runId && !requireMatchingFinalText) return true;
  if (!finalText || (comment.runId && comment.runId !== runId)) return false;
  if (!comment.runId && runStartedAtMs != null && toMs(comment.createdAt) < runStartedAtMs - 5_000)
    return false;
  return (
    normalizedMessageText(comment.body) === normalizedMessageText(finalText)
  );
}

// PAP-462 B4: backstop for how long the just-settled run's transcript stays
// mounted when neither a settled turn nor a reply comment ever arrives to hand
// off to (e.g. a stopped run with no tool activity). Normal completions hand off
// well within this as soon as the settled turn/comment lands.
const SETTLING_TAIL_MAX_MS = 15_000;
const SETTLING_ANSWER_REFRESH_MS = [1_500, 4_000, 9_000, 15_000, 30_000, 60_000];
const INITIAL_HISTORY_REVEAL_TIMEOUT_MS = 15_000;
// Once saved history is ready, a run transcript may hold the first reveal only
// this long. A slow run-log read must not hide saved messages and the composer.
// Live runs then stream into the tail; settled compact runs keep a fixed
// "More run output" control instead of inserting output after the reveal.
export const INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS = 600;
const EMPTY_RUN_IDS: ReadonlySet<string> = new Set<string>();
const INITIAL_FONT_REVEAL_TIMEOUT_MS = 3000;
const EMPTY_LIVE_ISSUE_IDS: ReadonlySet<string> = new Set<string>();
const LONG_THREAD_BLOCKER_REPEAT_COUNT = 4;

export function shouldRepeatTaskChatBlockers(items: TaskChatItem[]): boolean {
  const conversationItems = items.filter(
    (item) =>
      item.kind === "brief" ||
      item.kind === "interaction" ||
      (item.kind === "message" && !item.interstitial),
  );
  return conversationItems.length >= LONG_THREAD_BLOCKER_REPEAT_COUNT;
}

function isNativePaperclipRunnerRun(
  run:
    | {
        adapterType?: string | null;
        runtimeMode?: string | null;
      }
    | null
    | undefined,
): boolean {
  return (
    run?.runtimeMode === "native" && run.adapterType === "paperclip_runner"
  );
}

function endedRunStatus(entries: readonly TranscriptEntry[]) {
  return entries.findLast(entry => entry.kind === "run_terminal")?.runState;
}

function acceptedSemanticResult(
  value: unknown,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const resultJson = value as Record<string, unknown>;
  const semanticResult = resultJson.semanticResult;
  const candidates = [
    resultJson.nativeResult,
    resultJson.acceptedResult,
    semanticResult &&
    typeof semanticResult === "object" &&
    !Array.isArray(semanticResult)
      ? (semanticResult as Record<string, unknown>).result
      : null,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
      continue;
    const result = candidate as Record<string, unknown>;
    if (result.schema !== "paperclip.run_result.v1") continue;
    return result;
  }
  return null;
}

function acceptedSemanticResultSummary(value: unknown): string | null {
  const result = acceptedSemanticResult(value);
  return typeof result?.summary === "string" && result.summary.trim()
    ? result.summary
    : null;
}

function acceptedSemanticResultWaitSummary(value: unknown): string | null {
  return isReplyResult(acceptedSemanticResult(value)) ? null : acceptedSemanticResultSummary(value);
}

function acceptedSemanticResultDisposition(value: unknown): string | null {
  const result = acceptedSemanticResult(value);
  return typeof result?.reportedWorkDisposition === "string"
    ? result.reportedWorkDisposition
    : null;
}


function acceptedSemanticResultVerificationCaveats(value: unknown) {
  const runResult =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const finalizedCaveats = Array.isArray(runResult.verificationCaveats)
    ? runResult.verificationCaveats
    : [];
  if (finalizedCaveats.length > 0) {
    return finalizedCaveats.flatMap((candidate) => {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      )
        return [];
      const caveat = candidate as Record<string, unknown>;
      if (typeof caveat.commandOrCheck !== "string") return [];
      return [
        {
          commandOrCheck: caveat.commandOrCheck,
          reasonCode:
            typeof caveat.reasonCode === "string" ? caveat.reasonCode : null,
          detail: typeof caveat.detail === "string" ? caveat.detail : null,
        },
      ];
    });
  }
  const result = acceptedSemanticResult(value);
  const verification = Array.isArray(result?.verification)
    ? result.verification
    : [];
  return verification.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
      return [];
    const check = candidate as Record<string, unknown>;
    if (check.status !== "not_run" || typeof check.commandOrCheck !== "string")
      return [];
    return [
      {
        commandOrCheck: check.commandOrCheck,
        reasonCode:
          typeof check.reasonCode === "string" ? check.reasonCode : null,
        detail: typeof check.detail === "string" ? check.detail : null,
      },
    ];
  });
}

function resolvedWithoutUserFacingResponse(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = (value as Record<string, unknown>).presentationDecision;
  return Boolean(
    decision &&
    typeof decision === "object" &&
    !Array.isArray(decision) &&
    (decision as Record<string, unknown>).schema ===
      "paperclip.run_presentation_decision.v1" &&
    (decision as Record<string, unknown>).chosenSource === "none",
  );
}

export type TaskChatThreadProps = ComponentProps<typeof IssueChatThread> & {
  onStopScheduledRetry?: () => Promise<void>;
  issueReviewPolicy?: Issue["reviewPolicy"];
  issueUpdatedAt?: Date | string;
  conversationMode?: boolean;
  secondaryQueriesReady?: boolean;
  creationActivity?: ActivityEvent[];
  createdTasks?: Issue[];
  compactHistory?: boolean;
  scrollingHistory?: ScrollingHistory;
  historyControl?: ReactNode;
  onExpandHistory?: () => void;
  initialHistoryPending?: boolean;
  preferImmediateReveal?: boolean;
  initialHistoryError?: boolean;
  onRetryInitialHistory?: () => void;
  onOpenSkill?: (skillId: string, name: string) => void;
  onDismissInteraction?: (interaction: IssueThreadInteraction) => Promise<void>;
  /** When false (e.g. rendered inside a right-panel task), skip global page-paint telemetry. */
  reportPagePaint?: boolean;
};

type PendingComposerInput =
  | {
      key: string;
      kind: "runtime";
      item: TaskChatRuntimeRequestItem;
      label: string;
    }
  | {
      key: string;
      kind: "durable";
      interaction: TaskChatInteractionItem["interaction"];
      label: string;
    };

/**
 * Mirrors server `deferrableInteractionExpr` in `issue-question-context.ts`:
 * governed gates stay reachable in the composer pending indicator even after a
 * newer user comment, while conversational requests collapse into history.
 */
function isGovernedPendingInteraction(
  interaction: TaskChatInteractionItem["interaction"],
  issueReviewPolicy?: Issue["reviewPolicy"],
): boolean {
  if (
    (issueReviewPolicy === "not_creator" || issueReviewPolicy === "human_only") &&
    interaction.kind !== "ask_user_questions"
  ) {
    return true;
  }
  if (
    interaction.effectiveResolverPolicySource != null &&
    interaction.effectiveResolverPolicySource !== "requested"
  ) {
    return true;
  }
  if (interaction.addresseeAgentId) return true;
  if (interaction.kind === "connection_intent") return true;
  const payload = interaction.payload as unknown as Record<string, unknown> | undefined;
  if (!payload) return false;
  if (
    payload.toolAction !== undefined ||
    payload.secretProposal !== undefined ||
    payload.connectionAuthorization !== undefined ||
    payload.projectGitAuthorization !== undefined ||
    payload.qualityReview !== undefined
  ) {
    return true;
  }
  const target = payload.target as { type?: unknown } | undefined;
  if (target?.type === "issue_document") return true;
  if (
    interaction.kind === "request_item_verdicts" &&
    Array.isArray(payload.items) &&
    payload.items.some(
      (item) =>
        Boolean(
          item &&
            typeof item === "object" &&
            "qualityReview" in item &&
            (item as { qualityReview?: unknown }).qualityReview != null,
        ),
    )
  ) {
    return true;
  }
  return false;
}

function durableInputLabel(
  interaction: TaskChatInteractionItem["interaction"],
): string {
  if (interaction.kind === "ask_user_questions")
    return interaction.title ?? "Questions";
  if (interaction.kind === "suggest_tasks")
    return interaction.title ?? "Suggested tasks";
  if (interaction.kind === "request_checkbox_confirmation")
    return interaction.title ?? "Choose options";
  if (interaction.kind === "request_item_verdicts")
    return interaction.title ?? "Review items";
  if (interaction.kind === "request_decision_view")
    return interaction.title ?? "Interactive review";
  if (interaction.kind === "connection_intent")
    return interaction.title ?? "Connect service";
  if (interaction.kind === "suggest_routine")
    return interaction.title ?? "Routine offer";
  if (interaction.kind === "recommend_routine_template")
    return interaction.title ?? "Routine recommendation";
  if (interaction.kind === "propose_responsibility_bar")
    return interaction.title ?? "Proposed bar";
  if (interaction.kind === "propose_automation")
    return interaction.title ?? "Proposed automation";
  if (interaction.kind === "propose_dashboard_changes")
    return interaction.title ?? "Proposed dashboard changes";
  if (
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.key === "plan"
  ) {
    return interaction.title ?? "Review plan";
  }
  if (interaction.payload.toolAction)
    return interaction.title ?? "Approve tool action";
  if (interaction.payload.secretProposal)
    return interaction.title ?? "Review secret proposal";
  return interaction.title ?? "Confirmation";
}

function truncatePreviewSnippet(value: string): string {
  return value.length > 44 ? `${value.slice(0, 43).trimEnd()}…` : value;
}

export function extractToolActionPreviewSnippets(
  previewMarkdown: string,
  toolDisplayName: string,
): { meta: string | null; body: string | null } {
  const paragraphs = previewMarkdown
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return { meta: null, body: null };
  const first = paragraphs[0]!;
  const metaIndex = first.indexOf(" · ");
  const metaRaw =
    metaIndex >= 0
      ? markdownToPlainText(first.slice(metaIndex + 3)).replace(/\s+/g, " ").trim()
      : "";
  const meta = metaRaw ? truncatePreviewSnippet(metaRaw) : null;

  const bodyParts = paragraphs
    .slice(1)
    .filter((part) => !/^\*\*[^*\n]+:\*\*$/.test(part));
  if (bodyParts.length > 0) {
    const bodyRaw = markdownToPlainText(bodyParts.join(" ")).replace(/\s+/g, " ").trim();
    if (bodyRaw) return { meta, body: truncatePreviewSnippet(bodyRaw) };
  }

  if (!meta) {
    const firstPlain = markdownToPlainText(first).replace(/\s+/g, " ").trim();
    const normalizedName = toolDisplayName.trim();
    if (
      firstPlain &&
      firstPlain !== normalizedName &&
      firstPlain !== `${normalizedName}. This can permanently change or remove data.`
    ) {
      return { meta: null, body: truncatePreviewSnippet(firstPlain) };
    }
  }
  return { meta, body: null };
}

export function extractToolActionPreviewSnippet(previewMarkdown: string, toolDisplayName: string): string | null {
  const { meta, body } = extractToolActionPreviewSnippets(previewMarkdown, toolDisplayName);
  return meta ?? body;
}

export interface DisambiguatedQueueCandidate {
  id: string;
  baseLabel: string;
  active: boolean;
  toolAction?: {
    previewMarkdown: string;
    toolDisplayName: string;
  } | null;
}

export function disambiguateToolActionQueueItems(
  entries: readonly DisambiguatedQueueCandidate[],
): TaskChatComposerPendingItem[] {
  const baseCounts = new Map<string, number>();
  for (const entry of entries) {
    baseCounts.set(entry.baseLabel, (baseCounts.get(entry.baseLabel) ?? 0) + 1);
  }

  const extracted = entries.map((entry) => {
    if ((baseCounts.get(entry.baseLabel) ?? 0) <= 1 || !entry.toolAction) {
      return { snippets: null, primary: null as string | null };
    }
    const snippets = extractToolActionPreviewSnippets(
      entry.toolAction.previewMarkdown,
      entry.toolAction.toolDisplayName,
    );
    return { snippets, primary: snippets.meta ?? snippets.body };
  });

  const primaryCounts = new Map<string, number>();
  entries.forEach((entry, index) => {
    const primary = extracted[index]!.primary;
    if (!primary) return;
    const key = `${entry.baseLabel}\0${primary}`;
    primaryCounts.set(key, (primaryCounts.get(key) ?? 0) + 1);
  });

  return entries.map((entry, index) => {
    const { snippets, primary } = extracted[index]!;
    if (!primary) {
      return { id: entry.id, label: entry.baseLabel, active: entry.active };
    }
    const key = `${entry.baseLabel}\0${primary}`;
    const collidesOnPrimary = (primaryCounts.get(key) ?? 0) > 1;
    const detail =
      collidesOnPrimary && snippets?.body && snippets.body !== primary
        ? snippets.body
        : primary;
    return {
      id: entry.id,
      label: entry.baseLabel,
      ...(detail ? { detail } : {}),
      active: entry.active,
    };
  });
}

function pendingQueueItemBaseLabel(input: PendingComposerInput): string {
  if (
    input.kind === "durable" &&
    input.interaction.kind === "request_confirmation" &&
    input.interaction.payload.toolAction
  ) {
    const { appDisplayName, toolDisplayName } = input.interaction.payload.toolAction;
    const customTitle =
      input.interaction.title && input.interaction.title !== "Approve tool action"
        ? input.interaction.title
        : null;
    if (customTitle) return customTitle;
    if (appDisplayName && toolDisplayName) return `${appDisplayName} · ${toolDisplayName}`;
    return toolDisplayName || appDisplayName || "Approve tool action";
  }
  return input.label;
}

function buildPendingQueueItems(
  inputs: readonly PendingComposerInput[],
  activeKey: string,
): TaskChatComposerPendingItem[] {
  return disambiguateToolActionQueueItems(
    inputs.map((input) => ({
      id: input.key,
      baseLabel: pendingQueueItemBaseLabel(input),
      active: input.key === activeKey,
      toolAction:
        input.kind === "durable" &&
        input.interaction.kind === "request_confirmation" &&
        input.interaction.payload.toolAction
          ? input.interaction.payload.toolAction
          : null,
    })),
  );
}

function shareEqualSet(previous: Set<string>, next: Set<string>): Set<string> {
  return previous.size === next.size && [...next].every((value) => previous.has(value)) ? previous : next;
}

function shareEqualMap<Key, Value>(previous: Map<Key, Value>, next: Map<Key, Value>): Map<Key, Value> {
  return previous.size === next.size && [...next].every(([key, value]) => previous.has(key) && Object.is(previous.get(key), value))
    ? previous
    : next;
}

const MemoizedTaskChatComposer = memo(TaskChatComposer);

function ThreadComposer(props: ComponentProps<typeof TaskChatComposer>) {
  return <MemoizedTaskChatComposer {...useScopedCallbackProps(props, props.currentIssueId)} />;
}

/**
 * Task chat thread — the task detail experience.
 *
 * Renders the conversation thread for the live task.
 *
 * Two data sources feed the render layer, both reused from the existing thread:
 *   - the comment stream (incl. optimistic echoes) → author-typed bubbles, and
 *   - the live run transcript (useLiveRunTranscripts, the same poll+websocket
 *     source the current thread uses) → clean TaskChatLiveTail rows (tool cards,
 *     diffs, streamed reply markdown) while in flight, via the same
 *     transcriptToTaskChatItems converter the settled turns use (PAP-463).
 *
 * Once a run terminates, its settled turn anchors after the run's
 * last comment (comment.runId linkage) and — when it directly follows that
 * reply bubble — attaches to it: the "✓ Worked · …" summary renders appended
 * to the bubble's always-visible timestamp line (round 9), still expandable
 * to the tool history. Turns without a reply bubble keep the standalone
 * folded row. flag-OFF remains byte-for-byte IssueChatThread.
 */
export function TaskChatThread(threadProps: TaskChatThreadProps) {
  const props = useScopedCallbackProps(threadProps, threadProps.issueId ?? null);
  const threadComposerRef = useThreadComposerRef();
  const coordinatorEnabled = useCoordinatorPresentation();
  const { status: connectionStatus } = useConnectivity();
  const { enabled: streamlinedPreference } = useStreamlinedUiEnabled();
  const streamlinedUiEnabled = coordinatorEnabled || streamlinedPreference;
  const {
    initialHistoryPending = false,
    preferImmediateReveal = false,
    initialHistoryError = false,
    onRetryInitialHistory,
    reportPagePaint = true,
    comments,
    interactions: storedInteractions,
    documents = EMPTY_DOCUMENTS,
    workProducts = EMPTY_WORK_PRODUCTS,
    attachments = EMPTY_ATTACHMENTS,
    timelineEvents,
    issueId = null,
    agentMap,
    userLabelMap,
    userProfileMap,
    currentUserId,
    onAdd,
    onCancelRun,
    onStopScheduledRetry,
    stopPending,
    stopScope,
    issueWorkMode = "standard",
    onWorkModeChange,
    composerAccessory,
    footer,
    showComposer = true,
    composerPause,
    composerDisabledReason,
    emptyMessage = "No messages yet.",
    companyId,
    linkedRuns: savedLinkedRuns,
    liveRuns: reportedLiveRuns,
    activeRun: reportedActiveRun,
    onAttachImage,
    imageUploadHandler,
    mentions,
    enableReassign,
    conversationMode,
    reassignOptions,
    currentAssigneeValue,
    suggestedAssigneeValue,
    assigneeAdapterOverrides,
    issueStatus,
    issueReviewPolicy = null,
    issueAssigneeAgentId = null,
    onAcceptInteraction,
    onRejectInteraction,
    onSubmitInteractionAnswers,
    onCancelInteraction,
    onSkipInteraction,
    onSubmitInteractionVerdicts,
    onSubmitInteractionDecision,
    onAcceptRoutineTemplateOffer,
    onDeclineRoutineTemplateOffer,
    onUndoDeclineRoutineTemplateOffer,
    externalReferences,
    threadHeader,
    browsers = EMPTY_BROWSERS,
    onOpenBrowser,
    issueTimers = EMPTY_TIMERS,
    issueTimersBusy = false,
    issueTimerErrors,
    onCancelTimer,
    onRescheduleTimer,
    hasOlderComments = false,
    issueBrief,
    feedbackVotes,
    feedbackDataSharingPreference = "prompt",
    feedbackTermsUrl = null,
    onVote,
    draftKey,
    onInterruptQueued,
    onCancelQueued,
    interruptingQueuedRunId,
    onTryAgainNoLiveExecutionPath,
    tryAgainNoLiveExecutionPathPending = false,
    onRetryFailedRun,
    retryFailedRunId = null,
    queuedCommentQueue,
    onEditQueuedComment,
    onReorderQueuedComments,
    onSteerQueuedComment,
    onQueuedCommentEditingChange,
    onDiscardQueuedComment,
    blockedBy = EMPTY_BLOCKED_BY,
    blockerAttention,
    liveIssueIds,
    onResumeAssignee,
    resumeAssigneePending = false,
    onOpenSkill,
  } = props;
  const {
    data: planDocument,
    isLoading: planLoading,
    isError: planError,
    refetch: retryPlan,
  } = useIssuePlanDocument(issueId);
  const interactions = useMemo(() => storedInteractions?.filter(
    interaction => !isOutdatedPlanConfirmation(interaction, planDocument),
  ), [storedInteractions, planDocument]);
  const linkedRuns = useMemo(() => savedLinkedRuns?.map(runBeforeUndo), [savedLinkedRuns]);
  const [liveRuns, activeRun] = useMemo(() => withNewestRuntime(savedLinkedRuns, reportedLiveRuns, reportedActiveRun),
    [savedLinkedRuns, reportedLiveRuns, reportedActiveRun]);
  const confirmedStoppedRunIds = useMemo(() => new Set((linkedRuns ?? []).filter((run) =>
    companyId && (run.runtimeMode === "legacy" || run.runtimeMode === "native") && isRunStopConfirmed({
      id: run.runId, companyId, status: run.status, runtimeMode: run.runtimeMode, resultJson: run.resultJson ?? null,
    }),
  ).map((run) => run.runId)), [companyId, linkedRuns]);
  const confirmedSubmissionIds = useMemo(() => new Set(comments.filter((comment) =>
    comment.authorUserId === currentUserId && comment.clientRequestId &&
    !("clientStatus" in comment && comment.clientStatus)
  ).map((comment) => comment.clientRequestId!)), [comments, currentUserId]);
  const retryFailedRunHandler =
    isTerminalIssueStatus(issueStatus) ||
    interactions?.some((interaction) => interaction.status === "pending") ||
    requiresExecutionReconciliation(props.recoveryAction?.cause) ||
    props.scheduledRetry ||
    linkedRuns?.some((run) => {
      // The server accepts explicit new attempts for these stopped legacy
      // conversations. It still proves process/lease termination and ownership;
      // offering Retry does not certify prior action outcomes or resume them.
      // Keep this set aligned with conversation-continuation.ts on the server.
      if (
        run.runtimeMode === "legacy" &&
        (run.status === "failed" || run.status === "timed_out") &&
        run.execution?.phase === "recovery_needed" &&
        run.execution.cause === "legacy_execution_requires_reconciliation" &&
        [
          "claude_local", "codex_local", "cursor", "gemini_local", "opencode_local",
          "pi_local", "grok_local", "kimi_local", "hermes_local",
        ].includes(run.adapterType ?? "")
      ) return false;
      return [
        "working",
        "waiting_for_provider",
        "retry_scheduled",
        "reconnecting",
        "finishing",
        "queued",
        "recovery_needed",
      ].includes(run.execution?.phase ?? "");
    })
      ? undefined
      : onRetryFailedRun;
  const canRetryFailedRun = Boolean(retryFailedRunHandler);
  const queryClient = useQueryClient();
  const decisionReceipts = useCoordinatorChatDecisionReceipts(issueId, conversationMode);
  const pendingQuestions = useCoordinatorChatPendingQuestions(issueId, conversationMode);
  const taskHandoffs = useCoordinatorChatTaskHandoffs(issueId, conversationMode === true);
  const laneSlot = useProjectChatLaneSlot();
  const projectRecipient = useProjectChatRecipient();
  const laneActive = laneSlot?.active ?? true;
  const scrollingHistory: ScrollingHistory | undefined = props.scrollingHistory ? {
    hasMore: props.scrollingHistory.hasMore || !!decisionReceipts.hasNextPage || !!taskHandoffs.hasNextPage,
    loading: props.scrollingHistory.loading || decisionReceipts.isFetchingNextPage || taskHandoffs.isFetchingNextPage,
    error: props.scrollingHistory.error,
    load: () => Promise.all([
      props.scrollingHistory?.hasMore ? props.scrollingHistory.load() : undefined,
      decisionReceipts.status !== "error" && decisionReceipts.hasNextPage ? decisionReceipts.fetchNextPage() : undefined,
      taskHandoffs.status !== "error" && taskHandoffs.hasNextPage ? taskHandoffs.fetchNextPage() : undefined,
    ]),
  } : undefined;
  const conversationWindowStart = props.scrollingHistory?.hasMore && comments.length
    ? Math.min(...comments.map(comment => toMs(comment.createdAt))) : -Infinity;
  const liveHandoffIds = useLiveChatHandoffIds(`${currentUserId}:${issueId}`, taskHandoffs.handoffs, taskHandoffs.isSuccess);
  const { tasks: sourceTasks, handoffs: linkedHandoffs } = useChatTaskSummaries(companyId, comments, taskHandoffs.handoffs);
  const reportedTasks = useMemo(() => reportedTasksByComment(linkedHandoffs), [linkedHandoffs]);
  const messagedTasks = useMemo(() => messagedTasksByRun(linkedHandoffs), [linkedHandoffs]);
  const knownTasks = useMemo(() => [...sourceTasks.values(), ...linkedHandoffs], [linkedHandoffs, sourceTasks]);
  const createdProjectItems = useProjectCreatedItems(props.creationActivity ?? [], companyId);
  const createdSkillItems = useMemo(() => skillCreatedItems(props.creationActivity ?? []), [props.creationActivity]);
  const recordActivityItems = useRecordActivityItems(props.creationActivity ?? [], companyId);
  const routineEditItems = useRoutineEditItems(props.creationActivity ?? [], companyId);
  const createdTaskItems = useMemo(() => {
    const representedTaskIds = new Set(taskHandoffs.handoffs.map((handoff) => handoff.issueId));
    for (const interaction of interactions ?? []) {
      if (interaction.kind !== "suggest_tasks" || interaction.status !== "accepted" || isSuppressedThreadInteraction(interaction)) continue;
      for (const task of interaction.result?.createdTasks ?? []) representedTaskIds.add(task.issueId);
    }
    return taskCreatedItems(props.createdTasks ?? [], issueId, companyId, representedTaskIds);
  }, [props.createdTasks, issueId, companyId, taskHandoffs.handoffs, interactions]);
  const [pendingComposerAssignee, setPendingComposerAssignee] = useState<
    string | null
  >(null);
  const composerSuggestedAssignee = currentUserId && currentAssigneeValue === `user:${currentUserId}`
    ? suggestedAssigneeValue
    : undefined;
  const effectiveComposerAssignee = pendingComposerAssignee ?? composerSuggestedAssignee;
  const effectiveGoalAgentId = effectiveComposerAssignee === undefined
    ? issueAssigneeAgentId
    : effectiveComposerAssignee.startsWith("agent:")
      ? effectiveComposerAssignee.slice("agent:".length) || null
      : null;
  const effectiveGoalAgent = effectiveGoalAgentId ? agentMap?.get(effectiveGoalAgentId) ?? null : null;
  const runnerGoal = useRunnerGoalControl(
    issueId,
    effectiveGoalAgentId,
    effectiveGoalAgent,
    props.secondaryQueriesReady ?? true,
  );

  useEffect(() => {
    setPendingComposerAssignee(null);
  }, [currentAssigneeValue, issueId]);

  const reassignForRunnerGoal = useCallback(
    async (reassignment: {
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
    }) => {
      if (!issueId)
        throw new Error("The task is not available for reassignment.");
      await issuesApi.update(issueId, {
        ...reassignment,
        deferWakeForGoal: true,
      });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.issues.detail(issueId),
      });
    },
    [issueId, queryClient],
  );

  const queuedMessageQueue =
    queuedCommentQueue && queuedCommentQueue.entries.length > 0
      ? queuedCommentQueue
      : null;
  const emptyQueuedCommentQueue = useMemo<IssueQueuedCommentQueue>(
    () => ({
      issueId: issueId ?? "",
      queueId: null,
      state: null,
      targetRunId: null,
      revision: "empty",
      protocol: "paperclip_runner_v1",
      steeringDisposition: "temporarily_unavailable",
      entries: [],
    }),
    [issueId],
  );
  const queuedCommentIds = useMemo(
    () =>
      new Set(
        queuedMessageQueue?.entries.map((entry) => entry.comment.id) ?? [],
      ),
    [queuedMessageQueue],
  );
  const [queuedEdit, setQueuedEdit] = useState<{
    commentId: string;
    body: string;
    revision: string;
    stale?: boolean;
  } | null>(null);

  const editingQueuedCommentId = queuedEdit?.commentId ?? null;
  useEffect(() => {
    onQueuedCommentEditingChange?.(editingQueuedCommentId);
  }, [editingQueuedCommentId, onQueuedCommentEditingChange]);
  const beginQueuedEdit = useCallback(
    (commentId: string) => {
      const entry = queuedMessageQueue?.entries.find(
        (candidate) => candidate.comment.id === commentId,
      );
      if (!entry?.canEdit || !queuedMessageQueue) return;
      setQueuedEdit({
        commentId,
        body: entry.comment.body,
        revision: queuedMessageQueue.revision,
      });
    },
    [queuedMessageQueue],
  );

  const saveQueuedEdit = useCallback(
    async (commentId: string, body: string) => {
      if (!queuedEdit || queuedEdit.commentId !== commentId) {
        throw new Error("This queued message is no longer editable.");
      }
      if (queuedEdit.stale) {
        await onAdd(body);
        return;
      }
      if (!onEditQueuedComment)
        throw new Error("This queued message is no longer editable.");
      try {
        await onEditQueuedComment(commentId, body, queuedEdit.revision);
      } catch (error) {
        const payload =
          typeof error === "object" && error !== null
            ? (error as { status?: unknown; body?: unknown; message?: unknown })
            : null;
        const responseBody =
          typeof payload?.body === "object" && payload.body !== null
            ? (payload.body as { code?: unknown; details?: unknown })
            : null;
        const details =
          typeof responseBody?.details === "object" &&
          responseBody.details !== null
            ? (responseBody.details as { code?: unknown })
            : null;
        const code =
          typeof details?.code === "string"
            ? details.code
            : typeof responseBody?.code === "string"
              ? responseBody.code
              : null;
        const stale =
          payload?.status === 409 &&
          (code === "queued_comment_stale_target" ||
            code === "queued_comment_not_pending");
        if (stale) {
          setQueuedEdit((current) =>
            current?.commentId === commentId
              ? { ...current, stale: true }
              : current,
          );
        }
        throw error;
      }
    },
    [onAdd, onEditQueuedComment, queuedEdit],
  );

  useEffect(() => {
    if (!queuedEdit || queuedEdit.stale) return;
    const targetStillQueued = queuedMessageQueue?.entries.some(
      (entry) => entry.comment.id === queuedEdit.commentId,
    );
    if (!targetStillQueued) {
      setQueuedEdit((current) =>
        current ? { ...current, stale: true } : current,
      );
    } else if (
      queuedMessageQueue &&
      queuedEdit.revision !== queuedMessageQueue.revision
    ) {
      // A concurrent reorder/edit refreshes the optimistic-lock token without
      // replacing the Markdown currently in the editor.
      setQueuedEdit((current) =>
        current
          ? { ...current, revision: queuedMessageQueue.revision }
          : current,
      );
    }
  }, [queuedEdit, queuedMessageQueue]);

  const liveWorkLinks = useMemo(
    () =>
      issueStatus === "blocked" && blockerAttention?.state === "covered"
        ? resolveTaskChatLiveWork(
            blockedBy,
            liveIssueIds ?? EMPTY_LIVE_ISSUE_IDS,
            blockerAttention.terminalBlocker,
          )
        : null,
    [
      blockedBy,
      blockerAttention?.state,
      blockerAttention?.terminalBlocker,
      issueStatus,
      liveIssueIds,
    ],
  );

  const blockerLinks = useMemo(
    () =>
      issueStatus === "blocked" && !liveWorkLinks
        ? resolveTaskChatBlockers(
            blockedBy,
            blockerAttention?.terminalBlockerIssueId,
            blockerAttention?.directBlockerIssueId,
            blockerAttention?.terminalBlocker,
          )
        : null,
    [
      blockedBy,
      blockerAttention?.directBlockerIssueId,
      blockerAttention?.terminalBlocker,
      blockerAttention?.terminalBlockerIssueId,
      issueStatus,
      liveWorkLinks,
    ],
  );

  const threadHeaderWithBlockers =
    threadHeader || blockerLinks || liveWorkLinks ? (
      <>
        {threadHeader}
        {liveWorkLinks ? (
          <TaskChatLiveWorkLinks liveWork={liveWorkLinks} placement="top" companyId={companyId} />
        ) : blockerLinks ? (
          <TaskChatBlockerLinks
            directBlocker={blockerLinks.directBlocker}
            ultimateBlocker={blockerLinks.ultimateBlocker}
            placement="top"
          />
        ) : null}
      </>
    ) : undefined;

  const linkedRunMetaById = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<TaskChatThreadProps["linkedRuns"]>[number]
    >();
    for (const run of linkedRuns ?? []) map.set(run.runId, run);
    return map;
  }, [linkedRuns]);

  const statusRelevance = useMemo(
    () => taskChatStatusRelevance(issueStatus, [
      ...(linkedRuns ?? []).map((run) => ({ ...run, id: run.runId })),
      ...(liveRuns ?? []),
      ...(activeRun ? [activeRun] : []),
    ], props.recoveryAction),
    [issueStatus, linkedRuns, liveRuns, activeRun, props.recoveryAction],
  );

  const overviewRunId = useMemo(() => {
    const card = interactions?.find(interaction =>
      isOnboardingWelcomeChoice(interaction) && interaction.status === "answered"
      && interaction.kind === "ask_user_questions" && interaction.result?.answers.some(answer =>
        answer.questionId === "what_next" && answer.optionIds.includes("show_capabilities")));
    return card ? comments.find(comment => comment.id === `interaction-response:${card.id}`)?.consumedByRunId : null;
  }, [comments, interactions]);

  const verificationCaveatsByRunId = useMemo(() => {
    const map = new Map<
      string,
      ReturnType<typeof acceptedSemanticResultVerificationCaveats>
    >();
    for (const run of linkedRuns ?? []) {
      const caveats = acceptedSemanticResultVerificationCaveats(run.resultJson);
      const visible = run.runId === overviewRunId ? caveats.filter(check => !isOverviewVerificationPlaceholder(check)) : caveats;
      if (visible.length > 0) map.set(run.runId, visible);
    }
    return map;
  }, [linkedRuns, overviewRunId]);

  // Historical placeholder comments remain untouched in storage. Projection
  // prefers the accepted semantic result so runs such as DOT-20 recover their
  // real upstream response without a data migration.
  const imageReceipts = useMemo(
    () => preparationReceiptIds(comments, attachments, workProducts),
    [comments, attachments, workProducts],
  );
  const runFileCards = useMemo(() => runFileCardAttachments(workProducts), [workProducts]);
  const projectedComments = useMemo(
    () =>
      comments.flatMap((comment) => {
        if (imageReceipts.has(comment.id)) return [];
        if (comment.authorType === "system" && comment.metadata?.recoveryResponsibility === "system") return [];
        if (statusRelevance.isHistoricalNotice(comment)) return [];
        if (isRedundantAiRecoveryNotice(comment, interactions)) return [];
        if (comment.body !== LEGACY_WITHHELD_RUN_COMMENT || !comment.runId)
          return [comment];
        const resultJson = linkedRunMetaById.get(comment.runId)?.resultJson;
        // Historical native runs wrote a placeholder comment even when the
        // accepted result only yielded for interaction. Do not turn that
        // control-plane wait into an ordinary assistant bubble.
        if (acceptedSemanticResultDisposition(resultJson) === "yielded") {
          return [];
        }
        const summary = acceptedSemanticResultSummary(resultJson);
        return [summary ? { ...comment, body: summary } : comment];
      }),
    [comments, interactions, linkedRunMetaById, statusRelevance, imageReceipts],
  );

  const commentItems = useMemo(
    () =>
      commentsToTaskChatItems(projectedComments, {
        agentMap,
        userLabelMap,
        userProfileMap,
        currentUserId,
        issueAssigneeAgentId,
        verificationCaveatsByRunId,
      }),
    [
      projectedComments,
      agentMap,
      userLabelMap,
      userProfileMap,
      currentUserId,
      issueAssigneeAgentId,
      verificationCaveatsByRunId,
    ],
  );

  // The single in-flight run whose turn we stream live (non-terminal).
  const liveRun = useMemo(() => {
    if (isTerminalIssueStatus(issueStatus)) return null;
    if (activeRun && isLiveIssueRun(activeRun, issueStatus)) return activeRun;
    return (liveRuns ?? []).find((r) => isLiveIssueRun(r, issueStatus)) ?? null;
  }, [activeRun, issueStatus, liveRuns]);

  // The active-run and history queries settle independently. Keep the last live
  // source subscribed until the saved turn can take over, even if both lists are empty.
  const [lastLive, setLastLive] = useState<{
    issueId: typeof issueId;
    companyId: typeof companyId;
    run: NonNullable<typeof liveRun>;
  } | null>(null);
  useLayoutEffect(() => {
    if (liveRun) setLastLive({ issueId, companyId, run: liveRun });
    else setLastLive(previous => previous && previous.issueId === issueId && previous.companyId === companyId ? previous : null);
  }, [issueId, companyId, liveRun]);
  const settlingRun = !liveRun && lastLive && lastLive.issueId === issueId && lastLive.companyId === companyId
    ? lastLive.run : null;

  // Every run we might need a transcript for (history + live), deduped by id.
  const runs = useMemo<RunTranscriptSource[]>(() => {
    const map = new Map<string, RunTranscriptSource>();
    for (const r of linkedRuns ?? []) {
      map.set(r.runId, {
        id: r.runId,
        createdAt: r.createdAt,
        status: r.status,
        adapterType: r.adapterType ?? "",
        runtimeMode: r.runtimeMode,
        hasStoredOutput: r.hasStoredOutput,
        hasLog: r.hasLog,
        logRef: r.logRef,
        logBytes: r.logBytes,
      });
    }
    for (const r of liveRuns ?? []) {
      map.set(r.id, {
        id: r.id,
        createdAt: r.createdAt,
        status: r.status,
        adapterType: r.adapterType,
        runtimeMode: r.runtimeMode,
        hasStoredOutput: map.get(r.id)?.hasStoredOutput,
        logBytes: r.logBytes,
        lastOutputBytes: r.lastOutputBytes,
      });
    }
    if (activeRun) {
      map.set(activeRun.id, {
        id: activeRun.id,
        createdAt: activeRun.createdAt,
        status: activeRun.status,
        adapterType: activeRun.adapterType,
        runtimeMode: activeRun.runtimeMode,
        logBytes: activeRun.logBytes,
        lastOutputBytes: activeRun.lastOutputBytes,
      });
    }
    if (settlingRun && !map.has(settlingRun.id)) map.set(settlingRun.id, settlingRun);
    return [...map.values()];
  }, [linkedRuns, liveRuns, activeRun, settlingRun]);

  const liveSeenRef = useRef<Set<string>>(new Set());
  const openedAt = useMemo(() => Date.now(), [issueId]);
  const scrollNavigation = useTaskChatScrollNavigation();
  const requestedTranscripts = useRef({ issueId, ids: new Set<string>() });
  if (requestedTranscripts.current.issueId !== issueId) {
    requestedTranscripts.current = { issueId, ids: new Set<string>() };
  }
  // Runs whose transcript outlasted INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS on the
  // first open of this issue. Latched per issue so the decision never flips.
  // `deferred` holds only runs that had already settled at that moment, so a
  // live transcript that finishes later stays visible.
  const [slowTranscripts, setSlowTranscripts] = useState<{
    issueId: typeof issueId; ids: ReadonlySet<string>; deferred: ReadonlySet<string>;
  } | null>(null);
  const slowTranscriptsForIssue = slowTranscripts && slowTranscripts.issueId === issueId ? slowTranscripts : null;
  const slowTranscriptRunIds = slowTranscriptsForIssue?.ids ?? EMPTY_RUN_IDS;
  const slowSettledTranscriptRunIds = slowTranscriptsForIssue?.deferred ?? EMPTY_RUN_IDS;
  const [inspectedHistory, setInspectedHistory] = useState({ issueId, ids: new Set<string>() });
  const inspectedRunIds = inspectedHistory.issueId === issueId ? inspectedHistory.ids : EMPTY_RUN_IDS;
  const inspectRun = useCallback((id: string) => {
    setInspectedHistory(previous => previous.issueId === issueId && previous.ids.has(id) ? previous : {
      issueId, ids: new Set(previous.issueId === issueId ? previous.ids : []).add(id),
    });
  }, [issueId]);
  const compactTranscriptDeferral = Boolean(props.compactHistory && !conversationMode && props.onExpandHistory && !scrollNavigation.hash);
  // Persistent agent chats also open with a bounded comment window whose older
  // completed turns already have saved replies; skip fetching their historical
  // run transcripts on open just like compact task opens do.
  const deferSavedCompletedTranscripts = Boolean(
    props.compactHistory && (conversationMode || props.onExpandHistory) && !scrollNavigation.hash,
  );
  const visibleAgentCommentIdsByRun = useMemo(() => indexVisibleAgentCommentIdsByRun(projectedComments), [projectedComments]);
  const steeringAnchorsByRun = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const comment of comments) {
      const runId = comment.steeredIntoRunId;
      if (comment.deletedAt || !runId || !comment.conversationAnchorAt)
        continue;
      const anchorMs = toMs(comment.conversationAnchorAt);
      if (!Number.isFinite(anchorMs)) continue;
      const anchors = map.get(runId) ?? [];
      if (!anchors.includes(anchorMs)) anchors.push(anchorMs);
      map.set(runId, anchors);
    }
    for (const anchors of map.values()) anchors.sort((a, b) => a - b);
    return map;
  }, [comments]);
  const deferredTranscriptRunIds = useMemo(() => {
    const deferred = new Set<string>();
    if (!deferSavedCompletedTranscripts) return deferred;
    if (compactTranscriptDeferral) {
      for (const run of runs) if (slowSettledTranscriptRunIds.has(run.id)) deferred.add(run.id);
    }
    const pendingInteractionRunIds = new Set<string>();
    if (interactions) {
      for (const interaction of interactions) {
        if (interaction.status === "pending" && interaction.sourceRunId) {
          pendingInteractionRunIds.add(interaction.sourceRunId);
        }
      }
    }
    for (const run of runs) {
      if (requestedTranscripts.current.ids.has(run.id) || run.status !== "succeeded" ||
        !run.createdAt || toMs(run.createdAt) > openedAt) continue;
      const meta = linkedRunMetaById.get(run.id);
      if (acceptedSemanticResultDisposition(meta?.resultJson) === "yielded" ||
        steeringAnchorsByRun.has(run.id) || pendingInteractionRunIds.has(run.id)) continue;
      if (hasIndexedVisibleRunAnswer(visibleAgentCommentIdsByRun, run.id, meta?.resultJson)) deferred.add(run.id);
    }
    for (const id of inspectedRunIds) deferred.delete(id);
    return deferred;
  }, [inspectedRunIds, issueId, runs, visibleAgentCommentIdsByRun, linkedRunMetaById, interactions, compactTranscriptDeferral, deferSavedCompletedTranscripts, slowSettledTranscriptRunIds, openedAt, steeringAnchorsByRun]);
  const transcriptRuns = useMemo(() => runs.filter(run =>
    !deferredTranscriptRunIds.has(run.id) &&
    !(deferSavedCompletedTranscripts &&
      initialHistoryPending && isTerminalRunStatus(run.status) && !requestedTranscripts.current.ids.has(run.id)),
  ), [issueId, runs, deferredTranscriptRunIds, deferSavedCompletedTranscripts, initialHistoryPending]);
  useLayoutEffect(() => {
    for (const run of transcriptRuns) requestedTranscripts.current.ids.add(run.id);
  }, [transcriptRuns]);
  const compactNativeRunIds = useMemo(() => new Set(runs.filter(run =>
    props.compactHistory && run.runtimeMode === "native" && !inspectedRunIds.has(run.id) &&
    (!run.createdAt || toMs(run.createdAt) <= openedAt),
  ).map(run => run.id)), [runs, props.compactHistory, inspectedRunIds, openedAt]);
  const settledLegacyCache = useSettledLegacyRunTranscriptCache<TranscriptEntry>({
    companyId,
    runs: transcriptRuns,
    compactHistory: Boolean(props.compactHistory),
    isTerminalStatus: isTerminalRunStatus,
    finishedAtByRunId: linkedRunMetaById,
  });
  const cachedSettledTranscripts = settledLegacyCache.cachedByRunId;
  const nativeRuns = useMemo(
    () => transcriptRuns
      .filter(run => run.runtimeMode === "native")
      .map(run => ({
        ...run, conversationOnly: compactNativeRunIds.has(run.id),
      })),
    [transcriptRuns, compactNativeRunIds],
  );
  const {
    transcriptByRun: nativeTranscriptByRun,
    steeringReceiptsByRun,
    errorsByRun: nativeTranscriptErrorsByRun,
    isInitialHydrating: nativeEventsAreInitiallyHydrating,
    hydratedRunIds: hydratedNativeRunIds,
    terminalHydratedRunIds,
    retry: retryNativeEvents,
  } = useNativeRunTranscripts(nativeRuns, { companyId });
  const steeringReceiptLabelsById = useMemo(() => steeringReceiptLabels({
    comments,
    runId: liveRun?.id,
    agentName: liveRun ? agentMap?.get(liveRun.agentId)?.name : null,
    receipts: liveRun ? steeringReceiptsByRun?.get(liveRun.id) : undefined,
  }), [agentMap, comments, liveRun, steeringReceiptsByRun]);
  const logRuns = useMemo(() => transcriptRuns.filter((run) =>
    !cachedSettledTranscripts.has(run.id) &&
    (!nativeRuns.some((nativeRun) => nativeRun.id === run.id && nativeRun.conversationOnly) ||
      nativeTranscriptErrorsByRun.has(run.id) ||
      (Boolean(hydratedNativeRunIds?.has(run.id)) && (nativeTranscriptByRun.get(run.id)?.length ?? 0) === 0)) && (
    run.runtimeMode !== "native" ||
    // Active runs still need the websocket log stream. Only settled native
    // history can skip the legacy transport when event history is available.
    run.status === "running" || run.status === "queued" ||
    nativeTranscriptErrorsByRun.has(run.id) ||
    (hydratedNativeRunIds?.has(run.id) &&
      (nativeTranscriptByRun.get(run.id)?.length ?? 0) === 0)
  )), [transcriptRuns, cachedSettledTranscripts, nativeRuns, nativeTranscriptErrorsByRun, hydratedNativeRunIds, nativeTranscriptByRun]);
  const {
    transcriptByRun: logTranscriptByRun,
    isInitialHydrating: logsAreInitiallyHydrating,
    hydratedRunIds: rawHydratedLogRunIds,
    truncatedRunIds: rawTruncatedRunIds,
    errorsByRun: logErrorsByRun,
    retry: retryLogs,
  } = useLiveRunTranscripts({ runs: logRuns, companyId, ...(props.compactHistory ? { logReadLimitBytes: COMPACT_RUN_LOG_READ_LIMIT_BYTES } : {}) });
  const hydratedLogRunIds = useMemo(() => {
    if (!rawHydratedLogRunIds || cachedSettledTranscripts.size === 0) return rawHydratedLogRunIds;
    const merged = new Set(rawHydratedLogRunIds);
    for (const [runId] of cachedSettledTranscripts) merged.add(runId);
    return merged;
  }, [rawHydratedLogRunIds, cachedSettledTranscripts]);
  const truncatedRunIds = useMemo(() => {
    if (!rawTruncatedRunIds || cachedSettledTranscripts.size === 0) return rawTruncatedRunIds;
    const merged = new Set(rawTruncatedRunIds);
    for (const [runId, cached] of cachedSettledTranscripts) {
      if (cached.truncated) merged.add(runId);
    }
    return merged;
  }, [rawTruncatedRunIds, cachedSettledTranscripts]);
  const fallbackByRunRef = useRef(
    new Map<string, NonNullable<ReturnType<typeof logTranscriptByRun.get>>>(),
  );
  const transcriptByRun = useMemo(() => {
    const next = new Map(logTranscriptByRun);
    for (const [runId, cached] of cachedSettledTranscripts) {
      next.set(runId, cached.entries);
    }
    for (const run of nativeRuns) {
      const nativeTranscript = nativeTranscriptByRun.get(run.id) ?? [];
      const logTranscript = logTranscriptByRun.get(run.id) ?? [];
      if (nativeTranscriptErrorsByRun.has(run.id) && logTranscript.length > 0) {
        fallbackByRunRef.current.set(run.id, logTranscript);
      }
      const fallback = fallbackByRunRef.current.get(run.id);
      const lastTimestamp = (entries: typeof nativeTranscript) =>
        entries.reduce((latest, entry) => Math.max(latest, toMs(entry.ts)), 0);
      // Keep a newer fallback visible through native transport recovery. An
      // empty successful poll must not rewind a response the reader just saw.
      if (
        fallback &&
        (nativeTranscriptErrorsByRun.has(run.id) ||
          lastTimestamp(nativeTranscript) < lastTimestamp(fallback))
      ) {
        next.set(run.id, fallback);
      } else if (nativeTranscript.length > 0) {
        fallbackByRunRef.current.delete(run.id);
        next.set(run.id, nativeTranscript);
      }
    }
    for (const id of fallbackByRunRef.current.keys()) {
      if (!nativeRuns.some((run) => run.id === id))
        fallbackByRunRef.current.delete(id);
    }
    const overview = overviewRunId ? next.get(overviewRunId) : undefined;
    if (overviewRunId && overview) {
      next.set(overviewRunId, overview.filter(entry => !(entry.kind === "provider_activity"
        && entry.family === "verification" && entry.payload.status === "not_run"
        && isOverviewVerificationPlaceholder(entry.payload))));
    }
    for (const run of linkedRuns ?? []) {
      const entries = run.undoneFrom ? next.get(run.runId) : undefined;
      if (entries) next.set(run.runId, transcriptBeforeUndo(entries, run.undoneFrom));
    }
    return next;
  }, [
    linkedRuns,
    overviewRunId,
    cachedSettledTranscripts,
    logTranscriptByRun,
    nativeRuns,
    nativeTranscriptByRun,
    nativeTranscriptErrorsByRun,
  ]);
  settledLegacyCache.useRecordEffect({
    transcriptByRun: logTranscriptByRun,
    hydratedLogRunIds: rawHydratedLogRunIds,
    truncatedRunIds: rawTruncatedRunIds,
    logErrorsByRun,
  });

  const tailOwner = liveRun ?? settlingRun;
  const tailHasTranscript = tailOwner != null && (transcriptByRun.get(tailOwner.id)?.length ?? 0) > 0;
  const tailOwnerIsNative = tailOwner != null && (isNativePaperclipRunnerRun(tailOwner) ||
    isNativePaperclipRunnerRun(runs.find((run) => run.id === tailOwner.id)));
  const heldPaperclipRunnerRunId = tailOwner && tailOwnerIsNative && (liveRun || tailHasTranscript)
    ? tailOwner.id : null;
  const tailOwnerStartedAtMs = tailOwner ? toMs(tailOwner.startedAt ?? tailOwner.createdAt) : null;
  const heldRunnerResult = heldPaperclipRunnerRunId ? linkedRunMetaById.get(heldPaperclipRunnerRunId)?.resultJson : null;
  const heldRunnerAwaitingContinuation = Boolean(heldPaperclipRunnerRunId && (
    acceptedSemanticResultDisposition(heldRunnerResult) === "yielded" ||
    interactions?.some((interaction) => interaction.sourceRunId === heldPaperclipRunnerRunId && interaction.status === "pending")
  ));
  const heldRunnerWaitSummary = acceptedSemanticResultWaitSummary(heldRunnerResult);
  const { finalText: finalTextForCommentDedup, requireMatchingFinalText } = usePaperclipRunnerTaskCommentPresentation({
    runId: heldPaperclipRunnerRunId,
    provider: tailOwner ? agentMap?.get(tailOwner.agentId)?.adapterConfig?.provider : undefined,
    entries: heldPaperclipRunnerRunId ? transcriptByRun.get(heldPaperclipRunnerRunId) : undefined,
    awaitingContinuation: heldRunnerAwaitingContinuation,
    waitSummary: heldRunnerWaitSummary,
  });

  // Runs observed non-terminal while mounted: their turns ANIMATE the fold when
  // they settle. Runs already terminal at mount collapse instantly.
  useEffect(() => {
    if (liveRun) liveSeenRef.current.add(liveRun.id);
  }, [liveRun]);

  // Each terminal run's turn anchors immediately after the run's last comment
  // (its reply bubble), via the comment.runId linkage — the summary line lands
  // below the bubble, where the live "Running…" pill sat. A run with no linked
  // comment (stopped run, or reply not yet fetched) instead slots into the
  // backbone chronologically at its start time (PAP-367).
  const lastCommentIdByRun = useMemo(() => {
    const map = new Map<string, string>();
    for (const comment of projectedComments) {
      if (comment.deletedAt || !comment.runId || !comment.id) continue;
      map.set(comment.runId, comment.id);
    }
    // A settled Paperclip turn normally attaches to its durable final reply.
    // Same-turn steering splits that causal interval into timestamped segments,
    // so each segment must stay unanchored and interleave around the injected
    // human bubble through the chronological assembler.
    for (const comment of projectedComments) {
      const runId = comment.steeredIntoRunId;
      if (!comment.deletedAt && runId && comment.conversationAnchorAt) {
        map.delete(runId);
      }
    }
    return map;
  }, [projectedComments]);

  // A native-runner Plan is part of the turn that wrote its current revision.
  // Legacy adapters do not expose the semantic write_document boundary needed
  // for stable embedding, so their Plans remain chronological thread entries.
  // Prefer a native review request's explicit run binding; while that request
  // is still being created, infer the native owner from the document timestamp.
  const planDocumentOwnerRunId = useMemo(() => {
    // Coordinator keeps saved plans in document chronology. A run may write
    // several documents (or use shell tools with no semantic write boundary);
    // attaching the plan to its last write can put it after the resulting work.
    if (!planDocument || coordinatorEnabled) return null;
    const candidates = new Map<
      string,
      {
        id: string;
        adapterType: string;
        runtimeMode?: string | null;
        agentId?: string | null;
        createdAt?: Date | string | null;
        startedAt?: Date | string | null;
        finishedAt?: Date | string | null;
      }
    >();
    for (const run of linkedRuns ?? []) {
      candidates.set(run.runId, {
        ...run,
        id: run.runId,
        adapterType: run.adapterType ?? "",
      });
    }
    for (const run of liveRuns ?? []) candidates.set(run.id, run);
    if (activeRun) candidates.set(activeRun.id, activeRun);

    const linkedReview = (interactions ?? []).find((interaction) => {
      if (!interaction.sourceRunId) return false;
      const sourceRun = candidates.get(interaction.sourceRunId);
      return (
        isNativePaperclipRunnerRun(sourceRun) &&
        interactionTargetsPlanRevision(interaction, planDocument)
      );
    });
    if (linkedReview?.sourceRunId) return linkedReview.sourceRunId;

    const documentAtMs = toMs(planDocument.updatedAt);
    const matchingRuns = [...candidates.values()].filter((run) => {
      if (!isNativePaperclipRunnerRun(run)) return false;
      if (
        planDocument.updatedByAgentId &&
        run.agentId &&
        planDocument.updatedByAgentId !== run.agentId
      ) {
        return false;
      }
      const startedAtMs = toMs(run.startedAt ?? run.createdAt);
      const finishedAtMs = run.finishedAt
        ? toMs(run.finishedAt)
        : Number.POSITIVE_INFINITY;
      return (
        startedAtMs <= documentAtMs + 1_000 &&
        documentAtMs <= finishedAtMs + 1_000
      );
    });
    matchingRuns.sort(
      (a, b) =>
        toMs(b.startedAt ?? b.createdAt) - toMs(a.startedAt ?? a.createdAt),
    );
    return matchingRuns[0]?.id ?? null;
  }, [activeRun, coordinatorEnabled, interactions, linkedRuns, liveRuns, planDocument]);

  const planDocumentSourceRunId = planDocumentOwnerRunId &&
    !deferredTranscriptRunIds.has(planDocumentOwnerRunId) &&
    ((transcriptByRun.get(planDocumentOwnerRunId)?.length ?? 0) > 0 ||
      !runs.some(run => run.id === planDocumentOwnerRunId && isTerminalRunStatus(run.status)))
    ? planDocumentOwnerRunId : null;

  const planTurnItem = useMemo<TaskChatPlanDocumentItem | null>(() => {
    if (!planDocument || !planDocumentSourceRunId) return null;
    return {
      id: `plan-doc:${planDocument.latestRevisionId ?? planDocument.id}`,
      kind: "plan_document",
      document: planDocument,
    };
  }, [planDocument, planDocumentSourceRunId]);

  const [inlineSecretProposalIds, setInlineSecretProposalIds] = useState<Set<string>>(() => new Set());
  const handleInlineSecretProposalIdsChange = useCallback((ids: string[]) => {
    setInlineSecretProposalIds((prev) => {
      if (prev.size === ids.length && ids.every((id) => prev.has(id))) {
        return prev;
      }
      return new Set(ids);
    });
  }, []);

  // Comments, interactions, and the plan-doc marker merged into one
  // chronological backbone (same sort keys and same-run handoff shift as the
  // legacy buildIssueChatMessages), so plan-mode confirmation/question cards
  // land where they happened in the conversation.
  const orderedEntries = useMemo(() => {
    const entries: {
      ms: number;
      order: number;
      id: string;
      item: TaskChatItem;
    }[] = [];
    // commentsToTaskChatItems skips deleted comments — mirror its filter so the
    // two lists stay index-aligned.
    const deletedCommentIds = new Set(
      projectedComments
        .filter((comment) => Boolean(comment.deletedAt))
        .map((comment) => comment.id),
    );
    const visibleComments = projectedComments.filter(
      (comment) => !comment.deletedAt,
    );
    const positions = chatCommentPositions(
      visibleComments.filter(comment => !queuedCommentIds.has(comment.id)),
      conversationMode ? "conversation" : "task",
    );
    visibleComments.forEach((comment, index) => {
      if (queuedCommentIds.has(comment.id)) return;
      if (
        comment.origin === "fast_response" &&
        comment.fastResponseSourceCommentId &&
        (queuedCommentIds.has(comment.fastResponseSourceCommentId) ||
          deletedCommentIds.has(comment.fastResponseSourceCommentId))
      ) {
        return;
      }
      // The live/settling runner lane already renders this run's final answer.
      // Keep a just-persisted duplicate out of the backbone until the complete
      // canonical bubble + Worked header can replace that lane atomically.
      if (
        heldPaperclipRunnerRunId &&
        isRunnerResponseComment({
          comment,
          runId: heldPaperclipRunnerRunId,
          runStartedAtMs: tailOwnerStartedAtMs,
          finalText: finalTextForCommentDedup,
          requireMatchingFinalText,
        })
      )
        return;
      const item = commentItems[index];
      if (!item) return;
      entries.push({
        ...positions.get(comment.id)!,
        id: item.id,
        item,
      });
    });
    for (const interaction of interactions ?? []) {
      // Withdrawn/superseded confirmations are retracted calls to action — drop
      // them so a dead card never stacks above the one that replaced it.
      if (isSuppressedThreadInteraction(interaction)) continue;
      // A never-rendered card — a degenerate `ask_user_questions` (e.g. the
      // onboarding `Test / A` placeholder) or a stale sibling superseded by a
      // newer question (PAP-437) — is filtered here so it leaves no empty slot
      // or gap in the ordered backbone (PAP-424, plan from PAP-420).
      const isSupersededQuestionReceipt =
        interaction.kind === "ask_user_questions" &&
        interaction.status !== "pending" &&
        interaction.result?.expirationReason ===
          "superseded_by_newer_interaction";
      if (
        shouldHideInteractionCard(interaction) &&
        !isSupersededQuestionReceipt
      )
        continue;
      // Secret proposals owned by the rich inline TaskSuggestedSecretsCard are
      // suppressed from the generic interaction list so users never see two
      // actionable approval cards or duplicate receipts for one suggestion.
      if (
        interaction.kind === "request_confirmation" &&
        interaction.payload.secretProposal &&
        inlineSecretProposalIds.has(interaction.payload.secretProposal.proposalId)
      ) {
        continue;
      }
      // The plan preview is already embedded at this run's write_document
      // boundary. Pending controls live in the composer takeover, so mounting
      // the interaction's second preview here would make the plan jump and
      // duplicate during the live-to-settled handoff.
      if (
        interaction.status === "pending" &&
        planDocument &&
        planDocumentSourceRunId === interaction.sourceRunId &&
        interactionTargetsPlanRevision(interaction, planDocument)
      ) {
        continue;
      }
      const welcome = isOnboardingWelcomeChoice(interaction)
        ? visibleComments.find(comment => comment.id === interaction.sourceCommentId)
        : undefined;
      const createdAtMs = welcome
        ? Math.max(toMs(interaction.createdAt), toMs(welcome.conversationAnchorAt ?? welcome.createdAt))
        : toMs(interaction.createdAt);
      // A routine offer follows the same run's completion message even when
      // the agent made it before that message was saved.
      const handoffAtMs =
        (interaction.kind === "request_confirmation" || interaction.kind === "suggest_routine"
          || interaction.kind === "recommend_routine_template"
          || interaction.kind === "propose_responsibility_bar" || interaction.kind === "propose_automation"
          || interaction.kind === "propose_dashboard_changes") && interaction.sourceRunId
          ? latestSameRunHandoffTimestamp({
              interactionCreatedAtMs: createdAtMs,
              sourceRunId: interaction.sourceRunId,
              comments,
              timelineEvents: timelineEvents ?? [],
              linkedRuns: linkedRuns ?? [],
              liveRuns: liveRuns ?? [],
            })
          : null;
      const id = `interaction:${interaction.id}`;
      entries.push({
        // Question forms and plan previews remain where they were asked. Their
        // separately projected human responses stay at resolvedAt.
        ms: isResolvedPlanConfirmation(interaction)
          ? (handoffAtMs ?? createdAtMs)
          : interactionThreadAnchorMs(interaction, handoffAtMs ?? createdAtMs),
        order: 2,
        id,
        item: { id, kind: "interaction", interaction },
      });
    }
    for (const entry of buildDocumentThreadEntries(documents, props.creationActivity, (userId) => userProfileMap?.get(userId)?.label)) {
      entries.push(entry);
    }
    for (const workProduct of workProducts) {
      const id = `resource:deliverable:${workProduct.id}`;
      const href = workProductHref(workProduct);
      entries.push({
        ms: toMs(workProduct.createdAt),
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "deliverable",
          title: workProduct.title,
          subtitle: [
            workProduct.type.replaceAll("_", " "),
            workProduct.status,
            workProduct.reviewState !== "none" ? workProduct.reviewState : null,
          ]
            .filter(Boolean)
            .join(" · "),
          href: safeNavigableUrl(href),
          timestamp: new Date(workProduct.createdAt).toISOString(),
          workProduct,
        },
      });
    }
    for (const attachment of selectAgentArtifactAttachments(
      attachments,
      workProducts,
    )) {
      const id = `resource:attachment:${attachment.id}`;
      entries.push({
        ms: toMs(attachment.createdAt),
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "attachment",
          title: attachment.originalFilename ?? "Agent attachment",
          subtitle: `${attachment.contentType} · ${formatResourceBytes(attachment.byteSize)}`,
          href: safeNavigableUrl(attachment.openPath ?? attachment.contentPath),
          timestamp: new Date(attachment.createdAt).toISOString(),
          attachment,
        },
      });
    }
    if (planDocument && !planDocumentSourceRunId) {
      const id = `plan-doc:${planDocument.latestRevisionId ?? planDocument.id}`;
      entries.push({
        ms: toMs(planDocument.updatedAt),
        order: 0,
        id,
        item: {
          id,
          kind: "plan_document",
          document: planDocument,
        },
      });
    }
    for (const item of createdProjectItems) {
      entries.push({ id: item.id, item, ms: toMs(item.timestamp), order: 2 });
    }
    for (const item of createdSkillItems) {
      entries.push({ id: item.id, item, ms: toMs(item.timestamp), order: 2 });
    }
    for (const item of recordActivityItems) {
      entries.push({ id: item.id, item, ms: toMs(item.timestamp), order: 2 });
    }
    for (const item of routineEditItems) {
      entries.push({ id: item.id, item, ms: toMs(item.timestamp), order: 2 });
    }
    for (const item of createdTaskItems) {
      entries.push({ id: item.id, item, ms: toMs(item.timestamp), order: 3 });
    }
    // Older sessions arrive with their surrounding messages when history is
    // paged in; otherwise they would collect above the loaded conversation.
    const historyStart = hasOlderComments
      ? Math.min(...visibleComments.map((comment) => toMs(comment.conversationAnchorAt ?? comment.createdAt)))
      : -Infinity;
    for (const [index, browser] of browsers.entries()) {
      if (toMs(browser.createdAt) < historyStart) continue;
      const id = `browser:${browser.sessionId}`;
      entries.push({
        id,
        ms: toMs(browser.createdAt),
        order: 2,
        item: {
          id,
          kind: "browser",
          browser,
          label: browsers.length > 1 ? `Browser ${index + 1}` : "Browser",
          timestamp: browser.createdAt,
        },
      });
    }
    for (const timer of issueTimers) {
      if (toMs(timer.createdAt) < historyStart) continue;
      const id = `timer:${timer.id}`;
      entries.push({
        id,
        ms: toMs(timer.createdAt),
        order: 2,
        item: {
          id,
          kind: "timer",
          timer,
          timestamp: timer.createdAt,
        },
      });
    }
    return entries.sort(
      (a, b) => a.ms - b.ms || a.order - b.order || a.id.localeCompare(b.id),
    );
  }, [
    createdProjectItems,
    createdSkillItems,
    recordActivityItems,
    routineEditItems,
    createdTaskItems,
    browsers,
    issueTimers,
    hasOlderComments,
    comments,
    projectedComments,
    commentItems,
    conversationMode,
    interactions,
    documents,
    props.creationActivity,
    userProfileMap,
    workProducts,
    attachments,
    timelineEvents,
    linkedRuns,
    liveRuns,
    planDocument,
    planDocumentSourceRunId,
    heldPaperclipRunnerRunId,
    requireMatchingFinalText,
    tailOwnerStartedAtMs,
    finalTextForCommentDedup,
    queuedCommentIds,
    inlineSecretProposalIds,
  ]);

  const legacyTimelineAnchorsByRun = useMemo(() => {
    const windows = new Map<
      string,
      {
        adapterType: string;
        runtimeMode?: string | null;
        startMs: number;
        endMs: number;
      }
    >();
    for (const run of linkedRuns ?? []) {
      windows.set(run.runId, {
        adapterType: run.adapterType ?? "",
        runtimeMode: run.runtimeMode,
        startMs: toMs(run.startedAt ?? run.createdAt),
        endMs: run.finishedAt ? toMs(run.finishedAt) : Number.POSITIVE_INFINITY,
      });
    }
    for (const run of liveRuns ?? []) {
      windows.set(run.id, {
        adapterType: run.adapterType,
        runtimeMode: run.runtimeMode,
        startMs: toMs(run.startedAt ?? run.createdAt),
        endMs: run.finishedAt ? toMs(run.finishedAt) : Number.POSITIVE_INFINITY,
      });
    }
    if (activeRun) {
      windows.set(activeRun.id, {
        adapterType: activeRun.adapterType,
        runtimeMode: activeRun.runtimeMode,
        startMs: toMs(activeRun.startedAt ?? activeRun.createdAt),
        endMs: activeRun.finishedAt
          ? toMs(activeRun.finishedAt)
          : Number.POSITIVE_INFINITY,
      });
    }

    const anchorsByRun = new Map<string, number[]>();
    for (const [runId, window] of windows) {
      if (
        isNativePaperclipRunnerRun(window) ||
        !Number.isFinite(window.startMs)
      ) {
        continue;
      }
      const anchors = orderedEntries
        .map((entry) => entry.ms)
        .filter(
          (entryMs) =>
            Number.isFinite(entryMs) &&
            entryMs > window.startMs &&
            entryMs <= window.endMs,
        );
      if (anchors.length > 0) {
        anchorsByRun.set(
          runId,
          [...new Set(anchors)].sort((a, b) => a - b),
        );
      }
    }
    return anchorsByRun;
  }, [activeRun, linkedRuns, liveRuns, orderedEntries]);

  // Boolean gate (stable across the host's per-render brief objects) so the
  // heavy assembly memo doesn't recompute on every parent render.
  const hasBrief = Boolean(issueBrief);

  const commentsById = useMemo(() => new Map(projectedComments.map(comment => [comment.id, comment])), [projectedComments]);
  const settledTranscriptByRun = useMemo(() => {
    if (!liveRun || steeringAnchorsByRun.has(liveRun.id) || legacyTimelineAnchorsByRun.has(liveRun.id)) return transcriptByRun;
    const settled = new Map(transcriptByRun);
    settled.delete(liveRun.id);
    return settled;
  }, [liveRun, steeringAnchorsByRun, legacyTimelineAnchorsByRun, transcriptByRun]);
  const assembledTranscriptByRun = useStructurallyShared(settledTranscriptByRun, shareEqualMap);
  const { items, itemTimes: assembledItemTimes, settledRunIds: assembledSettledRunIds, settledReplyRunIds } = useMemo<{
    items: TaskChatItem[];
    itemTimes: Map<string, number>;
    settledRunIds: Set<string>;
    settledReplyRunIds: Set<string>;
  }>(() => {
    // Runs whose settled turn made it into the assembled thread — the live tail
    // hands off to this as its "the settled turn has rendered" signal (PAP-462
    // B4), so the transcript stays mounted through the settle gap without ever
    // double-rendering beside its own settled turn.
    const settledRunIds = new Set<string>();
    const settledReplyRunIds = new Set<string>();
    const sourceRunByItemId = new Map<string, string>();
    for (const { item } of orderedEntries) {
      if (item.kind !== "message" || item.author !== "agent") continue;
      const comment = commentsById.get(item.id);
      const runId = comment?.createdByRunId ?? comment?.runId ?? comment?.derivedCreatedByRunId;
      if (runId) sourceRunByItemId.set(item.id, runId);
    }
    const entriesWithFailures = [...orderedEntries];
    for (const question of pendingQuestions.questions) {
      const id = `pending-question:${question.subject.id}`;
      entriesWithFailures.push({ id, ms: toMs(question.createdAt), order: 4, item: { id, kind: "pending_question", question } });
    }
    for (const receipt of decisionReceipts.receipts) {
      if (toMs(receipt.resolvedAt) < conversationWindowStart) continue;
      entriesWithFailures.push({ id: `decision-receipt:${receipt.id}`, ms: toMs(receipt.resolvedAt), order: 4,
        item: { id: `decision-receipt:${receipt.id}`, kind: "decision_receipt", receipt } });
    }
    for (const handoff of standaloneChatHandoffs(linkedHandoffs, interactions ?? [])) {
      if (toMs(handoff.createdAt) < conversationWindowStart) continue;
      entriesWithFailures.push({ id: handoff.id, ms: toMs(handoff.createdAt), order: 4,
        item: { id: handoff.id, kind: "task_handoff", handoff, animateEntry: liveHandoffIds.has(handoff.id) } });
    }
    // Settled turns for every terminal run whose transcript we have. Provider
    // commentary, grouped activity (including reasoning summaries), and
    // terminal request receipts remain in transcript order. Final text is
    // owned by a posted completion comment when one exists. Yielded interaction
    // runs remain activity/waiting state and never occupy a final-response slot.
    const settledTurns: {
      turn: TaskChatTurnItem;
      sourceRunId: string;
      anchorCommentId: string | null;
      startMs: number;
    }[] = [];
    // Raw summary inputs per turn id, so back-to-back same-agent runs can
    // coalesce into one "Worked" row in the final pass (PAP-362).
    const turnMergeMetaById = new Map<string, SettledTurnMergeMeta>();
    let previousExecutionWaitKey: string | null = null;
    for (const listedRun of runs) {
      if (liveRun && listedRun.id === liveRun.id) continue;
      const entries = assembledTranscriptByRun.get(listedRun.id) ?? [];
      const source = isTerminalRunStatus(listedRun.status) || listedRun.id === settlingRun?.id
        ? listedRun : { ...listedRun, status: endedRunStatus(entries) ?? listedRun.status };
      if (!isTerminalRunStatus(source.status)) continue;
      const meta = linkedRunMetaById.get(source.id);
      const credentialAccess = credentialAccessNotice(meta ? {
        ...meta,
        agentName: meta.agentName || agentMap?.get(meta.agentId)?.name,
      } : undefined, currentUserId, userLabelMap);
      const historical = statusRelevance.isHistoricalRun(source.id);
      // A workspace admission attempt never started provider work. Its live
      // successor owns the waiting indicator; retain this attempt in the run log.
      if (source.status === "cancelled" && (meta?.errorCode === "workspace_busy" || meta?.errorCode === "agent_directory_busy")) {
        settledRunIds.add(source.id);
        continue;
      }
      // /new is represented by its durable comment boundary, not an empty
      // model response or a completed-run notice.
      if (meta?.resultJson?.conversationReset === true) { settledRunIds.add(source.id); continue; }
      // A queued continuation can become unnecessary while another turn finishes
      // the task. Keep that cancellation in the run log, not the conversation.
      // Apply this before native stop markers are assembled as well.
      if (
        source.status === "cancelled" &&
        entries.length === 0 &&
        (meta?.errorCode === "issue_not_in_progress" ||
          meta?.errorCode === "chat_completion_superseded" ||
          (meta?.errorCode === "issue_terminal_status" && !meta.startedAt))
      ) {
        settledRunIds.add(source.id);
        continue;
      }
      // Historical pre-admission cancellations describe a wait, not failed
      // work. Collapse repeated observations of that hold, retaining real
      // execution and any transcript/comment content between wait episodes.
      const executionWait =
        source.status === "cancelled" &&
        !meta?.startedAt &&
        meta?.errorCode === "execution_reconciliation_required" &&
        entries.length === 0 &&
        !lastCommentIdByRun.has(source.id);
      if (executionWait) {
        settledRunIds.add(source.id);
        if (historical || props.interruption) continue;
        const wait = meta?.resultJson?.executionWait;
        const waitKey = wait && typeof wait === "object" && "recoveryActionId" in wait
          ? String(wait.recoveryActionId)
          : "execution_reconciliation_required";
        if (previousExecutionWaitKey !== waitKey) {
          const id = `${source.id}:execution-wait`;
          entriesWithFailures.push({
            ms: toMs(meta?.finishedAt ?? meta?.createdAt),
            order: 3,
            id,
            item: {
              id, kind: "marker", variant: "interrupted", tone: "neutral",
              label: "Waiting to resume",
              detail: "The previous execution needs to be checked before work can continue. See the task’s execution hold for the next action. Individual checks remain in the run history.",
            },
          });
        }
        previousExecutionWaitKey = waitKey;
        continue;
      }
      previousExecutionWaitKey = null;
      const compactionMarkers = settledCompactionMarkers(entries, source.id);
      for (const marker of compactionMarkers) {
        entriesWithFailures.push({ id: marker.id, ms: toMs(marker.createdAtIso), order: 3, item: marker });
      }
      const acceptedSummary = acceptedSemanticResultSummary(meta?.resultJson);
      const parsedSource = transcriptToTaskChatItems(entries, {
        runId: source.id,
        agentName: meta?.agentName,
        running: false,
      });
      // A run that posted a card yielded to that card. Its wake summary
      // describes the wait, not an answer, so it never becomes the turn's
      // reply, even after the card is answered.
      const sourceHasAttentionCard = (interactions ?? []).some(
        (interaction) =>
          interaction.sourceRunId === source.id &&
          !isSuppressedThreadInteraction(interaction),
      );
      const sourceAcceptedResponseWake =
        source.status === "succeeded" &&
        !sourceHasAttentionCard &&
        paperclipRunnerAcceptedResponseWake(parsedSource, source.id);
      const sourceYielded =
        (acceptedSemanticResultDisposition(meta?.resultJson) === "yielded" ||
          entries.some(
            (entry) =>
              entry.kind === "run_result" && entry.disposition === "yielded",
          )) &&
        !sourceAcceptedResponseWake;
      const sourceIsPaperclipRunner = isNativePaperclipRunnerRun(source);
      const sourceAllowSummaryFallback = !sourceIsPaperclipRunner ||
        terminalHydratedRunIds.has(source.id) ||
        entries.some((entry) => entry.kind === "run_terminal");
      const decidedCommentId = presentationDecisionCommentId(meta?.resultJson);
      const progressCommentIds = semanticProgressCommentIds(meta?.resultJson);
      const answerIds = visibleAgentCommentIdsByRun.get(source.id);
      const sourcePresentationCommentId = decidedCommentId === undefined
        ? answerIds?.findLast(id => !progressCommentIds.has(id)) ?? null
        : decidedCommentId && answerIds?.includes(decidedCommentId) ? decidedCommentId : null;
      const sourceHasPresentationComment = sourcePresentationCommentId !== null;
      const sourcePresentationText = sourcePresentationCommentId ? commentsById.get(sourcePresentationCommentId)?.body : null;
      // A yielded wait is not an answer, but prose the agent wrote before it
      // yielded (explaining the question card it posted, say) is. It streamed
      // into view live, so the settled turn keeps it in place.
      const sourceYieldedResponse =
        sourceIsPaperclipRunner && sourceYielded && !sourceHasPresentationComment
          ? paperclipRunnerFinalResponse(parsedSource, {
              runId: source.id,
              agentName: meta?.agentName,
              allowFallback: false,
              yielded: true,
              waitSummary: acceptedSemanticResultWaitSummary(meta?.resultJson),
            })
          : undefined;
      const sourceHasNativeResponse =
        sourceIsPaperclipRunner &&
        (Boolean(sourceYieldedResponse) || !sourceYielded) &&
        (sourceHasPresentationComment || Boolean(sourceYieldedResponse) ||
          Boolean(acceptedSummary) ||
          entries.some(
            (entry) =>
              (entry.kind === "assistant" &&
                entry.channel !== "progress" &&
                Boolean(entry.text.trim())) ||
              (entry.kind === "run_result" && Boolean(entry.summary.trim())),
          ));
      const sourceHasNativeStop =
        sourceIsPaperclipRunner &&
        (source.status === "failed" ||
          source.status === "timed_out" ||
          source.status === "cancelled" ||
          source.status === "interrupted");
      if (sourceHasNativeStop) {
        settledRunIds.add(source.id);
        const code =
          meta?.errorCode ??
          (source.status === "timed_out"
            ? "native_runner_timed_out"
            : "native_runner_process_exited");
        const label =
          code === "native_provider_runtime_missing" && source.status === "failed"
            ? "Runtime missing"
            : code === "native_provider_model_rejected" && source.status === "failed"
            ? "Model unavailable"
            : code === "antigravity_swarm_unavailable" && source.status === "failed"
            ? swarmFailureNeedsAction(meta?.resultJson) ? "Swarm did not start" : "Swarm did not finish"
            : code === "native_provider_approval_required" && source.status === "failed"
            ? "Approval required"
            : code === "native_provider_usage_limit" && source.status === "failed"
            ? "Usage limit reached"
            : code === "sandbox_disk_full" && source.status === "failed"
            ? "Disk full"
            : source.status === "cancelled"
              ? "Run cancelled"
              : source.status === "interrupted"
                ? "Run interrupted"
                : source.status === "timed_out"
                  ? "Run timed out"
                  : "Run failed";
        const responseBoundary = sourceHasNativeResponse
          ? " after returning a final response"
          : "";
        const detail =
          source.status === "cancelled"
            ? `The run was cancelled${responseBoundary}.`
            : source.status === "interrupted"
              ? `The run was interrupted${responseBoundary}.`
              : code === "native_provider_runtime_missing"
                ? "The selected provider runtime is missing a required package. Reinstall or rebuild Paperclip with its bundled provider dependencies, restart the server, then test the agent's runtime before retrying."
              : code === "native_provider_approval_required"
                ? "This operation requires approval, but this runner has no interactive approval handler. Review the operation and update the agent's permission setting before retrying."
                : code === "native_provider_model_rejected"
                ? `${props.interruption?.observedRunId === source.id && props.interruption.rejectedModel
                    ? `The provider rejected the model "${props.interruption.rejectedModel}".`
                    : meta?.error || "The provider rejected the selected model."} Choose a supported model or clear the task's model override, then retry.`
                : code === "antigravity_swarm_unavailable" && source.status === "failed"
                  // The swarm route's own plain sentence; never the code.
                  ? meta?.error?.trim() || "Swarm did not start, and nothing was changed. Send /swarm again to try once more."
                : code === "native_provider_usage_limit" &&
                    source.status === "failed"
                  ? "The model provider has reached its current usage limit. Try again after the limit resets."
                  : code === "sandbox_disk_full" && source.status === "failed"
                  ? "The agent filled the disk of its computer, so the run stopped. Ask the agent to use less disk space, then retry."
                  : code === "provider_frame_too_large"
                    ? "Provider output exceeded the safe limit."
                    : source.status === "timed_out"
                      ? `The runner timed out${responseBoundary} (${code}).`
                      : `The runner stopped${responseBoundary} (${code}).`;
        const id = `${source.id}:failure`;
        const runAgent = meta?.agentId
          ? agentMap?.get(meta.agentId)
          : undefined;
        const finishedAt =
          meta?.finishedAt ?? meta?.startedAt ?? meta?.createdAt;
        const provider = source.status === "failed" ? meta?.execution?.pickupExpiredFor : null;
        const agentRef = runAgent ? encodeURIComponent(agentRouteRef(runAgent))
          : (credentialAccess || provider) && meta?.agentId ? encodeURIComponent(meta.agentId) : undefined;
        const expiredPickup = provider && Object.hasOwn(PICKUP_PROVIDER_NAMES, provider) && agentRef ? {
          providerName: PICKUP_PROVIDER_NAMES[provider],
          runtimeHref: provider === "claude_duet" ? null : agentDetailHref(agentRef, "runtime"),
        } : undefined;
        const diskFullBesideInterruption = Boolean(props.interruption) && code === "sandbox_disk_full" && source.status === "failed";
        if (!historical && (!props.interruption || credentialAccess || expiredPickup || diskFullBesideInterruption ||
            (props.interruption.responsibility === "user" &&
              ["native_provider_model_rejected", "native_provider_approval_required"].includes(code)))) entriesWithFailures.push({
          ms: toMs(finishedAt),
          order: 3,
          id,
          item: {
            id,
            kind: "marker",
            variant: "interrupted",
            tone: source.status === "cancelled" ? "neutral" : "error",
            label,
            detail,
            // A /swarm the route refused for something the person must change (another model,
            // a planning run) has no Retry; one that ran and failed (no result, helpers timed
            // out) keeps it. The same rule as the server's task interruption state.
            retryable: code !== "native_session_cleanup_quarantined" && !diskFullBesideInterruption &&
              !(code === "antigravity_swarm_unavailable" && swarmFailureNeedsAction(meta?.resultJson)),
            ...(credentialAccess ? { credentialAccess, retryable: false } : {}),
            ...(expiredPickup ? { expiredPickup, retryable: false } : {}),
            collapsible: true,
            runId: source.id,
            createdAtIso: finishedAt
              ? new Date(finishedAt).toISOString()
              : undefined,
            runHref: agentRef ? `/agents/${agentRef}/runs/${encodeURIComponent(source.id)}` : undefined,
          },
        });
      }
      // A failed run still needs its own retry target when it produced output
      // or a final comment. Otherwise the thread keeps retrying an older run.
      const sourceHasLegacyStop = !sourceIsPaperclipRunner && (
        source.status === "failed" || source.status === "timed_out" ||
        (source.status === "cancelled" && entries.length === 0)
      );
      if (sourceHasLegacyStop) {
        settledRunIds.add(source.id);
        const code = meta?.errorCode ?? "native_runner_process_exited";
        const retryDetail = props.scheduledRetry?.status === "scheduled_retry" && props.scheduledRetry.retryOfRunId === source.id
          ? "Retry scheduled automatically."
          : canRetryFailedRun
            ? "You can retry this message now."
            : "Your message is preserved.";
        const restoreFailed = hasWorkspaceRestoreFailure(meta?.resultJson);
        const branchUnavailable = (meta?.resultJson?.configurationIncomplete as Record<string, unknown> | undefined)?.reason === "workspace_base_ref_unresolved";
        const savedPlan = Boolean(planDocument && (meta?.resultJson?.savedPlanRevisionId === planDocument.latestRevisionId || interactions?.some((interaction) =>
          interaction.sourceRunId === source.id && interactionTargetsPlanRevision(interaction, planDocument),
        )));
        const aiRequest = interactions?.find((interaction) => interaction.kind === "connection_intent" && interaction.payload.purpose === "ai" && interaction.sourceRunId === source.id);
        const detail = branchUnavailable
          ? "Repair the starting branch below before retrying."
          : restoreFailed
          ? workspaceRestoreMarkerDetail({ result: meta?.resultJson, savedPlan, hasResponse: sourceHasPresentationComment || Boolean(acceptedSummary) })
          : aiRequest
          ? aiRequest.status === "pending"
            ? "Use the connection card below to continue."
            : "This run stopped because its AI account was unavailable."
          : source.status === "cancelled"
            ? code === "execution_reconciliation_required"
              ? "The previous execution must be checked before this task can continue. Your message is preserved. View the stopped run for details."
              : "Execution was stopped."
            : code === "provider_frame_too_large"
            ? `Provider output exceeded the safe limit. ${retryDetail}`
            : code.startsWith("workspace_git_scan_")
            ? `Workspace setup failed before the agent started. ${retryDetail}`
            : `The run failed (${code}). ${retryDetail}`;
        const id = `${source.id}:failure`;
        if (!historical && (!props.interruption || credentialAccess)) entriesWithFailures.push({
          ms: toMs(meta?.finishedAt ?? meta?.startedAt ?? meta?.createdAt),
          order: 3,
          id,
          item: {
            id,
            kind: "marker",
            variant: "interrupted",
            label: branchUnavailable ? "Starting branch unavailable" : restoreFailed ? "Workspace restore failed" : aiRequest?.status === "pending" ? "AI connection needed" : source.status === "cancelled" ? (meta?.startedAt ? "Stopped" : "Couldn't start") : "Run failed",
            runId: source.status === "cancelled" ? undefined : source.id,
            ...(branchUnavailable || aiRequest?.status === "pending" ? { retryable: false } : {}),
            ...(restoreFailed ? {
              retryable: meta?.resultJson?.workspaceRestoreFailure !== "restore_unsafe_archive"
                && meta?.resultJson?.workspaceRestoreFailure !== "restore_invalid_metadata",
              collapsible: true,
              runHref: meta?.agentId ? `/agents/${encodeURIComponent(agentMap?.get(meta.agentId)?.urlKey ?? meta.agentId)}/runs/${encodeURIComponent(source.id)}` : undefined,
              planHref: savedPlan ? "#document-plan" : undefined,
            } : {}),
            ...(credentialAccess ? {
              credentialAccess,
              retryable: false,
              runHref: `/agents/${encodeURIComponent(meta?.agentId ?? "")}/runs/${encodeURIComponent(source.id)}`,
            } : {}),
            tone: source.status === "cancelled" || aiRequest?.status === "pending" ? "neutral" : "error",
            detail,
          },
        });
      }
      // A compact open can show the saved answer before it reads this run's activity.
      const inspectableHistory = sourceIsPaperclipRunner && source.status === "succeeded" &&
        !sourceYielded && (compactNativeRunIds.has(source.id) || inspectedRunIds.has(source.id));
      const historyReadFailed = !entries.length && nativeTranscriptErrorsByRun.has(source.id) &&
        (logErrorsByRun?.has(source.id) || hydratedLogRunIds?.has(source.id));
      const historyLoaded = inspectedRunIds.has(source.id) && (
        (terminalHydratedRunIds.has(source.id) && entries.length > 0) || hydratedLogRunIds?.has(source.id)
      );
      const workHistory = inspectableHistory ? {
        inspect: () => {
          inspectRun(source.id);
          if (nativeTranscriptErrorsByRun.has(source.id)) retryNativeEvents();
          if (logErrorsByRun?.has(source.id)) retryLogs();
        },
        message: historyReadFailed ? "Couldn’t load activity." : historyLoaded ? undefined : "Loading activity…",
      } : undefined;
      const deferredAnswer = sourceHasPresentationComment && Boolean(workHistory) && entries.length === 0;
      if (entries.length === 0 && !deferredAnswer) {
        if (sourceIsPaperclipRunner && sourceYielded) {
          settledRunIds.add(source.id);
          continue;
        }
        if (sourceIsPaperclipRunner && !sourceAllowSummaryFallback) continue;
        if (
          isNativePaperclipRunnerRun(source) &&
          sourceAllowSummaryFallback &&
          acceptedSummary &&
          !sourceHasPresentationComment
        ) {
          const startedAtMs = toMs(meta?.startedAt ?? meta?.createdAt);
          const finishedAtMs = toMs(meta?.finishedAt);
          const durationMs =
            startedAtMs > 0 && finishedAtMs > 0
              ? Math.max(0, finishedAtMs - startedAtMs)
              : undefined;
          const failed = source.status !== "succeeded";
          const turnId = `${source.id}:turn`;
          turnMergeMetaById.set(turnId, {
            agentKey: meta?.agentId ?? "",
            agentName: meta?.agentName,
            anchorCommentId: null,
            parts: [{ entries, durationMs, failed }],
          });
          settledTurns.push({
            sourceRunId: source.id,
            turn: {
              id: turnId,
              kind: "turn",
              sourceRunId: source.id,
              settled: true,
              historical,
              agentName:
                meta?.agentName ??
                (meta?.agentId ? agentMap?.get(meta.agentId)?.name : undefined),
              agent: meta?.agentId ? agentMap?.get(meta.agentId) ?? { id: meta.agentId } : undefined,
              agentIcon: meta?.agentId
                ? agentMap?.get(meta.agentId)?.icon
                : undefined,
              standaloneHeader: true,
              runStatus: source.status,
              animateFold: liveSeenRef.current.has(source.id),
              items: [],
              finalResponse: paperclipRunnerFinalResponse([], {
                runId: source.id,
                agentName: meta?.agentName,
                fallbackSummary: acceptedSummary,
              }),
              summary: buildTurnSummary(entries, { durationMs, failed }),
            },
            anchorCommentId: null,
            startMs: startedAtMs > 0 ? startedAtMs : Number.POSITIVE_INFINITY,
          });
          settledRunIds.add(source.id);
          settledReplyRunIds.add(source.id);
        } else if (!sourceHasNativeStop && !sourceHasLegacyStop && !lastCommentIdByRun.has(source.id)) {
          settledRunIds.add(source.id);
          const id = `${source.id}:terminal-notice`;
          if (!historical && (!props.interruption || credentialAccess)) entriesWithFailures.push({
            ms: toMs(meta?.finishedAt ?? meta?.startedAt ?? meta?.createdAt),
            order: 3,
            id,
            item: {
              id,
              kind: "marker",
              variant: "turn_boundary",
              label: source.status === "cancelled" ? "Stopped" : "Run completed",
              detail: source.status === "cancelled" ? "This turn was cancelled before it returned a response." : "The runner returned no user-facing response.",
            },
          });
        }
        continue;
      }
      const started = meta?.startedAt
        ? new Date(meta.startedAt).getTime()
        : NaN;
      const finished = meta?.finishedAt
        ? new Date(meta.finishedAt).getTime()
        : NaN;
      const durationMs =
        Number.isFinite(started) && Number.isFinite(finished)
          ? Math.max(0, finished - started)
          : undefined;
      if (
        source.status === "succeeded" &&
        sourceAllowSummaryFallback &&
        !sourceHasPresentationComment &&
        resolvedWithoutUserFacingResponse(meta?.resultJson) &&
        !sourceHasNativeResponse
      ) {
        const id = `${source.id}:terminal-notice`;
        if (!historical && (!props.interruption || credentialAccess)) entriesWithFailures.push({
          ms: toMs(meta?.finishedAt ?? meta?.startedAt ?? meta?.createdAt),
          order: 3,
          id,
          item: {
            id,
            kind: "marker",
            variant: "turn_boundary",
            label: "Run completed",
            detail: "The runner returned no user-facing response.",
          },
        });
      }
      const failed = source.status !== "succeeded";
      const startSlotRaw = meta?.startedAt ?? meta?.createdAt;
      const startSlotMs = startSlotRaw
        ? toMs(startSlotRaw)
        : Number.POSITIVE_INFINITY;
      const timelineAnchors = sourceIsPaperclipRunner
        ? (steeringAnchorsByRun.get(source.id) ?? [])
        : (legacyTimelineAnchorsByRun.get(source.id) ?? []);
      const segments = splitTranscriptAtAnchors(
        entries,
        startSlotMs,
        timelineAnchors,
        sourceIsPaperclipRunner ? steeredTimelineMs(entries, false) : undefined,
      );
      const runtimeRequests = runtimeRequestSegmentContext(entries, {
        runId: source.id, agentName: meta?.agentName, running: false,
      });
      const projectedSegments = segments.map((segment, segmentIndex) => {
        const parsedTranscript = reconcileSegmentRuntimeRequests(transcriptToTaskChatItems(segment.entries, {
          runId: source.id,
          agentName: meta?.agentName,
          running: false,
        }), segment.entries, runtimeRequests);
        const parsed =
          source.id === planDocumentSourceRunId && planTurnItem
            ? embedPlanDocumentAtWriteBoundary(parsedTranscript, planTurnItem)
            : parsedTranscript;
        const visibleActivity = historical ? withoutHistoricalRunStatus(parsed) : parsed;
        return {
          segment,
          parsed,
          // Historical turns drop provider notices, but a failed MCP start
          // still explains that run's answer, so take it before the filter.
          mcpStartupFailures: partitionRunHealthItems(parsed).failures,
          timelineItems: sourceIsPaperclipRunner
            ? paperclipRunnerTimelineItems(sourceHasPresentationComment && segmentIndex < segments.length - 1
              ? unclassifiedTextAsProgress(visibleActivity) : visibleActivity)
            : visibleActivity,
        };
      });
      const sourceResponseText =
        sourceIsPaperclipRunner && sourceYielded
          ? sourceYieldedResponse?.text
          : sourceIsPaperclipRunner
          ? (sourcePresentationText ??
            paperclipRunnerFinalResponse(parsedSource, {
              runId: source.id,
              agentName: meta?.agentName,
              fallbackSummary: acceptedSummary,
              allowFallback: sourceAllowSummaryFallback,
            })?.text)
          : undefined;
      const timelineItemsBySegment = sourceIsPaperclipRunner
        ? omitProgressRepeatedByResponseAcrossSegments(
            projectedSegments.map(({ timelineItems }) => timelineItems),
            sourceResponseText,
          )
        : projectedSegments.map(({ timelineItems }) => timelineItems);
      let lastPopulatedSegmentIndex = -1;
      for (let index = projectedSegments.length - 1; index >= 0; index -= 1) {
        if ((projectedSegments[index]?.segment.entries.length ?? 0) > 0) {
          lastPopulatedSegmentIndex = index;
          break;
        }
      }
      // A yielded turn's authored reply renders once, in the segment that
      // contains it: the last segment with an authored final, which is where
      // the whole-run scan found it. A steering anchor can split the turn, so
      // the last populated segment is not always the right one.
      const yieldedOptions = {
        runId: source.id,
        agentName: meta?.agentName,
        allowFallback: false,
        yielded: true,
        waitSummary: acceptedSemanticResultWaitSummary(meta?.resultJson),
      };
      const yieldedResponseSegmentIndex = sourceYieldedResponse
        ? projectedSegments.findLastIndex(({ parsed }) =>
            Boolean(paperclipRunnerFinalResponse(parsed, yieldedOptions)))
        : -1;
      const settledSegmentFinalResponse = (
        segmentIndex: number,
        parsed: readonly TaskChatItem[],
      ): TaskChatMessageItem | undefined => {
        if (!sourceIsPaperclipRunner) return undefined;
        const lastSegment = segmentIndex === lastPopulatedSegmentIndex;
        if (sourceYielded) {
          if (!sourceYieldedResponse) return undefined;
          if (yieldedResponseSegmentIndex === -1) return lastSegment ? sourceYieldedResponse : undefined;
          return segmentIndex === yieldedResponseSegmentIndex
            ? paperclipRunnerFinalResponse(parsed, yieldedOptions)
            : undefined;
        }
        if (sourceHasPresentationComment) {
          if (lastSegment) return undefined;
          const earlier = paperclipRunnerFinalResponse(parsed, { runId: source.id, agentName: meta?.agentName, allowFallback: false });
          return earlier && !sourcePresentationText?.includes(earlier.text.trim()) ? earlier : undefined;
        }
        // A steering anchor may split acceptance from its terminal. Keep the
        // whole-run proof and render its answer exactly once.
        if (sourceAcceptedResponseWake) {
          return lastSegment
            ? paperclipRunnerFinalResponse(parsedSource, { runId: source.id, agentName: meta?.agentName })
            : undefined;
        }
        return paperclipRunnerFinalResponse(parsed, {
          runId: source.id,
          agentName: meta?.agentName,
          fallbackSummary: lastSegment ? acceptedSummary : undefined,
          allowFallback: sourceAllowSummaryFallback,
        });
      };
      for (const [segmentIndex, projected] of projectedSegments.entries()) {
        const { segment, parsed } = projected;
        if (segment.entries.length === 0 && !(deferredAnswer && segmentIndex === projectedSegments.length - 1)) continue;
        const finalResponse = settledSegmentFinalResponse(segmentIndex, parsed);
        const runHealth = {
          failures: projectedSegments[segmentIndex]?.mcpStartupFailures ?? [],
          rest: partitionRunHealthItems(timelineItemsBySegment[segmentIndex] ?? []).rest,
        };
        const children = settledRunChildren(runHealth.rest);
        // A compaction-only run is fully shown by its divider.
        if (children.length === 0 && !finalResponse && (!sourceIsPaperclipRunner || compactionMarkers.length > 0)) {
          if (compactionMarkers.length > 0) settledRunIds.add(source.id);
          continue;
        }
        settledRunIds.add(source.id);
        if (finalResponse) settledReplyRunIds.add(source.id);
        const segmented = timelineAnchors.length > 0;
        const turnId = segmented
          ? `${source.id}:turn:${segmentIndex}`
          : `${source.id}:turn`;
        const segmentFinishedMs = Number.isFinite(segment.endMs)
          ? segment.endMs
          : finished;
        const segmentDurationMs =
          Number.isFinite(segment.startMs) && Number.isFinite(segmentFinishedMs)
            ? Math.max(0, segmentFinishedMs - segment.startMs)
            : durationMs;
        const replySegmentIndex = deferredAnswer ? projectedSegments.length - 1 : lastPopulatedSegmentIndex;
        const savedReplySegment = sourceIsPaperclipRunner && sourceHasPresentationComment && segmentIndex === replySegmentIndex;
        const anchorCommentId = segmented
          ? null
          : sourceIsPaperclipRunner
            ? sourceHasPresentationComment
              ? sourcePresentationCommentId
              : null
            : (lastCommentIdByRun.get(source.id) ?? null);
        turnMergeMetaById.set(turnId, {
          agentKey: meta?.agentId ?? "",
          agentName: meta?.agentName,
          anchorCommentId,
          parts: [
            { entries: segment.entries, durationMs: segmentDurationMs, failed },
          ],
        });
        settledTurns.push({
          sourceRunId: source.id,
          turn: {
            id: turnId,
            kind: "turn",
            sourceRunId: source.id,
            settled: true,
            historical,
            agentName:
              meta?.agentName ??
              (meta?.agentId ? agentMap?.get(meta.agentId)?.name : undefined),
            agent: meta?.agentId ? agentMap?.get(meta.agentId) ?? { id: meta.agentId } : undefined,
              agentIcon: meta?.agentId
              ? agentMap?.get(meta.agentId)?.icon
              : undefined,
            standaloneHeader: sourceIsPaperclipRunner,
            runStatus: source.status,
            hasSavedReply: savedReplySegment,
            workHistory: (savedReplySegment || finalResponse) && workHistory ? {
              ...workHistory,
              label: historyLoaded ? undefined : compactWorkLabel(meta?.workPreview,
                segmentIndex === 0 ? -Infinity : segment.startMs, projectedSegments[segmentIndex + 1]?.segment.startMs),
            } : undefined,
            continuedAfterSteering: sourceIsPaperclipRunner && segmentIndex > 0,
            animateFold: liveSeenRef.current.has(source.id),
            items: children,
            ...(runHealth.failures.length > 0 ? { mcpStartupFailures: runHealth.failures } : {}),
            finalResponse,
            summary: buildTurnSummary(segment.entries, {
              durationMs: segmentDurationMs,
              failed,
            }),
          },
          anchorCommentId,
          // A post-steering segment ties the acknowledgement-backed human
          // bubble and is therefore inserted immediately after it. The first
          // segment retains the normal run-start slot.
          startMs: segment.startMs,
        });
      }
    }

    // Same-turn steering is visible before a live run settles. Freeze every
    // completed pre-steer interval into the main chronology immediately, then
    // leave only the last interval to the streaming tail below. Reusing the
    // settled ids and projection makes the terminal handoff structurally
    // identical instead of moving one unsplit live turn around the steer.
    const splitRun = liveRun ?? (settlingRun && !settledRunIds.has(settlingRun.id) ? settlingRun : null);
    if (splitRun) {
      const timelineAnchors = isNativePaperclipRunnerRun(splitRun)
        ? (steeringAnchorsByRun.get(splitRun.id) ?? [])
        : (legacyTimelineAnchorsByRun.get(splitRun.id) ?? []);
      if (timelineAnchors.length > 0) {
        const entries = assembledTranscriptByRun.get(splitRun.id) ?? [];
        const startSlotMs =
          (splitRun.startedAt ? toMs(splitRun.startedAt) : null) ??
          toMs(splitRun.createdAt);
        const segments = splitTranscriptAtAnchors(
          entries,
          startSlotMs,
          timelineAnchors,
          isNativePaperclipRunnerRun(splitRun) ? steeredTimelineMs(entries, Boolean(liveRun)) : undefined,
        );
        const runtimeRequests = runtimeRequestSegmentContext(entries, {
          runId: splitRun.id, agentName: splitRun.agentName, running: true,
        });
        for (const [segmentIndex, segment] of segments.slice(0, -1).entries()) {
          if (segment.entries.length === 0) continue;
          const parsedTranscript = reconcileSegmentRuntimeRequests(transcriptToTaskChatItems(segment.entries, {
            runId: splitRun.id,
            agentName: splitRun.agentName,
            running: false,
          }), segment.entries, runtimeRequests);
          const parsed =
            splitRun.id === planDocumentSourceRunId && planTurnItem
              ? embedPlanDocumentAtWriteBoundary(parsedTranscript, planTurnItem)
              : parsedTranscript;
          const runHealth = partitionRunHealthItems(
            isNativePaperclipRunnerRun(splitRun)
              ? paperclipRunnerTimelineItems(unclassifiedTextAsProgress(parsed))
              : parsed,
          );
          const children = settledRunChildren(runHealth.rest, Boolean(liveRun));
          const finalResponse = isNativePaperclipRunnerRun(splitRun)
            ? paperclipRunnerFinalResponse(parsed, { runId: splitRun.id, agentName: splitRun.agentName, allowFallback: false })
            : undefined;
          if (children.length === 0 && runHealth.failures.length === 0 && !finalResponse) continue;
          const turnId = `${splitRun.id}:turn:${segmentIndex}`;
          const segmentDurationMs =
            Number.isFinite(segment.startMs) && Number.isFinite(segment.endMs)
              ? Math.max(0, segment.endMs - segment.startMs)
              : undefined;
          turnMergeMetaById.set(turnId, {
            agentKey: splitRun.agentId ?? "",
            agentName: splitRun.agentName,
            anchorCommentId: null,
            parts: [
              {
                entries: segment.entries,
                durationMs: segmentDurationMs,
                failed: false,
              },
            ],
          });
          settledTurns.push({
            sourceRunId: splitRun.id,
            turn: {
              id: turnId,
              kind: "turn",
              sourceRunId: splitRun.id,
              settled: true,
              agentName:
                splitRun.agentName ??
                (splitRun.agentId
                  ? agentMap?.get(splitRun.agentId)?.name
                  : undefined),
              agent: splitRun.agentId ? agentMap?.get(splitRun.agentId) ?? { id: splitRun.agentId } : undefined,
              agentIcon: splitRun.agentId
                ? agentMap?.get(splitRun.agentId)?.icon
                : undefined,
              standaloneHeader: isNativePaperclipRunnerRun(splitRun),
              runActive: isNativePaperclipRunnerRun(splitRun),
              continuedAfterSteering:
                isNativePaperclipRunnerRun(splitRun) && segmentIndex > 0,
              items: children,
              ...(runHealth.failures.length > 0 ? { mcpStartupFailures: runHealth.failures } : {}),
              finalResponse,
              summary: buildTurnSummary(segment.entries, {
                durationMs: segmentDurationMs,
              }),
            },
            anchorCommentId: null,
            startMs: segment.startMs,
          });
        }
      }
    }
    settledTurns.sort((a, b) =>
      a.startMs < b.startMs ? -1 : a.startMs > b.startMs ? 1 : 0,
    );

    const turnsByAnchor = new Map<string, TaskChatTurnItem[]>();
    const unanchored: { turn: TaskChatTurnItem; startMs: number }[] = [];
    for (const { turn, sourceRunId, anchorCommentId, startMs } of settledTurns) {
      sourceRunByItemId.set(turn.id, sourceRunId);
      if (anchorCommentId) {
        const list = turnsByAnchor.get(anchorCommentId) ?? [];
        list.push(turn);
        turnsByAnchor.set(anchorCommentId, list);
      } else {
        unanchored.push({ turn, startMs });
      }
    }

    // Anchored turns follow their run's reply comment; comment-less turns
    // (stopped runs, or a reply not yet fetched) interleave chronologically at
    // their run's start time instead of piling up under the newest message
    // (PAP-367).
    entriesWithFailures.sort(
      (a, b) => a.ms - b.ms || a.order - b.order || a.id.localeCompare(b.id),
    );
    const out = assembleThreadItems(
      entriesWithFailures,
      turnsByAnchor,
      unanchored,
    );

    // PAP-362: two runs replying back-to-back (same agent, nothing but the
    // agent's own bubbles between) fold into ONE "Worked" row below the last
    // reply; a user message or interaction keeps them apart.
    // Round 9: a settled turn directly following its own agent's reply bubble
    // then attaches to that bubble — the "Worked · …" summary renders on the
    // bubble's always-visible timestamp line instead of as a standalone row.
    // PAP-375: the description-as-first-bubble placeholder prepends LAST, after
    // every assembly/merge pass, so nothing can ever sort above it.
    return {
      items: prependIssueBrief(
        attachSettledTurns(
          coalesceSettledTurns(
            coordinatorEnabled ? orderTaskCreationItems(out, sourceRunByItemId) : out,
            turnMergeMetaById,
          ),
          turnMergeMetaById,
        ),
        hasBrief,
      ),
      itemTimes: new Map([
        ...entriesWithFailures.map(({ item, ms }) => [item.id, ms] as const),
        ...unanchored.map(({ turn, startMs }) => [turn.id, startMs] as const),
      ]),
      settledRunIds,
      settledReplyRunIds,
    };
  }, [
    orderedEntries,
    compactNativeRunIds,
    visibleAgentCommentIdsByRun,
    inspectedRunIds,
    inspectRun,
    nativeTranscriptErrorsByRun,
    retryNativeEvents,
    retryLogs,
    logErrorsByRun,
    hydratedLogRunIds,
    coordinatorEnabled,
    conversationWindowStart,
    decisionReceipts.receipts,
    pendingQuestions.questions,
    linkedHandoffs,
    liveHandoffIds,
    props.interruption,
    statusRelevance,
    canRetryFailedRun,
    props.scheduledRetry,
    interactions,
    runs,
    liveRun,
    settlingRun,
    assembledTranscriptByRun,
    terminalHydratedRunIds,
    linkedRunMetaById,
    lastCommentIdByRun,
    comments,
    commentsById,
    steeringAnchorsByRun,
    legacyTimelineAnchorsByRun,
    hasBrief,
    planDocument,
    planDocumentSourceRunId,
    planTurnItem,
    agentMap,
    currentUserId,
    userLabelMap,
  ]);
  const itemTimes = useStructurallyShared(assembledItemTimes, shareEqualMap);

  const settledRunIds = useStructurallyShared(assembledSettledRunIds, shareEqualSet);

  // Hand off once the settled turn or its reply comment is in the thread; a
  // stopped run that yields neither is released by the backstop timeout so the
  // tail never lingers indefinitely.
  const settlingRunSource =
    settlingRun != null ? runs.find((run) => run.id === settlingRun.id) : undefined;
  const settlingIsPaperclipRunner = settlingRun != null && tailOwnerIsNative;
  // A stopped turn posts no reply, so its settled turn is already complete.
  const settlingRunStopped = settlingRunSource?.status === "cancelled";
  const settlingRunFailed = settlingRunSource?.status === "failed" || settlingRunSource?.status === "timed_out";
  const settlingCanonicalCommentId = requireMatchingFinalText && settlingRun
    ? presentationDecisionCommentId(linkedRunMetaById.get(settlingRun.id)?.resultJson)
    : null;
  const settlingHasComment =
    settlingRun != null &&
    (Boolean(settlingCanonicalCommentId && visibleAgentCommentIdsByRun.get(settlingRun.id)?.includes(settlingCanonicalCommentId)) ||
      comments.some((comment) =>
        settlingIsPaperclipRunner
          ? isRunnerResponseComment({
              comment,
              runId: settlingRun.id,
              runStartedAtMs: tailOwnerStartedAtMs,
              finalText: finalTextForCommentDedup,
              requireMatchingFinalText,
            })
          : comment.runId === settlingRun.id && !comment.deletedAt,
      ));
  const settlingHasDurableInteraction =
    settlingRun != null &&
    (interactions ?? []).some(
      (interaction) =>
        interaction.sourceRunId === settlingRun.id &&
        !isSuppressedThreadInteraction(interaction) &&
        !shouldHideInteractionCard(interaction),
    );
  const settledRunRendered =
    settlingRun != null &&
    (settlingIsPaperclipRunner
      ? settledRunIds.has(settlingRun.id) &&
        (settlingHasComment ||
          settlingHasDurableInteraction ||
          settlingRunStopped ||
          settlingRunFailed ||
          // A projected terminal answer can already own the response while
          // the canonical comment request is still in flight. Do not show a
          // second activity tail just because that fetch is slower.
          settledReplyRunIds.has(settlingRun.id))
      : settlingHasComment || settledRunIds.has(settlingRun.id));
  const settlingAnswerUnsaved = settlingRun != null && !settledRunRendered && !settlingHasComment && !settlingRunStopped &&
    (transcriptByRun.get(settlingRun.id) ?? []).some((entry) => entry.kind === "assistant" && entry.text.trim());
  const refreshLatestCommentsRef = useRef(props.onRefreshLatestComments);
  useLayoutEffect(() => { refreshLatestCommentsRef.current = props.onRefreshLatestComments; }, [props.onRefreshLatestComments]);
  const settlingRunId = settlingRun?.id;
  useEffect(() => {
    if (!settlingRunId || !settlingAnswerUnsaved) return;
    const timers = SETTLING_ANSWER_REFRESH_MS.map((delay) => window.setTimeout(() => {
      void Promise.resolve(refreshLatestCommentsRef.current?.()).catch(() => undefined);
    }, delay));
    return () => { for (const timer of timers) window.clearTimeout(timer); };
  }, [settlingRunId, settlingAnswerUnsaved]);
  useLayoutEffect(() => {
    if (!settlingRun) return;
    if (settledRunRendered) {
      setLastLive(null);
      return;
    }
    if (settlingAnswerUnsaved) return;
    const timer = window.setTimeout(
      () => setLastLive(null),
      SETTLING_TAIL_MAX_MS,
    );
    return () => window.clearTimeout(timer);
  }, [settlingRun, settledRunRendered, settlingAnswerUnsaved]);

  // The tail streams the live run, or — through the settle gap — the last run's
  // now-static transcript until its settled form renders (PAP-462 B4).
  const showSettlingTail =
    !liveRun &&
    settlingRun != null &&
    !settledRunRendered &&
    tailHasTranscript;
  const tailRunId = liveRun
    ? liveRun.id
    : showSettlingTail
      ? settlingRun!.id
      : null;
  // A running (or still settling) turn lives outside the chronological body.
  // Its task cards follow that same tail until the complete turn takes over.
  const [threadItems, tailTaskCreationItems] = useMemo<[TaskChatItem[], TaskChatItem[]]>(() => {
    if (!coordinatorEnabled || !tailRunId) return [linkTasksToMessages(items, reportedTasks, sourceTasks, messagedTasks), []];
    const body: TaskChatItem[] = [];
    const tail: TaskChatItem[] = [];
    for (const item of items) {
      (taskCreationSourceRunId(item) === tailRunId ? tail : body).push(item);
    }
    return [linkTasksToMessages(body, reportedTasks, sourceTasks, messagedTasks), tail];
  }, [items, coordinatorEnabled, tailRunId, reportedTasks, sourceTasks, messagedTasks]);
  const lastAgentCommentId = comments.findLast((comment) => comment.authorAgentId)?.id;
  const taskReportKey = [issueId, liveRun?.id, liveRun?.status, liveRun?.startupStage, lastAgentCommentId].join(":");
  useThrottledRefetch(taskReportKey, taskHandoffs.enabled ? taskHandoffs.refetch : null, taskHandoffs.dataUpdatedAt);
  const tailStartedTasks = useMemo(() => tailTaskCreationItems.flatMap((item) =>
    item.kind === "task_handoff" ? [{ ...item.handoff, animateEntry: item.animateEntry }] : []), [tailTaskCreationItems]);
  const tailMessagedTasks = tailRunId ? messagedTasks.get(tailRunId) ?? NO_LINKED_TASKS : NO_LINKED_TASKS;
  const reportingTasks = useMemo(
    () => tailRunId ? linkedHandoffs.filter((handoff) => handoff.reportingRunId === tailRunId) : [],
    [linkedHandoffs, tailRunId],
  );
  const tailStreaming = Boolean(liveRun);
  const tailRunSource = tailRunId
    ? runs.find((run) => run.id === tailRunId)
    : undefined;
  const paperclipRunnerTail = isNativePaperclipRunnerRun(tailRunSource);
  const tailAllEntries = tailRunId
    ? (transcriptByRun.get(tailRunId) ?? [])
    : [];
  const tailActivityUnavailable = Boolean(
    tailRunId &&
    nativeTranscriptErrorsByRun.has(tailRunId) &&
    (logTranscriptByRun.get(tailRunId)?.length ?? 0) === 0 &&
    !logsAreInitiallyHydrating,
  );
  const tailTimelineAnchors = tailRunId
    ? paperclipRunnerTail
      ? (steeringAnchorsByRun.get(tailRunId) ?? [])
      : (legacyTimelineAnchorsByRun.get(tailRunId) ?? [])
    : [];
  const tailSegmentStartMs =
    tailTimelineAnchors.length > 0
      ? tailTimelineAnchors[tailTimelineAnchors.length - 1]
      : null;
  const tailEntryMs = paperclipRunnerTail && tailSegmentStartMs != null
    ? steeredTimelineMs(tailAllEntries, tailStreaming)
    : (entry: TranscriptEntry) => toMs(entry.ts);
  const tailEntries =
    tailSegmentStartMs == null
      ? tailAllEntries
      : tailAllEntries.filter((entry) => tailEntryMs(entry) >= tailSegmentStartMs);
  const tailPlanItem =
    tailRunId === planDocumentSourceRunId ? planTurnItem : null;
  // A fresh array is produced on every render. Track every presentation field
  // that can change without changing the entry count or text length so channel,
  // lifecycle, result status, and usage-only updates invalidate the projection.
  const tailEntryContentKey = tailAllEntries.reduce((key, entry) => {
    const textIdentity = "text" in entry ? entry.text : "";
    const contentIdentity = "content" in entry ? entry.content : "";
    const channelIdentity = "channel" in entry ? (entry.channel ?? "") : "";
    const lifecycleIdentity =
      "lifecycle" in entry ? (entry.lifecycle ?? "") : "";
    const statusIdentity =
      "isError" in entry ? (entry.isError ? "error" : "ok") : "";
    const usageIdentity =
      entry.kind === "result"
        ? `${entry.subtype}:${entry.inputTokens}:${entry.outputTokens}:${entry.cachedTokens}:${entry.costUsd}`
        : "";
    const requestIdentity = entry.kind === "runtime_request" ? JSON.stringify(entry) : "";
    return `${key}|${entry.kind}:${channelIdentity}:${lifecycleIdentity}:${statusIdentity}:${usageIdentity}:${textIdentity}:${contentIdentity}:${requestIdentity}`;
  }, String(tailAllEntries.length));
  const tailContentKey = `${tailSegmentStartMs ?? "run-start"}:${tailEntryContentKey}`;
  const blockerContentKey = blockerLinks
    ? `${blockerLinks.directBlocker.id}:${blockerLinks.ultimateBlocker?.id ?? ""}`
    : liveWorkLinks
      ? `live:${liveWorkLinks.steps.map((step) => `${step.blocker.id}:${step.status}`).join(",")}:${liveWorkLinks.nowRunning.map((blocker) => blocker.id).join(",")}`
      : "";
  const tailPlanContentKey = tailPlanItem
    ? `${tailPlanItem.id}:${tailPlanItem.document.body.length}`
    : "";
  const threadContentKey = `${taskChatContentKey(items)}:${tailContentKey}:${tailPlanContentKey}:${blockerContentKey}`;
  const repeatBlockersAtBottom =
    !streamlinedUiEnabled || shouldRepeatTaskChatBlockers(items);
  const bottomBlockerLinks = repeatBlockersAtBottom ? (
    liveWorkLinks ? (
      <TaskChatLiveWorkLinks liveWork={liveWorkLinks} placement="bottom" companyId={companyId} />
    ) : blockerLinks ? (
      <TaskChatBlockerLinks
        directBlocker={blockerLinks.directBlocker}
        ultimateBlocker={blockerLinks.ultimateBlocker}
        placement="bottom"
      />
    ) : null
  ) : null;

  // Status-pill inputs for the tail (PAP-461, A1): the run's start, its finish
  // (once terminal), and the "called N tools" summary. Memoized on the
  // transcript content key so the O(n) tool count is not re-walked every render
  // while the pill's own second-tick keeps the elapsed readout moving. Through
  // the settle gap the run reads terminal, so the pill lands on its "Worked"
  // state instead of flipping back to a spinner.
  const settlingFinishedAt = settlingRun
    ? linkedRunMetaById.get(settlingRun.id)?.finishedAt
    : undefined;
  const tailStatus = liveRun
    ? liveRun.status
    : (runs.find((run) => run.id === settlingRun?.id)?.status ?? "succeeded");
  const tailStartedAtMs = paperclipRunnerTail
    ? (tailOwnerStartedAtMs ?? tailSegmentStartMs)
    : (tailSegmentStartMs ?? tailOwnerStartedAtMs);
  const queuedAtMs = paperclipRunnerTail ? toMs(tailOwner?.createdAt) : 0;
  const admissionMs = queuedAtMs > 0 && (tailStartedAtMs == null || queuedAtMs < tailStartedAtMs)
    ? queuedAtMs : tailStartedAtMs;
  const turnStartedAtMs = tailSegmentStartMs != null && tailSegmentStartMs > (admissionMs ?? 0)
    ? tailSegmentStartMs : admissionMs;
  const tailFinishedAtMs = liveRun
    ? liveRun.finishedAt
      ? toMs(liveRun.finishedAt)
      : null
    : settlingFinishedAt
      ? toMs(settlingFinishedAt)
      : null;
  const tailToolSummary = useMemo(
    () => (tailRunId ? toolCountSummaryFromEntries(tailEntries) : null),
    // tailEntries is a fresh array each render; tailContentKey tracks its content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tailRunId, tailContentKey],
  );

  // The tail's clean rows (PAP-463 C1): the streaming transcript parsed through
  // the SAME transcriptToTaskChatItems converter the settled turns use, which
  // drops the debug plumbing (init/stdout/stderr/system) so RunTranscriptView's
  // noise can never reach the thread. Memoized on the content key (tailEntries
  // is a fresh array each render) so the O(n) parse is not re-walked while the
  // pill's own second-tick keeps the elapsed readout moving. `running` follows
  // tailStreaming: true while live, false through the settle gap — so the tail
  // renders identically either side of the run finishing.
  const {
    preparing: runnerPreparing,
    attemptId: submissionAttemptId,
    agentId: submissionAgentId,
    takingLonger: submissionTakingLonger,
    begin: beginSubmission,
    reject: rejectSubmission,
    cancel: cancelSubmission,
    blocked: startupBlocked,
  } = useRunnerSubmission({
    issueId: issueId ?? null,
    agentId: issueAssigneeAgentId,
    agent: agentMap?.get(issueAssigneeAgentId ?? ""),
    blocked: Boolean(composerPause),
    comments,
    issueStatus,
    runId: liveRun?.id ?? null,
    linkedRuns,
    interruption: props.interruption,
    onRefresh: props.onRefreshLatestComments,
  });
  const tailAgentName =
    tailOwner?.agentName ?? linkedRunMetaById.get(tailRunId ?? "")?.agentName;
  const runAgentId = tailOwner?.agentId ?? linkedRunMetaById.get(tailRunId ?? "")?.agentId;
  const tailAgentId = runAgentId ?? submissionAgentId ?? issueAssigneeAgentId;
  const tailAgent = tailAgentId ? agentMap?.get(tailAgentId) : undefined;
  const provider = tailAgent?.adapterConfig?.provider;
  const externalProvider = tailAgent?.adapterType === "paperclip_runner"
    && (provider === "grok_bot" || provider === "muse" || provider === "openai_dot")
    ? provider : null;
  const waitingForProvider = tailStatus === "running" && liveRun?.execution?.phase === "waiting_for_provider";
  const stoppingRunId = props.stoppingRunId ?? (stopPending ? liveRun?.id : null);
  const stoppingTail = !!liveRun && liveRun.id === stoppingRunId;
  const stopGuidance = providerStopGuidance(liveRun?.execution);
  const musePickupClosed = waitingForProvider
    && (liveRun?.execution?.cause === "muse_offer_expiring" || liveRun?.execution?.cause === "muse_claimed");
  const delayedExternalPickup = waitingForProvider && !!externalProvider && !musePickupClosed;
  const museOfferHeld = delayedExternalPickup && externalProvider === "muse" && liveRun?.execution?.cause === "muse_offer_held";
  const museOfferPresented = liveRun?.execution?.cause === "muse_offer_presented";
  const workingGrok = externalProvider === "grok_bot" && tailStatus === "running" && liveRun?.execution?.phase === "working";
  const grokWait = externalProvider === "grok_bot" && tailAgent && liveRun?.agentId === tailAgent.id
    ? grokChatWait(liveRun, agentRouteRef(tailAgent), tailSegmentStartMs ?? null) : null;
  const usesConnectionRouter = !!externalProvider && aiConnectionRouterBindingSchema.safeParse(tailAgent?.runtimeConfig?.aiConnection).success;
  const workingDot = externalProvider === "openai_dot" && conversationMode && tailStatus === "running"
    && liveRun?.adapterType === "paperclip_runner" && liveRun.execution?.phase === "working"
    && connectionStatus === "online" && !usesConnectionRouter;
  const queuedMuseConnection = tailStatus === "queued" && externalProvider === "muse"
    && (liveRun?.execution?.cause === "muse_receiver_wait" || liveRun?.execution?.cause === "muse_stop_wait");
  const queuedMuseChat = conversationMode && tailStatus === "queued" && !queuedMuseConnection && externalProvider === "muse";
  const providerLabel = externalProvider && PICKUP_PROVIDER_NAMES[externalProvider];
  const externalWaitAction = tailAgent && (delayedExternalPickup || queuedMuseConnection || queuedMuseChat || grokWait)
    && !usesConnectionRouter
    ? <>
        {workingGrok && (conversationMode || queuedMessageQueue) && (
          <span className="text-xs text-muted-foreground">
            You don’t need to resend your message.
            {onEditQueuedComment && queuedMessageQueue?.entries.some(entry => entry.canEdit)
              ? " If a queued message contains a secret, edit it to remove the secret."
              : null}
          </span>
        )}
        {queuedMuseChat && (
          <span className="text-xs text-muted-foreground">Paperclip queued your message. No need to resend it.</span>
        )}
        {queuedMuseConnection && liveRun?.execution?.cause === "muse_receiver_wait" && (
          <span className="text-xs text-muted-foreground">
            Paperclip hasn’t offered this request to Muse yet. Check the connection for details.
          </span>
        )}
        {queuedMuseConnection && liveRun?.execution?.cause === "muse_receiver_wait" && liveRun.execution.museDetectorOverdue
          && liveRun.execution.phase === "queued" && liveRun.status === "queued" && !liveRun.startedAt
          && !conversationMode && issueStatus === "todo" && !stoppingTail
          && connectionStatus === "online" && companyId && issueId && currentUserId
          && (!liveRun.issueId || liveRun.issueId === issueId) && liveRun.agentId === tailAgent.id
          && issueAssigneeAgentId === tailAgent.id && tailAgent.companyId === companyId && (
          <MuseRunPickup companyId={companyId} issueId={issueId} agentId={tailAgent.id}
            agentName={tailAgent.name} runId={liveRun.id} userId={currentUserId}
            agentStatus={tailAgent.status} agentUpdatedAtMs={toMs(tailAgent.updatedAt)}
            issueUpdatedAtMs={toMs(props.issueUpdatedAt)} />
        )}
        {externalProvider === "muse" && delayedExternalPickup && !stoppingTail && (
          <span className="text-xs text-muted-foreground">
            {museOfferHeld ? "Check the notice in " : museOfferPresented
              ? "Automatic pickup is paused. Paperclip can’t confirm delivery. Check "
              : "Muse has not accepted this assignment yet. Check "}
            <a href="https://muse.ai" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
              Muse’s main chat
            </a>
            {museOfferHeld ? ". To cancel this assignment, use Stop in Paperclip." : museOfferPresented
              ? " for the original request or a review notice. If the response was lost, ask Muse to inspect the original offer without accepting it. If unsure, use Stop."
              : " for a request or safety notice."}
            {!museOfferHeld && liveRun?.execution?.cause === "muse_receiver_wait" && !conversationMode
              && connectionStatus === "online" && <> If there’s no notice, ask Muse to run <code>pickup --brief</code> with the paired Paperclip client and review this task before accepting.</>}
          </span>
        )}
        {externalProvider === "openai_dot" && delayedExternalPickup && conversationMode && connectionStatus === "online"
          && companyId && issueId && currentUserId && liveRun?.agentId === tailAgent.id
          && tailAgent.companyId === companyId && liveRun.adapterType === "paperclip_runner" && (
          <DotRunPickup companyId={companyId} issueId={issueId} agentId={tailAgent.id} runId={liveRun.id} userId={currentUserId} />
        )}
        <Link to={grokWait?.href ?? agentDetailHref(agentRouteRef(tailAgent), "runtime")}
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
          {grokWait?.label ?? `View ${providerLabel} connection`}
        </Link>
      </>
    : null;
  const visibleTailAgentName = tailAgentName ?? tailAgent?.name ?? null;
  const visibleTailAgentIcon = tailAgent?.icon ?? null;
  const { items: groupedItems, tailOpening, tailOpeningId } = useMemo(() => {
    const first = threadItems[threadItems[0]?.kind === "brief" ? 1 : 0];
    const initialRun = first?.kind === "message" && first.origin === "fast_response"
      ? runs.reduce<RunTranscriptSource | undefined>((earliest, run) =>
          !earliest || toMs(run.createdAt) < toMs(earliest.createdAt) ? run : earliest, undefined)
      : undefined;
    return groupFastReplies(threadItems, commentsById, { tailRunId, tailAgentId: runAgentId, initialRunId: initialRun?.id });
  }, [threadItems, commentsById, tailRunId, runAgentId, runs]);
  const displayedItems = useStructurallyShared(groupedItems, replaceEqualDeep);
  const tailItems = useMemo(
    () => {
      if (!tailRunId) return [];
      const runtimeRequests = runtimeRequestSegmentContext(tailAllEntries, {
        runId: tailRunId, agentName: tailAgentName, running: tailStreaming,
      });
      const parsed = reconcileSegmentRuntimeRequests(transcriptToTaskChatItems(tailEntries, {
        runId: tailRunId,
        agentName: tailAgentName,
        running: tailStreaming,
      }), tailEntries, runtimeRequests, tailStreaming);
      return tailPlanItem
        ? embedPlanDocumentAtWriteBoundary(parsed, tailPlanItem)
        : parsed;
    },
    // tailEntries is a fresh array each render; tailContentKey tracks its content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      tailRunId,
      tailContentKey,
      tailStreaming,
      tailAgentName,
      tailPlanContentKey,
    ],
  );
  const tailTurnStatus = useMemo(
    () =>
      isTerminalRunStatus(tailStatus)
        ? null
        : taskChatTurnStatusModel(tailItems),
    [tailItems, tailStatus],
  );
  const pendingRuntimeRequest = latestPendingRuntimeRequest(tailItems);
  const handleRuntimeRequestDecision = useCallback(
    async (
      item: TaskChatRuntimeRequestItem,
      decision: TaskChatRuntimeRequestDecision,
    ) => {
      const projected = (interactions ?? []).find((interaction) =>
        interaction.kind === "ask_user_questions" && interaction.sourceRunId === item.runId &&
        interaction.payload.runtimeRequestId === item.requestId);
      if (projected?.kind === "ask_user_questions") {
        if (projected.status !== "pending") throw new Error("This question has already been answered or closed.");
        if (decision.action === "cancel") {
          if (!onCancelInteraction) throw new Error("Cancelling this question is unavailable.");
          await onCancelInteraction(projected);
          return;
        }
        if (decision.action !== "submit" || !("response" in decision) || !projected.payload.questionSet || !onSubmitInteractionAnswers) {
          throw new Error("Submit the answer through the saved question card.");
        }
        const response = decision.response;
        await onSubmitInteractionAnswers(projected, projected.payload.questionSet.questions.map(question => {
          const answer = response.answers[question.id];
          const otherText = question.answerMode === "text" ? answer?.text?.trim() : answer?.customText?.trim();
          return { questionId: question.id, optionIds: question.answerMode === "text" ? [] : (answer?.selectedOptionIds ?? []),
            ...(otherText ? { otherText } : {}) };
        }));
        return;
      }
      if (!item.turnId || !item.requestKind) {
        throw new Error(
          "This runtime request is missing the provider turn identity needed to resolve it.",
        );
      }
      let resolution: RuntimeRequestResolution;
      if (decision.action !== "submit") {
        resolution = decision;
      } else if ("response" in decision) {
        resolution = { action: "submit", response: decision.response };
      } else if (item.requestKind === "user_input") {
        resolution = {
          action: "submit",
          answers: Object.fromEntries(
            Object.entries(decision.values).map(([field, value]) => [
              field,
              { answers: [value] },
            ]),
          ),
        };
      } else if (item.requestKind === "elicitation") {
        resolution = { action: "submit", content: decision.values };
      } else {
        throw new Error(
          "This runtime permission does not accept submitted form data.",
        );
      }
      await heartbeatsApi.resolveRuntimeRequest({
        runId: item.runId,
        requestId: item.requestId,
        turnId: item.turnId,
        requestKind: item.requestKind,
        resolution,
      });
    },
    [interactions, onSubmitInteractionAnswers, onCancelInteraction],
  );
  const pendingComposerInputs = useMemo<PendingComposerInput[]>(() => {
    const result: PendingComposerInput[] = [];
    const runtimeKey = pendingRuntimeRequest
      ? `runtime:${pendingRuntimeRequest.runId}:${pendingRuntimeRequest.requestId}`
      : null;
    // A projected card owns the durable answer and forwards it to the live
    // provider. Bypassing it leaves a pending card that blocks completion.
    const projectedRuntime = pendingRuntimeRequest && (interactions ?? []).some(interaction =>
      interaction.kind === "ask_user_questions" && interaction.sourceRunId === pendingRuntimeRequest.runId &&
      interaction.payload.runtimeRequestId === pendingRuntimeRequest.requestId);
    if (pendingRuntimeRequest && runtimeKey && !projectedRuntime) {
      result.push({
        key: runtimeKey,
        kind: "runtime",
        item: pendingRuntimeRequest,
        label:
          pendingRuntimeRequest.questionSet?.title ??
          (pendingRuntimeRequest.requestType === "permission"
            ? "Runtime permission"
            : "Runtime input"),
      });
    }
    const durable = (interactions ?? [])
      .filter(
        (interaction) =>
          interaction.status === "pending" &&
          interaction.kind !== "connection_intent" &&
          interaction.kind !== "suggest_routine" &&
          // A routine template recommendation stays inline in the thread; the agent does not wait on it.
          interaction.kind !== "recommend_routine_template" &&
          // A proposed bar stays in the conversation; the agent does not wait on it.
          interaction.kind !== "propose_responsibility_bar" &&
          // Nor does a proposed automation.
          interaction.kind !== "propose_automation" &&
          // Nor do proposed dashboard changes.
          interaction.kind !== "propose_dashboard_changes" &&
          !(
            interaction.kind === "request_confirmation" &&
            interaction.payload.secretProposal &&
            inlineSecretProposalIds.has(interaction.payload.secretProposal.proposalId)
          ) &&
          !(coordinatorEnabled && interaction.kind === "suggest_tasks") &&
          !shouldHideInteractionCard(interaction),
      )
      .sort((left, right) => toMs(right.createdAt) - toMs(left.createdAt));
    for (const interaction of durable) {
      const recoveredRuntimeKey =
        interaction.kind === "ask_user_questions" &&
        interaction.sourceRunId &&
        interaction.payload.runtimeRequestId
          ? `runtime:${interaction.sourceRunId}:${interaction.payload.runtimeRequestId}`
          : null;
      const key = recoveredRuntimeKey ?? `interaction:${interaction.id}`;

      result.push({
        key,
        kind: "durable",
        interaction,
        label: durableInputLabel(interaction),
      });
    }
    return result;
  }, [interactions, pendingRuntimeRequest, coordinatorEnabled, inlineSecretProposalIds]);
  const { dismissedQuestionIds: dismissedInputIds, dismissQuestion: dismissInput } = useDismissedTaskQuestions(issueId, currentUserId);
  const isInputDismissed = useCallback((input: PendingComposerInput) =>
    input.kind === "durable"
      ? Boolean(input.interaction.dismissedAt) || dismissedInputIds.has(input.interaction.id) || dismissedInputIds.has(input.key)
      : dismissedInputIds.has(input.key), [dismissedInputIds]);
  const [dismissError, setDismissError] = useState<string | null>(null);
  const latestUserComment = useMemo(() => comments
    .filter(comment => !comment.deletedAt && comment.authorUserId && !comment.authorAgentId && !comment.createdByRunId)
    .reduce<(typeof comments)[number] | null>((latest, comment) =>
      !latest || toMs(comment.createdAt) >= toMs(latest.createdAt) ? comment : latest, null), [comments]);
  const currentPendingInputs = useMemo(() => pendingComposerInputs.filter(input =>
    !isInputDismissed(input) && !(input.kind === "durable"
      && latestUserComment && toMs(input.interaction.createdAt) < toMs(latestUserComment.createdAt))),
  [pendingComposerInputs, isInputDismissed, latestUserComment]);
  const currentPendingKeys = useMemo(() => new Set(currentPendingInputs.map(input => input.key)), [currentPendingInputs]);
  const pendingReminderInputs = useMemo(() => pendingComposerInputs.filter(input => {
    if (input.kind === "durable") {
      const governed = isGovernedPendingInteraction(input.interaction, issueReviewPolicy);
      if (input.interaction.kind === "ask_user_questions" && !governed) return false;
      if (governed) return !input.interaction.dismissedAt;
    }
    return currentPendingKeys.has(input.key);
  }), [pendingComposerInputs, currentPendingKeys, issueReviewPolicy]);
  const [takeoverMode, setTakeoverMode] = useState<"open" | "normal">("open");
  const [selectedPendingKey, setSelectedPendingKey] = useState<string | null>(
    null,
  );
  const explicitlyOpenedInputRef = useRef<string | null>(null);
  const inputSelectionVersionRef = useRef(0);
  const knownPendingKeysRef = useRef<Set<string>>(new Set());
  const lastInputUserCommentRef = useRef(latestUserComment);
  const inputSelectionSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    const signature = JSON.stringify([
      pendingComposerInputs.map((input) => input.key),
      currentPendingInputs.map((input) => input.key),
      latestUserComment?.id ?? null,
    ]);
    if (signature === inputSelectionSignatureRef.current) return;
    inputSelectionSignatureRef.current = signature;
    const currentKeys = new Set(
      pendingComposerInputs.map((input) => input.key),
    );
    const hasNewInput = pendingComposerInputs.some(
      (input) => currentPendingKeys.has(input.key) && !knownPendingKeysRef.current.has(input.key),
    );
    const previousUserComment = lastInputUserCommentRef.current;
    const movedOn = latestUserComment && previousUserComment?.id !== latestUserComment.id
      && (!previousUserComment || toMs(latestUserComment.createdAt) >= toMs(previousUserComment.createdAt));
    lastInputUserCommentRef.current = latestUserComment;
    knownPendingKeysRef.current = currentKeys;
    setSelectedPendingKey((current) => {
      if (hasNewInput) return currentPendingInputs[0]?.key ?? null;
      const currentInput = pendingComposerInputs.find(input => input.key === current);
      const requestMovedOn = movedOn && currentInput?.kind === "durable"
        && !isInputDismissed(currentInput) && !currentPendingKeys.has(currentInput.key);
      return current && currentKeys.has(current)
        && (currentPendingKeys.has(current) || explicitlyOpenedInputRef.current === current)
        && !requestMovedOn
        ? current
        : (currentPendingInputs[0]?.key ?? null);
    });
    if (hasNewInput) {
      inputSelectionVersionRef.current += 1;
      setTakeoverMode("open");
    }
  }, [pendingComposerInputs, latestUserComment, currentPendingInputs, currentPendingKeys, isInputDismissed]);
  const selectedPendingInput =
    pendingComposerInputs.find((input) => input.key === selectedPendingKey) ??
    currentPendingInputs[0] ??
    null;
  const selectedPendingInputKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    selectedPendingInputKeyRef.current = selectedPendingInput?.key ?? null;
  }, [selectedPendingInput?.key]);
  const requestHistory = useMemo(() => ({ issueId: issueId ?? "unknown", companyId, userId: currentUserId }), [issueId, companyId, currentUserId]);
  const interactionDraftKey = selectedPendingInput
    ? `paperclip:task-input:${issueId ?? "unknown"}:${selectedPendingInput.key}`
    : undefined;
  const openPendingTakeover = useCallback(() => {
    inputSelectionVersionRef.current += 1;
    const nextKey = pendingReminderInputs.some(input => input.key === selectedPendingInput?.key)
      ? selectedPendingInput!.key
      : (pendingReminderInputs[0]?.key ?? null);
    explicitlyOpenedInputRef.current = nextKey;
    setSelectedPendingKey(nextKey);
    setTakeoverMode("open");
  }, [pendingReminderInputs, selectedPendingInput]);
  const selectedPendingReminderIndex = selectedPendingInput
    ? pendingReminderInputs.findIndex((input) => input.key === selectedPendingInput.key)
    : -1;
  const showPreviousPendingInput = useCallback(() => {
    if (pendingReminderInputs.length < 2) return;
    inputSelectionVersionRef.current += 1;
    const currentIndex = pendingReminderInputs.findIndex(
      (input) => input.key === selectedPendingInput?.key,
    );
    const prevIndex = currentIndex <= 0 ? pendingReminderInputs.length - 1 : currentIndex - 1;
    setSelectedPendingKey(pendingReminderInputs[prevIndex]?.key ?? null);
  }, [pendingReminderInputs, selectedPendingInput?.key]);
  const showNextPendingInput = useCallback(() => {
    if (pendingReminderInputs.length < 2) return;
    inputSelectionVersionRef.current += 1;
    const currentIndex = pendingReminderInputs.findIndex(
      (input) => input.key === selectedPendingInput?.key,
    );
    setSelectedPendingKey(
      pendingReminderInputs[(currentIndex + 1) % pendingReminderInputs.length]
        ?.key ?? null,
    );
  }, [pendingReminderInputs, selectedPendingInput?.key]);
  const selectPendingInput = useCallback((key: string) => {
    if (!pendingReminderInputs.some((input) => input.key === key)) return;
    inputSelectionVersionRef.current += 1;
    setSelectedPendingKey(key);
    setTakeoverMode("open");
  }, [pendingReminderInputs]);
  const advanceAfterPendingResolution = useCallback((resolvedInteractionId: string, selectionVersion: number) => {
    if (inputSelectionVersionRef.current !== selectionVersion) return;
    const resolvedKey = `interaction:${resolvedInteractionId}`;
    const currentIndex = pendingReminderInputs.findIndex((input) => input.key === resolvedKey);
    if (currentIndex === -1) return;
    const remaining = pendingReminderInputs.filter((input) => input.key !== resolvedKey);
    if (remaining.length === 0) return;
    const nextInput = remaining[Math.min(currentIndex, remaining.length - 1)]!;
    inputSelectionVersionRef.current += 1;
    setSelectedPendingKey(nextInput.key);
    setTakeoverMode("open");
  }, [pendingReminderInputs]);
  const handleTakeoverAcceptInteraction = useMemo(() => {
    if (!onAcceptInteraction) return undefined;
    return async (...args: Parameters<NonNullable<typeof onAcceptInteraction>>) => {
      const selectionVersion = inputSelectionVersionRef.current;
      await onAcceptInteraction(...args);
      advanceAfterPendingResolution(args[0].id, selectionVersion);
    };
  }, [onAcceptInteraction, advanceAfterPendingResolution]);
  const handleTakeoverRejectInteraction = useMemo(() => {
    if (!onRejectInteraction) return undefined;
    return async (...args: Parameters<NonNullable<typeof onRejectInteraction>>) => {
      const selectionVersion = inputSelectionVersionRef.current;
      await onRejectInteraction(...args);
      advanceAfterPendingResolution(args[0].id, selectionVersion);
    };
  }, [onRejectInteraction, advanceAfterPendingResolution]);
  const skipPendingInput = useCallback(
    async (input: PendingComposerInput) => {
      inputSelectionVersionRef.current += 1;
      if (input.kind === "runtime") {
        await handleRuntimeRequestDecision(input.item, { action: "cancel" });
      } else {
        if (!onSkipInteraction)
          throw new Error("Skipping this interaction is unavailable.");
        await onSkipInteraction(input.interaction);
      }
      setTakeoverMode("normal");
    },
    [handleRuntimeRequestDecision, onSkipInteraction],
  );
  const runtimeComposerDisabledReason = composerDisabledReason ?? undefined;
  const hasAgentAssignee = Boolean(submissionAgentId ?? issueAssigneeAgentId);
  const handleThreadAdd = useCallback(
    async (...args: Parameters<typeof onAdd>) => {
      args[4] ??= crypto.randomUUID();
      const attempt = beginSubmission(args[4], args[2] ? {
        agentId: args[2].assigneeAgentId,
        agent: agentMap?.get(args[2].assigneeAgentId ?? ""),
      } : undefined, args[1]);
      const selectionVersion = ++inputSelectionVersionRef.current;
      explicitlyOpenedInputRef.current = null;
      setTakeoverMode("normal");
      try {
        await onAdd(...args);
        dismissInput(
          pendingComposerInputs
            .filter(input => input.kind !== "durable" || !isGovernedPendingInteraction(input.interaction, issueReviewPolicy))
            .map(input => input.kind === "durable" ? input.interaction.id : input.key),
        );
      } catch (error) {
        if (inputSelectionVersionRef.current === selectionVersion) {
          explicitlyOpenedInputRef.current = selectedPendingInput?.key ?? null;
          setSelectedPendingKey(selectedPendingInput?.key ?? null);
          setTakeoverMode(takeoverMode);
        }
        rejectSubmission(attempt, error);
        throw error;
      }
    },
    [beginSubmission, rejectSubmission, onAdd, pendingComposerInputs, selectedPendingInput, dismissInput, agentMap, takeoverMode, issueReviewPolicy],
  );
  // An answer that wakes the agent shows the agent's row in the same update as
  // its receipt, so the thread moves once and not again when the run arrives.
  const [answeringInteractionId, setAnsweringInteractionId] = useState<string | null>(null);
  const handleSubmitInteractionAnswers = useMemo(() => {
    if (!onSubmitInteractionAnswers) return undefined;
    return async (...args: Parameters<typeof onSubmitInteractionAnswers>) => {
      const { id, issueId: answeredIssueId, continuationPolicy } = args[0];
      if (answeredIssueId === issueId && continuationPolicy === "wake_assignee") setAnsweringInteractionId(id);
      try {
        await onSubmitInteractionAnswers(...args);
      } catch (error) {
        setAnsweringInteractionId(current => current === id ? null : current);
        throw error;
      }
    };
  }, [issueId, onSubmitInteractionAnswers]);
  useLayoutEffect(() => {
    if (!answeringInteractionId) return;
    const status = interactions?.find(interaction => interaction.id === answeringInteractionId)?.status;
    if (!status || status === "pending") return;
    if (status === "answered") beginSubmission(`interaction-response:${answeringInteractionId}`);
    setAnsweringInteractionId(null);
  }, [answeringInteractionId, beginSubmission, interactions]);
  // A message an MCP Apps view proposed, sent only after the viewer clicked
  // Send, through the same path as a typed message.
  const sendMcpAppMessage = useCallback(
    (body: string, clientRequestId: string) => handleThreadAdd(body, undefined, undefined, undefined, clientRequestId),
    [handleThreadAdd],
  );
  const optimisticRunnerStartup =
    hasAgentAssignee &&
    !startupBlocked &&
    !tailRunId &&
    (props.retryPreparing || runnerPreparing ||
      commentItems.some(
        (item) =>
          item.kind === "message" &&
          item.author === "human" &&
          item.optimistic === "pending",
      ));
  const showLiveRunPill = tailRunSource?.adapterType !== "paperclip_runner" && !optimisticRunnerStartup
    && liveRun?.execution?.cause !== "muse_stopping" && !musePickupClosed && !(waitingForProvider && externalProvider === "muse");
  const renderRunnerTurn = tailRunSource?.adapterType === "paperclip_runner" ||
    optimisticRunnerStartup ||
    (tailOpening && tailItems.some(item => item.kind === "message" && item.channel === "final" && item.text.trim()));
  const tailOpeningItem = useMemo(() => {
    if (!tailOpeningId) return undefined;
    const last = displayedItems.at(-1);
    return last?.kind === "message" && last.id === tailOpeningId ? last : undefined;
  }, [displayedItems, tailOpeningId]);
  const tailTurnId = tailTimelineAnchors.length ? `${tailRunId}:turn:${tailTimelineAnchors.length}` : `${tailRunId}:turn`;
  const tailRunnerStatus = optimisticRunnerStartup ? "queued" : tailStatus;
  const tailFinalResponse = useRetainedRunnerFinalResponse({
    turnId: renderRunnerTurn ? tailTurnId : undefined,
    items: tailItems,
    allowFallback: isTerminalRunStatus(tailRunnerStatus) && (!paperclipRunnerTail ||
      terminalHydratedRunIds.has(tailRunId ?? "") || tailEntries.some(entry => entry.kind === "run_terminal")),
    awaitingContinuation: paperclipRunnerTail && heldRunnerAwaitingContinuation,
    waitSummary: heldRunnerWaitSummary,
  });
  const tailHasFinal = Boolean(tailFinalResponse);
  const dismissChatWait = (externalProvider === "openai_dot" || externalProvider === "grok_bot")
    && (tailHasFinal || stoppingTail);
  const waitAction = dismissChatWait ? null : workingDot ? <DotChatApprovalHint /> : externalWaitAction;
  const waitActionAtMs = grokWait?.atMs;
  const tailOpeningHeaderValue = useMemo(() => {
    if (!tailOpeningId || tailHasFinal || (!tailRunId && !optimisticRunnerStartup)) return null;
    return {
      commentId: tailOpeningId,
      header: (
        <TaskChatShimmerScope items={tailItems}>
          <TaskChatRunnerHeader
            compactBottom
            runId={tailRunId}
            agentName={tailOpeningItem?.authorName ?? visibleTailAgentName}
            agentIcon={tailOpeningItem?.agentIcon ?? visibleTailAgentIcon}
            agent={tailOpeningItem?.agent ?? tailAgent ?? (tailAgentId ? { id: tailAgentId } : undefined)}
            reportedTasks={tailOpeningItem?.reportedTasks}
            replyTo={tailOpeningItem?.replyTo}
            fromTasks={reportingTasks}
            status={optimisticRunnerStartup ? "queued" : tailStatus}
            execution={liveRun?.id === tailRunId ? liveRun.execution : null}
            preparationLabel={optimisticRunnerStartup && submissionTakingLonger ? "Taking longer than usual…" : undefined}
            waitAction={waitAction}
            waitActionAtMs={waitActionAtMs}
            startedAtMs={tailStartedAtMs}
            turnStartedAtMs={turnStartedAtMs}
            finishedAtMs={tailFinishedAtMs}
            continuedAfterSteering={paperclipRunnerTail && tailTimelineAnchors.length > 0}
            statusContent={showLiveRunPill ? (
              <TaskChatLiveRunPill status={tailStatus} execution={liveRun?.id === tailRunId ? liveRun.execution : null}
                startedAtMs={tailStartedAtMs} finishedAtMs={tailFinishedAtMs} toolSummary={tailToolSummary} />
            ) : undefined}
          />
        </TaskChatShimmerScope>
      ),
    };
  }, [
    tailOpeningId,
    tailHasFinal,
    tailRunId,
    optimisticRunnerStartup,
    tailItems,
    tailOpeningItem,
    visibleTailAgentName,
    visibleTailAgentIcon,
    tailAgent,
    tailAgentId,
    reportingTasks,
    tailStatus,
    liveRun,
    submissionTakingLonger,
    waitAction,
    waitActionAtMs,
    tailStartedAtMs,
    turnStartedAtMs,
    tailFinishedAtMs,
    paperclipRunnerTail,
    tailTimelineAnchors.length,
    showLiveRunPill,
    tailToolSummary,
  ]);
  const awaitsFirstSign = conversationMode === true && (Boolean(liveRun) || optimisticRunnerStartup)
    && !showsOwnChatProgress(tailAgent) && (tailMessagedTasks.length === 0 || tailTimelineAnchors.length > 0);
  const handleCancelRun = useMemo(() => {
    if (!liveRun && !optimisticRunnerStartup) return isTerminalIssueStatus(issueStatus) ? undefined : onStopScheduledRetry;
    if (!onCancelRun || liveRun?.execution?.canStop === false) return undefined;
    return async () => {
      const targetedAttemptId = submissionAttemptId;
      await onCancelRun();
      cancelSubmission(targetedAttemptId);
    };
  }, [cancelSubmission, issueStatus, liveRun, onCancelRun, onStopScheduledRetry, optimisticRunnerStartup, submissionAttemptId]);

  // Feedback votes keyed by the comment they target (targetType
  // "issue_comment"), mirroring IssueChatThread — the redesign attaches the
  // 👍/👎 state to each agent bubble by its comment id (PAP-413).
  const feedbackVoteByTargetId = useMemo(() => {
    const map = new Map<string, FeedbackVoteValue>();
    for (const feedbackVote of feedbackVotes ?? []) {
      if (feedbackVote.targetType !== "issue_comment") continue;
      map.set(feedbackVote.targetId, feedbackVote.vote);
    }
    return map;
  }, [feedbackVotes]);

  // copy · 👍 · 👎 cluster for an agent bubble's footer line (PAP-413). Human
  // and system bubbles get nothing; copy is always available, and the feedback
  // buttons render only when the host wired a vote handler.
  const renderMessageActions = useCallback(
    (item: TaskChatMessageItem) => {
      if (item.author !== "agent" || item.optimistic || item.hasContinuation) return null;
      return (
        <TaskChatBubbleActions
          copyText={replyCopyText(item)}
          message={item.origin === "fast_response" ? undefined : item}
          fastResponse={item.origin === "fast_response" || Boolean(item.fastReplyText)}
          feedback={
            onVote && item.origin !== "fast_response"
              ? {
                  activeVote: feedbackVoteByTargetId.get(item.id) ?? null,
                  sharingPreference: feedbackDataSharingPreference,
                  termsUrl: feedbackTermsUrl,
                  onVote: (vote, options) => onVote(item.id, vote, options),
                }
              : null
          }
        />
      );
    },
    [
      onVote,
      feedbackVoteByTargetId,
      feedbackDataSharingPreference,
      feedbackTermsUrl,
    ],
  );

  const renderQueuedAction = useCallback(
    (item: TaskChatMessageItem) => {
      const runId = item.queueTargetRunId;
      if (composerPause || item.optimistic !== "queued" || !runId || !onInterruptQueued)
        return null;

      const isInterrupting = interruptingQueuedRunId === runId;
      return (
        <Button
          type="button"
          variant="link"
          className="h-auto p-0 text-(length:--text-micro)"
          disabled={isInterrupting}
          onClick={() => void onInterruptQueued(runId)}
        >
          {isInterrupting ? "Interrupting…" : "Interrupt"}
        </Button>
      );
    },
    [composerPause, interruptingQueuedRunId, onInterruptQueued],
  );

  const [takeoverOpenRequest, setTakeoverOpenRequest] = useState(0);
  const reopenToolReview = useCallback((interactionId: string) => {
    if (!laneActive && projectRecipient && !projectRecipient.select(projectRecipient.value)) return;
    inputSelectionVersionRef.current += 1;
    const key = pendingComposerInputs.find(input => input.kind === "durable" && input.interaction.id === interactionId)?.key ?? `interaction:${interactionId}`;
    explicitlyOpenedInputRef.current = key;
    setSelectedPendingKey(key);
    setTakeoverMode("open");
    setTakeoverOpenRequest(count => count + 1);
  }, [pendingComposerInputs, laneActive, projectRecipient]);

  const { isMobile } = useSidebar();
  const scrollTarget = taskChatHashAnchor(scrollNavigation.hash ?? "");
  // Keep a linked row inside the transcript so its scroller can reveal it,
  // including when a document link also targets the review conversation.
  const mobileComposerInteractionId = isMobile && showComposer && !composerPause
    && takeoverMode === "open" && selectedPendingInput?.kind === "durable"
    && scrollTarget !== `interaction-${selectedPendingInput.interaction.id}`
    ? selectedPendingInput.interaction.id
    : null;
  const [interactionCardLoaded, setInteractionCardLoaded] = useState(() =>
    Boolean(resolvedTaskChatInteractionCard),
  );
  const [protocolCardLoaded, setProtocolCardLoaded] = useState(() =>
    Boolean(getResolvedTaskChatProtocolCard()),
  );
  const [recordActivityCardLoaded, setRecordActivityCardLoaded] = useState(() =>
    Boolean(getResolvedTaskChatRecordActivityCard()),
  );
  const [routineEditCardLoaded, setRoutineEditCardLoaded] = useState(() =>
    Boolean(getResolvedTaskChatRoutineEditCard()),
  );
  const InteractionCardComponent = resolvedTaskChatInteractionCard ?? LazyTaskChatInteractionCard;
  const ProtocolCardComponent = getResolvedTaskChatProtocolCard() ?? LazyTaskChatProtocolCard;
  const renderInteraction = useCallback(
    (item: TaskChatInteractionItem) => item.interaction.id === mobileComposerInteractionId ? null : (
      <Suspense fallback={null}>
        <InteractionCardComponent
          item={item}
          onReviewRequest={reopenToolReview}
          showUnansweredQuestion
          showPendingRequest
          planDocument={planDocument}
          showPlanPreview={
            !threadOwnsPlanPreview(
              item.interaction,
              planDocument,
              planDocumentSourceRunId,
              settledRunIds,
              tailRunId,
            )
          }
          agentMap={agentMap}
          currentUserId={currentUserId}
          userLabelMap={userLabelMap}
          userProfileMap={userProfileMap}
          onAcceptInteraction={onAcceptInteraction}
          onRejectInteraction={onRejectInteraction}
          onSubmitInteractionAnswers={handleSubmitInteractionAnswers}
          onCancelInteraction={onCancelInteraction}
          onSubmitInteractionVerdicts={onSubmitInteractionVerdicts}
          onSubmitInteractionDecision={onSubmitInteractionDecision}
          onAcceptRoutineTemplateOffer={onAcceptRoutineTemplateOffer}
          onDeclineRoutineTemplateOffer={onDeclineRoutineTemplateOffer}
          onUndoDeclineRoutineTemplateOffer={onUndoDeclineRoutineTemplateOffer}
          onUploadImage={imageUploadHandler}
          mentions={mentions}
          externalReferences={externalReferences}
        />
      </Suspense>
    ),
    [
      InteractionCardComponent,
      agentMap,
      currentUserId,
      userLabelMap,
      userProfileMap,
      onAcceptInteraction,
      onRejectInteraction,
      handleSubmitInteractionAnswers,
      onCancelInteraction,
      onSubmitInteractionVerdicts,
      onSubmitInteractionDecision,
      onAcceptRoutineTemplateOffer,
      onDeclineRoutineTemplateOffer,
      onUndoDeclineRoutineTemplateOffer,
      imageUploadHandler,
      mentions,
      externalReferences,
      planDocument,
      planDocumentSourceRunId,
      settledRunIds,
      tailRunId,
      reopenToolReview,
      mobileComposerInteractionId,
    ],
  );

  const hasTruncatedTranscriptRuns =
    logRuns.some((run) => truncatedRunIds?.has(run.id)) ||
    transcriptRuns.some((run) => cachedSettledTranscripts.get(run.id)?.truncated === true);
  const historyControl = props.historyControl ?? (
    props.compactHistory && props.onExpandHistory
    && (deferredTranscriptRunIds.size > 0 || hasTruncatedTranscriptRuns)
      ? <Button type="button" variant="ghost" size="sm" onClick={props.onExpandHistory}>More run output</Button>
      : null
  );
  const renderBrief = useCallback(
    () => issueBrief ? <><TaskChatDescriptionBubble brief={issueBrief} />{historyControl}</> : null,
    [issueBrief, historyControl],
  );

  const assignedAgentForNotice = useMemo(() => {
    if (!currentAssigneeValue?.startsWith("agent:")) return null;
    const assigneeAgentId = currentAssigneeValue.slice("agent:".length);
    return agentMap?.get(assigneeAgentId) ?? null;
  }, [agentMap, currentAssigneeValue]);

  // Keyed per pending input: the cards keep their selection, reason and page
  // in local state, which must not carry over to the next pending card.
  const takeoverContent = selectedPendingInput ? (
    selectedPendingInput.kind === "runtime" ? (
      <Suspense fallback={null}>
        <ProtocolCardComponent
          key={selectedPendingInput.key}
          item={selectedPendingInput.item}
          presentation="takeover"
          draftKey={interactionDraftKey}
          imageUploadHandler={imageUploadHandler}
          mentions={mentions}
          onRuntimeRequestDecision={handleRuntimeRequestDecision}
        />
      </Suspense>
    ) : (
      <Suspense fallback={null}>
        <InteractionCardComponent
          key={selectedPendingInput.key}
          item={{
            id: `interaction:${selectedPendingInput.interaction.id}`,
            kind: "interaction",
            interaction: selectedPendingInput.interaction,
          }}
          presentation="takeover"
          draftKey={interactionDraftKey}
          planDocument={planDocument}
          agentMap={agentMap}
          currentUserId={currentUserId}
          userLabelMap={userLabelMap}
          userProfileMap={userProfileMap}
          onAcceptInteraction={handleTakeoverAcceptInteraction}
          onRejectInteraction={handleTakeoverRejectInteraction}
          onSubmitInteractionAnswers={handleSubmitInteractionAnswers}
          onSubmitInteractionVerdicts={onSubmitInteractionVerdicts}
          onSubmitInteractionDecision={onSubmitInteractionDecision}
          onAcceptRoutineTemplateOffer={onAcceptRoutineTemplateOffer}
          onDeclineRoutineTemplateOffer={onDeclineRoutineTemplateOffer}
          onUndoDeclineRoutineTemplateOffer={onUndoDeclineRoutineTemplateOffer}
          onUploadImage={imageUploadHandler}
          mentions={mentions}
          externalReferences={externalReferences}
        />
      </Suspense>
    )
  ) : null;
  const isQuestion = selectedPendingInput?.kind === "durable"
    ? selectedPendingInput.interaction.kind === "ask_user_questions"
    : selectedPendingInput?.item.requestType === "input" && Boolean(selectedPendingInput.item.questionSet);
  const composerTakeover =
    takeoverMode === "open" && selectedPendingInput && takeoverContent
      ? {
          id: selectedPendingInput.key,
          openRequest: takeoverOpenRequest,
          anchoredInteractionId: mobileComposerInteractionId ?? undefined,
          label: selectedPendingInput.label,
          hideLabel:
            selectedPendingInput.kind === "durable" &&
            selectedPendingInput.interaction.kind === "request_confirmation" &&
            Boolean(selectedPendingInput.interaction.payload.toolAction),
          pendingCount: Math.max(1, pendingReminderInputs.length),
          pendingIndex: selectedPendingReminderIndex >= 0 ? selectedPendingReminderIndex : undefined,
          pendingItems:
            pendingReminderInputs.length > 1 && selectedPendingReminderIndex >= 0
              ? buildPendingQueueItems(pendingReminderInputs, selectedPendingInput.key)
              : undefined,
          content: takeoverContent,
          onDismiss: () => {
            inputSelectionVersionRef.current += 1;
            void (async () => {
              setDismissError(null);
              try {
                if (selectedPendingInput.kind === "durable") {
                  await props.onDismissInteraction?.(selectedPendingInput.interaction);
                  dismissInput(selectedPendingInput.interaction.id);
                } else {
                  dismissInput(selectedPendingInput.key);
                }
                if (selectedPendingInputKeyRef.current === selectedPendingInput.key) {
                  explicitlyOpenedInputRef.current = null;
                  setSelectedPendingKey(null);
                  setTakeoverMode("normal");
                }
              } catch (error) {
                setDismissError(error instanceof Error ? error.message : "Unable to dismiss this request. Try again.");
              }
            })();
          },
          onSkip: () => skipPendingInput(selectedPendingInput),
          onShowPrevious: showPreviousPendingInput,
          onShowNext: showNextPendingInput,
          onSelectPending: selectPendingInput,
          inlineSkip: isQuestion || (
            selectedPendingInput.kind === "durable" &&
            selectedPendingInput.interaction.kind === "request_item_verdicts"
          ),
          hideSkip:
            selectedPendingInput.kind === "durable"
              ? interactionReplacesComposerSkip(
                  selectedPendingInput.interaction,
                )
              : runtimeRequestReplacesComposerSkip(selectedPendingInput.item),
          selfScrolling:
            selectedPendingInput.kind === "durable" &&
            selectedPendingInput.interaction.kind === "request_decision_view",
        }
      : null;
  const expansionState = useRef(new Map<string, boolean>());
  const autoFollowContentKey = `${threadContentKey}:${composerTakeover?.id ?? "composer"}`;

  // Mobile (PAP-360): the app shell scrolls the DOCUMENT (Layout's main is
  // overflow-visible with auto height), so the desktop bounded h-dvh chain
  // collapses the absolute-inset transcript viewport to 0px. Render the thread
  // in document flow instead (the same scroll={false} path the previews use)
  // and track auto-follow against window scroll. Both paths include takeover
  // state so opening or closing composer input preserves bottom pinning.
  const initialCommentWindow = useRef<{
    oldestAt: number;
    ids: Set<string>;
  } | null>(null);
  if (!initialCommentWindow.current && comments.length > 0) {
    initialCommentWindow.current = {
      oldestAt: Math.min(...comments.map((comment) => toMs(comment.createdAt))),
      ids: new Set(comments.map((comment) => comment.id)),
    };
  }
  const initialCommentRunIds = new Set(
    comments
      .filter((comment) => initialCommentWindow.current?.ids.has(comment.id))
      .flatMap((comment) => [
        comment.runId,
        comment.createdByRunId,
        comment.derivedCreatedByRunId,
      ]),
  );
  const initialRuns = transcriptRuns.filter((run) => {
    if (
      !initialCommentWindow.current ||
      !isTerminalRunStatus(run.status) ||
      initialCommentRunIds.has(run.id)
    )
      return true;
    const metadata = linkedRunMetaById.get(run.id);
    return (
      !metadata ||
      toMs(metadata.finishedAt ?? metadata.startedAt ?? metadata.createdAt) >=
        initialCommentWindow.current.oldestAt
    );
  });
  const pendingTranscriptRuns = initialRuns.filter((run) => {
    if (cachedSettledTranscripts.has(run.id)) return false;
    if (slowTranscriptRunIds.has(run.id)) return false;
    // A scheduled retry has not started and has no log to hydrate yet.
    if (run.status === "scheduled_retry") return false;
    if (
      run.runtimeMode === "native" &&
      (hydratedNativeRunIds
        ? !hydratedNativeRunIds.has(run.id)
        : nativeEventsAreInitiallyHydrating)
    )
      return true;
    if (
      run.runtimeMode === "native" &&
      (nativeTranscriptByRun.get(run.id)?.length ?? 0) > 0
    )
      return false;
    return run.status !== "queued" && hydratedLogRunIds
      ? !hydratedLogRunIds.has(run.id)
      : logsAreInitiallyHydrating;
  });
  const transcriptHistoryPending = pendingTranscriptRuns.length > 0;
  // Only these may stop holding the reveal after the budget. See
  // selectBudgetedTranscriptRuns for the live, steered and settled rules.
  const budgetedTranscriptRuns = selectBudgetedTranscriptRuns(pendingTranscriptRuns, {
    compactDeferral: compactTranscriptDeferral,
    hasTimelineAnchors: (run) => ((isNativePaperclipRunnerRun(run)
      ? steeringAnchorsByRun.get(run.id)
      : legacyTimelineAnchorsByRun.get(run.id))?.length ?? 0) > 0,
  });
  // The budget timer reads the runs that are still pending when it fires, so
  // a transcript that hydrates early does not restart the budget.
  const budgetedTranscriptRunsRef = useRef(budgetedTranscriptRuns);
  budgetedTranscriptRunsRef.current = budgetedTranscriptRuns;
  const hasBudgetedTranscriptRuns = budgetedTranscriptRuns.length > 0;
  // Hydrating a run inserts activity around its saved reply and can move the
  // latest viewport substantially. Compact opens hydrate only their bounded
  // recent window, but its saved cards and latest turn must arrive together so
  // the first readable frame already has its final structure.
  // Coordinator projections (pending questions, decision receipts, task handoffs)
  // are fetched outside the early chat bootstrap and render incrementally when
  // they arrive, so they must not hold the initial conversation + composer
  // reveal behind the loading shell.
  const hasVisibleInteractionCards =
    selectedPendingInput?.kind === "durable" ||
    displayedItems.some((item) => item.kind === "interaction");
  const hasVisibleProtocolCards =
    selectedPendingInput?.kind === "runtime" ||
    displayedItems.some((item) => item.kind === "protocol");
  const hasVisibleRecordActivityCards = displayedItems.some(
    (item) => item.kind === "record_activity",
  );
  const hasVisibleRoutineEditCards = displayedItems.some(
    (item) => item.kind === "routine_edit",
  );
  useEffect(() => {
    if (!hasVisibleInteractionCards || interactionCardLoaded) return;
    let cancelled = false;
    void loadTaskChatInteractionCard()
      .then(() => {
        if (!cancelled) setInteractionCardLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setInteractionCardLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasVisibleInteractionCards, interactionCardLoaded]);
  useEffect(() => {
    if (!hasVisibleProtocolCards || protocolCardLoaded) return;
    let cancelled = false;
    void loadTaskChatProtocolCard()
      .then(() => {
        if (!cancelled) setProtocolCardLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setProtocolCardLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasVisibleProtocolCards, protocolCardLoaded]);
  useEffect(() => {
    if (!hasVisibleRecordActivityCards || recordActivityCardLoaded) return;
    let cancelled = false;
    void loadTaskChatRecordActivityCard()
      .then(() => {
        if (!cancelled) setRecordActivityCardLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setRecordActivityCardLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasVisibleRecordActivityCards, recordActivityCardLoaded]);
  useEffect(() => {
    if (!hasVisibleRoutineEditCards || routineEditCardLoaded) return;
    let cancelled = false;
    void loadTaskChatRoutineEditCard()
      .then(() => {
        if (!cancelled) setRoutineEditCardLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setRoutineEditCardLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasVisibleRoutineEditCards, routineEditCardLoaded]);
  const deferredCardChunkPending =
    (hasVisibleInteractionCards && !interactionCardLoaded) ||
    (hasVisibleProtocolCards && !protocolCardLoaded) ||
    (hasVisibleRecordActivityCards && !recordActivityCardLoaded) ||
    (hasVisibleRoutineEditCards && !routineEditCardLoaded);

  const coreHistoryPending =
    initialHistoryPending || planLoading || transcriptHistoryPending || deferredCardChunkPending;
  const savedHistoryPending = initialHistoryPending || planLoading || deferredCardChunkPending;
  const historyPending = savedHistoryPending || transcriptHistoryPending;
  useEffect(() => {
    if (!reportPagePaint) return;
    recordIssueDetailReadiness({ plan: !planLoading, transcripts: !transcriptHistoryPending, history: !historyPending });
  }, [reportPagePaint, issueId, planLoading, transcriptHistoryPending, historyPending]);
  const historyError =
    initialHistoryError ||
    planError ||
    runs.some((run) =>
      run.runtimeMode === "native"
        ? nativeTranscriptErrorsByRun.has(run.id) &&
          (logTranscriptByRun.get(run.id)?.length ?? 0) === 0
        : Boolean(logErrorsByRun?.has(run.id)),
    );
  const historyKey = conversationMode && draftKey ? draftKey : issueId;
  const scrollCommentId = scrollTarget?.startsWith("comment-") ? scrollTarget.slice("comment-".length) : null;
  const scrollWaitKey = scrollCommentId ? JSON.stringify([issueId, scrollNavigation.key, scrollNavigation.hash]) : "";
  const [expiredScrollWaitKey, setExpiredScrollWaitKey] = useState<string | null>(null);
  const scrollTargetPending = Boolean(scrollCommentId && initialHistoryPending &&
    !comments.some(comment => comment.id === scrollCommentId) && expiredScrollWaitKey !== scrollWaitKey);
  const readyForImmediateReveal = Boolean(
    preferImmediateReveal &&
    (conversationMode ? !savedHistoryPending : !coreHistoryPending) &&
    !scrollTargetPending &&
    !scrollNavigation.hash &&
    (conversationMode || document.fonts?.status !== "loading"),
  );
  const [revealedHistoryKey, setRevealedHistoryKey] = useState<string | null | undefined>(() =>
    readyForImmediateReveal ? historyKey : undefined,
  );
  const revealCachedHeader = connectionStatus !== "online" && Boolean(threadHeader);
  const historyRevealed = revealedHistoryKey === historyKey || revealCachedHeader || readyForImmediateReveal;
  useEffect(() => {
    if (revealCachedHeader || readyForImmediateReveal) setRevealedHistoryKey(historyKey);
  }, [revealCachedHeader, readyForImmediateReveal, historyKey]);
  // The budget is one deadline per history key. It starts the first time
  // saved history is ready, and later changes to the pending runs keep it.
  const transcriptRevealDeadline = useRef<{ historyKey: typeof historyKey; at: number } | null>(null);
  useEffect(() => {
    if (historyRevealed || savedHistoryPending) return;
    if (transcriptRevealDeadline.current?.historyKey !== historyKey) {
      transcriptRevealDeadline.current = { historyKey, at: Date.now() + INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS };
    }
    if (!hasBudgetedTranscriptRuns) return;
    const timer = window.setTimeout(() => {
      const expired = budgetedTranscriptRunsRef.current;
      if (expired.length === 0) return;
      setSlowTranscripts((current) => {
        const previous = current && current.issueId === issueId ? current : null;
        return {
          issueId,
          ids: new Set([...(previous?.ids ?? []), ...expired.map((run) => run.runId)]),
          deferred: new Set([
            ...(previous?.deferred ?? []),
            ...expired.filter((run) => run.settled).map((run) => run.runId),
          ]),
        };
      });
    }, Math.max(0, transcriptRevealDeadline.current.at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [historyRevealed, savedHistoryPending, hasBudgetedTranscriptRuns, historyKey, issueId]);
  const historyShellRef = useRef<HTMLDivElement>(null);
  const [expiredHistoryWait, setExpiredHistoryWait] = useState<{ historyKey: typeof historyKey } | null>(null);
  const historyWaitExpired = expiredHistoryWait !== null && expiredHistoryWait.historyKey === historyKey;
  useEffect(() => {
    if (!scrollTargetPending) return;
    const timer = window.setTimeout(() => setExpiredScrollWaitKey(scrollWaitKey), INITIAL_HISTORY_REVEAL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [scrollTargetPending, scrollWaitKey]);
  const prepareInitialContent = Boolean(scrollNavigation.hash) || !historyPending || historyRevealed || historyWaitExpired;
  // Supporting requests can stall without rejecting. Bound the first reveal
  // independently of their pending states so saved conversation and the
  // composer stay accessible, with an explicit incomplete-history notice.
  useEffect(() => {
    if (historyRevealed) return;
    const timer = window.setTimeout(() => {
      setExpiredHistoryWait({ historyKey });
      setRevealedHistoryKey(historyKey);
    }, INITIAL_HISTORY_REVEAL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [historyRevealed, historyKey]);
  // Mount and measure the real thread while concealed. The properties pane
  // can still be opening when data becomes ready; revealing during its width
  // transition rewraps cards and races initial anchor/focus scrolling.
  // Readiness is latched per issue: refetches never hide existing conversation.
  useEffect(() => {
    if (historyRevealed || historyPending) return;
    const fontWaitStarted = performance.now();
    let previousGeometry: string | undefined;
    let stableFrames = 0;
    let frame: number;
    const revealWhenSettled = () => {
      const shell = historyShellRef.current;
      const bounds = shell?.getBoundingClientRect();
      const scroller = shell?.querySelector('[data-testid="task-chat-scroller"]');
      const composer = shell?.querySelector('[data-testid="task-chat-composer-dock"]');
      const geometry = JSON.stringify([bounds?.x, bounds?.y, bounds?.width, bounds?.height,
        scroller?.clientHeight, scroller?.scrollHeight, scroller?.scrollTop, composer?.getBoundingClientRect().height]);
      const fontsPending = document.fonts?.status === "loading" && performance.now() - fontWaitStarted < INITIAL_FONT_REVEAL_TIMEOUT_MS;
      stableFrames = geometry === previousGeometry && !fontsPending ? stableFrames + 1 : 0;
      previousGeometry = geometry;
      if (stableFrames >= 2) setRevealedHistoryKey(historyKey);
      else frame = requestAnimationFrame(revealWhenSettled);
    };
    frame = requestAnimationFrame(revealWhenSettled);
    return () => cancelAnimationFrame(frame);
  }, [historyPending, historyRevealed, historyKey]);
  useScheduleIssueDetailContentPaint(Boolean(reportPagePaint && historyRevealed && issueId));
  useEffect(() => {
    if (conversationMode && historyRevealed) {
      markAgentChatPainted();
    }
  }, [conversationMode, historyRevealed]);

  // On initial paint of a long conversation, render only the bottom viewport
  // tail synchronously so MarkdownBody parsing for dozens of offscreen older
  // messages never blocks frame 0; hydrate the older items after first paint
  // in a non-urgent transition while TaskMessageScroller remains pinned.
  const { items: initialPaintItems, pending: olderConversationItemsDeferred } = useProgressiveHistoryItems(displayedItems, {
    enabled: Boolean(conversationMode && !scrollNavigation.hash),
    startComplete: scrollNavigation.hasSavedPosition,
    historyKey,
    revealed: historyRevealed,
  });
  const visibleScrollingHistory = scrollingHistory && olderConversationItemsDeferred
    ? { ...scrollingHistory, loading: true }
    : scrollingHistory;
  const loadOlderRef = useRef(scrollingHistory?.load);
  loadOlderRef.current = scrollingHistory?.load;
  const loadOlder = useCallback(() => loadOlderRef.current?.(), []);
  const laneDockReady = prepareInitialContent && showComposer;
  useLayoutEffect(() => {
    laneSlot?.feed.publish(laneSlot.lane, {
      ready: historyRevealed,
      dock: laneDockReady,
      windowStart: conversationWindowStart,
      hasOlder: Boolean(scrollingHistory?.hasMore),
      loadingOlder: Boolean(visibleScrollingHistory?.loading),
      olderError: Boolean(scrollingHistory?.error),
      loadOlder,
    });
  }, [laneSlot?.feed, laneSlot?.lane, historyRevealed, laneDockReady, conversationWindowStart,
    scrollingHistory?.hasMore, visibleScrollingHistory?.loading, scrollingHistory?.error, loadOlder]);
  const retryHistory = () => {
    onRetryInitialHistory?.();
    retryLogs?.();
    retryNativeEvents?.();
    void retryPlan();
  };

  const queuedMessagesScopeKey = issueId ?? "__default__";
  const [queuedMessagesActivatedKey, setQueuedMessagesActivatedKey] = useState<string | null>(null);
  const hasQueuedEntries = (queuedMessageQueue?.entries.length ?? 0) > 0;
  useEffect(() => {
    if (hasQueuedEntries && queuedMessagesActivatedKey !== queuedMessagesScopeKey) {
      setQueuedMessagesActivatedKey(queuedMessagesScopeKey);
    }
  }, [hasQueuedEntries, queuedMessagesActivatedKey, queuedMessagesScopeKey]);
  const mountQueuedMessages =
    showComposer &&
    !composerPause &&
    (hasQueuedEntries || queuedMessagesActivatedKey === queuedMessagesScopeKey);

  const QueuedMessagesComponent = resolvedTaskChatQueuedMessages ?? LazyTaskChatQueuedMessages;
  const queuedMessages = mountQueuedMessages ? (
    <Suspense fallback={null}>
      <QueuedMessagesComponent
        key={issueId}
        presentation={conversationMode ? "conversation" : "composer"}
        attachments={attachments}
        queue={queuedMessageQueue ?? emptyQueuedCommentQueue}
        currentUserId={currentUserId}
        agentMap={agentMap}
        userLabelMap={userLabelMap}
        userProfileMap={userProfileMap}
        onEdit={beginQueuedEdit}
        onReorder={async (orderedCommentIds, revision) => {
          if (!onReorderQueuedComments)
            throw new Error("Queue reordering is unavailable.");
          await onReorderQueuedComments(
            orderedCommentIds,
            revision,
          );
        }}
        onSteer={async (commentId, revision) => {
          if (!onSteerQueuedComment)
            throw new Error("Steering is unavailable.");
          await onSteerQueuedComment(commentId, revision);
        }}
        onInterrupt={
          onInterruptQueued && queuedMessageQueue?.queueId
            ? async () => {
                return onInterruptQueued(
                  queuedMessageQueue.targetRunId,
                );
              }
            : undefined
        }
        onDiscard={async (commentId, revision) => {
          if (commentId.startsWith("optimistic-")) {
            if (!onCancelQueued)
              throw new Error("Discard is unavailable.");
            onCancelQueued(commentId);
            return;
          }
          if (!onDiscardQueuedComment)
            throw new Error("Discard is unavailable.");
          await onDiscardQueuedComment(commentId, revision);
          if (queuedEdit?.commentId === commentId)
            setQueuedEdit(null);
        }}
      />
    </Suspense>
  ) : null;

  const noticeInDock = (uiRefresh || laneSlot !== null) && showComposer && !composerPause;
  const assigneeNotice = assignedAgentForNotice?.status === "paused" && !isTerminalIssueStatus(issueStatus) ? (
    <div className={cn("mx-auto w-full max-w-(--tc-shell-max-w) px-4 pt-2", ANALYTICS_MASK_CLASS)}>
      <IssueAssigneePausedNotice
        agent={assignedAgentForNotice}
        issueStatus={issueStatus}
        onResume={onResumeAssignee}
        resuming={resumeAssigneePending}
      />
    </div>
  ) : null;

  const inFeedShell = (node: ReactElement) => laneSlot ? laneSlot.shell && createPortal(node, laneSlot.shell) : node;

  return (
    <TaskChatRequestHistoryContext.Provider value={requestHistory}>
    <McpAppIssueProvider issueId={issueId} sendMessage={composerDisabledReason ? null : sendMcpAppMessage}>
    <ProviderToolIconsProvider companyId={companyId}>
    <ToolCallProgressProvider issueId={issueId}>
    <TaskChatExpansionState.Provider value={expansionState.current}>
      <TaskChatScrollReady.Provider value={(historyRevealed || !historyPending || historyWaitExpired) && !scrollTargetPending}>
        <TaskChatPresentationProvider
          mode={streamlinedUiEnabled ? "streamlined" : "production"}
        >
          <div
            className={cn(
              "relative flex min-h-0 flex-1 flex-col",
              // No replay mask here: every child below carries its own, so the
              // task description (work content) can show when allowed.
              isMobile && !historyRevealed && "task-chat-history-pending",
              laneSlot && "hidden",
            )}
            data-testid={laneSlot ? "project-chat-lane" : "task-chat-thread"}
            ref={historyShellRef}
          >
            {!historyRevealed && !laneSlot ? (
              <div className={cn("absolute inset-0 z-10 overflow-hidden bg-background", ANALYTICS_MASK_CLASS)} data-testid="task-chat-history-loading">
                <TaskChatLoadingShell mobile={isMobile} streamlined={streamlinedUiEnabled} coordinator={coordinatorEnabled} />
              </div>
            ) : null}
            <div
              className={cn(
                "relative flex min-h-0 flex-1 flex-col",
              )}
              aria-busy={!historyRevealed}
            >
              {(historyError || (historyPending && historyWaitExpired)) && laneSlot?.active !== false ? inFeedShell(
                <div
                  role="status"
                  className={cn("absolute inset-x-0 top-0 z-20 mx-auto flex w-full max-w-(--tc-shell-max-w) items-center gap-2 border border-border bg-background px-4 py-2 text-sm text-muted-foreground", ANALYTICS_MASK_CLASS)}
                >
                  {historyError ? "Some task history could not be loaded." : "Some task history is still loading."}
                  {historyError ? (
                    <Button variant="ghost" size="sm" onClick={retryHistory}>
                      Retry
                    </Button>
                  ) : null}
                </div>,
              ) : null}
              <div
                data-testid="task-chat-history-content"
                className={cn(
                  "flex min-h-0 flex-1 flex-col",
                  !historyRevealed && "invisible",
                )}
                inert={!historyRevealed}
              >
                {prepareInitialContent ? (
                  <>
                    {!laneSlot && items.length === 0 && !tailRunId && !optimisticRunnerStartup && !(conversationMode && queuedMessageQueue) && !scrollingHistory?.hasMore ? (
                      <div
                        data-task-chat-empty-scroller=""
                        className={cn("min-h-0 flex-1 overflow-y-auto", ANALYTICS_MASK_CLASS)}
                      >
                        {threadHeaderWithBlockers || pendingQuestions.isError || decisionReceipts.isError || decisionReceipts.hasNextPage || taskHandoffs.isError || taskHandoffs.hasNextPage ? (
                          <div
                            className={cn(
                              "mx-auto flex w-full max-w-(--tc-shell-max-w) flex-col gap-6 px-4",
                              isMobile ? "pt-4" : "pt-3",
                              streamlinedUiEnabled && "md:px-0",
                            )}
                            data-testid="task-chat-thread-header"
                          >
                            {threadHeaderWithBlockers}
                            <CoordinatorChatQuestionStatus query={pendingQuestions} /><CoordinatorChatReceiptStatus query={decisionReceipts} scroll={!!scrollingHistory} />
                            <CoordinatorChatHandoffStatus query={taskHandoffs} scroll={!!scrollingHistory} />
                          </div>
                        ) : null}
                        <div role={historyPending ? "status" : undefined} className="px-3 py-10 text-center text-sm text-muted-foreground">
                          {historyPending ? "Loading task history…" : emptyMessage}
                        </div>
                        {bottomBlockerLinks ? (
                          <div
                            className={cn(
                              "mx-auto w-full max-w-(--tc-shell-max-w) px-4 pb-4",
                              streamlinedUiEnabled && "md:px-0",
                            )}
                          >
                            {bottomBlockerLinks}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <TailOpeningHeaderContext.Provider value={tailOpeningHeaderValue}>
                      <SteeringReceiptLabels.Provider value={steeringReceiptLabelsById}>
                      <RunFileCardsContext.Provider value={runFileCards}>
                      <KnownTasksProvider tasks={knownTasks}>
                      <SeenMessageProvider items={displayedItems} live={tailItems} startedTasks={tailTaskCreationItems}
                        waiting={awaitsFirstSign} sentAt={(messageId) => toMs(commentsById.get(messageId)?.createdAt)}>
                      <TaskChatThreadView
                        items={initialPaintItems}
                        itemTimes={itemTimes}
                        historyVisible={historyRevealed}
                        onboardingWelcomeAnimation={props.onboardingWelcomeAnimation}
                        scrollingHistory={visibleScrollingHistory}
                        transcriptKind={conversationMode ? "agent" : "task"}
                        entryFocusBlocked={Boolean(composerTakeover || composerPause || props.onboardingWelcomeAnimation)}
                        attachments={attachments}
                        header={<>{threadHeaderWithBlockers}{!issueBrief ? historyControl : null}<CoordinatorChatQuestionStatus query={pendingQuestions} /><CoordinatorChatReceiptStatus query={decisionReceipts} scroll={!!scrollingHistory} /><CoordinatorChatHandoffStatus query={taskHandoffs} scroll={!!scrollingHistory} /></>}
                        renderInteraction={renderInteraction}
                        renderBrief={renderBrief}
                        replayMask
                        renderMessageActions={renderMessageActions}
                        renderQueuedAction={renderQueuedAction}
                        onTryAgainNoLiveExecutionPath={
                          issueStatus === "blocked" &&
                          !requiresExecutionReconciliation(
                            props.recoveryAction?.cause,
                          ) &&
                          !linkedRuns?.some(
                            (run) => run.execution?.phase === "recovery_needed",
                          )
                            ? onTryAgainNoLiveExecutionPath
                            : undefined
                        }
                        tryAgainNoLiveExecutionPathPending={
                          tryAgainNoLiveExecutionPathPending
                        }
                        onRetryFailedRun={retryFailedRunHandler}
                        retryFailedRunId={retryFailedRunId}
                        onOpenSkill={onOpenSkill}
                        onOpenBrowser={onOpenBrowser}
                        issueTimersBusy={issueTimersBusy}
                        issueTimerErrors={issueTimerErrors}
                        onCancelTimer={onCancelTimer}
                        onRescheduleTimer={onRescheduleTimer}
                        companyId={companyId}
                        activeTailRunId={tailRunId}
                        tail={
                          <>
                            {tailRunId ||
                            optimisticRunnerStartup ||
                            bottomBlockerLinks || conversationMode ? (
                              <>
                                {tailRunId || optimisticRunnerStartup ? (
                                <div className="group/runner" data-testid="task-chat-live-transcript">
                                  <TaskChatShimmerScope items={tailItems}>
                                  {!tailOpeningId && <TaskChatRunnerHeader
                                    runId={tailRunId}
                                    agentName={visibleTailAgentName}
                                    agentIcon={visibleTailAgentIcon}
                                    agent={tailAgent ?? (tailAgentId ? { id: tailAgentId } : undefined)}
                                    fromTasks={reportingTasks}
                                    status={optimisticRunnerStartup ? "queued" : tailStatus}
                                    execution={liveRun?.id === tailRunId ? liveRun.execution : null}
                                    preparationLabel={optimisticRunnerStartup && submissionTakingLonger ? "Taking longer than usual…" : undefined}
                                    waitAction={waitAction}
                                    waitActionAtMs={waitActionAtMs}
                                    startedAtMs={tailStartedAtMs}
                                    turnStartedAtMs={turnStartedAtMs}
                                    finishedAtMs={tailFinishedAtMs}
                                    continuedAfterSteering={paperclipRunnerTail && tailTimelineAnchors.length > 0}
                                    statusContent={showLiveRunPill ? (
                                      <TaskChatLiveRunPill status={tailStatus} execution={liveRun?.id === tailRunId ? liveRun.execution : null}
                                        startedAtMs={tailStartedAtMs} finishedAtMs={tailFinishedAtMs} toolSummary={tailToolSummary} />
                                    ) : undefined}
                                  />}
                                  {renderRunnerTurn ? (
                                    <TaskChatRunnerTurn
                                      attachments={attachments}
                                      showHeader={false}
                                      fastReplyText={tailOpening}
                                      turnId={tailTurnId}
                                      runId={tailRunId}
                                      execution={
                                        liveRun?.id === tailRunId
                                          ? liveRun.execution
                                          : null
                                      }
                                      agentName={visibleTailAgentName}
                                      agentIcon={visibleTailAgentIcon}
                                      agent={tailAgent ?? (tailAgentId ? { id: tailAgentId } : undefined)}
                                      workHistory={tailRunId && compactNativeRunIds.has(tailRunId) ? {
                                        label: compactWorkLabel(linkedRunMetaById.get(tailRunId)?.workPreview, tailTimelineAnchors.at(-1)),
                                        inspect: () => inspectRun(tailRunId),
                                      } : undefined}
                                      items={tailItems}
                                      preparationLabel={optimisticRunnerStartup && submissionTakingLonger ? "Taking longer than usual…" : undefined}
                                      waitAction={waitAction}
                                      startupStage={liveRun?.id === tailRunId ? liveRun.startupStage : null}
                                      startupSessionResumed={liveRun?.id === tailRunId && liveRun.startupSessionResumed === true}
                                      finalResponse={{ item: tailFinalResponse ?? null }}
                                      status={tailRunnerStatus}
                                      startedAtMs={tailStartedAtMs}
                                      finishedAtMs={tailFinishedAtMs}
                                      activityUnavailable={tailActivityUnavailable}
                                      continuedAfterSteering={
                                        paperclipRunnerTail &&
                                        tailTimelineAnchors.length > 0
                                      }
                                      onRuntimeRequestDecision={
                                        handleRuntimeRequestDecision
                                      }
                                    />
                                  ) : (
                                    <TaskChatShimmerScope items={tailItems}>
                                      <McpAppTurnViews runId={tailRunId} refreshKey={mcpAppRunRefreshKey(tailItems, tailStatus)} />
                                      <TaskChatLiveTail
                                        items={tailItems}
                                        emptyMessage={
                                          tailStatus === "queued"
                                            ? undefined
                                            : (liveRun && liveRun.id === tailRunId
                                                ? liveRun.currentStatusMessage
                                                : null) ||
                                              (tailStatus === "failed"
                                                ? linkedRunMetaById.get(tailRunId ?? "")?.errorCode?.startsWith("workspace_git_scan_")
                                                  ? "Workspace setup failed before the agent started."
                                                  : "This run stopped before a response was available. Review the task’s connection or recovery action below."
                                                : "Waiting for transcript...")
                                        }
                                      />
                                      <Suspense fallback={null}>
                                        <LazyPluginChatTurnEmbeds runId={tailRunId} />
                                      </Suspense>
                                    </TaskChatShimmerScope>
                                  )}
                                  </TaskChatShimmerScope>
                                </div>
                              ) : null}
                              {liveRun && stopGuidance && (
                                <p role="status" className="text-xs text-muted-foreground">
                                  {stopGuidance.nextAction}{" "}
                                  {stopGuidance.cause === "duet_stopping" ? (
                                    <a href={DUET_URL} target="_blank" rel="noopener noreferrer"
                                      className="underline underline-offset-2 hover:text-foreground">Open Claude Duet</a>
                                  ) : (
                                    <Link to={agentDetailHref(agentRouteRef(agentMap?.get(liveRun.agentId) ?? { id: liveRun.agentId }), "runtime")}
                                      className="underline underline-offset-2 hover:text-foreground">View Runtime</Link>
                                  )}
                                </p>
                              )}
                              {liveRun && <DuetRunPickup activeRun={liveRun} liveRuns={liveRuns} agentMap={agentMap} stoppingRunId={stoppingRunId} />}
                              {tailStartedTasks.length || tailMessagedTasks.length
                                ? <StartedTaskRows tasks={tailStartedTasks} messaged={tailMessagedTasks} /> : null}
                                {tailTaskCreationItems.map(item => item.kind === "interaction" ? (
                                  <div key={item.id} data-thread-anchor={item.id} data-thread-item-kind={item.kind} className="mt-4">
                                    {renderInteraction(item)}
                                  </div>
                                ) : null)}
                                {bottomBlockerLinks}
                                {conversationMode ? queuedMessages : null}
                              </>
                            ) : null}
                            <TaskSuggestedSecretsCard
                              companyId={companyId}
                              issueId={issueId}
                              onPendingProposalIdsChange={handleInlineSecretProposalIdsChange}
                              className="mt-4"
                            />
                          </>
                        }
                        contentKey={`${autoFollowContentKey}:${historyRevealed}:${conversationMode ? `${queuedMessageQueue?.revision ?? ""}:${queuedMessageQueue?.entries.length ?? 0}` : ""}`}
                        className={isMobile ? undefined : "pt-3"}
                      />
                      </SeenMessageProvider>
                      </KnownTasksProvider>
                      </RunFileCardsContext.Provider>
                      </SteeringReceiptLabels.Provider>
                      </TailOpeningHeaderContext.Provider>
                    )}
                  </>
                ) : null}
              </div>
            </div>
            {!noticeInDock && assigneeNotice}
            {showComposer ? inFeedShell(
              <TaskChatComposerDock mobile={isMobile} streamlined={streamlinedUiEnabled} concealed={!historyRevealed}
                docked={laneSlot?.docked ?? true} waiting={laneSlot ? !laneSlot.active : false}>
                {prepareInitialContent ? (
                  <>
                    {composerAccessory}
                    {dismissError ? <p role="alert" className="text-sm text-destructive">{dismissError}</p> : null}
                    {tailTurnStatus ? (
                      <TaskChatTurnStatusIsland
                        key={tailRunId ?? "turn-status"}
                        model={tailTurnStatus}
                        defaultCollapsed={isMobile}
                        compact={composerTakeover != null || pendingRuntimeRequest != null}
                      />
                    ) : null}
                    <RunnerGoalWidget control={runnerGoal} />
                    <div
                      ref={threadComposerRef}
                      className="relative isolate flex flex-col"
                      data-testid="task-chat-composer-stack"
                    >
                      {noticeInDock && assigneeNotice}
                      {!conversationMode ? queuedMessages : null}
                      {laneSlot ? <ProjectChatActivity /> : null}
                      <ComposerReplyTarget />
                      <div className="relative z-10">
                        <ThreadComposer
                          currentIssueId={issueId}
                          onAdd={handleThreadAdd}
                          confirmedSubmissionIds={confirmedSubmissionIds}
                          onStop={handleCancelRun}
                          confirmedStoppedRunIds={confirmedStoppedRunIds}
                          stopPending={stopPending}
                          stopScope={stopScope}
                          workMode={issueWorkMode}
                          onWorkModeChange={onWorkModeChange}
                          disabled={Boolean(runtimeComposerDisabledReason)}
                          disabledReason={runtimeComposerDisabledReason}
                          onAttachImage={onAttachImage}
                          onImageUpload={imageUploadHandler}
                          mentions={mentions}
                          enableReassign={enableReassign}
                          conversationMode={conversationMode}
                          reassignOptions={reassignOptions}
                          agentMap={agentMap}
                          modelAgents={agentMap}
                          userProfileMap={userProfileMap}
                          currentAssigneeValue={currentAssigneeValue}
                          suggestedAssigneeValue={composerSuggestedAssignee}
                          companyId={companyId}
                          assigneeAdapterOverrides={assigneeAdapterOverrides}
                          onPendingAssigneeChange={setPendingComposerAssignee}
                          issueStatus={issueStatus}
                          mobile={isMobile}
                          compactWhenEmpty={streamlinedUiEnabled}
                          draftKey={draftKey}
                          queuedEdit={queuedEdit}
                          onSaveQueuedEdit={saveQueuedEdit}
                          onCancelQueuedEdit={() => setQueuedEdit(null)}
                          pause={composerPause}
                          takeover={composerTakeover}
                          onWelcomeChoicesRevealed={historyRevealed && selectedPendingInput?.kind === "durable"
                            && isOnboardingWelcomeChoice(selectedPendingInput.interaction)
                            && props.onboardingWelcomeAnimation?.phase === "choices"
                            ? props.onboardingWelcomeAnimation.onComplete : undefined}
                          runnerGoalCapability={runnerGoal.data?.capability ?? null}
                          onRunnerGoalCommand={runnerGoal.executeComposerCommand}
                          onRunnerGoalReassign={reassignForRunnerGoal}
                          pendingTakeover={
                            pendingReminderInputs.length > 0
                              ? {
                                  count: pendingReminderInputs.length,
                                  label: `${pendingReminderInputs.length} pending input${pendingReminderInputs.length === 1 ? "" : "s"}`,
                                  onOpen: openPendingTakeover,
                                }
                              : null
                          }
                        />
                      </div>
                    </div>
                    {footer}
                  </>
                ) : null}
              </TaskChatComposerDock>,
            ) : null}
          </div>
        </TaskChatPresentationProvider>
      </TaskChatScrollReady.Provider>
    </TaskChatExpansionState.Provider>
    </ToolCallProgressProvider>
    </ProviderToolIconsProvider>
    </McpAppIssueProvider>
    </TaskChatRequestHistoryContext.Provider>
  );
}
