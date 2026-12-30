import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, ChevronRight, FileCheck2 } from "lucide-react";
import type { ConversationTaskHandoff, IssueSummary } from "@paperclipai/shared";
import type { SuggestTasksInteraction } from "@/lib/issue-thread-interactions";
import { issueSummaryBatchQuery } from "@/lib/issue-summary-batch-query";
import { Link } from "@/lib/router";
import { AgentAvatar, type AvatarAgent } from "@/components/AgentAvatar";
import { StatusIcon } from "@/components/StatusIcon";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { CoordinatorRelativeTime } from "./CoordinatorRelativeTime";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resolveTaskStatusPresentation, taskStatusIconProps } from "@/lib/task-status-presentation";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  useChatTasksMotionTimings,
  useChatTasksReducedMotion,
} from "./chat-tasks-motion";

// Presentation-only memory. It contains no task text or authority, and prevents
// revisiting a conversation from replaying its task-creation celebration.
const sessionStartedAt = Date.now();
const presentedEvents = new Set<string>();

function milliseconds(value: string) {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number * (value.trim().endsWith("ms") ? 1 : 1000) : 0;
}

/** One bounded shape changes while its contained light starts on the same frame.
 * The caller supplies canonical server state; animation never creates a task. */
export function CoordinatorTaskMotion({
  eventId,
  phase,
  createdAt,
  animateCreatedEntry = false,
  className = "",
  onSettled,
  children,
}: {
  eventId: string;
  phase: "suggested" | "created" | "pending" | "resolved" | "closed";
  createdAt: Date | string;
  animateCreatedEntry?: boolean;
  className?: string;
  onSettled?: () => void;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const previous = useRef<{ phase: typeof phase; height: number; width: number } | null>(null);
  const incompleteEntrance = useRef(false);
  const clickedSize = useRef<{ height: number; width: number } | null>(null);
  const settledCallback = useRef(onSettled);
  settledCallback.current = onSettled;

  useLayoutEffect(() => {
    const root = rootRef.current;
    const content = contentRef.current;
    if (!root || !content) return;
    const rect = content.getBoundingClientRect();
    const from = previous.current && { ...previous.current, ...clickedSize.current };
    const key = `${eventId}:${phase}`;
    const newSuggestion = !from && phase === "suggested" && new Date(createdAt).getTime() >= sessionStartedAt;
    const accepted = (from?.phase === "suggested" && phase === "created")
      || (from?.phase === "pending" && phase === "resolved");
    previous.current = { phase, height: rect.height, width: rect.width };
    const liveCreation = !from && phase === "created" && animateCreatedEntry;
    const fresh = (newSuggestion || accepted || liveCreation) && !presentedEvents.has(key);
    if (fresh) presentedEvents.add(key);
    if (fresh) incompleteEntrance.current = true;
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const animations: Animation[] = [];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      root.removeAttribute("data-motion");
      animations.forEach(animation => animation.cancel());
      if (timeout !== undefined) clearTimeout(timeout);
    };
    const finish = () => {
      incompleteEntrance.current = false; clear();
      if (phase === "resolved" || phase === "closed") settledCallback.current?.();
    };
    const reduceMotion = () => { if (preference?.matches) finish(); };
    preference?.addEventListener("change", reduceMotion);
    if (preference?.matches) finish();
    else if (incompleteEntrance.current) {
      const tokens = getComputedStyle(root);
      const motion = phase === "created" || phase === "resolved" ? "gather" : "arrive";
      const duration = milliseconds(tokens.getPropertyValue(motion === "gather" ? "--coordinator-task-light-duration" : "--coordinator-task-arrive-duration"));
      if (duration > 0) {
        root.dataset.motion = motion;
        if (accepted && from.height > 0 && rect.height > 0 && typeof root.animate === "function") {
          const shapeDuration = milliseconds(tokens.getPropertyValue("--coordinator-task-morph-duration"));
          const easing = tokens.getPropertyValue("--coordinator-task-ease").trim();
          // Measured geometry only; visual dimensions and timing remain tokens.
          animations.push(root.animate([
            { height: `${from.height}px`, width: `${from.width}px` },
            { height: `${rect.height}px`, width: `${rect.width}px` },
          ], { duration: shapeDuration, easing }));
          animations.push(content.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: milliseconds(tokens.getPropertyValue("--coordinator-task-content-duration")), easing,
          }));
        }
        timeout = setTimeout(finish, duration);
      } else finish();
    } else if (phase === "resolved" || phase === "closed") finish();
    return () => {
      clear();
      preference?.removeEventListener("change", reduceMotion);
    };
  }, [eventId, phase, createdAt, animateCreatedEntry]);

  return <div ref={rootRef} className={`coordinator-task-commitment ${className}`} data-phase={phase}
    onClickCapture={() => {
      // Capture the full form before a CTA starts saving. Resolver/history reads
      // may settle on different frames; don't morph from their interim layout.
      if (phase !== "pending" && phase !== "suggested") return;
      const rect = contentRef.current?.getBoundingClientRect();
      if (rect) clickedSize.current = { height: rect.height, width: rect.width };
    }}>
    <div ref={contentRef} className="coordinator-task-commitment-content">{children}</div>
    <span className="coordinator-task-light" aria-hidden="true" />
  </div>;
}


