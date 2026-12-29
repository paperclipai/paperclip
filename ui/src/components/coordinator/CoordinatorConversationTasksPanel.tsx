import { useQueryView } from "@/components/QueryView";
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { AnimatePresence, LayoutGroup, motion, useIsPresent } from "motion/react";
import { ChevronRight } from "lucide-react";
import { TASK_GROUPS, TASK_GROUP_LABELS, type ConversationTaskHandoff, type TaskGroup } from "@paperclipai/shared";
import { ChatUpdateLevelMenu } from "./ChatUpdateLevelMenu";
import { useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";
import {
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
  updatedAt: string;
}

interface ActiveTaskCue {
  cue: TaskTransitionCue;
  nonce: number;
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
 * subtle floating `+N` delta on increments.
 */
function AnimatedGroupCount({
  group,
  value,
  showDelta,
  timings,
  reducedMotion,
}: {
  group: TaskGroup;
  value: number;
  showDelta: boolean;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const prevRef = useRef(value);
  const directionRef = useRef(1);
  const popNonceRef = useRef(0);
  const [pop, setPop] = useState<{ nonce: number; delta: number; tone: "resolved" | "needs_you" | "working" } | null>(null);

  if (prevRef.current !== value) {
    directionRef.current = value > prevRef.current ? 1 : -1;
  }

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = value;
    if (reducedMotion || prev === value) return;
    const delta = value - prev;
    popNonceRef.current += 1;
    const nonce = popNonceRef.current;
    setPop({ nonce, delta, tone: countFlashTone(group) });
    const clearDelay = Math.max(timings.groupPulseMs + 140, 320);
    const timer = setTimeout(() => {
      setPop((current) => (current?.nonce === nonce ? null : current));
    }, clearDelay);
    return () => clearTimeout(timer);
  }, [group, value, reducedMotion, timings.groupPulseMs]);

  if (reducedMotion) {
    return <span className="font-normal tabular-nums">{value}</span>;
  }

  const direction = directionRef.current;
  const deltaTone = group === "resolved" ? "resolved" : group === "waiting_on_you" ? "needs_you" : "added";

  return (
    <motion.span
      key={pop ? `pill-${pop.nonce}` : "pill-idle"}
      animate={pop ? { scale: [1, pop.delta > 0 ? 1.24 : 0.9, 0.97, 1] } : { scale: 1 }}
      transition={pop ? { duration: Math.max(timings.countDuration * 1.25, 0.22), ease: timings.easeOutExpo } : { duration: 0 }}
      data-count-flash={pop && pop.delta > 0 ? pop.tone : undefined}
      className="chat-tasks-count-pill inline-flex items-center font-normal tabular-nums leading-5"
    >
      <span
        className="relative inline-grid overflow-hidden leading-5"
        data-animated-count="true"
      >
        <AnimatePresence initial={false} mode="popLayout" custom={direction}>
          <motion.span
            key={value}
            custom={direction}
            variants={{
              enter: (dir: number) => ({ y: dir * timings.countTravel, opacity: 0, scale: 0.84 }),
              center: { y: 0, opacity: 1, scale: 1 },
              exit: (dir: number) => ({ y: -dir * timings.countTravel, opacity: 0, scale: 0.84 }),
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
      {showDelta && pop && pop.delta > 0 ? (
        <span
          key={`delta-${pop.nonce}`}
          className="chat-tasks-count-delta"
          data-tone={deltaTone}
          aria-hidden="true"
        >
          +{pop.delta}
        </span>
      ) : null}
    </motion.span>
  );
}

/**
 * Animated row wrapper supporting:
 * - Fluid spring shared-element FLIP (`layoutId`) across open sections without double-ghosting
 * - In-section spring vertical reorder FLIP (`layout="position"`)
 * - Tactile arrival spring + subtle micro-overshoot settle + specular semantic sheen sweep
 * - Smooth staggered cascade when expanding a collapsed accordion
 * - Accessible inert non-interactive clone while exiting/filtering out
 */
function AnimatedTaskRow({
  conversationIssueId,
  task,
  cue,
  wasVisibleOnPrevRender,
  accordionStaggerIndex,
  liveVisibleIdsRef,
  timings,
  reducedMotion,
}: {
  conversationIssueId: string;
  task: ConversationTaskHandoff;
  cue?: ActiveTaskCue;
  wasVisibleOnPrevRender: boolean;
  accordionStaggerIndex: number | null;
  liveVisibleIdsRef: MutableRefObject<Set<string>>;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const isPresent = useIsPresent();
  const isMovingToOpenSection = !isPresent && liveVisibleIdsRef.current.has(task.id);
  const layoutId = reducedMotion || isMovingToOpenSection ? undefined : `chat-task-row-${conversationIssueId}-${task.id}`;
  const staggerDelay =
    !reducedMotion && accordionStaggerIndex !== null
      ? Math.min(accordionStaggerIndex, MAX_ACCORDION_STAGGER_INDEX) * timings.staggerSeconds
      : 0;

  const rowVariants = {
    enter: {
      opacity: 0,
      height: 0,
      y: -timings.rowTravel,
      scale: 0.965,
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
      y: -timings.rowTravel * 0.75,
      scale: 0.975,
    },
    present: {
      opacity: 1,
      height: "auto",
      y: 0,
      scale: 1,
      transitionEnd: { overflow: "visible" as const },
    },
    exit: () => {
      // Cross-section move to another open section: unmount source slot immediately
      // at full opacity so the target layoutId performs a solid, zero-ghost FLIP glide.
      if (reducedMotion || liveVisibleIdsRef.current.has(task.id)) {
        return { opacity: 1, transition: { duration: 0 } };
      }
      return {
        opacity: 0,
        height: 0,
        y: -timings.rowTravel * 0.55,
        scale: 0.97,
        overflow: "hidden" as const,
        transition: {
          height: { duration: timings.rowExitDuration, ease: timings.easeStandard },
          opacity: { duration: timings.rowExitDuration * 0.8, ease: timings.easeStandard },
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

  const cuePulseScale =
    !reducedMotion && cue && (cue.cue === "resolved" || cue.cue === "needs_you" || cue.cue === "arrived");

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
          duration: timings.rowEnterDuration * 0.8,
          delay: staggerDelay,
          ease: timings.easeOutExpo,
        },
      }}
      className="chat-tasks-row"
      data-task-row-id={task.id}
      data-task-cue={!reducedMotion && cue ? cue.cue : undefined}
    >
      <motion.div
        key={cuePulseScale ? `settle-${cue.nonce}` : "settle-idle"}
        animate={cuePulseScale ? { scale: [0.985, 1.014, 1] } : { scale: 1 }}
        transition={
          cuePulseScale
            ? { duration: Math.max(timings.rowEnterDuration * 1.15, 0.24), ease: timings.easeOutExpo }
            : { duration: 0 }
        }
      >
        <CoordinatorCreatedTaskLink
          task={task}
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
  open,
  onOpenChange,
  searching,
  queryKey,
  hasMoreServerPages,
  isFetchingNextPage,
  onFetchNextPage,
  taskCues,
  groupPulse,
  prevVisibleIds,
  liveVisibleIdsRef,
  timings,
  reducedMotion,
}: {
  conversationIssueId: string;
  group: TaskGroup;
  tasks: ConversationTaskHandoff[];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  searching: boolean;
  queryKey: string;
  hasMoreServerPages: boolean;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => Promise<unknown> | void;
  taskCues: ReadonlyMap<string, ActiveTaskCue>;
  groupPulse?: { kind: GroupPulseKind; nonce: number };
  prevVisibleIds: ReadonlySet<string>;
  liveVisibleIdsRef: MutableRefObject<Set<string>>;
  timings: ChatTasksMotionTimings;
  reducedMotion: boolean;
}) {
  const isSectionPresent = useIsPresent();
  const [pagination, setPagination] = useState({ queryKey, visibleCount: CHAT_TASKS_GROUP_PAGE_SIZE });
  const visibleCount = pagination.queryKey === queryKey ? pagination.visibleCount : CHAT_TASKS_GROUP_PAGE_SIZE;
  const rawVisibleTasks = tasks.slice(0, visibleCount);
  // When a section is exiting because its last task moved to another open section,
  // drop moved rows immediately so the target section is the sole layoutId owner.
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
    setPagination({ queryKey, visibleCount: visibleTasks.length + CHAT_TASKS_GROUP_PAGE_SIZE });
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
                        opacity: { duration: timings.accordionCloseDuration * 0.8, ease: timings.easeStandard },
                      },
                    }
              }
              transition={{
                height: { duration: timings.accordionOpenDuration, ease: timings.easeOutExpo },
                opacity: { duration: timings.accordionOpenDuration * 0.85, ease: timings.easeOutExpo },
              }}
              className="space-y-0.5 pt-0.5"
            >
              <AnimatePresence initial={justExpanded}>
                {visibleTasks.map((task, index) => (
                  <AnimatedTaskRow
                    key={task.id}
                    conversationIssueId={conversationIssueId}
                    task={task}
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
export function CoordinatorConversationTasksPanel({ conversationIssueId }: { conversationIssueId: string }) {
  const tasks = useCoordinatorChatTaskHandoffs(conversationIssueId);
  const tasksView = useQueryView(tasks);
  const waiting = ["loading", "reconnecting"].includes(tasksView.kind);
  const reducedMotion = useChatTasksReducedMotion();
  const motionScale = useChatTasksMotionScale();
  const timings = useMemo(
    () => readChatTasksMotionTimings(motionScale, reducedMotion),
    [motionScale, reducedMotion],
  );

  const [query, setQuery] = useState("");
  const [openGroups, setOpenGroups] = useState<Record<TaskGroup, boolean>>(initialOpenGroups);
  const needle = query.trim().toLocaleLowerCase();

  const groups = useMemo(() => {
    const visible = tasks.handoffs
      .filter(task => !needle || `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return TASK_GROUPS.map(group => ({ group, tasks: visible.filter(task => (task.group ?? "working") === group) })).filter(entry => entry.tasks.length);
  }, [tasks.handoffs, needle]);

  // Track which task IDs are currently visible in expanded sections so
  // cross-section layoutId moves glide cleanly without duplicate exit ghosts.
  const currentVisibleIds = useMemo(() => {
    const set = new Set<string>();
    for (const entry of groups) {
      if (openGroups[entry.group] || Boolean(needle)) {
        for (const task of entry.tasks) set.add(task.id);
      }
    }
    return set;
  }, [groups, openGroups, needle]);

  const liveVisibleIdsRef = useRef<Set<string>>(currentVisibleIds);
  liveVisibleIdsRef.current = currentVisibleIds;
  const prevVisibleIdsRef = useRef<Set<string>>(currentVisibleIds);
  const prevVisibleIds = prevVisibleIdsRef.current;

  useEffect(() => {
    prevVisibleIdsRef.current = currentVisibleIds;
  }, [currentVisibleIds]);

  // Detect live task arrivals, cross-section moves, in-place updates, and
  // collapsed-section landings to drive semantic sheen sweeps, bursts & pulses.
  const snapshotRef = useRef<{
    scope: string;
    initialized: boolean;
    byId: Map<string, TaskSnapshot>;
    counts: Partial<Record<TaskGroup, number>>;
  }>({
    scope: conversationIssueId,
    initialized: false,
    byId: new Map(),
    counts: {},
  });
  const cueNonceRef = useRef(0);
  const cueTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pulseTimersRef = useRef<Partial<Record<TaskGroup, ReturnType<typeof setTimeout>>>>({});
  const [taskCues, setTaskCues] = useState<Map<string, ActiveTaskCue>>(() => new Map());
  const [groupPulses, setGroupPulses] = useState<Partial<Record<TaskGroup, { kind: GroupPulseKind; nonce: number }>>>({});

  useEffect(() => {
    const cueTimers = cueTimersRef.current;
    const pulseTimers = pulseTimersRef.current;
    return () => {
      for (const timer of cueTimers.values()) clearTimeout(timer);
      cueTimers.clear();
      for (const timer of Object.values(pulseTimers)) {
        if (timer) clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    const tracker = snapshotRef.current;
    if (tracker.scope !== conversationIssueId) {
      tracker.scope = conversationIssueId;
      tracker.initialized = false;
      tracker.byId = new Map();
      tracker.counts = {};
      setTaskCues(new Map());
      setGroupPulses({});
    }
    if (waiting) return;

    const nextById = new Map<string, TaskSnapshot>();
    const nextCounts: Partial<Record<TaskGroup, number>> = {};
    for (const task of tasks.handoffs) {
      const group: TaskGroup = task.group ?? "working";
      nextCounts[group] = (nextCounts[group] ?? 0) + 1;
      nextById.set(task.id, {
        group,
        status: task.status,
        title: task.title,
        updatedAt: task.updatedAt ?? task.createdAt,
      });
    }

    if (tracker.initialized && !reducedMotion) {
      const newCues: Array<[string, TaskTransitionCue]> = [];
      for (const [id, next] of nextById.entries()) {
        const prev = tracker.byId.get(id);
        if (!prev) {
          newCues.push([id, next.group === "waiting_on_you" ? "needs_you" : next.group === "resolved" ? "resolved" : "arrived"]);
        } else if (prev.group !== next.group) {
          if (next.group === "waiting_on_you") newCues.push([id, "needs_you"]);
          else if (next.group === "resolved") newCues.push([id, "resolved"]);
          else if (next.group === "working") newCues.push([id, "working"]);
          else newCues.push([id, "updated"]);
        } else if (prev.status !== next.status || prev.title !== next.title || prev.updatedAt !== next.updatedAt) {
          newCues.push([id, next.status === "done" && prev.status !== "done" ? "resolved" : "updated"]);
        }
      }

      if (newCues.length > 0) {
        const clearDelay = Math.max(timings.washMs + 160, 300);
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

      // Pulse a collapsed section header when tasks land inside it.
      const newPulses: Array<[TaskGroup, GroupPulseKind]> = [];
      for (const group of TASK_GROUPS) {
        const prevCount = tracker.counts[group] ?? 0;
        const nextCount = nextCounts[group] ?? 0;
        if (nextCount > prevCount && !openGroups[group] && !needle) {
          const kind: GroupPulseKind =
            group === "resolved" ? "resolved" : group === "waiting_on_you" ? "needs_you" : "added";
          newPulses.push([group, kind]);
        }
      }
      if (newPulses.length > 0) {
        const pulseClearDelay = Math.max(timings.groupPulseMs + 160, 300);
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
    }

    tracker.byId = nextById;
    tracker.counts = nextCounts;
    tracker.initialized = true;
  }, [conversationIssueId, tasks.handoffs, waiting, reducedMotion, openGroups, needle, timings.washMs, timings.groupPulseMs]);

  const emptyStateKey = !waiting && tasksView.kind !== "error" && !groups.length
    ? (needle ? "empty-search" : "empty-default")
    : null;

  return (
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
                initial={reducedMotion ? false : { opacity: 0, height: 0, y: -timings.rowTravel * 0.5, overflow: "hidden" }}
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
                          opacity: { duration: timings.accordionCloseDuration * 0.78, ease: timings.easeStandard },
                        },
                      }
                }
                transition={{
                  layout: timings.layoutSpring,
                  height: { duration: timings.accordionOpenDuration, ease: timings.easeOutExpo },
                  y: timings.rowEnterSpring,
                  opacity: { duration: timings.accordionOpenDuration * 0.85, ease: timings.easeOutExpo },
                }}
              >
                <TaskGroupSection
                  conversationIssueId={conversationIssueId}
                  {...entry}
                  open={openGroups[entry.group]}
                  onOpenChange={(next) => setOpenGroups((current) => ({ ...current, [entry.group]: next }))}
                  searching={!!needle}
                  queryKey={`${conversationIssueId}:${needle}`}
                  hasMoreServerPages={!!tasks.hasNextPage}
                  isFetchingNextPage={!!tasks.isFetchingNextPage}
                  onFetchNextPage={tasks.fetchNextPage}
                  taskCues={taskCues}
                  groupPulse={groupPulses[entry.group]}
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
            initial={reducedMotion ? false : { opacity: 0, y: timings.rowTravel, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: -timings.rowTravel * 0.5, scale: 0.985 }}
            transition={timings.rowEnterSpring}
            className="py-4 text-sm text-muted-foreground"
          >
            {needle ? "No loaded tasks match this search." : "Tasks created from this conversation will appear here."}
          </motion.p>
        ) : null}
      </AnimatePresence>
      {tasks.hasNextPage && <Button variant="outline" disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? "Loading…" : "Load more tasks"}</Button>}
    </section>
  );
}
