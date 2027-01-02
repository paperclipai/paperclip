import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChatShareRow, ChatShareSelectionHeader } from "../chat-sharing/ChatShareRows";
import { groupImageResources } from "./image-resources";
import { McpAppTurnViews } from "@/components/mcp-app/McpAppTurnViews";
import { TaskBrowserActivity } from "../task-side-panel/TaskBrowserActivity";
import { IssueTimerInlineReceipt } from "../IssueTimersSurface";
const LazyTaskChatProjectCreatedCard = lazy(() =>
  import("./TaskChatProjectCreatedCard").then((m) => ({
    default: m.TaskChatProjectCreatedCard,
  })),
);
const LazyTaskChatSkillCreatedCard = lazy(() =>
  import("./TaskChatSkillCreatedCard").then((m) => ({
    default: m.TaskChatSkillCreatedCard,
  })),
);
const LazyTaskChatTaskCreatedCard = lazy(() =>
  import("./TaskChatTaskCreatedCard").then((m) => ({
    default: m.TaskChatTaskCreatedCard,
  })),
);
import { motionTokenMs } from "./motion-tokens";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { afterVisibleConversationPaint, useVisibleWelcomeEntry, type WelcomeAnimation } from "@/lib/onboarding-chat";
import type { IssueAttachment } from "@paperclipai/shared";
import { ProjectChatLaneRows } from "@/components/project-chat/ProjectChatLaneRows";
import { useProjectChatLaneSlot } from "@/components/project-chat/project-chat-feed";
import { cn } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { useStreamlinedTaskChatPresentation } from "./presentation-mode";
import type {
  TaskChatInteractionItem,
  TaskChatItem,
  TaskChatMessageItem,
  TaskChatRuntimeRequestDecision,
  TaskChatRuntimeRequestItem,
} from "./task-chat-model";
import { TaskChatTurn } from "./TaskChatTurn";
import { TaskChatBubble } from "./TaskChatBubble";
import { MessageReactions } from "./MessageThreadControls";
import { TaskChatMarker } from "./TaskChatMarker";
import { TaskChatStatusPill } from "./TaskChatStatusPill";
import { TaskChatToolCard } from "./TaskChatToolCard";
import { TaskChatUsageReadout } from "./TaskChatUsageReadout";
import { TaskChatSubagentTree } from "./TaskChatSubagentCard";
import { TaskChatWorkflowCard } from "./TaskChatWorkflowCard";
import { TaskChatRunnerActivityGroup } from "./TaskChatRunnerActivityGroup";
import { TaskChatActivityPhase } from "./TaskChatActivityPhase";
import { TaskChatThinking } from "./TaskChatThinking";
import { useOffscreenRows } from "./useOffscreenRows";
import { TaskMessageScroller, type ScrollingHistory } from "./TaskMessageScroller";
import { TaskChatProtocolActivityRow } from "./TaskChatProtocolActivityRow";
import { TaskChatPlanPreviewCard } from "./TaskChatPlanPreviewCard";
import { compactAdjacentErrors, isRetryableFailureMarker } from "./adjacent-errors";
import { StartedTaskRows } from "./TaskLinkRows";
import { CoordinatorChatDecisionReceipt } from "@/components/coordinator/CoordinatorChatDecisionReceipts";
import { CoordinatorChatPendingQuestion } from "@/components/coordinator/CoordinatorChatPendingQuestions";

const LazyPluginChatTurnEmbeds = lazy(() =>
  import("@/components/plugin-chat-embed/PluginChatTurnEmbeds").then((m) => ({
    default: m.PluginChatTurnEmbeds,
  })),
);
type TaskChatRecordActivityCardComponent =
  typeof import("./TaskChatRecordActivityCard")["TaskChatRecordActivityCard"];
let resolvedTaskChatRecordActivityCard: TaskChatRecordActivityCardComponent | null = null;
let taskChatRecordActivityCardPromise: Promise<TaskChatRecordActivityCardComponent> | null = null;

export function getResolvedTaskChatRecordActivityCard(): TaskChatRecordActivityCardComponent | null {
  return resolvedTaskChatRecordActivityCard;
}

export function loadTaskChatRecordActivityCard(): Promise<TaskChatRecordActivityCardComponent> {
  if (resolvedTaskChatRecordActivityCard) return Promise.resolve(resolvedTaskChatRecordActivityCard);
  if (!taskChatRecordActivityCardPromise) {
    taskChatRecordActivityCardPromise = import("./TaskChatRecordActivityCard").then((m) => {
      resolvedTaskChatRecordActivityCard = m.TaskChatRecordActivityCard;
      return m.TaskChatRecordActivityCard;
    });
  }
  return taskChatRecordActivityCardPromise;
}

