import { TaskChatRunnerTimeline } from "./TaskChatRunnerTimeline";
import { motionTokenMs } from "./motion-tokens";
import { AgentQueueWait } from "@/components/AgentQueueWait";
import { agentQueueWaitOf } from "@/lib/agent-queue-wait";
import { WAITING_TO_START_LABEL, useWaitingToStart } from "./useWaitingToStart";
import { McpAppTurnViews, mcpAppRunRefreshKey } from "@/components/mcp-app/McpAppTurnViews";
import { ToolCallProgressRunProvider } from "./tool-call-progress";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { ExecutionProjection, IssueAttachment, RunStartupStage } from "@paperclipai/shared";
import { RUN_STARTUP_STAGE_LABELS, runStartupStageLabel, useHeldLabel } from "./run-startup-stage";
import { useSecondTick } from "@/hooks/useSecondTick";
import { cn } from "@/lib/utils";
import type {
  TaskChatItem,
  TaskChatLinkedTask,
  TaskChatMessageItem,
  TaskChatReplyTarget,
  TaskChatRuntimeRequestDecision,
  TaskChatRuntimeRequestItem,
} from "./task-chat-model";
import { AgentReplyReference, TaskChatAgentIdentity, TaskChatBubble } from "./TaskChatBubble";
import { FromTaskLines } from "./TaskLinkRows";
import { useCoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { MarkdownWordStreaming } from "../MarkdownWordStreaming";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";
import { formatTaskChatTimestamp, replyCopyText } from "./task-chat-adapter";
import { TaskChatRunnerActivityGroup } from "./TaskChatRunnerActivityGroup";
import { TaskChatSubagentTree } from "./TaskChatSubagentCard";
import { TaskChatWorkflowCard } from "./TaskChatWorkflowCard";
import { TaskChatRunHealthBanner, partitionRunHealthItems } from "./TaskChatRunHealthBanner";
import { TaskChatPlanPreviewCard } from "./TaskChatPlanPreviewCard";
import { TaskChatMarker } from "./TaskChatMarker";
import { TaskChatShimmerScope, useTaskChatShimmer } from "./TaskChatShimmer";

const LazyPluginChatTurnEmbeds = lazy(() =>
  import("@/components/plugin-chat-embed/PluginChatTurnEmbeds").then((m) => ({
    default: m.PluginChatTurnEmbeds,
  })),
);
const LazyTaskChatProtocolCard = lazy(() =>
  import("./TaskChatProtocolCard").then((m) => ({
    default: m.TaskChatProtocolCard,
  })),
);
import {
  buildTurnTimelineRows,
  isTerminalRunStatus,
  omitProgressRepeatedByResponse,
  paperclipRunnerFinalResponse,
  unclassifiedTextAsProgress,
  paperclipRunnerTimelineItems,
} from "./transcript-adapter";

function currentActivityStatusItems(
  items: readonly TaskChatItem[],
): readonly TaskChatItem[] {
  let boundaryIndex = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (
      item.kind === "message" ||
      item.kind === "plan_document" ||
      (item.kind === "protocol" &&
        (item.surface === "runtime_request" ||
          item.surface === "run_result" ||
          item.surface === "run_terminal"))
    ) {
      boundaryIndex = index;
      break;
    }
  }
  return items.slice(boundaryIndex + 1);
}

function formatCompactDuration(ms: number | null): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function terminalStatusFailed(status: string): boolean {
  return (
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out" ||
    status === "interrupted"
  );
}

export function runnerTerminalLabel(status: string) {
  if (status === "failed") return "Failed";
  if (status === "timed_out") return "Timed out";
  return terminalStatusFailed(status) ? "Stopped" : "Worked";
}