const DONE_SPARK_ANGLES = [0, 60, 120, 180, 240, 300] as const;

function AnimatedListStatusIcon({
  task,
  status,
  transitionCue,
}: {
  task: Partial<Pick<IssueSummary, "displayStatus" | "externalConversationState" | "blockerAttention">>;
  status: ConversationTaskHandoff["status"];
  transitionCue?: { kind: "arrived" | "needs_you" | "working" | "resolved" | "updated"; nonce: number };
}) {
  const reducedMotion = useChatTasksReducedMotion();
  const timings = useChatTasksMotionTimings();
  const presentation = taskStatusIconProps({ ...task, status });
  const { glyphStatus } = resolveTaskStatusPresentation(presentation);

  const prevGlyphRef = useRef<string>(glyphStatus);
  const lastCueNonceRef = useRef<number>(0);
  const burstNonceRef = useRef(0);
  const [burst, setBurst] = useState<{ kind: "done" | "review" | "blocked"; nonce: number } | null>(null);

  useEffect(() => {
    const prev = prevGlyphRef.current;
    prevGlyphRef.current = glyphStatus;
    const isFreshCue = Boolean(transitionCue && transitionCue.nonce !== lastCueNonceRef.current);
    if (transitionCue) lastCueNonceRef.current = transitionCue.nonce;
    if (reducedMotion) return;

    let kind: "done" | "review" | "blocked" | null = null;
    if (prev !== glyphStatus) {
      if (glyphStatus === "done") kind = "done";
      else if (glyphStatus === "in_review") kind = "review";
      else if (glyphStatus === "blocked") kind = "blocked";
    } else if (isFreshCue && transitionCue) {
      // Cross-section FLIP mounts a fresh row instance in the target section,
      // so trigger the arrival micro-burst / attention ring from the live cue.
      if (transitionCue.kind === "resolved" && glyphStatus === "done") kind = "done";
      else if (transitionCue.kind === "needs_you") kind = glyphStatus === "blocked" ? "blocked" : "review";
    }
    if (!kind) return;

    burstNonceRef.current += 1;
    const nonce = burstNonceRef.current;
    setBurst({ kind, nonce });
    const clearDelay = timings.burstMs + timings.cleanupBufferMs;
    const timer = setTimeout(() => {
      setBurst((current) => (current?.nonce === nonce ? null : current));
    }, clearDelay);
    return () => clearTimeout(timer);
  }, [glyphStatus, transitionCue, reducedMotion, timings.burstMs, timings.cleanupBufferMs]);

  if (reducedMotion) {
    return <StatusIcon {...presentation} size="md" />;
  }

  return (
    <>
      {burst?.kind === "done" ? (
        <span key={`done-burst-${burst.nonce}`} className="pointer-events-none absolute inset-0" aria-hidden="true" data-status-burst="done">
          <span className="chat-tasks-done-ring" />
          {DONE_SPARK_ANGLES.map((angle) => (
            <span
              key={angle}
              className="chat-tasks-done-spark"
              style={{ "--spark-angle": `${angle}deg` } as CSSProperties}
            />
          ))}
        </span>
      ) : null}
      {burst && (burst.kind === "review" || burst.kind === "blocked") ? (
        <span
          key={`attn-burst-${burst.nonce}`}
          className="chat-tasks-attention-ring"
          data-tone={burst.kind}
          data-status-burst={burst.kind}
          aria-hidden="true"
        />
      ) : null}
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={burst?.kind === "done" ? `${glyphStatus}-${burst.nonce}` : glyphStatus}
          initial={{
            opacity: 0,
            scale: timings.statusEnterScale,
            rotate: glyphStatus === "done" ? timings.statusDoneStartRotate : timings.statusEnterRotate,
          }}
          animate={
            glyphStatus === "done"
              ? {
                  opacity: 1,
                  scale: [timings.statusEnterScale, timings.statusDoneOvershootScale, timings.statusDoneSettleScale, 1],
                  rotate: [timings.statusDoneStartRotate, timings.statusDoneOvershootRotate, 0],
                }
              : { opacity: 1, scale: 1, rotate: 0 }
          }
          exit={{ opacity: 0, scale: timings.statusExitScale }}
          transition={
            glyphStatus === "done"
              ? {
                  duration: timings.statusDoneDuration,
                  ease: timings.easeOutExpo,
                }
              : timings.statusSpring
          }
          className="inline-flex items-center justify-center"
        >
          <StatusIcon {...presentation} size="md" />
        </motion.span>
      </AnimatePresence>
    </>
  );
}