const LazyTaskChatRecordActivityCard = lazy(() =>
  loadTaskChatRecordActivityCard().then((Component) => ({ default: Component })),
);

type TaskChatRoutineEditCardComponent =
  typeof import("./TaskChatRoutineEditCard")["TaskChatRoutineEditCard"];
let resolvedTaskChatRoutineEditCard: TaskChatRoutineEditCardComponent | null = null;
let taskChatRoutineEditCardPromise: Promise<TaskChatRoutineEditCardComponent> | null = null;

export function getResolvedTaskChatRoutineEditCard(): TaskChatRoutineEditCardComponent | null {
  return resolvedTaskChatRoutineEditCard;
}

export function loadTaskChatRoutineEditCard(): Promise<TaskChatRoutineEditCardComponent> {
  if (resolvedTaskChatRoutineEditCard) return Promise.resolve(resolvedTaskChatRoutineEditCard);
  if (!taskChatRoutineEditCardPromise) {
    taskChatRoutineEditCardPromise = import("./TaskChatRoutineEditCard").then((m) => {
      resolvedTaskChatRoutineEditCard = m.TaskChatRoutineEditCard;
      return m.TaskChatRoutineEditCard;
    });
  }
  return taskChatRoutineEditCardPromise;
}

const LazyTaskChatRoutineEditCard = lazy(() =>
  loadTaskChatRoutineEditCard().then((Component) => ({ default: Component })),
);
type TaskChatProtocolCardComponent =
  typeof import("./TaskChatProtocolCard")["TaskChatProtocolCard"];
let resolvedTaskChatProtocolCard: TaskChatProtocolCardComponent | null = null;
let taskChatProtocolCardPromise: Promise<TaskChatProtocolCardComponent> | null = null;

export function getResolvedTaskChatProtocolCard(): TaskChatProtocolCardComponent | null {
  return resolvedTaskChatProtocolCard;
}

export function loadTaskChatProtocolCard(): Promise<TaskChatProtocolCardComponent> {
  if (resolvedTaskChatProtocolCard) return Promise.resolve(resolvedTaskChatProtocolCard);
  if (!taskChatProtocolCardPromise) {
    taskChatProtocolCardPromise = import("./TaskChatProtocolCard").then((m) => {
      resolvedTaskChatProtocolCard = m.TaskChatProtocolCard;
      return m.TaskChatProtocolCard;
    });
  }
  return taskChatProtocolCardPromise;
}

const LazyTaskChatProtocolCard = lazy(() =>
  loadTaskChatProtocolCard().then((Component) => ({ default: Component })),
);

const EMPTY_ATTACHMENTS: IssueAttachment[] = [];

interface TaskChatThreadViewProps {
  itemTimes?: ReadonlyMap<string, number>;
  scrollingHistory?: ScrollingHistory;
  transcriptKind?: "task" | "agent";
  entryFocusBlocked?: boolean;
  onboardingWelcomeAnimation?: WelcomeAnimation;
  historyVisible?: boolean;
  items: TaskChatItem[];
  /**
   * Content rendered above the first message INSIDE the scroll viewport (the
   * issue header when hosted by the live thread) — it scrolls away with the
   * messages instead of staying pinned above the thread.
   */
  header?: ReactNode;
  onApprovalDecision?: (statusItemId: string, optionId: string) => void;
  onRuntimeRequestDecision?: (
    item: TaskChatRuntimeRequestItem,
    decision: TaskChatRuntimeRequestDecision,
  ) => void | Promise<void>;
  /**
   * Renders an interleaved issue-thread interaction (the live thread supplies
   * TaskChatInteractionCard bound to its accept/reject handlers). Interaction
   * items render nothing without it — the harness has no control plane.
   */
  renderInteraction?: (item: TaskChatInteractionItem) => ReactNode;
  /**
   * Renders the description-as-first-bubble placeholder (PAP-375). The live
   * thread binds TaskChatDescriptionBubble to the issue; brief items render
   * nothing without it.
   */
  renderBrief?: () => ReactNode;
  /**
   * Session replay: mask every header, item and tail row, except the brief
   * (the task description), which is work content and shows only when the
   * company holds no Google or Slack data. The live thread sets it because
   * its own container carries no mask.
   */
  replayMask?: boolean;
  /**
   * Renders the copy/👍/👎 action cluster prepended to an agent bubble's footer
   * line (PAP-413). The live thread binds it to the feedback-vote API; harness
   * fixtures omit it and the bubbles render actionless.
   */
  renderMessageActions?: (item: TaskChatMessageItem) => ReactNode;
  /** Renders an interrupt action beside a queued human message. */
  renderQueuedAction?: (item: TaskChatMessageItem) => ReactNode;
  /** Requeues a blocked task from its no-live-execution-path failure surfaces. */
  onTryAgainNoLiveExecutionPath?: () => Promise<void> | void;
  tryAgainNoLiveExecutionPathPending?: boolean;
  onRetryFailedRun?: (runId: string) => Promise<void> | void;
  retryFailedRunId?: string | null;
  /** Content appended inside the transcript scroller after the settled thread. */
  tail?: ReactNode;
  /** Optional streaming-aware key when `tail` changes without changing `items`. */
  contentKey?: unknown;
  className?: string;
  /** When false, render the list without the scroll container (e.g. previews). */
  scroll?: boolean;
  attachments?: IssueAttachment[];
  onOpenSkill?: (skillId: string, name: string) => void;
  onOpenBrowser?: (browserId: string) => void;
  issueTimersBusy?: boolean;
  issueTimerErrors?: Record<string, string>;
  onCancelTimer?: (timerId: string) => void | Promise<unknown>;
  onRescheduleTimer?: (timerId: string, fireAt: string) => void | Promise<unknown>;
  companyId?: string | null;
  /** Live or settling run currently rendered in `tail`, which owns its plugin embeds. */
  activeTailRunId?: string | null;
}