function RunnerTurnStatus({
  status,
  startedAtMs,
  finishedAtMs,
  continuedAfterSteering = false,
  waitingLabel,
  waitingForProvider,
}: {
  status: string;
  startedAtMs: number | null;
  finishedAtMs?: number | null;
  continuedAfterSteering?: boolean;
  waitingLabel?: string | null;
  waitingForProvider: boolean;
}) {
  const terminal = isTerminalRunStatus(status);
  useSecondTick(!terminal && startedAtMs != null);
  const elapsedMs =
    startedAtMs == null
      ? null
      : Math.max(
          0,
          (terminal ? (finishedAtMs ?? Date.now()) : Date.now()) - startedAtMs,
        );
  const elapsed = formatCompactDuration(elapsedMs);

  const failed = terminalStatusFailed(status);
  const label = terminal ? runnerTerminalLabel(status) : waitingLabel ?? "Working";
  const suffix = terminal
    ? elapsed ? ` ${failed ? "after" : "for"} ${elapsed}` : ""
    : elapsed ? `${waitingLabel ? " · " : " for "}${elapsed}` : "";
  const statusVisibility = waitingForProvider ? undefined : "runner-turn-status";

  return (
    <span
      className="min-w-0 truncate text-sm font-normal text-muted-foreground"
      data-testid="task-chat-turn-status-header"
      data-turn-position="identity"
      aria-live="polite"
      aria-atomic="true"
    >
      {continuedAfterSteering && terminal ? <span data-conversation-meta="">Continued after steering<span className={statusVisibility}> · </span></span> : null}
      <span className={statusVisibility}>{label}<span data-conversation-meta="">{suffix}</span></span>
    </span>
  );
}

function RunnerCurrentActivityTail({ status, waitingLabel, startupLabel, immediateStartupEnd = false }: {
  status: string;
  waitingLabel?: string | null;
  /** The claimed run's startup step; work in progress, so it shimmers like Thinking. */
  startupLabel?: string | null;
  /** Clear startup subtitle immediately when a warm resumed turn enters Thinking. */
  immediateStartupEnd?: boolean;
}) {
  const shimmer = useTaskChatShimmer("working");
  const heldStartupLabel = useHeldLabel(waitingLabel ? null : startupLabel ?? null, {
    immediateEnd: immediateStartupEnd,
  });
  if (isTerminalRunStatus(status)) return null;
  return <div className="mt-1 flex min-h-7 min-w-0 items-center gap-2 px-1 py-1 text-xs text-muted-foreground" data-testid="task-chat-current-activity" data-turn-position="tail">
    <span className={cn(!waitingLabel && shimmer && "shimmer-text shimmer-text-muted")} aria-live="polite" data-testid="task-chat-current-activity-label">{waitingLabel ?? heldStartupLabel ?? "Thinking"}</span>
  </div>;
}

/**
 * A queued turn is getting ready from submission, which is also the first
 * stage the server reports once it claims the run, so the line does not change
 * at the claim. A claimed run names its current stage until the agent works.
 */
function runnerStartupLabel(status: string, stage: RunStartupStage | null, sessionResumed: boolean): string | null {
  if (status === "queued") return RUN_STARTUP_STAGE_LABELS.getting_ready;
  return status === "running" ? runStartupStageLabel(stage, sessionResumed) : null;
}

interface RunnerHeaderProps {
  runId?: string | null;
  agentName?: string | null;
  agentIcon?: string | null;
  agent?: import("../AgentAvatar").AvatarAgent;
  status: string;
  execution?: ExecutionProjection | null;
  preparationLabel?: string;
  startedAtMs: number | null;
  turnStartedAtMs?: number | null;
  finishedAtMs?: number | null;
  continuedAfterSteering?: boolean;
}

export function providerStopGuidance(execution?: ExecutionProjection | null) {
  if (execution?.phase !== "finishing" || !execution.nextAction) return null;
  return execution.cause === "duet_stopping" || execution.cause === "muse_stopping" ? execution : null;
}