/** A server-confirmed task identity as a card row or compact list item. An
 * accepted suggestion settles into the card variant, and the conversation's
 * Tasks tab lists the compact borderless variant. */
export function CoordinatorCreatedTaskLink({ task, createdAt, updatedAt, variant = "card", assigneeAgent, inertGhost = false, transitionCue }: {
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  variant?: "card" | "list";
  assigneeAgent?: AvatarAgent | null;
  /** Render a non-interactive visual clone (used while a row is exiting). */
  inertGhost?: boolean;
  /** Optional live transition cue from the tasks panel to sync arrival micro-bursts. */
  transitionCue?: { kind: "arrived" | "needs_you" | "working" | "resolved" | "updated"; nonce: number };
  task: Pick<ConversationTaskHandoff, "issueId" | "identifier" | "title"> & {
    status?: ConversationTaskHandoff["status"];
    groupReason?: string;
    assigneeAgentId?: string | null;
    otherProjectName?: string | null;
    createdAt?: string;
    updatedAt?: string;
  } & Partial<Pick<IssueSummary, "displayStatus" | "externalConversationState" | "blockerAttention">>;
}) {
  const OpenIcon = useTaskPanelPeek()?.opensOnClick ? ChevronRight : ArrowUpRight;
  const isList = variant === "list";
  const listTimestamp = updatedAt ?? task.updatedAt ?? createdAt ?? task.createdAt ?? null;
  const assigneeLabel = assigneeAgent?.name?.trim() || "Agent";
  const content = (
    <>
      {isList ? (
        <span className="relative inline-flex h-5 w-4 shrink-0 items-center justify-center" data-status-icon-slot="true">
          {task.status ? (
            inertGhost ? (
              <StatusIcon {...taskStatusIconProps({ ...task, status: task.status })} size="md" />
            ) : (
              <AnimatedListStatusIcon task={task} status={task.status} transitionCue={transitionCue} />
            )
          ) : (
            <FileCheck2 className="size-4 shrink-0 text-muted-foreground" aria-label="Task created" />
          )}
        </span>
      ) : (
        task.status ? <StatusIcon {...taskStatusIconProps({ ...task, status: task.status })} size="lg" /> : <FileCheck2 className="size-5 shrink-0 text-muted-foreground" aria-label="Task created" />
      )}
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm font-medium", isList && "leading-5", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
        {isList ? (
          assigneeAgent || task.otherProjectName ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              {assigneeAgent ? <span
                data-slot="task-assignee-indicator"
                title={`Assigned to ${assigneeLabel}`}
                className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
              >
                <AgentAvatar agent={assigneeAgent} size={16} label={`Assigned to ${assigneeLabel}`} />
                {assigneeAgent.name ? <span className="truncate">{assigneeAgent.name}</span> : null}
              </span> : null}
              {assigneeAgent && task.otherProjectName ? <span aria-hidden="true" className="shrink-0">·</span> : null}
              {task.otherProjectName ? (
                <span
                  data-slot="task-other-project"
                  title={`In project ${task.otherProjectName}`}
                  className={cn("min-w-0 truncate", ANALYTICS_WORK_CONTENT_CLASS)}
                >
                  {task.otherProjectName}
                </span>
              ) : null}
            </span>
          ) : null
        ) : (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              <span className="font-mono">{task.identifier ?? task.issueId}</span>
              <> · {task.groupReason ?? "Created"}</>
            </span>
            {assigneeAgent ? (
              <>
                <span aria-hidden="true" className="shrink-0">·</span>
                <span
                  data-slot="task-assignee-indicator"
                  title={`Assigned to ${assigneeLabel}`}
                  className="inline-flex min-w-0 shrink-0 items-center gap-1 text-xs text-muted-foreground"
                >
                  <AgentAvatar agent={assigneeAgent} size={16} label={`Assigned to ${assigneeLabel}`} />
                  {assigneeAgent.name ? <span className="max-w-28 truncate">{assigneeAgent.name}</span> : null}
                </span>
              </>
            ) : null}
          </span>
        )}
      </span>
      {isList ? (
        listTimestamp ? <CoordinatorRelativeTime value={listTimestamp} compact focusable={false} className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums" /> : null
      ) : (
        <>
          {createdAt ? <CoordinatorRelativeTime value={createdAt} className="shrink-0 text-xs text-muted-foreground" /> : null}
          <OpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </>
      )}
    </>
  );

  if (inertGhost) {
    return (
      <div
        aria-hidden="true"
        className={cn("coordinator-created-task pointer-events-none select-none", isList && "coordinator-created-task-list")}
      >
        {content}
      </div>
    );
  }

  return (
    <Link
      to={`/issues/${task.identifier ?? task.issueId}`}
      className={cn("coordinator-created-task", isList && "coordinator-created-task-list")}
    >
      {content}
    </Link>
  );
}