/**
 * Maps each visible item id that should mount `<PluginChatTurnEmbeds>` to its
 * run id. Each run mounts embeds at most once:
 * - The active live/settling tail owns `activeTailRunId`.
 * - Otherwise, the latest non-fast-response agent reply bubble for a run owns it.
 * - When a settled run has no reply bubble (e.g. a yielded, stopped, or
 *   summary-fallback standalone turn), its latest standalone turn owns it.
 */
export function resolvePluginEmbedRunByItemId(
  items: readonly TaskChatItem[],
  activeTailRunId?: string | null,
): Map<string, string> {
  const messageOwnerByRun = new Map<string, string>();
  const turnOwnerByRun = new Map<string, string>();
  for (const item of items) {
    if (
      item.kind === "message"
      && item.author === "agent"
      && item.origin !== "fast_response"
      && !item.chatMessage
    ) {
      const runId = item.sourceRunId ?? item.attachedTurn?.sourceRunId;
      if (runId && runId !== activeTailRunId) {
        messageOwnerByRun.set(runId, item.id);
      }
    } else if (
      item.kind === "turn"
      && item.sourceRunId
      && item.sourceRunId !== activeTailRunId
    ) {
      turnOwnerByRun.set(item.sourceRunId, item.id);
    }
  }
  const runByItemId = new Map<string, string>();
  for (const [runId, itemId] of messageOwnerByRun.entries()) {
    runByItemId.set(itemId, runId);
  }
  for (const [runId, itemId] of turnOwnerByRun.entries()) {
    if (!messageOwnerByRun.has(runId)) {
      runByItemId.set(itemId, runId);
    }
  }
  return runByItemId;
}

function TypewrittenWelcome({ item, historyVisible, onComplete }: {
  item: TaskChatMessageItem;
  historyVisible: boolean;
  onComplete: () => void;
}) {
  const { element, playing } = useVisibleWelcomeEntry(true, historyVisible);
  const reducedMotion = usePrefersReducedMotion();
  const [entranceStarted, setEntranceStarted] = useState(false);
  const [entranceFinished, setEntranceFinished] = useState(false);
  const [shown, setShown] = useState(0);
  const ends = useMemo(() => Array.from(
    new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(item.text),
    ({ index, segment }) => index + segment.length,
  ), [item.text]);
  const finished = shown >= ends.length;
  useLayoutEffect(() => {
    if (!playing || !entranceStarted || reducedMotion || finished) return;
    const step = Math.max(1, Math.ceil(ends.length / 120));
    const interval = motionTokenMs("--motion-welcome-character-interval");
    if (interval <= 0) {
      setShown(ends.length);
      return;
    }
    const timer = window.setInterval(() => setShown(count => Math.min(ends.length, count + step)), interval);
    return () => window.clearInterval(timer);
  }, [playing, entranceStarted, reducedMotion, finished, ends.length]);
  useLayoutEffect(() => {
    if (!playing || !(reducedMotion || (finished && entranceFinished))) return;
    return afterVisibleConversationPaint(onComplete);
  }, [playing, reducedMotion, finished, entranceFinished, onComplete]);

  const text = reducedMotion || finished ? item.text : item.text.slice(0, ends[shown - 1] ?? 0);
  return <div ref={element} data-testid="onboarding-welcome-animation" aria-busy={!reducedMotion && !finished}
    className={playing ? "tc-onboarding-welcome" : "invisible"}
    onAnimationStart={event => { if (event.target === event.currentTarget) setEntranceStarted(true); }}
    onAnimationEnd={event => { if (event.target === event.currentTarget) setEntranceFinished(true); }}>
    <TaskChatBubble item={{ ...item, text, timestamp: undefined, createdAtIso: undefined }} animateEntry={false}
      replayPartial={!reducedMotion && !finished} />
  </div>;
}