function runnerWaitingLabel({ runId, status, execution, preparationLabel }: RunnerHeaderProps, waitingToStart = false) {
  if (isTerminalRunStatus(status)) return null;
  if (execution?.phase === "waiting_for_provider" || execution?.cause === "duet_stopping" || execution?.cause === "muse_stopping") return execution.label;
  if (!runId && preparationLabel) return preparationLabel;
  if (status === "queued" && execution?.cause) return execution.label;
  return waitingToStart ? WAITING_TO_START_LABEL : null;
}

/** A run's queued turn with no named hold, past the startup grace period. */
function useRunnerWaitingToStart({ runId, status, execution, startedAtMs }: Pick<RunnerHeaderProps, "runId" | "status" | "execution" | "startedAtMs">) {
  return useWaitingToStart(status === "queued" && !!runId && !execution?.cause, startedAtMs);
}

function agentQueueWaitFor({ status, execution }: Pick<RunnerHeaderProps, "status" | "execution">) {
  return status === "queued" ? agentQueueWaitOf(execution) : null;
}

/** One identity stays mounted while admission discovers the run's renderer. */
export function TaskChatRunnerHeader({
  statusContent,
  waitAction,
  waitActionAtMs,
  reportedTasks,
  replyTo,
  fromTasks,
  compactBottom = false,
  ...props
}: RunnerHeaderProps & {
  statusContent?: ReactNode;
  waitAction?: ReactNode;
  waitActionAtMs?: number;
  reportedTasks?: readonly TaskChatLinkedTask[];
  replyTo?: TaskChatReplyTarget;
  fromTasks?: readonly TaskChatLinkedTask[];
  compactBottom?: boolean;
}) {
  const coordinator = useCoordinatorPresentation();
  const waitingToStart = useRunnerWaitingToStart(props);
  const waitingLabel = runnerWaitingLabel(props, waitingToStart);
  const agentQueue = agentQueueWaitFor(props);
  const waitingForProvider = props.status === "running" && props.execution?.phase === "waiting_for_provider";
  const museOfferHeld = waitingForProvider && props.execution?.cause === "muse_offer_held";
  const providerPickupWait = waitingForProvider && Boolean(waitAction);
  const offeredAtMs = providerPickupWait ? Date.parse(props.execution?.lastConfirmedActivityAt ?? "") : NaN;
  const pickupStartedAtMs = Number.isFinite(offeredAtMs) ? offeredAtMs : null;
  const displayStartedAtMs = providerPickupWait
    ? pickupStartedAtMs
    : props.status === "running" && !waitingLabel
      ? props.turnStartedAtMs ?? props.startedAtMs
      : props.startedAtMs;
  const workingWithAction = props.status === "running" && props.execution?.phase === "working" && Boolean(waitAction);
  const turnWait = waitActionAtMs != null && Boolean(waitAction);
  const providerDelayed = useWaitingToStart(
    (providerPickupWait && !museOfferHeld) || workingWithAction || turnWait,
    turnWait ? waitActionAtMs : workingWithAction ? props.startedAtMs : pickupStartedAtMs,
    turnWait ? 0 : workingWithAction ? 60_000 : undefined,
  );
  const museConnectionWait = props.status === "queued"
    && (props.execution?.cause === "muse_receiver_wait" || props.execution?.cause === "muse_stop_wait");
  const delayedWait = providerDelayed || (waitingToStart && waitingLabel === WAITING_TO_START_LABEL);
  const museDetectorLate = waitingForProvider && props.execution?.cause === "muse_receiver_wait";
  const showWaitAction = !agentQueue && (museOfferHeld || museConnectionWait || museDetectorLate || (!statusContent && delayedWait));
  const waitingAction = showWaitAction ? waitAction : null;
  const replySlot = props.agentName ? (
    <AgentReplyReference
      reportedTasks={reportedTasks}
      replyTo={replyTo}
      fromTasks={fromTasks}
      reserveSpace={coordinator}
    />
  ) : fromTasks?.length ? (
    <FromTaskLines tasks={fromTasks} />
  ) : null;
  return (
    <>
      {replySlot}
      <div className={cn("flex min-h-6 min-w-0 items-center gap-2", !compactBottom && "pb-1", !props.agentName && "px-1", waitingAction && "flex-wrap")} data-testid="task-chat-runner-identity-row">
        {props.agentName ? <TaskChatAgentIdentity agentName={props.agentName} agentIcon={props.agentIcon} agent={props.agent} /> : null}
        {(museOfferHeld ? null : statusContent) ?? (agentQueue ? <AgentQueueWait queue={agentQueue} /> : null) ?? <RunnerTurnStatus status={props.status} startedAtMs={displayStartedAtMs}
          finishedAtMs={props.finishedAtMs} continuedAfterSteering={props.continuedAfterSteering}
          waitingLabel={waitingLabel} waitingForProvider={waitingForProvider} />}
        {waitingAction}
      </div>
    </>
  );
}

