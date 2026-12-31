import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import {
  ArrowLeft,
  ChevronRight,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type { ConversationTaskHandoff, TaskGroup } from "@paperclipai/shared";
import { CoordinatorConversationTasksPanel } from "@/components/coordinator/CoordinatorConversationTasksPanel";
import { ChatTasksMotionScaleContext } from "@/components/coordinator/chat-tasks-motion";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { SidePanelFrame } from "@/components/side-panel/SidePanelFrame";
import { StatusIcon } from "@/components/StatusIcon";
import { TaskChatBubble } from "@/components/task-chat/TaskChatBubble";
import { Button } from "@/components/ui/button";
import { TaskPanelPeekContext, type TaskPanelPeek, type TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { cn } from "@/lib/utils";
import {
  STORY_USER_ID,
  NEW_TASK_TITLES,
  createInitialTasks,
  fixtureStore,
  installTasksPanelFixtures,
  minutesAgoIso,
} from "../../support/chat-tasks-motion-fixtures";

const PANEL_WIDTH_PX = 352;

type SpeedOption = { label: string; scale: number };
const SPEED_OPTIONS: SpeedOption[] = [
  { label: "1x", scale: 1 },
  { label: "0.5x", scale: 2 },
  { label: "0.25x", scale: 4 },
];

interface MotionStageProps {
  conversationId: string;
  title: string;
  subtitle: string;
  initialTasks?: () => ConversationTaskHandoff[];
  initialPanelOpen?: boolean;
  forceReducedMotion?: boolean;
  mode?: "playground" | "cross-section" | "sections" | "arrival-filter" | "in-place" | "panel-shell" | "reduced-motion";
}

function TasksPanelMotionStage({
  conversationId,
  title,
  subtitle,
  initialTasks = createInitialTasks,
  initialPanelOpen = true,
  forceReducedMotion = false,
  mode = "playground",
}: MotionStageProps) {
  const queryClient = useQueryClient();
  const [tasks, setTasks] = useState<ConversationTaskHandoff[]>(() => initialTasks());
  const [panelOpen, setPanelOpen] = useState(initialPanelOpen);
  const [speedScale, setSpeedScale] = useState<number>(1);
  const [reducedMotion, setReducedMotion] = useState<boolean>(forceReducedMotion);
  const [autoPlay, setAutoPlay] = useState(false);
  const [autoStepIndex, setAutoStepIndex] = useState(0);
  const [lastEvent, setLastEvent] = useState<string>("Ready — trigger any transition or start Auto-Play");
  const [drilledTask, setDrilledTask] = useState<ConversationTaskHandoff | null>(null);
  const [drillReturnCount, setDrillReturnCount] = useState(0);
  const nextIdCounterRef = useRef(415);
  const panelContainerRef = useRef<HTMLDivElement | null>(null);

  const commitTasks = useCallback(
    (updater: (prev: ConversationTaskHandoff[]) => ConversationTaskHandoff[], note: string) => {
      setTasks((prev) => {
        const next = updater(prev);
        fixtureStore.set(conversationId, next);
        queryClient.setQueryData(["issues", "chat-handoffs", conversationId, STORY_USER_ID], {
          pages: [{ items: next, nextCursor: null }],
          pageParams: [null],
        });
        return next;
      });
      setLastEvent(note);
    },
    [conversationId, queryClient],
  );

  // Sync initial dataset into fixture store & React Query cache on mount.
  useEffect(() => {
    fixtureStore.set(conversationId, tasks);
    queryClient.setQueryData(["issues", "chat-handoffs", conversationId, STORY_USER_ID], {
      pages: [{ items: tasks, nextCursor: null }],
      pageParams: [null],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  const setSearchQueryProgrammatically = useCallback((value: string) => {
    const root = panelContainerRef.current;
    if (!root) return;
    const trigger = root.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const searchBox = root.querySelector<HTMLElement>("[data-toolbar-search]");
    if (value && searchBox?.getAttribute("data-expanded") !== "true") {
      trigger?.click();
    }
    const input = root.querySelector<HTMLInputElement>('input[aria-label="Search conversation tasks"]');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (!value) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
    setLastEvent(value ? `Filtered tasks by “${value}”` : "Cleared task search filter");
  }, []);

  const addTask = useCallback(
    (group: TaskGroup) => {
      const num = nextIdCounterRef.current++;
      const label = NEW_TASK_TITLES[(num - 415) % NEW_TASK_TITLES.length]!;
      const nowIso = new Date().toISOString();
      const status =
        group === "waiting_on_you"
          ? "in_review"
          : group === "resolved"
            ? "done"
            : group === "not_started"
              ? "backlog"
              : "in_progress";
      const created: ConversationTaskHandoff = {
        id: `task-live-${num}`,
        issueId: `task-live-${num}`,
        identifier: `PAP-${num}`,
        title: label,
        status,
        group,
        groupReason: group === "waiting_on_you" ? "Needs your decision" : "Running",
        sourceRunId: null,
        suggestionInteractionId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      commitTasks((prev) => [created, ...prev], `Arrived: ${created.identifier} in ${group.replaceAll("_", " ")}`);
    },
    [commitTasks],
  );

  const moveWorkingToNeedsYou = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => (t.group ?? "working") === "working");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "waiting_on_you",
              status: "in_review",
              groupReason: "Ready for your review",
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Moved Working → Waiting on you (FLIP glide + attention wash)");
  }, [commitTasks]);

  const moveNeedsYouToWorking = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => t.group === "waiting_on_you");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "working",
              status: "in_progress",
              groupReason: "Running",
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Moved Waiting on you → Working (FLIP glide + active wash)");
  }, [commitTasks]);

  const moveWorkingToResolved = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => (t.group ?? "working") === "working");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "resolved",
              status: "done",
              groupReason: "Done",
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Moved Working → Resolved (FLIP or collapsed-header completion pulse)");
  }, [commitTasks]);

  const reopenResolvedToWorking = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => t.group === "resolved");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "working",
              status: "in_progress",
              groupReason: "Running",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Reopened Resolved → Working (glides back into active work)");
  }, [commitTasks]);

  const moveNotStartedToWorking = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => t.group === "not_started");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "working",
              status: "in_progress",
              groupReason: "Running",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Started Not started → Working (section collapse if last item)");
  }, [commitTasks]);

  const markWorkingBlocked = useCallback(() => {
    commitTasks((prev) => {
      const target = prev.find((t) => (t.group ?? "working") === "working");
      if (!target) return prev;
      return prev.map((t) =>
        t.id === target.id
          ? {
              ...t,
              group: "waiting_on_you",
              status: "blocked",
              groupReason: "Blocked",
              updatedAt: new Date().toISOString(),
            }
          : t,
      );
    }, "Marked task Blocked → moved to Waiting on you");
  }, [commitTasks]);

  const burstMultiTaskMove = useCallback(() => {
    commitTasks((prev) => {
      const nowIso = new Date().toISOString();
      let promoted = false;
      let resolved = false;
      let resumed = false;
      return prev.map((t) => {
        if (!promoted && (t.group ?? "working") === "working") {
          promoted = true;
          return { ...t, group: "waiting_on_you", status: "in_review", updatedAt: nowIso };
        }
        if (!resolved && (t.group ?? "working") === "working") {
          resolved = true;
          return { ...t, group: "resolved", status: "done", updatedAt: nowIso };
        }
        if (!resumed && t.group === "waiting_on_you") {
          resumed = true;
          return { ...t, group: "working", status: "in_progress", updatedAt: nowIso };
        }
        return t;
      });
    }, "Burst move: 3 tasks transitioned simultaneously across sections");
  }, [commitTasks]);

  const toggleEmptyNeedsYou = useCallback(() => {
    commitTasks((prev) => {
      const hasWaiting = prev.some((t) => t.group === "waiting_on_you");
      const nowIso = new Date().toISOString();
      if (hasWaiting) {
        return prev.map((t) =>
          t.group === "waiting_on_you"
            ? { ...t, group: "working", status: "in_progress", updatedAt: nowIso }
            : t,
        );
      }
      const firstWorking = prev.find((t) => (t.group ?? "working") === "working");
      if (!firstWorking) return prev;
      return prev.map((t) =>
        t.id === firstWorking.id
          ? { ...t, group: "waiting_on_you", status: "in_review", updatedAt: nowIso }
          : t,
      );
    }, "Toggled Waiting on you empty ↔ populated (section appear/disappear)");
  }, [commitTasks]);

  const cycleInPlaceStatus = useCallback(() => {
    const cycle: ConversationTaskHandoff["status"][] = ["todo", "in_progress", "in_review", "blocked", "done"];
    commitTasks((prev) => {
      const target = prev.find((t) => (t.group ?? "working") === "working") ?? prev[0];
      if (!target) return prev;
      const nextStatus = cycle[(cycle.indexOf(target.status) + 1) % cycle.length]!;
      return prev.map((t) =>
        t.id === target.id
          ? { ...t, status: nextStatus, updatedAt: new Date().toISOString() }
          : t,
      );
    }, "In-place status icon morph (cross-scale + completion pop on done)");
  }, [commitTasks]);

  const updateTitleInPlace = useCallback(() => {
    const suffixes = ["· running tests", "· verifying staging", "· polishing edge cases", "· ready for review"];
    commitTasks((prev) => {
      const target = prev.find((t) => (t.group ?? "working") === "working") ?? prev[0];
      if (!target) return prev;
      const baseTitle = target.title.split(" · ")[0]!;
      const currentSuffix = target.title.includes(" · ") ? `· ${target.title.split(" · ")[1]}` : "";
      const nextSuffix = suffixes[(suffixes.indexOf(currentSuffix) + 1) % suffixes.length]!;
      return prev.map((t) =>
        t.id === target.id
          ? { ...t, title: `${baseTitle} ${nextSuffix}`, updatedAt: new Date().toISOString() }
          : t,
      );
    }, "In-place title & timestamp update");
  }, [commitTasks]);

  const reorderWithinWorking = useCallback(() => {
    commitTasks((prev) => {
      const working = prev
        .filter((t) => (t.group ?? "working") === "working")
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      if (working.length < 2) return prev;
      const bottomTask = working[working.length - 1]!;
      const newestTime = Math.max(...working.map((t) => new Date(t.createdAt).getTime()));
      const bumpedIso = new Date(newestTime + 60_000).toISOString();
      return prev.map((t) =>
        t.id === bottomTask.id ? { ...t, createdAt: bumpedIso, updatedAt: new Date().toISOString() } : t,
      );
    }, "Reordered within Working: bumped bottom task smoothly to top");
  }, [commitTasks]);

  const removeLastTask = useCallback(() => {
    commitTasks((prev) => {
      const candidate = prev.find((t) => (t.group ?? "working") === "working") ?? prev[prev.length - 1];
      if (!candidate) return prev;
      return prev.filter((t) => t.id !== candidate.id);
    }, "Removed task (smooth collapse + fade exit)");
  }, [commitTasks]);

  const celebrateResolveOpen = useCallback(() => {
    const resolvedSection = panelContainerRef.current?.querySelector<HTMLElement>(
      '[data-testid="conversation-tasks-resolved"]',
    );
    const resolvedTrigger = resolvedSection?.querySelector<HTMLButtonElement>("button");
    const isResolvedOpen = resolvedTrigger?.getAttribute("data-state") === "open";
    if (!isResolvedOpen) {
      resolvedTrigger?.click();
      window.setTimeout(() => {
        moveWorkingToResolved();
      }, Math.round(320 * speedScale));
    } else {
      moveWorkingToResolved();
    }
    setLastEvent("Celebrating completion: Working → Open Resolved (FLIP spring + check micro-burst + emerald sweep)");
  }, [moveWorkingToResolved, speedScale]);

  const toggleSectionAccordion = useCallback((group: TaskGroup) => {
    const trigger = panelContainerRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="conversation-tasks-${group}"] button`,
    );
    trigger?.click();
    setLastEvent(`Toggled ${group.replaceAll("_", " ")} accordion`);
  }, []);

  const resetAll = useCallback(() => {
    setAutoPlay(false);
    setAutoStepIndex(0);
    setDrilledTask(null);
    setPanelOpen(true);
    setSearchQueryProgrammatically("");
    const fresh = initialTasks();
    commitTasks(() => fresh, "Reset to initial state");
  }, [commitTasks, initialTasks, setSearchQueryProgrammatically]);

  // Curated auto-play lifecycle choreography.
  const lifecycleSteps = useMemo(
    () => [
      { label: "1. New task arrives in Working", run: () => addTask("working") },
      { label: "2. Working → Waiting on you", run: moveWorkingToNeedsYou },
      { label: "3. Reorder bottom task to top of Working", run: reorderWithinWorking },
      { label: "4. In-place status icon morph", run: cycleInPlaceStatus },
      { label: "5. Waiting on you → Working", run: moveNeedsYouToWorking },
      { label: "6. Expand Resolved accordion", run: () => toggleSectionAccordion("resolved") },
      { label: "7. Working → Resolved (cross-section FLIP)", run: moveWorkingToResolved },
      { label: "8. Reopen Resolved → Working", run: reopenResolvedToWorking },
      { label: "9. Collapse Resolved & pulse on next completion", run: () => toggleSectionAccordion("resolved") },
      { label: "10. Working → Collapsed Resolved (header pulse)", run: moveWorkingToResolved },
      { label: "11. Burst multi-task move", run: burstMultiTaskMove },
      { label: "12. Reset cycle", run: () => commitTasks(() => initialTasks(), "Auto-play cycle complete — resetting") },
    ],
    [
      addTask,
      burstMultiTaskMove,
      commitTasks,
      cycleInPlaceStatus,
      initialTasks,
      moveNeedsYouToWorking,
      moveWorkingToNeedsYou,
      moveWorkingToResolved,
      reopenResolvedToWorking,
      reorderWithinWorking,
      toggleSectionAccordion,
    ],
  );

  useEffect(() => {
    if (!autoPlay) return;
    const stepMs = Math.round(1450 * speedScale);
    const timer = window.setInterval(() => {
      setAutoStepIndex((idx) => {
        const step = lifecycleSteps[idx % lifecycleSteps.length]!;
        step.run();
        return (idx + 1) % lifecycleSteps.length;
      });
    }, stepMs);
    return () => window.clearInterval(timer);
  }, [autoPlay, lifecycleSteps, speedScale]);

  const taskPeek = useMemo<TaskPanelPeek>(
    () => ({
      opensOnClick: true,
      currentTaskRefs: [],
      isOpen: (ref) => drilledTask?.identifier === ref || drilledTask?.issueId === ref,
      open: (target: TaskPanelPeekTarget) => {
        const match = tasks.find(
          (t) => t.identifier === target.taskRef || t.issueId === target.taskRef || t.id === target.taskRef,
        );
        if (match) {
          setDrilledTask(match);
          setLastEvent(`Drilled into ${match.identifier ?? match.id} inside right panel`);
        }
      },
    }),
    [drilledTask, tasks],
  );

  const handleCloseDrilledTask = useCallback(() => {
    setDrilledTask(null);
    setDrillReturnCount((c) => c + 1);
    setLastEvent("Returned from task detail to conversation tasks list");
  }, []);

  const handleRowClickCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>("a.coordinator-created-task");
      if (!anchor) return;
      event.preventDefault();
      const href = anchor.getAttribute("href") ?? "";
      const ref = href.split("/").pop() ?? "";
      taskPeek.open({ taskRef: ref, title: anchor.textContent ?? undefined });
    },
    [taskPeek],
  );

  const stageStyle = useMemo(
    () => ({ "--chat-tasks-motion-scale": String(reducedMotion ? 0 : speedScale) }) as CSSProperties,
    [reducedMotion, speedScale],
  );

  const waitingCount = tasks.filter((t) => t.group === "waiting_on_you").length;

  return (
    <MotionConfig reducedMotion={reducedMotion ? "always" : "user"}>
      <ChatTasksMotionScaleContext.Provider value={reducedMotion ? 0 : speedScale}>
        <CoordinatorPresentation.Provider value>
          <div
            style={stageStyle}
            data-reduced-motion={reducedMotion ? "true" : undefined}
            className="coordinator-workspace flex h-dvh min-h-140 w-full overflow-hidden bg-background text-foreground"
          >
            {/* Left column: control deck + realistic chat context */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-5">
                <div className="min-w-0">
                  <h1 className="truncate text-sm font-semibold">{title}</h1>
                  <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <div className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5">
                    {SPEED_OPTIONS.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => setSpeedScale(opt.scale)}
                        className={cn(
                          "rounded px-2 py-1 text-xs font-medium transition-colors",
                          speedScale === opt.scale
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={reducedMotion ? "secondary" : "outline"}
                    onClick={() => setReducedMotion((v) => !v)}
                    aria-pressed={reducedMotion}
                  >
                    {reducedMotion ? "Reduced motion: ON" : "Reduced motion"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={panelOpen ? "secondary" : "outline"}
                    onClick={() => {
                      setPanelOpen((v) => !v);
                      setLastEvent(panelOpen ? "Closed right tasks panel" : "Opened right tasks panel");
                    }}
                  >
                    {panelOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
                    {panelOpen ? "Close panel" : "Open panel"}
                  </Button>
                </div>
              </header>

              <div className="flex-1 overflow-auto p-5">
                <div className="mx-auto max-w-2xl space-y-5">
                  {/* Live choreography status bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2 text-xs">
                      <Sparkles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate font-medium text-foreground" data-testid="motion-event-log">
                        {lastEvent}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant={autoPlay ? "default" : "outline"}
                        onClick={() => {
                          setAutoPlay((running) => {
                            if (!running) {
                              const step = lifecycleSteps[autoStepIndex % lifecycleSteps.length]!;
                              step.run();
                              setAutoStepIndex((i) => (i + 1) % lifecycleSteps.length);
                            }
                            return !running;
                          });
                        }}
                      >
                        {autoPlay ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                        {autoPlay ? "Pause demo" : "Auto-Play Lifecycle"}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={resetAll}>
                        <RotateCcw className="size-3.5" />
                        Reset
                      </Button>
                    </div>
                  </div>

                  {/* Interactive Trigger Groups */}
                  <div className="space-y-4 rounded-xl border border-border bg-card/40 p-4">
                    {(mode === "playground" || mode === "cross-section" || mode === "reduced-motion") && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          Cross-section FLIP moves
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button type="button" size="sm" variant="outline" onClick={moveWorkingToNeedsYou}>
                            Working → Needs you
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={moveNeedsYouToWorking}>
                            Needs you → Working
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={moveWorkingToResolved}>
                            Working → Resolved
                          </Button>
                          <Button type="button" size="sm" variant="secondary" onClick={celebrateResolveOpen}>
                            Celebrate resolve (burst)
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={reopenResolvedToWorking}>
                            Resolved → Working
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={moveNotStartedToWorking}>
                            Not started → Working
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={markWorkingBlocked}>
                            Working → Blocked
                          </Button>
                          <Button type="button" size="sm" variant="secondary" onClick={burstMultiTaskMove}>
                            Burst multi-task move
                          </Button>
                        </div>
                      </div>
                    )}

                    {(mode === "playground" || mode === "sections" || mode === "reduced-motion") && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          Section lifecycle & accordions
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button type="button" size="sm" variant="outline" onClick={toggleEmptyNeedsYou}>
                            {waitingCount > 0 ? "Collapse “Waiting on you” away" : "Unfold “Waiting on you”"}
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => toggleSectionAccordion("resolved")}>
                            Toggle Resolved accordion
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => toggleSectionAccordion("not_started")}>
                            Toggle Not started accordion
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => toggleSectionAccordion("working")}>
                            Toggle Working accordion
                          </Button>
                        </div>
                      </div>
                    )}

                    {(mode === "playground" || mode === "arrival-filter" || mode === "reduced-motion") && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          Task arrival, exit & search filtering
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button type="button" size="sm" variant="outline" onClick={() => addTask("working")}>
                            + Arrive in Working
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => addTask("waiting_on_you")}>
                            + Arrive in Needs you
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={removeLastTask}>
                            Remove task
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => setSearchQueryProgrammatically("webhook")}>
                            Filter “webhook”
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={() => setSearchQueryProgrammatically("zzz-none")}>
                            Filter zero matches
                          </Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setSearchQueryProgrammatically("")}>
                            Clear filter
                          </Button>
                        </div>
                      </div>
                    )}

                    {(mode === "playground" || mode === "in-place" || mode === "reduced-motion") && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          In-place updates & reordering
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button type="button" size="sm" variant="outline" onClick={cycleInPlaceStatus}>
                            Cycle status glyph
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={updateTitleInPlace}>
                            Update title & time
                          </Button>
                          <Button type="button" size="sm" variant="outline" onClick={reorderWithinWorking}>
                            Reorder (bump bottom → top)
                          </Button>
                        </div>
                      </div>
                    )}

                    {(mode === "playground" || mode === "panel-shell") && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          Panel shell & task drill-in
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setPanelOpen((v) => !v);
                              setLastEvent(panelOpen ? "Closed right tasks panel" : "Opened right tasks panel");
                            }}
                          >
                            {panelOpen ? "Dismiss panel" : "Reveal panel"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              if (drilledTask) {
                                handleCloseDrilledTask();
                              } else {
                                const first = tasks[0];
                                if (first) {
                                  setPanelOpen(true);
                                  setDrilledTask(first);
                                  setLastEvent(`Drilled into ${first.identifier ?? first.id}`);
                                }
                              }
                            }}
                          >
                            {drilledTask ? "Back to Tasks list" : "Open first task in panel"}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Realistic chat context preview */}
                  <div className="space-y-4 pt-1">
                    <TaskChatBubble
                      animateEntry={false}
                      item={{
                        id: "ctx-human",
                        kind: "message",
                        author: "human",
                        authorName: "You",
                        isCurrentUser: true,
                        text: "Let's ship the billing webhook retry fixes and keep an eye on the rollout approval while we're in here.",
                        createdAtIso: minutesAgoIso(19),
                      }}
                    />
                    <TaskChatBubble
                      animateEntry={false}
                      item={{
                        id: "ctx-agent",
                        kind: "message",
                        author: "agent",
                        authorName: "Chief of Staff",
                        text: "On it — I've queued the implementation tasks on the right. Click any task row to drill in, or use the controls above to watch transitions in real time (try 0.5x or 0.25x to inspect easing).",
                        createdAtIso: minutesAgoIso(18),
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Right column: real docked right-side panel frame hosting real CoordinatorConversationTasksPanel */}
            <aside
              inert={!panelOpen}
              aria-hidden={!panelOpen}
              data-panel-open={panelOpen ? "true" : "false"}
              className={cn(
                "properties-panel-docked relative flex h-full shrink-0 flex-col bg-card",
                panelOpen ? "overflow-visible" : "overflow-hidden",
              )}
              style={{ width: panelOpen ? PANEL_WIDTH_PX : 0, opacity: panelOpen ? 1 : 0 }}
            >
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div
                  ref={panelContainerRef}
                  className="properties-panel-docked-inner flex min-h-0 shrink-0 flex-col border-l border-border"
                  style={{ width: PANEL_WIDTH_PX, minWidth: PANEL_WIDTH_PX }}
                >
                  <SidePanelFrame
                    presentation="docked"
                    contentMode={drilledTask ? "full-bleed" : "padded"}
                    open={panelOpen}
                    label="Conversation tasks side panel"
                    className="flex-1 border-l-0"
                    header={
                      <div className="flex items-center gap-1 px-1">
                        <span className="inline-flex h-7 items-center rounded-md bg-accent px-2.5 text-xs font-medium text-foreground">
                          Tasks
                        </span>
                      </div>
                    }
                    trailingControls={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Close side panel"
                        onClick={() => {
                          setPanelOpen(false);
                          setLastEvent("Closed right tasks panel");
                        }}
                      >
                        <PanelRightClose className="size-4" aria-hidden />
                      </Button>
                    }
                  >
                    <TaskPanelPeekContext.Provider value={taskPeek}>
                      <div
                        hidden={drilledTask !== null}
                        onClickCapture={handleRowClickCapture}
                        className={drillReturnCount > 0 && !drilledTask ? "chat-tasks-list-return" : undefined}
                      >
                        <CoordinatorConversationTasksPanel conversationIssueId={conversationId} />
                      </div>
                      {drilledTask ? (
                        <div
                          key={drilledTask.id}
                          className="chat-tasks-detail-enter flex h-full min-h-0 flex-col bg-background"
                        >
                          <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border/60 px-4">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                              aria-label="Back to Tasks"
                              onClick={handleCloseDrilledTask}
                            >
                              <ArrowLeft className="size-3.5" aria-hidden />
                            </Button>
                            <nav aria-label="Right panel breadcrumb" className="flex min-w-0 items-center gap-1 text-xs">
                              <button
                                type="button"
                                onClick={handleCloseDrilledTask}
                                className="rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                              >
                                Tasks
                              </button>
                              <ChevronRight className="size-3 text-muted-foreground/70" aria-hidden />
                              <span className="font-mono font-medium text-foreground">
                                {drilledTask.identifier ?? drilledTask.id}
                              </span>
                            </nav>
                          </header>
                          <div className="flex-1 space-y-4 overflow-auto p-4">
                            <div className="flex items-start gap-2.5">
                              <span className="mt-0.5">
                                <StatusIcon status={drilledTask.status} size="lg" />
                              </span>
                              <div className="min-w-0">
                                <h2 className="text-sm font-semibold text-foreground">{drilledTask.title}</h2>
                                <p className="mt-1 text-xs text-muted-foreground">
                                  <span className="font-mono">{drilledTask.identifier}</span> · {drilledTask.groupReason}
                                </p>
                              </div>
                            </div>
                            <p className="text-sm leading-relaxed text-muted-foreground">
                              Embedded task preview opened directly inside the chat right-side panel. Click{" "}
                              <strong className="font-medium text-foreground">Tasks</strong> or the back arrow to glide
                              smoothly back to the conversation task list with your scroll and accordion state preserved.
                            </p>
                            <Button type="button" size="sm" variant="outline" onClick={handleCloseDrilledTask}>
                              Back to task list
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </TaskPanelPeekContext.Provider>
                  </SidePanelFrame>
                </div>
              </div>
            </aside>
          </div>
        </CoordinatorPresentation.Provider>
      </ChatTasksMotionScaleContext.Provider>
    </MotionConfig>
  );
}

const meta = {
  id: "conversation-tasks-panel-motion",
  title: "Tasks and conversations/Agent conversations and project handoff/Tasks panel motion",
  component: TasksPanelMotionStage,
  parameters: {
    layout: "fullscreen",
    controls: { disable: true },
    paperclip: {
      capabilities: ["agent-chat/handoff", "agent-chat/history"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production CoordinatorConversationTasksPanel, CoordinatorCreatedTaskLink, SidePanelFrame, and docked panel shell with interactive motion controls covering cross-section FLIP moves, section appear/disappear, accordion expand/collapse, rolling counts, status glyph morphing, task arrival/exit, reordering, search filtering, panel open/close, task drill-in, slow-mo inspection, and prefers-reduced-motion.",
    },
  },
} satisfies Meta<typeof TasksPanelMotionStage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ChoreographyPlayground: Story = {
  args: {
    conversationId: "chat-motion-playground",
    title: "Chat Tasks Panel · Interactive Motion Playground",
    subtitle: "Real CoordinatorConversationTasksPanel — trigger any state change, auto-play lifecycle, or switch to 0.5x / 0.25x slow-mo",
    mode: "playground",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-playground", createInitialTasks()),
};

export const CrossSectionMoves: Story = {
  args: {
    conversationId: "chat-motion-cross-section",
    title: "Cross-Section Moves (Shared-Element FLIP)",
    subtitle: "Smooth glide across Working, Waiting on you, Not started, and Resolved with semantic arrival washes",
    mode: "cross-section",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-cross-section", createInitialTasks()),
};

export const SectionLifecycleAndAccordion: Story = {
  args: {
    conversationId: "chat-motion-sections",
    title: "Section Lifecycle & Accordion Expand/Collapse",
    subtitle: "Unfolding empty sections, collapsing empty sections away, smooth accordion height/chevron, and rolling counts",
    mode: "sections",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-sections", createInitialTasks()),
};

export const TaskArrivalExitAndFiltering: Story = {
  args: {
    conversationId: "chat-motion-arrival-filter",
    title: "Task Arrival, Exit & Search Filtering",
    subtitle: "Fresh arrivals with subtle wash, accessible inert exit collapse/fade, live search filtering, and empty-state reveal",
    mode: "arrival-filter",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-arrival-filter", createInitialTasks()),
};

export const InPlaceUpdatesAndReordering: Story = {
  args: {
    conversationId: "chat-motion-in-place",
    title: "In-Place Status Morphs & Reordering",
    subtitle: "Status glyph cross-scale transitions, completion settle pop, title/time updates, and vertical FLIP reordering",
    mode: "in-place",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-in-place", createInitialTasks()),
};

export const PanelOpenCloseAndDrillIn: Story = {
  args: {
    conversationId: "chat-motion-panel-shell",
    title: "Panel Open/Close & Task Drill-In",
    subtitle: "Synchronized width, opacity, and inner slide reveal on panel toggle plus continuous drill-in/back navigation",
    mode: "panel-shell",
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-panel-shell", createInitialTasks()),
};

export const ReducedMotion: Story = {
  args: {
    conversationId: "chat-motion-reduced",
    title: "Reduced Motion (prefers-reduced-motion: reduce)",
    subtitle: "Zero travel, zero washes, instant state transitions, full clarity and functionality",
    mode: "reduced-motion",
    forceReducedMotion: true,
  },
  beforeEach: () => installTasksPanelFixtures("chat-motion-reduced", createInitialTasks()),
};