function renderItem(
  item: TaskChatItem,
  onApprovalDecision?: (statusItemId: string, optionId: string) => void,
  renderInteraction?: (item: TaskChatInteractionItem) => ReactNode,
  renderBrief?: () => ReactNode,
  renderMessageActions?: (item: TaskChatMessageItem) => ReactNode,
  renderQueuedAction?: (item: TaskChatMessageItem) => ReactNode,
  onRuntimeRequestDecision?: (
    item: TaskChatRuntimeRequestItem,
    decision: TaskChatRuntimeRequestDecision,
  ) => void | Promise<void>,
  activityAppearance: "classic" | "runner" = "classic",
  onTryAgainNoLiveExecutionPath?: () => Promise<void> | void,
  tryAgainNoLiveExecutionPathPending = false,
  retryableMarkerId?: string,
  onRetryFailedRun?: (runId: string) => Promise<void> | void,
  retryFailedRunId?: string | null,
  attachments: IssueAttachment[] = [],
  onOpenSkill?: (skillId: string, name: string) => void,
  onOpenBrowser?: (browserId: string) => void,
  companyId?: string | null,
  pluginEmbedRunId?: string,
  timerActions?: {
    busy?: boolean;
    errors?: Record<string, string>;
    onCancel?: (timerId: string) => void | Promise<unknown>;
    onReschedule?: (timerId: string, fireAt: string) => void | Promise<unknown>;
  },
) {
  switch (item.kind) {
    case "pending_question": return <CoordinatorChatPendingQuestion item={item.question} />;
    case "task_handoff": return <StartedTaskRows attached={false} tasks={[{ ...item.handoff, animateEntry: item.animateEntry }]} />;
    case "decision_receipt": return <CoordinatorChatDecisionReceipt receipt={item.receipt} />;
    case "browser": return <TaskBrowserActivity browser={item.browser} label={item.label} onOpen={onOpenBrowser} />;
    case "timer":
      return (
        <IssueTimerInlineReceipt
          timer={item.timer}
          busy={timerActions?.busy}
          error={timerActions?.errors?.[item.timer.id] ?? null}
          onCancel={timerActions?.onCancel}
          onReschedule={timerActions?.onReschedule}
        />
      );
    case "project_created": return <Suspense fallback={null}><LazyTaskChatProjectCreatedCard item={item} /></Suspense>;
    case "skill_created": return <Suspense fallback={null}><LazyTaskChatSkillCreatedCard item={item} onOpen={onOpenSkill} /></Suspense>;
    case "task_created": return <Suspense fallback={null}><LazyTaskChatTaskCreatedCard item={item} /></Suspense>;
    case "record_activity": {
      const RecordActivityCard =
        resolvedTaskChatRecordActivityCard ?? LazyTaskChatRecordActivityCard;
      return (
        <Suspense fallback={null}>
          <RecordActivityCard item={item} companyId={companyId} />
        </Suspense>
      );
    }
    case "routine_edit": {
      const RoutineEditCard =
        resolvedTaskChatRoutineEditCard ?? LazyTaskChatRoutineEditCard;
      return (
        <Suspense fallback={null}>
          <RoutineEditCard item={item} companyId={companyId} />
        </Suspense>
      );
    }
    case "message": {
      // Compute the actions once: the bubble renders them for a runless reply
      // (footer = actions + timestamp), while an attached turn hands them to
      // TaskChatTurn's `leading` slot so they ride the summary line and stay
      // put when the tool history expands (PAP-413). The two paths are mutually
      // exclusive at runtime, so only one host ever mounts the node.
      const actions = renderMessageActions?.(item);
      const attachedTurnItem = item.attachedTurn?.standaloneHeader
        ? {
            ...item.attachedTurn,
            hasSavedReply: true,
            agentName: item.attachedTurn.agentName ?? item.authorName,
            agentIcon: item.attachedTurn.agentIcon ?? item.agentIcon,
            agent: item.attachedTurn.agent ?? item.agent,
          }
        : item.attachedTurn;
      const turn = attachedTurnItem ? (
        <TaskChatTurn
          item={attachedTurnItem}
          attachments={attachments}
          hideHeader={Boolean(item.fastReplyText)}
          reportedTasks={item.reportedTasks}
          replyTo={item.replyTo}
          timestampPrefix={
            attachedTurnItem.standaloneHeader ? undefined : item.timestamp
          }
          leading={attachedTurnItem.standaloneHeader ? undefined : actions}
          reactions={
            attachedTurnItem.standaloneHeader ? undefined : (
              <MessageReactions
                messageId={item.id}
                reactions={item.reactions}
                className="min-w-0 px-0"
              />
            )
          }
          renderChild={(child) =>
            renderItem(
              child,
              onApprovalDecision,
              undefined,
              undefined,
              undefined,
              undefined,
              onRuntimeRequestDecision,
              item.attachedTurn?.standaloneHeader ? "runner" : "classic",
              undefined,
              false,
              undefined,
              undefined,
              undefined,
              attachments,
              onOpenSkill,
              onOpenBrowser,
            )
          }
        />
      ) : undefined;
      // MCP Apps views ride with the reply, outside the folded tool history.
      const appViews = item.author === "agent" && item.sourceRunId
        ? <McpAppTurnViews runId={item.sourceRunId} notBeforeMs={item.createdAtIso ? Date.parse(item.createdAtIso) : undefined} />
        : null;
      // Plugin chat embeds (e.g. Browser / Desktop) render directly below the agent's reply.
      const pluginEmbeds = pluginEmbedRunId
        ? <Suspense fallback={null}><LazyPluginChatTurnEmbeds runId={pluginEmbedRunId} /></Suspense>
        : null;
      const bubble = (
        <TaskChatBubble
          item={item}
          // Hydration and live-to-durable reconciliation may move a logical
          // message between parents. Mounting must never replay a fade.
          animateEntry={false}
          actions={
            item.attachedTurn?.standaloneHeader
              ? actions
              : item.attachedTurn
                ? undefined
                : actions
          }
          queuedAction={renderQueuedAction?.(item)}
          attachedTurn={item.attachedTurn?.standaloneHeader ? undefined : turn}
          afterBody={item.fastReplyText && item.attachedTurn?.standaloneHeader ? turn : undefined}
          hideAgentIdentity={Boolean(item.fastReplyText || item.attachedTurn?.standaloneHeader)}
          onTryAgainNoLiveExecutionPath={onTryAgainNoLiveExecutionPath}
          tryAgainNoLiveExecutionPathPending={
            tryAgainNoLiveExecutionPathPending
          }
          attachments={attachments}
        />
      );
      return <>{item.attachedTurn?.standaloneHeader && !item.fastReplyText && turn}{appViews}{bubble}{pluginEmbeds}</>;
    }
    case "marker":
      return (
        <TaskChatMarker
          item={item}
          onTryAgain={
            item.id === retryableMarkerId && item.retryable !== false
              ? item.runId && onRetryFailedRun
                ? () => onRetryFailedRun(item.runId!)
                : onTryAgainNoLiveExecutionPath
              : undefined
          }
          tryAgainPending={
            item.runId
              ? retryFailedRunId === item.runId
              : tryAgainNoLiveExecutionPathPending
          }
        />
      );
    case "thinking":
      return <TaskChatThinking item={item} />;
    case "tool":
      return <TaskChatToolCard item={item} />;
    case "status":
      return (
        <TaskChatStatusPill
          item={item}
          onApprovalDecision={(optionId) =>
            onApprovalDecision?.(item.id, optionId)
          }
        />
      );
    case "usage":
      return <TaskChatUsageReadout item={item} />;
    case "activity_phase":
      // Legacy adapter transcripts and native runner transcripts now share the
      // same compact activity treatment. Keeping this decision at the common
      // renderer boundary also gives old persisted runs the current taxonomy,
      // alignment, one-line targets, and collapsed-by-default behavior.
      return <TaskChatRunnerActivityGroup item={item} />;
    case "interaction":
      return renderInteraction ? renderInteraction(item) : null;
    case "plan_document":
      return (
        <TaskChatPlanPreviewCard
          source={{ kind: "saved", document: item.document }}
          testId={
            item.placement === "fallback"
              ? "task-chat-plan-preview-fallback"
              : "task-chat-plan-preview"
          }
        />
      );
    case "brief":
      return renderBrief ? renderBrief() : null;
    case "subagent_group":
      return <TaskChatSubagentTree subagents={item.subagents} />;
    case "workflow":
      return <TaskChatWorkflowCard workflow={item} />;
    case "turn": {
      const pluginEmbeds = pluginEmbedRunId
        ? <Suspense fallback={null}><LazyPluginChatTurnEmbeds runId={pluginEmbedRunId} /></Suspense>
        : null;
      return (
        <>
          <TaskChatTurn
            item={item}
            attachments={attachments}
            renderChild={(child) =>
              renderItem(
                child,
                onApprovalDecision,
                undefined,
                undefined,
                undefined,
                undefined,
                onRuntimeRequestDecision,
                item.standaloneHeader ? "runner" : "classic",
                undefined,
                false,
                undefined,
                undefined,
                undefined,
                attachments,
                onOpenSkill,
                onOpenBrowser,
              )
            }
          />
          {pluginEmbeds}
        </>
      );
    }
    case "protocol": {
      const ProtocolCard = resolvedTaskChatProtocolCard ?? LazyTaskChatProtocolCard;
      return (
        <Suspense fallback={null}>
          <ProtocolCard
            item={item}
            onRuntimeRequestDecision={onRuntimeRequestDecision}
          />
        </Suspense>
      );
    }
    default: {
      // Exhaustiveness guard: a new item kind must add a branch above.
      const _never: never = item;
      return _never;
    }
  }
}