export function TaskChatRunnerReply({ item, showIdentity = false, streaming = false, afterBody, attachments }: {
  item: TaskChatMessageItem;
  showIdentity?: boolean;
  afterBody?: ReactNode;
  streaming?: boolean;
  attachments?: IssueAttachment[];
}) {
  const reply = useRef<HTMLDivElement>(null);
  const nextWordAt = useRef(0);
  useLayoutEffect(() => {
    if (!streaming) {
      nextWordAt.current = 0;
      return;
    }
    const words = reply.current?.querySelectorAll<HTMLElement>(".conversation-stream-word:not([data-revealed])");
    if (!words?.length) return;

    // Continue across transport batches, compressing a burst into at most one fade of queued starts.
    const now = performance.now();
    const fade = motionTokenMs("--motion-conversation-word-fade");
    const delay = Math.min(fade, Math.max(0, nextWordAt.current - now));
    const step = Math.min(motionTokenMs("--motion-conversation-word-stagger"), (fade - delay) / words.length);
    words.forEach((word, index) => {
      word.dataset.revealed = "";
      word.style.animationDelay = `${delay + index * step}ms`;
    });
    nextWordAt.current = now + delay + words.length * step;
  }, [streaming, item.text]);
  return (
    <div ref={reply} className="w-full" data-testid="task-chat-final-response">
      <MarkdownWordStreaming.Provider value={streaming}>
        <TaskChatBubble
          item={{ ...item, timestamp: item.timestamp ?? formatTaskChatTimestamp(item.atMs) }}
          animateEntry={false}
          hideAgentIdentity={!showIdentity}
          afterBody={afterBody}
          attachments={attachments}
          actions={<TaskChatBubbleActions copyText={replyCopyText(item)} message={item} fastResponse={Boolean(item.fastReplyText)} />}
        />
      </MarkdownWordStreaming.Provider>
    </div>
  );
}

export function useRetainedRunnerFinalResponse({
  turnId, items: turnItems, allowFallback, awaitingContinuation = false, waitSummary = null,
}: {
  turnId?: string;
  items: readonly TaskChatItem[];
  allowFallback: boolean;
  awaitingContinuation?: boolean;
  waitSummary?: string | null;
}) {
  // A reconnect/replay can briefly rebuild the transcript without the final
  // item (or with an earlier, shorter prefix). Provider-authored final text
  // always replaces a structured summary fallback, even when it is shorter;
  // within either class, displayed answer text remains monotonic.
  const finalRef = useRef<{
    turnId?: string;
    item?: TaskChatMessageItem;
    providerText?: boolean;
  }>({ turnId });
  if (finalRef.current.turnId !== turnId) finalRef.current = { turnId };
  const observation = useMemo(() => {
    if (turnId === undefined) return null;
    const yielded = turnItems.some(
      (item) =>
        item.kind === "protocol" &&
        item.surface === "run_result" &&
        item.disposition === "yielded",
    );
    const final = paperclipRunnerFinalResponse(turnItems, awaitingContinuation
      ? { allowFallback: false, yielded: true, waitSummary }
      : { allowFallback });
    const providerText = Boolean(final && turnItems.some(
      (item) => item.kind === "message" && item.id === final.id && item.channel !== "progress",
    ));
    return { final, providerText, yielded };
  }, [turnId, turnItems, allowFallback, awaitingContinuation, waitSummary]);
  if (!observation) return undefined;
  const { final: observedFinal, providerText: observedProviderText, yielded } = observation;
  // A provider final can arrive before the accepted yielded result. Clear any
  // replay latch once the control plane establishes that this turn is waiting
  // for continuation; only an authored (non-wait) final is re-latched below.
  if (yielded || awaitingContinuation) finalRef.current = { turnId };
  if (
    observedFinal &&
    (!finalRef.current.item ||
      (observedProviderText && !finalRef.current.providerText) ||
      (observedProviderText === Boolean(finalRef.current.providerText) &&
        observedFinal.text.length >= finalRef.current.item.text.length))
  ) {
    finalRef.current.item = observedFinal;
    finalRef.current.providerText = observedProviderText;
  }
  return finalRef.current.item;
}

