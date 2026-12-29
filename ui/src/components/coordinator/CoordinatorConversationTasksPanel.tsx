import { useQueryView } from "@/components/QueryView";
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { AnimatePresence, LayoutGroup, motion, useAnimationControls, useIsPresent } from "motion/react";
import { ChevronRight } from "lucide-react";
import { TASK_GROUPS, TASK_GROUP_LABELS, type Agent, type ConversationTaskHandoff, type TaskGroup } from "@paperclipai/shared";
import { useOptionalCompany } from "@/context/CompanyContext";
import { useCompanyAgentMap } from "@/hooks/useCompanyAgentMap";
import { ChatUpdateLevelMenu } from "./ChatUpdateLevelMenu";
import { useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";
import {
  ChatTasksMotionTimingsContext,
  readChatTasksMotionTimings,
  useChatTasksMotionScale,
  useChatTasksReducedMotion,
  type ChatTasksMotionTimings,
} from "./chat-tasks-motion";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

const COLLAPSED_GROUPS: ReadonlySet<TaskGroup> = new Set(["not_started", "resolved"]);
export const CHAT_TASKS_GROUP_PAGE_SIZE = 10;
const MAX_ACCORDION_STAGGER_INDEX = 5;

type TaskTransitionCue = "arrived" | "needs_you" | "working" | "resolved" | "updated";
type GroupPulseKind = "resolved" | "needs_you" | "added";

interface TaskSnapshot {
  group: TaskGroup;
  status: string;
  title: string;
  identifier: string | null;
  updatedAt: string;
  createdAtMs: number;
}

function matchesTaskSearch(task: Pick<TaskSnapshot, "identifier" | "title">, needle: string): boolean {
  return !needle || `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle);
}

interface ActiveTaskCue {
  cue: TaskTransitionCue;
  nonce: number;
}

interface GroupCountEvent {
  nonce: number;
  delta: number;
  tone: "resolved" | "needs_you" | "working";
  parity: 0 | 1;
}

function initialOpenGroups(): Record<TaskGroup, boolean> {
  return {
    waiting_on_you: !COLLAPSED_GROUPS.has("waiting_on_you"),
    working: !COLLAPSED_GROUPS.has("working"),
    idle: !COLLAPSED_GROUPS.has("idle"),
    not_started: !COLLAPSED_GROUPS.has("not_started"),
    resolved: !COLLAPSED_GROUPS.has("resolved"),
  };
}

function countFlashTone(group: TaskGroup): "resolved" | "needs_you" | "working" {
  if (group === "resolved") return "resolved";
  if (group === "waiting_on_you") return "needs_you";
  return "working";
}

/**
 * Directional odometer counter with spring pop, brief semantic pill glow, and
 * subtle floating `+N` delta on live increments. Keeps the pill container
 * mounted across updates so the inner AnimatePresence digit roll is never cut short.
 */
function AnimatedGroupCount({
  group,
  value,
  showDelta,
  countEvent,
  timings,
  reducedMotion,
}: {
  group: TaskGroup;
  value: number;
  showDelta: boolean;
  countEvent?: GroupCountEvent;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const prevRef = useRef(value);
  const directionRef = useRef(1);
  const lastEventNonceRef = useRef(0);
  const popControls = useAnimationControls();

  if (prevRef.current !== value) {
    directionRef.current = value > prevRef.current ? 1 : -1;
  }

  useEffect(() => {
    prevRef.current = value;
  }, [value]);

  useEffect(() => {
    if (reducedMotion || !countEvent || countEvent.nonce === lastEventNonceRef.current) return;
    lastEventNonceRef.current = countEvent.nonce;
    const peakScale = countEvent.delta > 0 ? timings.countPopUpScale : timings.countPopDownScale;
    void popControls.start({
      scale: [1, peakScale, timings.countPopSettleScale, 1],
      transition: {
        duration: timings.countPopDuration,
        ease: timings.easeOutExpo,
      },
    });
  }, [
    countEvent,
    popControls,
    reducedMotion,
    timings.countPopDownScale,
    timings.countPopDuration,
    timings.countPopSettleScale,
    timings.countPopUpScale,
    timings.easeOutExpo,
  ]);

  if (reducedMotion) {
    return <span className="font-normal tabular-nums">{value}</span>;
  }

  const direction = directionRef.current;
  const deltaTone = group === "resolved" ? "resolved" : group === "waiting_on_you" ? "needs_you" : "added";

  return (
    <motion.span
      animate={popControls}
      className="chat-tasks-count-pill inline-flex items-center font-normal tabular-nums leading-5"
    >
      {countEvent && countEvent.delta > 0 ? (
        <span
          key={`flash-${countEvent.nonce}`}
          className="chat-tasks-count-pill-flash"
          data-count-flash={countEvent.tone}
          aria-hidden="true"
        />
      ) : null}
      <span
        className="chat-tasks-count-digits relative z-10 inline-grid overflow-hidden leading-5"
        data-animated-count="true"
        data-count-text-flash={countEvent && countEvent.delta > 0 ? `${countEvent.tone}-${countEvent.parity}` : undefined}
      >
        <AnimatePresence initial={false} mode="popLayout" custom={direction}>
          <motion.span
            key={value}
            custom={direction}
            variants={{
              enter: (dir: number) => ({ y: dir * timings.countTravel, opacity: 0, scale: timings.countDigitScale }),
              center: { y: 0, opacity: 1, scale: 1 },
              exit: (dir: number) => ({ y: -dir * timings.countTravel, opacity: 0, scale: timings.countDigitScale }),
            }}
            initial="enter"
            animate="center"
            exit="exit"
            transition={timings.countSpring}
            className="col-start-1 row-start-1"
          >
            {value}
          </motion.span>
        </AnimatePresence>
      </span>
      {showDelta && countEvent && countEvent.delta > 0 ? (
        <span
          key={`delta-${countEvent.nonce}`}
          className="chat-tasks-count-delta"
          data-tone={deltaTone}
          aria-hidden="true"
        >
          +{countEvent.delta}
        </span>
      ) : null}
    </motion.span>
  );
}

/**
 * Animated row wrapper supporting:
 * - Fluid spring shared-element FLIP (`layoutId`) across open sections without double-ghosting
 * - In-section spring vertical reorder FLIP (`layout="position"`)
 * - Tactile arrival spring + focus-preserving micro-overshoot settle + specular semantic sheen sweep
 * - Smooth staggered cascade when expanding a collapsed accordion
 * - Accessible inert non-interactive clone while exiting/filtering out
 */
function AnimatedTaskRow({
  conversationIssueId,
  task,
  assigneeAgent,
  cue,
  wasVisibleOnPrevRender,
  accordionStaggerIndex,
  liveVisibleIdsRef,
  timings,
  reducedMotion,
}: {
  conversationIssueId: string;
  task: ConversationTaskHandoff;
  assigneeAgent: Agent | null;
  cue?: ActiveTaskCue;
  wasVisibleOnPrevRender: boolean;
  accordionStaggerIndex: number | null;
  liveVisibleIdsRef: MutableRefObject<Set<string>>;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const isPresent = useIsPresent();
  const settleControls = useAnimationControls();
  const lastSettleNonceRef = useRef(0);
  const isMovingToOpenSection = !isPresent && liveVisibleIdsRef.current.has(task.id);
  const layoutId = reducedMotion || isMovingToOpenSection ? undefined : `chat-task-row-${conversationIssueId}-${task.id}`;
  const staggerDelay =
    !reducedMotion && accordionStaggerIndex !== null
      ? Math.min(accordionStaggerIndex, MAX_ACCORDION_STAGGER_INDEX) * timings.staggerSeconds
      : 0;

  const cuePulseScale =
    !reducedMotion && cue && (cue.cue === "resolved" || cue.cue === "needs_you" || cue.cue === "arrived");

  useEffect(() => {
    if (!cuePulseScale || !cue || cue.nonce === lastSettleNonceRef.current) return;
    lastSettleNonceRef.current = cue.nonce;
    void settleControls.start({
      scale: [timings.rowSettleStartScale, timings.rowSettlePeakScale, 1],
      transition: {
        duration: timings.rowSettleDuration,
        ease: timings.easeOutExpo,
      },
    });
  }, [
    cue,
    cuePulseScale,
    settleControls,
    timings.easeOutExpo,
    timings.rowSettleDuration,
    timings.rowSettlePeakScale,
    timings.rowSettleStartScale,
  ]);

  const rowVariants = {
    enter: {
      opacity: 0,
      height: 0,
      y: -timings.rowTravel,
      scale: timings.rowEnterScale,
      overflow: "hidden" as const,
    },
    flipEnter: {
      opacity: 1,
      height: "auto",
      y: 0,
      scale: 1,
    },
    accordionEnter: {
      opacity: 0,
      y: -timings.rowAccordionTravel,
      scale: timings.rowAccordionScale,
    },
    present: {
      opacity: 1,
      height: "auto",
      y: 0,
      scale: 1,
      transitionEnd: { overflow: "visible" as const },
    },
    exit: () => {
      // Cross-section move to another open rendered page slot: unmount source immediately
      // at full opacity so the target layoutId performs a solid, zero-ghost FLIP glide.
      if (reducedMotion || liveVisibleIdsRef.current.has(task.id)) {
        return { opacity: 1, transition: { duration: 0 } };
      }
      return {
        opacity: 0,
        height: 0,
        y: -timings.rowExitTravel,
        scale: timings.rowExitScale,
        overflow: "hidden" as const,
        transition: {
          height: { duration: timings.rowExitDuration, ease: timings.easeStandard },
          opacity: { duration: timings.rowExitFadeDuration, ease: timings.easeStandard },
          y: { duration: timings.rowExitDuration, ease: timings.easeStandard },
          scale: { duration: timings.rowExitDuration, ease: timings.easeStandard },
        },
      };
    },
  };

  const initialVariant = reducedMotion
    ? false
    : wasVisibleOnPrevRender
      ? "flipEnter"
      : accordionStaggerIndex !== null
        ? "accordionEnter"
        : "enter";

  return (
    <motion.div
      layout={reducedMotion ? false : "position"}
      layoutId={layoutId}
      variants={rowVariants}
      initial={initialVariant}
      animate="present"
      exit={reducedMotion ? undefined : "exit"}
      transition={{
        layout: timings.layoutSpring,
        height: { duration: timings.rowEnterDuration, ease: timings.easeOutExpo },
        y: staggerDelay > 0 ? { ...timings.rowEnterSpring, delay: staggerDelay } : timings.rowEnterSpring,
        scale: staggerDelay > 0 ? { ...timings.rowEnterSpring, delay: staggerDelay } : timings.rowEnterSpring,
        opacity: {
          duration: timings.rowEnterFadeDuration,
          delay: staggerDelay,
          ease: timings.easeOutExpo,
        },
      }}
      className="chat-tasks-row"
      data-task-row-id={task.id}
      data-task-cue={!reducedMotion && cue ? cue.cue : undefined}
    >
      <motion.div animate={settleControls}>
        <CoordinatorCreatedTaskLink
          task={task}
          assigneeAgent={assigneeAgent}
          variant="list"
          inertGhost={!isPresent}
          transitionCue={cue ? { kind: cue.cue, nonce: cue.nonce } : undefined}
        />
      </motion.div>
      {!reducedMotion && cue ? (
        <span
          key={`${cue.cue}:${cue.nonce}`}
          className="chat-tasks-row-wash"
          data-task-cue={cue.cue}
          aria-hidden="true"
        />
      ) : null}
    </motion.div>
  );
}

function TaskGroupSection({
  conversationIssueId,
  group,
  tasks,
  agentById,
  visibleCount,
  onShowMore,
  open,
  onOpenChange,
  searching,
  hasMoreServerPages,
  isFetchingNextPage,
  onFetchNextPage,
  taskCues,
  groupPulse,
  groupCountEvent,
  prevVisibleIds,
  liveVisibleIdsRef,
  timings,
  reducedMotion,
}: {
  conversationIssueId: string;
  group: TaskGroup;
  tasks: ConversationTaskHandoff[];
  agentById: ReadonlyMap<string, Agent>;
  visibleCount: number;
  onShowMore: (nextCount: number) => void;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  searching: boolean;
  hasMoreServerPages: boolean;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => Promise<unknown> | void;
  taskCues: ReadonlyMap<string, ActiveTaskCue>;
  groupPulse?: { kind: GroupPulseKind; nonce: number };
  groupCountEvent?: GroupCountEvent;
  prevVisibleIds: ReadonlySet<string>;
  liveVisibleIdsRef: MutableRefObject<Set<string>>;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const isSectionPresent = useIsPresent();
  const rawVisibleTasks = tasks.slice(0, visibleCount);
  // When a section is exiting because its last task moved to another open section's
  // rendered page, drop moved rows immediately so the target section is the sole layoutId owner.
  const visibleTasks = isSectionPresent
    ? rawVisibleTasks
    : rawVisibleTasks.filter((task) => !liveVisibleIdsRef.current.has(task.id));
  const remainingLoaded = Math.max(0, tasks.length - visibleTasks.length);
  const canLoadMoreFromServer = remainingLoaded === 0 && hasMoreServerPages && (group === "resolved" || tasks.length >= CHAT_TASKS_GROUP_PAGE_SIZE);
  const showGroupPagination = remainingLoaded > 0 || canLoadMoreFromServer;
  const isOpen = open || searching;

  // Detect fresh accordion expand (closed -> open) so visible rows cascade in cleanly.
  const prevOpenRef = useRef(isOpen);
  const justExpanded = isOpen && !prevOpenRef.current;
  useEffect(() => {
    prevOpenRef.current = isOpen;
  }, [isOpen]);

  const handleLoadMore = () => {
    onShowMore(visibleTasks.length + CHAT_TASKS_GROUP_PAGE_SIZE);
    if (remainingLoaded === 0 && hasMoreServerPages && !isFetchingNextPage) {
      void onFetchNextPage();
    }
  };

  return (
    <Collapsible open={isOpen} onOpenChange={onOpenChange} data-testid={`conversation-tasks-${group}`}>
      <CollapsibleTrigger
        data-group-pulse={!reducedMotion && groupPulse ? groupPulse.kind : undefined}
        className="chat-tasks-group-trigger group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        {!reducedMotion && groupPulse ? (
          <span
            key={`${groupPulse.kind}:${groupPulse.nonce}`}
            className="chat-tasks-group-pulse"
            data-group-pulse={groupPulse.kind}
            aria-hidden="true"
          />
        ) : null}
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate">{TASK_GROUP_LABELS[group]}</span>
          <AnimatedGroupCount
            group={group}
            value={tasks.length}
            showDelta={!isOpen || Boolean(groupPulse)}
            countEvent={groupCountEvent}
            timings={timings}
            reducedMotion={reducedMotion}
          />
        </span>
        <ChevronRight className="chat-tasks-chevron size-4 shrink-0 text-muted-foreground group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent forceMount>
        <AnimatePresence initial={false}>
          {isOpen ? (
            <motion.div
              key="content"
              initial={reducedMotion ? false : { height: 0, opacity: 0, overflow: "hidden" }}
              animate={{
                height: "auto",
                opacity: 1,
                transitionEnd: { overflow: "visible" },
              }}
              exit={
                reducedMotion
                  ? undefined
                  : {
                      height: 0,
                      opacity: 0,
                      overflow: "hidden",
                      transition: {
                        height: { duration: timings.accordionCloseDuration, ease: timings.easeStandard },
                        opacity: { duration: timings.accordionCloseFadeDuration, ease: timings.easeStandard },
                      },
                    }
              }
              transition={{
                height: { duration: timings.accordionOpenDuration, ease: timings.easeOutExpo },
                opacity: { duration: timings.accordionOpenFadeDuration, ease: timings.easeOutExpo },
              }}
              className="space-y-0.5 pt-0.5"
            >
              <AnimatePresence initial={justExpanded}>
                {visibleTasks.map((task, index) => (
                  <AnimatedTaskRow
                    key={task.id}
                    conversationIssueId={conversationIssueId}
                    task={task}
                    assigneeAgent={task.assigneeAgentId ? agentById.get(task.assigneeAgentId) ?? null : null}
                    cue={taskCues.get(task.id)}
                    wasVisibleOnPrevRender={prevVisibleIds.has(task.id)}
                    accordionStaggerIndex={justExpanded ? index : null}
                    liveVisibleIdsRef={liveVisibleIdsRef}
                    timings={timings}
                    reducedMotion={reducedMotion}
                  />
                ))}
              </AnimatePresence>
              {showGroupPagination && (
                <motion.div layout={reducedMotion ? false : "position"} transition={{ layout: timings.layoutSpring }} className="pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-full justify-start px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                    disabled={remainingLoaded === 0 && isFetchingNextPage}
                    data-testid={`conversation-tasks-${group}-load-more`}
                    onClick={handleLoadMore}
                  >
                    {remainingLoaded > 0
                      ? `Show more (${remainingLoaded}${hasMoreServerPages ? "+" : ""} remaining)`
                      : isFetchingNextPage ? "Loading…" : "Load more"}
                  </Button>
                </motion.div>
              )}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The task list is source-conversation scoped, independent of reassignment. */
export function CoordinatorConversationTasksPanel({ conversationIssueId, companyId: providedCompanyId }: {
  conversationIssueId: string;
  companyId?: string;
}) {
  const company = useOptionalCompany();
  const companyId = providedCompanyId ?? company?.selectedCompanyId ?? null;
  const tasks = useCoordinatorChatTaskHandoffs(conversationIssueId);
  const tasksView = useQueryView(tasks);
  const waiting = ["loading", "reconnecting"].includes(tasksView.kind);
  const hasAssignedAgents = useMemo(
    () => tasks.handoffs.some((task) => Boolean(task.assigneeAgentId)),
    [tasks.handoffs],
  );
  const agentById = useCompanyAgentMap(companyId, hasAssignedAgents);
  const reducedMotion = useChatTasksReducedMotion();
  const motionScale = useChatTasksMotionScale();
  const timings = useMemo(
    () => readChatTasksMotionTimings(motionScale, reducedMotion),
    [motionScale, reducedMotion],
  );

  const [query, setQuery] = useState("");
  const [openGroups, setOpenGroups] = useState<Record<TaskGroup, boolean>>(initialOpenGroups);
  const needle = query.trim().toLocaleLowerCase();
  const paginationQueryKey = `${conversationIssueId}:${needle}`;
  const [pagination, setPagination] = useState<{
    queryKey: string;
    counts: Partial<Record<TaskGroup, number>>;
  }>({ queryKey: paginationQueryKey, counts: {} });

  const groupVisibleCounts = useMemo(
    () => (pagination.queryKey === paginationQueryKey ? pagination.counts : {}),
    [pagination, paginationQueryKey],
  );

  const groups = useMemo(() => {
    const visible = tasks.handoffs
      .filter(task => matchesTaskSearch({ identifier: task.identifier ?? null, title: task.title }, needle))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return TASK_GROUPS.map(group => ({ group, tasks: visible.filter(task => (task.group ?? "working") === group) })).filter(entry => entry.tasks.length);
  }, [tasks.handoffs, needle]);

  // Track only task IDs actually rendered within each open group's current page so
  // paged-out cross-section moves keep their normal exit animation instead of disappearing.
  const currentVisibleIds = useMemo(() => {
    const set = new Set<string>();
    for (const entry of groups) {
      if (openGroups[entry.group] || Boolean(needle)) {
        const limit = groupVisibleCounts[entry.group] ?? CHAT_TASKS_GROUP_PAGE_SIZE;
        const pageEnd = Math.min(entry.tasks.length, limit);
        for (let i = 0; i < pageEnd; i++) {
          set.add(entry.tasks[i]!.id);
        }
      }
    }
    return set;
  }, [groups, openGroups, needle, groupVisibleCounts]);

  const liveVisibleIdsRef = useRef<Set<string>>(currentVisibleIds);
  liveVisibleIdsRef.current = currentVisibleIds;
  const prevVisibleIdsRef = useRef<Set<string>>(currentVisibleIds);
  const prevVisibleIds = prevVisibleIdsRef.current;

  useEffect(() => {
    prevVisibleIdsRef.current = currentVisibleIds;
  }, [currentVisibleIds]);

  // Detect live task arrivals, cross-section moves, in-place updates, and
  // collapsed-section landings to drive semantic sheen sweeps, bursts & pulses.
  // Historical items loaded from older server pages (createdAt <= newestCreatedAtMs)
  // are recorded silently without triggering arrival cues or header pulses.
  const snapshotRef = useRef<{
    scope: string;
    initialized: boolean;
    newestCreatedAtMs: number;
    byId: Map<string, TaskSnapshot>;
  }>({
    scope: conversationIssueId,
    initialized: false,
    newestCreatedAtMs: 0,
    byId: new Map(),
  });
  const cueNonceRef = useRef(0);
  const cueTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pulseTimersRef = useRef<Partial<Record<TaskGroup, ReturnType<typeof setTimeout>>>>({});
  const countEventTimersRef = useRef<Partial<Record<TaskGroup, ReturnType<typeof setTimeout>>>>({});
  const [taskCues, setTaskCues] = useState<Map<string, ActiveTaskCue>>(() => new Map());
  const [groupPulses, setGroupPulses] = useState<Partial<Record<TaskGroup, { kind: GroupPulseKind; nonce: number }>>>({});
  const [groupCountEvents, setGroupCountEvents] = useState<Partial<Record<TaskGroup, GroupCountEvent>>>({});

  useEffect(() => {
    const cueTimers = cueTimersRef.current;
    const pulseTimers = pulseTimersRef.current;
    const countTimers = countEventTimersRef.current;
    return () => {
      for (const timer of cueTimers.values()) clearTimeout(timer);
      cueTimers.clear();
      for (const timer of Object.values(pulseTimers)) {
        if (timer) clearTimeout(timer);
      }
      for (const timer of Object.values(countTimers)) {
        if (timer) clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    const tracker = snapshotRef.current;
    if (tracker.scope !== conversationIssueId) {
      tracker.scope = conversationIssueId;
      tracker.initialized = false;
      tracker.newestCreatedAtMs = 0;
      tracker.byId = new Map();
      setTaskCues(new Map());
      setGroupPulses({});
      setGroupCountEvents({});
    }
    if (waiting) return;

    const nextById = new Map<string, TaskSnapshot>();
    let maxCreatedAtMs = tracker.newestCreatedAtMs;
    for (const task of tasks.handoffs) {
      const group: TaskGroup = task.group ?? "working";
      const createdAtMs = Date.parse(task.createdAt) || 0;
      if (createdAtMs > maxCreatedAtMs) maxCreatedAtMs = createdAtMs;
      nextById.set(task.id, {
        group,
        status: task.status,
        title: task.title,
        identifier: task.identifier ?? null,
        updatedAt: task.updatedAt ?? task.createdAt,
        createdAtMs,
      });
    }

    if (tracker.initialized && !reducedMotion) {
      const newCues: Array<[string, TaskTransitionCue]> = [];
      const liveGroupDeltas: Partial<Record<TaskGroup, number>> = {};
      const visibleGroupDeltas: Partial<Record<TaskGroup, number>> = {};

      for (const [id, next] of nextById.entries()) {
        const prev = tracker.byId.get(id);
        const nextMatches = matchesTaskSearch(next, needle);
        if (!prev) {
          // Only treat unseen IDs newer than our observed watermark as live arrivals;
          // older IDs belong to historical pages fetched via pagination.
          if (next.createdAtMs > tracker.newestCreatedAtMs) {
            newCues.push([id, next.group === "waiting_on_you" ? "needs_you" : next.group === "resolved" ? "resolved" : "arrived"]);
            liveGroupDeltas[next.group] = (liveGroupDeltas[next.group] ?? 0) + 1;
            if (nextMatches) {
              visibleGroupDeltas[next.group] = (visibleGroupDeltas[next.group] ?? 0) + 1;
            }
          }
        } else if (prev.group !== next.group) {
          const prevMatches = matchesTaskSearch(prev, needle);
          liveGroupDeltas[prev.group] = (liveGroupDeltas[prev.group] ?? 0) - 1;
          liveGroupDeltas[next.group] = (liveGroupDeltas[next.group] ?? 0) + 1;
          if (prevMatches) {
            visibleGroupDeltas[prev.group] = (visibleGroupDeltas[prev.group] ?? 0) - 1;
          }
          if (nextMatches) {
            visibleGroupDeltas[next.group] = (visibleGroupDeltas[next.group] ?? 0) + 1;
          }
          if (next.group === "waiting_on_you") newCues.push([id, "needs_you"]);
          else if (next.group === "resolved") newCues.push([id, "resolved"]);
          else if (next.group === "working") newCues.push([id, "working"]);
          else newCues.push([id, "updated"]);
        } else if (prev.status !== next.status || prev.title !== next.title || prev.updatedAt !== next.updatedAt) {
          const prevMatches = matchesTaskSearch(prev, needle);
          if (prevMatches !== nextMatches) {
            visibleGroupDeltas[next.group] = (visibleGroupDeltas[next.group] ?? 0) + (nextMatches ? 1 : -1);
          }
          newCues.push([id, next.status === "done" && prev.status !== "done" ? "resolved" : "updated"]);
        }
      }

      // Account for live task removals so count pills pop smoothly downward.
      for (const [id, prev] of tracker.byId.entries()) {
        if (!nextById.has(id)) {
          liveGroupDeltas[prev.group] = (liveGroupDeltas[prev.group] ?? 0) - 1;
          if (matchesTaskSearch(prev, needle)) {
            visibleGroupDeltas[prev.group] = (visibleGroupDeltas[prev.group] ?? 0) - 1;
          }
        }
      }

      if (newCues.length > 0) {
        const clearDelay = timings.washMs + timings.cleanupBufferMs;
        setTaskCues((current) => {
          const updated = new Map(current);
          for (const [id, cue] of newCues) {
            cueNonceRef.current += 1;
            const nonce = cueNonceRef.current;
            updated.set(id, { cue, nonce });
            const existingTimer = cueTimersRef.current.get(id);
            if (existingTimer) clearTimeout(existingTimer);
            cueTimersRef.current.set(
              id,
              setTimeout(() => {
                cueTimersRef.current.delete(id);
                setTaskCues((latest) => {
                  const active = latest.get(id);
                  if (!active || active.nonce !== nonce) return latest;
                  const nextMap = new Map(latest);
                  nextMap.delete(id);
                  return nextMap;
                });
              }, clearDelay),
            );
          }
          return updated;
        });
      }

      // Pulse collapsed section headers and emit live count pop events only when
      // the displayed count actually changes.
      const newPulses: Array<[TaskGroup, GroupPulseKind]> = [];
      const newCountEvents: Array<[TaskGroup, number]> = [];
      for (const group of TASK_GROUPS) {
        const visibleDelta = visibleGroupDeltas[group] ?? 0;
        const liveDelta = liveGroupDeltas[group] ?? 0;
        if (visibleDelta !== 0) {
          newCountEvents.push([group, visibleDelta]);
        }
        if (liveDelta > 0 && !openGroups[group] && !needle) {
          const kind: GroupPulseKind =
            group === "resolved" ? "resolved" : group === "waiting_on_you" ? "needs_you" : "added";
          newPulses.push([group, kind]);
        }
      }

      const pulseClearDelay = timings.groupPulseMs + timings.cleanupBufferMs;
      if (newPulses.length > 0) {
        setGroupPulses((current) => {
          const updated = { ...current };
          for (const [group, kind] of newPulses) {
            cueNonceRef.current += 1;
            const nonce = cueNonceRef.current;
            updated[group] = { kind, nonce };
            const existingTimer = pulseTimersRef.current[group];
            if (existingTimer) clearTimeout(existingTimer);
            pulseTimersRef.current[group] = setTimeout(() => {
              delete pulseTimersRef.current[group];
              setGroupPulses((latest) => {
                if (!latest[group] || latest[group]!.nonce !== nonce) return latest;
                const copy = { ...latest };
                delete copy[group];
                return copy;
              });
            }, pulseClearDelay);
          }
          return updated;
        });
      }

      if (newCountEvents.length > 0) {
        setGroupCountEvents((current) => {
          const updated = { ...current };
          for (const [group, delta] of newCountEvents) {
            cueNonceRef.current += 1;
            const nonce = cueNonceRef.current;
            const parity: 0 | 1 = current[group]?.parity === 0 ? 1 : 0;
            updated[group] = { nonce, delta, tone: countFlashTone(group), parity };
            const existingTimer = countEventTimersRef.current[group];
            if (existingTimer) clearTimeout(existingTimer);
            countEventTimersRef.current[group] = setTimeout(() => {
              delete countEventTimersRef.current[group];
              setGroupCountEvents((latest) => {
                if (!latest[group] || latest[group]!.nonce !== nonce) return latest;
                const copy = { ...latest };
                delete copy[group];
                return copy;
              });
            }, pulseClearDelay);
          }
          return updated;
        });
      }
    }

    tracker.byId = nextById;
    tracker.newestCreatedAtMs = maxCreatedAtMs;
    tracker.initialized = true;
  }, [
    conversationIssueId,
    tasks.handoffs,
    waiting,
    reducedMotion,
    openGroups,
    needle,
    timings.washMs,
    timings.groupPulseMs,
    timings.cleanupBufferMs,
  ]);

  const emptyStateKey = !waiting && tasksView.kind !== "error" && !groups.length
    ? (needle ? "empty-search" : "empty-default")
    : null;

  return (
    <ChatTasksMotionTimingsContext.Provider value={timings}>
      <section
        className="space-y-3"
        aria-label="Tasks from this conversation"
        data-reduced-motion={reducedMotion ? "true" : undefined}
      >
        <div className="flex items-center justify-end gap-2">
          <ToolbarSearch expandable query={query} onQueryChange={setQuery} label="Search conversation tasks" placeholder="Search tasks or IDs…" />
          <ChatUpdateLevelMenu conversationIssueId={conversationIssueId} />
        </div>
        {waiting && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
        {(tasksView.kind === "error") && <div role="alert" className="space-y-2"><p className="text-sm">Tasks couldn’t load.</p><Button variant="outline" onClick={() => void tasks.refetch()}>Retry</Button></div>}
        <LayoutGroup id={`conversation-tasks-${conversationIssueId}`}>
          <div
            className={groups.length > 0 ? "space-y-5 pt-1" : undefined}
            data-testid={groups.length > 0 ? "conversation-tasks-groups" : undefined}
          >
            <AnimatePresence initial={false}>
              {groups.map(entry => (
                <motion.div
                  key={entry.group}
                  layout={reducedMotion ? false : "position"}
                  initial={reducedMotion ? false : { opacity: 0, height: 0, y: -timings.sectionEnterTravel, overflow: "hidden" }}
                  animate={{
                    opacity: 1,
                    height: "auto",
                    y: 0,
                    transitionEnd: { overflow: "visible" },
                  }}
                  exit={
                    reducedMotion
                      ? undefined
                      : {
                          opacity: 0,
                          height: 0,
                          marginTop: 0,
                          overflow: "hidden",
                          transition: {
                            height: { duration: timings.accordionCloseDuration, ease: timings.easeStandard },
                            marginTop: { duration: timings.accordionCloseDuration, ease: timings.easeStandard },
                            opacity: { duration: timings.accordionCloseFadeDuration, ease: timings.easeStandard },
                          },
                        }
                  }
                  transition={{
                    layout: timings.layoutSpring,
                    height: { duration: timings.accordionOpenDuration, ease: timings.easeOutExpo },
                    y: timings.rowEnterSpring,
                    opacity: { duration: timings.accordionOpenFadeDuration, ease: timings.easeOutExpo },
                  }}
                >
                  <TaskGroupSection
                    agentById={agentById}
                    conversationIssueId={conversationIssueId}
                    {...entry}
                    visibleCount={groupVisibleCounts[entry.group] ?? CHAT_TASKS_GROUP_PAGE_SIZE}
                    onShowMore={(nextCount) =>
                      setPagination((current) => ({
                        queryKey: paginationQueryKey,
                        counts: {
                          ...(current.queryKey === paginationQueryKey ? current.counts : {}),
                          [entry.group]: nextCount,
                        },
                      }))
                    }
                    open={openGroups[entry.group]}
                    onOpenChange={(next) => setOpenGroups((current) => ({ ...current, [entry.group]: next }))}
                    searching={!!needle}
                    hasMoreServerPages={!!tasks.hasNextPage}
                    isFetchingNextPage={!!tasks.isFetchingNextPage}
                    onFetchNextPage={tasks.fetchNextPage}
                    taskCues={taskCues}
                    groupPulse={groupPulses[entry.group]}
                    groupCountEvent={groupCountEvents[entry.group]}
                    prevVisibleIds={prevVisibleIds}
                    liveVisibleIdsRef={liveVisibleIdsRef}
                    timings={timings}
                    reducedMotion={reducedMotion}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </LayoutGroup>
        <AnimatePresence mode="wait" initial={false}>
          {emptyStateKey ? (
            <motion.p
              key={emptyStateKey}
              initial={reducedMotion ? false : { opacity: 0, y: timings.rowTravel, scale: timings.emptyScale }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: -timings.sectionEnterTravel, scale: timings.emptyScale }}
              transition={timings.rowEnterSpring}
              className="py-4 text-sm text-muted-foreground"
            >
              {needle ? "No loaded tasks match this search." : "Tasks created from this conversation will appear here."}
            </motion.p>
          ) : null}
        </AnimatePresence>
        {tasks.hasNextPage && <Button variant="outline" disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? "Loading…" : "Load more tasks"}</Button>}
      </section>
    </ChatTasksMotionTimingsContext.Provider>
  );
}