export function spacingKind(item: TaskChatItem) {
  if (item.kind === "marker" || (item.kind === "message" && item.author === "system")) return "system";
  if (item.kind === "turn" && item.standaloneHeader) return "message";
  return item.kind;
}

function followsFastReply(previous?: TaskChatItem) {
  return previous?.kind === "message" && previous.hasContinuation;
}

/** A created task and a closed request are quiet lines; a run of them reads as one list. */
function isChatLine(kind: ReturnType<typeof spacingKind> | undefined) {
  return kind === "task_handoff" || kind === "decision_receipt";
}

function continuesChatLines(item: TaskChatItem, previous?: TaskChatItem) {
  return !!previous && isChatLine(spacingKind(item)) && isChatLine(spacingKind(previous));
}

export function taskChatItemSpacingClass(
  current: ReturnType<typeof spacingKind>,
  previous?: TaskChatItem,
): string | undefined {
  if (!previous || followsFastReply(previous)) return undefined;
  const preceding = spacingKind(previous);
  if (current === "system" && preceding === "system") return "mt-2";
  if (current === "system" || preceding === "system") return "mt-3";
  if (current === "turn" || preceding === "turn") return "mt-3";
  if (isChatLine(current)) return isChatLine(preceding) ? undefined : "mt-3";
  if (current === "interaction" || preceding === "interaction") return "mt-4";
  return "mt-6";
}