export function TaskChatRunnerTurn({
  runId,
  agentName,
  agentIcon,
  agent,
  items,
  status,
  execution,
  preparationLabel,
  waitAction,
  startupStage = null,
  startupSessionResumed = false,
  startedAtMs,
  finishedAtMs,
  activityUnavailable = false,
  workHistory,
  allowSummaryFallback = true,
  finalResponse,
  awaitingContinuation = false,
  waitSummary = null,
  continuedAfterSteering = false,
  showHeader = true,
  fastReplyText,
  turnId = `${runId}:turn`,
  attachments,
  onRuntimeRequestDecision,
}: {
  /** Stable identity used to clear replay-latched final text for the next turn. */
  runId?: string | null;
  agentName?: string | null;
  agentIcon?: string | null;
  agent?: import("../AgentAvatar").AvatarAgent;
  items: readonly TaskChatItem[];
  status: string;
  execution?: ExecutionProjection | null;
  /** Presentation only while Send/Retry admission has no run yet. */
  preparationLabel?: string;
  waitAction?: ReactNode;
  /** The claimed run's current startup step, until its agent turn starts. */
  startupStage?: RunStartupStage | null;
  startupSessionResumed?: boolean;
  startedAtMs: number | null;
  finishedAtMs?: number | null;
  activityUnavailable?: boolean;
  workHistory?: import("./task-chat-model").TaskChatTurnItem["workHistory"];
  allowSummaryFallback?: boolean;
  finalResponse?: { item: TaskChatMessageItem | null };
  /**
   * Accepted wait/interaction authority: the turn is waiting, so an early
   * provider final that only restates the wait is not presented as a reply.
   * Prose the agent wrote for the user stays visible.
   */
  awaitingContinuation?: boolean;
  /** The accepted yielded result's wait summary, when known. */
  waitSummary?: string | null;
  /** The visible tail resumes the same native run after an accepted steer. */
  continuedAfterSteering?: boolean;
  /** The task thread keeps a shared header across native and legacy discovery. */
  showHeader?: boolean;
  fastReplyText?: string;
  turnId?: string;
  attachments?: IssueAttachment[];
  onRuntimeRequestDecision?: (
    item: TaskChatRuntimeRequestItem,
    decision: TaskChatRuntimeRequestDecision,
  ) => void | Promise<void>;
}) {
  const { failures: mcpStartupFailures, rest: turnItems } = partitionRunHealthItems(items);
  const terminal = isTerminalRunStatus(status);
  const waitingToStart = useRunnerWaitingToStart({ runId, status, execution, startedAtMs });
  const waitingLabel = runnerWaitingLabel({ runId, status, execution, preparationLabel, startedAtMs }, waitingToStart);
  const retainedFinal = useRetainedRunnerFinalResponse({
    turnId: finalResponse ? undefined : turnId,
    items: turnItems, allowFallback: terminal && allowSummaryFallback, awaitingContinuation, waitSummary,
  });
  const final = finalResponse ? finalResponse.item : retainedFinal;
  const timelineItems = paperclipRunnerTimelineItems(turnItems);
  const currentActivityItems = currentActivityStatusItems(timelineItems);
  const remainingItems = omitProgressRepeatedByResponse(timelineItems, final?.text);
  const timelineRows = buildTurnTimelineRows(
    terminal && !final ? unclassifiedTextAsProgress(remainingItems) : remainingItems,
    !terminal && !final,
    !terminal,
  );

  const appendToFastReply = Boolean(fastReplyText && final);
  const timeline = <TaskChatRunnerTimeline key={turnId} turnId={turnId} rows={timelineRows} history={workHistory}
    completed={Boolean(final) && !terminalStatusFailed(status)} keepText={continuedAfterSteering}
    renderChild={row => row.kind === "activity_phase" ? (
      <TaskChatRunnerActivityGroup item={row} />
    ) : row.kind === "plan_document" ? (
      <TaskChatPlanPreviewCard
        source={{ kind: "saved", document: row.document }}
        testId={
          row.placement === "fallback"
            ? "task-chat-plan-preview-fallback"
            : "task-chat-plan-preview"
        }
      />
    ) : row.kind === "marker" ? (
      <TaskChatMarker item={row} />
    ) : row.kind === "subagent_group" ? (
      <TaskChatSubagentTree subagents={row.subagents} />
    ) : row.kind === "workflow" ? (
      <TaskChatWorkflowCard workflow={row} />
    ) : row.kind === "protocol" ? (
      <Suspense fallback={null}>
        <LazyTaskChatProtocolCard
          item={row}
          onRuntimeRequestDecision={onRuntimeRequestDecision}
        />
      </Suspense>
    ) : null} />;

  return (
    <TaskChatShimmerScope items={items}><ToolCallProgressRunProvider runId={runId}><div
      className="group/runner flex min-w-0 flex-col"
      data-testid="task-chat-runner-turn"
      data-phase={status === "queued" ? "startup" : undefined}
    >
      {showHeader && !appendToFastReply ? <TaskChatRunnerHeader runId={runId} agentName={fastReplyText ? null : agentName} agentIcon={agentIcon} agent={agent}
        status={status} execution={execution} preparationLabel={preparationLabel} waitAction={waitAction} startedAtMs={startedAtMs}
        finishedAtMs={finishedAtMs} continuedAfterSteering={continuedAfterSteering} /> : null}
      <TaskChatRunHealthBanner failures={mcpStartupFailures} />
      {activityUnavailable ? (
        <div
          className="px-1 py-1 text-xs text-muted-foreground"
          role="status"
          data-testid="task-chat-activity-unavailable"
        >
          Live runner activity is temporarily unavailable. Retrying…
        </div>
      ) : null}
      {!appendToFastReply && timeline}
      <McpAppTurnViews runId={runId} refreshKey={mcpAppRunRefreshKey(turnItems, status)} />
      {final ? (
        <TaskChatRunnerReply item={{ ...final, authorName: agentName ?? undefined, agentIcon, agent, fastReplyText }}
          attachments={attachments}
          afterBody={fastReplyText ? timeline : undefined}
          streaming={!terminal && final.streaming && remainingItems.length === timelineItems.length}
          showIdentity={!fastReplyText && continuedAfterSteering} />
      ) : null}
      <Suspense fallback={null}>
        <LazyPluginChatTurnEmbeds runId={runId} />
      </Suspense>
      {!final && currentActivityItems.length === 0 && execution?.phase !== "waiting_for_provider"
        && !providerStopGuidance(execution)
        && !(status === "queued" && (waitingLabel || agentQueueWaitFor({ status, execution })))
        ? <RunnerCurrentActivityTail status={status} waitingLabel={waitingLabel}
          startupLabel={runnerStartupLabel(status, startupStage, startupSessionResumed)}
          immediateStartupEnd={startupSessionResumed} /> : null}
    </div></ToolCallProgressRunProvider></TaskChatShimmerScope>
  );
}