function CreatedTaskLinks({ interaction }: { interaction: SuggestTasksInteraction }) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const tasks = interaction.result?.createdTasks ?? [];
  const ids = tasks.map(task => task.issueId).sort();
  const query = useQuery(issueSummaryBatchQuery(interaction.companyId, userId, ids));
  if (tasks.length === 0) return <p className="p-4 text-sm text-muted-foreground">No tasks were created.</p>;
  return <div className="divide-y divide-border">
    {tasks.map(task => {
      const summary = query.data?.find(candidate => candidate.id === task.issueId);
      return <CoordinatorCreatedTaskLink key={task.issueId} createdAt={interaction.resolvedAt} task={{
        issueId: task.issueId,
        identifier: summary?.identifier ?? task.identifier ?? null,
        title: summary?.title ?? task.title ?? "Task created",
        status: summary?.status,
        displayStatus: summary?.displayStatus,
        externalConversationState: summary?.externalConversationState,
        blockerAttention: summary?.blockerAttention,
      }} />;
    })}
  </div>;
}

export function CoordinatorTaskCommitment({ interaction, children }: { interaction: SuggestTasksInteraction; children: ReactNode }) {
  const phase = interaction.status === "pending" ? "suggested" : interaction.status === "accepted" ? "created" : "closed";
  return <CoordinatorTaskMotion eventId={`${interaction.companyId}:${interaction.id}`} phase={phase} createdAt={interaction.createdAt}>
    {phase === "created" ? <CreatedTaskLinks interaction={interaction} /> : children}
  </CoordinatorTaskMotion>;
}