/**
 * Presentational render layer for the redesigned task thread. Consumed by both
 * the live thread (adapter over comment/run props) and the dev harness
 * (synthetic fixtures). Owns no data fetching — it maps a normalized
 * TaskChatItem[] onto the primitives inside the auto-follow scroller.
 */
export function TaskChatThreadView({
  itemTimes,
  scrollingHistory,
  transcriptKind,
  entryFocusBlocked,
  items,
  onboardingWelcomeAnimation,
  historyVisible = true,
  header,
  onApprovalDecision,
  onRuntimeRequestDecision,
  renderInteraction,
  renderBrief,
  replayMask = false,
  renderMessageActions,
  renderQueuedAction,
  onTryAgainNoLiveExecutionPath,
  tryAgainNoLiveExecutionPathPending = false,
  onRetryFailedRun,
  retryFailedRunId = null,
  tail,
  contentKey,
  className,
  scroll = true,
  attachments = EMPTY_ATTACHMENTS,
  onOpenSkill,
  onOpenBrowser,
  issueTimersBusy,
  issueTimerErrors,
  onCancelTimer,
  onRescheduleTimer,
  companyId,
  activeTailRunId,
}: TaskChatThreadViewProps) {
  const streamlined = useStreamlinedTaskChatPresentation();
  const laneSlot = useProjectChatLaneSlot();
  const inProjectFeed = laneSlot !== null;
  const { items: compactedItems, retryMarkers } = useMemo(() => compactAdjacentErrors(items), [items]);
  const visibleItems = useMemo(() => groupImageResources(compactedItems), [compactedItems]);
  const pluginEmbedRunByItemId = useMemo(
    () => resolvePluginEmbedRunByItemId(visibleItems, activeTailRunId),
    [visibleItems, activeTailRunId],
  );
  const retryableMarkerId =
    onRetryFailedRun || onTryAgainNoLiveExecutionPath
      ? [...visibleItems]
          .reverse()
          .find(
            (item) => {
              const marker = item.kind === "marker" ? item : retryMarkers.get(item.id);
              return !!marker && isRetryableFailureMarker(marker);
            },
          )?.id
      : undefined;
  // Streaming tail and header updates must not rebuild settled markdown/tool trees.
  const { history, tailSpacing, laneItems } = useMemo(() => {
    const renderVisibleItem = (item: TaskChatItem) => {
      const marker = item.id === retryableMarkerId ? retryMarkers.get(item.id) : undefined;
      const runId = marker?.retryable !== false ? marker?.runId : undefined;
      const runRetry = !onTryAgainNoLiveExecutionPath && onRetryFailedRun && runId
        ? () => onRetryFailedRun(runId)
        : undefined;
      if (item.kind === "message" && onboardingWelcomeAnimation?.phase === "welcome"
        && item.id === onboardingWelcomeAnimation.commentId) {
        return <TypewrittenWelcome item={item} historyVisible={historyVisible} onComplete={onboardingWelcomeAnimation.onComplete} />;
      }
      return renderItem(
        item, onApprovalDecision, renderInteraction, renderBrief, renderMessageActions,
        renderQueuedAction, onRuntimeRequestDecision, "classic",
        runRetry ?? onTryAgainNoLiveExecutionPath,
        runRetry ? retryFailedRunId === runId : tryAgainNoLiveExecutionPathPending,
        retryableMarkerId, onRetryFailedRun, retryFailedRunId, attachments, onOpenSkill, onOpenBrowser, companyId,
        pluginEmbedRunByItemId.get(item.id),
        {
          busy: issueTimersBusy,
          errors: issueTimerErrors,
          onCancel: onCancelTimer,
          onReschedule: onRescheduleTimer,
        },
      );
    };
    const replayClass = (item: TaskChatItem) => replayMask
      ? (item.kind === "brief" ? ANALYTICS_WORK_CONTENT_CLASS : ANALYTICS_MASK_CLASS)
      : undefined;
    const renderedItems = streamlined || inProjectFeed
      ? visibleItems.map((item) => ({ item, content: renderVisibleItem(item) }))
          .filter((entry) => entry.content !== null)
      : [];
    if (inProjectFeed) {
      return {
        history: null,
        tailSpacing: undefined,
        laneItems: renderedItems.map(({ item, content }) => ({ item, content, className: replayClass(item) })),
      };
    }
    const history = (
      <>
        {streamlined
          ? renderedItems.map(({ item, content }, index) => (
              <div
                key={
                  item.kind === "message" ? (item.renderKey ?? item.id) : item.id
                }
                data-conversation-typography=""
                data-thread-anchor={
                  item.kind === "message" ? (item.renderKey ?? item.id) : item.id
                }
                id={item.kind === "message" ? `comment-${item.id}` : undefined}
                className={cn(
                  taskChatItemSpacingClass(
                    spacingKind(item),
                    renderedItems[index - 1]?.item,
                  ),
                  replayClass(item),
                )}
                data-thread-item-kind={
                  item.kind === "message" ? item.author : item.kind
                }
              >
                <ChatShareRow item={item}>{content}</ChatShareRow>
              </div>
            ))
          : visibleItems.map((item, index) => (
              <div
                key={
                  item.kind === "message" ? (item.renderKey ?? item.id) : item.id
                }
                data-conversation-typography=""
                data-thread-anchor={
                  item.kind === "message" ? (item.renderKey ?? item.id) : item.id
                }
                id={item.kind === "message" ? `comment-${item.id}` : undefined}
                className={cn(
                  (followsFastReply(visibleItems[index - 1]) || continuesChatLines(item, visibleItems[index - 1])) && "-mt-5",
                  index > 0 &&
                    item.kind === "interaction" &&
                    item.interaction.status !== "pending" &&
                    "-mt-3",
                  replayClass(item),
                )}
              >
                <ChatShareRow item={item}>{renderVisibleItem(item)}</ChatShareRow>
              </div>
            ))}
      </>
    );
    return { history, tailSpacing: taskChatItemSpacingClass("message", renderedItems.at(-1)?.item), laneItems: null };
  }, [
    visibleItems, retryMarkers, streamlined, inProjectFeed, onApprovalDecision, onRuntimeRequestDecision,
    renderInteraction, renderBrief, renderMessageActions, renderQueuedAction, onboardingWelcomeAnimation, historyVisible,
    onTryAgainNoLiveExecutionPath, tryAgainNoLiveExecutionPathPending,
    retryableMarkerId, onRetryFailedRun, retryFailedRunId, attachments, onOpenSkill, onOpenBrowser,
    issueTimersBusy, issueTimerErrors, onCancelTimer, onRescheduleTimer,
    companyId, replayMask, pluginEmbedRunByItemId,
  ]);
  const bodyRef = useRef<HTMLDivElement>(null);
  useOffscreenRows(bodyRef, history);
  if (laneSlot && laneItems) {
    return <ProjectChatLaneRows slot={laneSlot} items={laneItems} itemTimes={itemTimes} header={header} tail={tail}
      tailClassName={cn("empty:hidden", replayMask && ANALYTICS_MASK_CLASS)} />;
  }
  const body = (
    <div
      ref={bodyRef}
      className={cn(
        "paperclip-mobile-thread mx-auto flex w-full max-w-(--tc-shell-max-w) flex-col px-1 py-3 md:px-4 md:py-4",
        streamlined ? "md:px-0" : "gap-5",
        className,
      )}
    >
      <ChatShareSelectionHeader />
      {header ? (
        <div
          className={cn("flex flex-col gap-6", streamlined ? "pb-4" : "pb-2", replayMask && ANALYTICS_MASK_CLASS)}
          data-testid="task-chat-thread-header"
        >
          {header}
        </div>
      ) : null}
      {history}
      {tail ? <div data-conversation-typography="" className={cn("empty:hidden", tailSpacing, !streamlined && followsFastReply(visibleItems.at(-1)) && "-mt-5", replayMask && ANALYTICS_MASK_CLASS)}>{tail}</div> : null}
    </div>
  );

  if (!scroll) return body;

  return (
    <TaskMessageScroller contentKey={contentKey ?? taskChatContentKey(items)} scrollingHistory={scrollingHistory} transcriptKind={transcriptKind} entryFocusBlocked={entryFocusBlocked}>
      {body}
    </TaskMessageScroller>
  );
}

// Cheap content signature so streaming growth (text lengthening without the
// item count changing) still advances the auto-follow key. Shared by the
// shared message scroller on desktop and mobile (TaskChatThread).
function signatureOf(it: TaskChatItem): number {
  if (it.kind === "message") return it.text.length + (it.attachedTurn ? 1 : 0);
  if (it.kind === "thinking") return it.lines.reduce((n, l) => n + l.length, 0);
  if (it.kind === "tool")
    return (it.diff?.lines?.length ?? 0) + (it.status === "completed" ? 1 : 0);
  if (it.kind === "plan_document") {
    return it.document.body.length + it.document.latestRevisionNumber;
  }
  if (it.kind === "turn") {
    if (it.settled) return 1 + (it.finalResponse?.text.length ?? 0);
    // The live parent row's header changes (gerund ↔ tool-state flashes,
    // streaming interstitial text growing) count too, so the collapsed
    // single-line turn still advances the key.
    const headerSig = it.liveStatus
      ? it.liveStatus.label.length +
        (it.liveStatus.detail?.length ?? 0) +
        (it.liveStatus.selfTalk?.length ?? 0)
      : 0;
    return it.items.reduce(
      (n, child) => n + signatureOf(child),
      it.items.length + headerSig + (it.finalResponse?.text.length ?? 0),
    );
  }
  if (it.kind === "activity_phase") {
    return it.items.reduce(
      (n, child) => n + signatureOf(child),
      it.summary.length + (it.interstitial?.text.length ?? 0),
    );
  }
  if (it.kind === "record_activity") {
    const { presentation } = it;
    const suppCount = it.supplementaryNotices?.length ?? 0;
    if (presentation.variant === "table") {
      return 1 + presentation.rows.length + presentation.totalCount + suppCount;
    }
    if (presentation.variant === "bulk") {
      return (
        1 +
        presentation.groups.reduce((n, g) => n + g.rows.length + g.totalCount, presentation.groups.length) +
        suppCount
      );
    }
    if (presentation.variant === "updated") {
      return 1 + presentation.diffs.length + (presentation.notesSummary ? 1 : 0) + suppCount;
    }
    if (presentation.variant === "cleanup") {
      return 1 + presentation.items.length + suppCount;
    }
    if (presentation.variant === "single") {
      return 1 + presentation.record.properties.length + (presentation.record.generation ?? 0) + suppCount;
    }
    return 1 + suppCount;
  }
  if (it.kind === "routine_edit") {
    if (it.presentation.variant === "diff") {
      return 1 + it.presentation.card.fieldChanges.length + (it.presentation.card.toRevisionNumber ?? 0);
    }
    return 1;
  }
  return 1;
}

export function taskChatContentKey(items: TaskChatItem[]): number {
  return items.reduce((acc, it) => acc + signatureOf(it), items.length);
}
