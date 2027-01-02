import { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  SkipForward,
} from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ChatRecordCardShell } from "@/components/task-chat/ChatRecordTable";
import {
  AgentMessage,
  ChatThreadFrame,
} from "../chat-record-cards/ChatThreadFrame";
import {
  LoopCategoryChip,
  LoopInteractiveBody,
  LoopTierDot,
  ResolvedLoopReceipt,
} from "./LoopActionControls";
import { REAL_OPEN_LOOPS } from "./fixtures";
import {
  TIER_META,
  type LoopDraft,
  type LoopResolution,
  type OpenLoopItem,
} from "./types";

export function VariantFocusDeck({
  loops = REAL_OPEN_LOOPS,
  narrow = false,
  initialIndex = 0,
}: {
  loops?: OpenLoopItem[];
  narrow?: boolean;
  initialIndex?: number;
}) {
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const [showingSummary, setShowingSummary] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, LoopResolution>>({});
  const [drafts, setDrafts] = useState<Record<string, LoopDraft>>({});

  const currentLoop = loops[activeIndex] ?? loops[0];
  const resolvedCount = Object.keys(resolutions).length;
  const allDone = resolvedCount === loops.length;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setShowingSummary(false);
        setActiveIndex((prev) => (prev - 1 + loops.length) % loops.length);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setShowingSummary(false);
        setActiveIndex((prev) => (prev + 1) % loops.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [loops.length]);

  const findNextUnresolved = (fromIdx: number, nextMap: Record<string, LoopResolution>) => {
    for (let step = 1; step <= loops.length; step += 1) {
      const idx = (fromIdx + step) % loops.length;
      if (!nextMap[loops[idx].id]) return idx;
    }
    return fromIdx;
  };

  const handleResolve = (id: string, summary: string) => {
    const nextMap: Record<string, LoopResolution> = {
      ...resolutions,
      [id]: { status: "resolved", summary, timestamp: "Just now" },
    };
    setResolutions(nextMap);
    if (Object.keys(nextMap).length === loops.length) {
      setShowingSummary(true);
    } else {
      setActiveIndex(findNextUnresolved(activeIndex, nextMap));
    }
  };

  const handleSkip = () => {
    setShowingSummary(false);
    setActiveIndex((prev) => (prev + 1) % loops.length);
  };

  const handlePrev = () => {
    setShowingSummary(false);
    setActiveIndex((prev) => (prev - 1 + loops.length) % loops.length);
  };

  const handleUndo = (id: string) => {
    setResolutions((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setShowingSummary(false);
    const idx = loops.findIndex((l) => l.id === id);
    if (idx >= 0) setActiveIndex(idx);
  };

  const updateDraft = (id: string, patch: Partial<LoopDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [id]: { ...prev[id], ...patch },
    }));
  };

  const progressPct = Math.round((resolvedCount / loops.length) * 100);

  return (
    <ChatThreadFrame title="Chat with Mayer" identifier="Agent chat" narrow={narrow}>
      <AgentMessage
        name="Mayer"
        timestamp="5:00 AM"
        prose={
          <p>
            Good morning — {loops.length} open loops queued in priority order. Clear them one at a
            time right here, or jump to any loop below.
          </p>
        }
      >
        <div className="space-y-3" data-testid="variant-focus-deck">
          <ChatRecordCardShell
            testId="focus-deck-shell"
            ariaLabel="Morning open loops focus deck"
          >
            <div className="space-y-2 border-b border-border/70 bg-muted/20 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Morning Focus Deck
                  </span>
                  <Badge variant="secondary" className="font-mono text-xs">
                    {resolvedCount} of {loops.length} cleared
                  </Badge>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Previous loop"
                    onClick={handlePrev}
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                  </Button>
                  <span className="min-w-12 text-center font-mono text-xs text-muted-foreground">
                    {activeIndex + 1} / {loops.length}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Next loop"
                    onClick={handleSkip}
                  >
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-foreground transition-all"
                  style={{ width: `${Math.max(progressPct, 4)}%` }}
                />
              </div>
            </div>

            {allDone && showingSummary ? (
              <div className="space-y-4 p-4">
                <div className="flex flex-col items-center gap-2 py-4 text-center">
                  <CheckCircle2 className="size-8 text-success" aria-hidden="true" />
                  <p className="text-sm font-semibold text-foreground">
                    Morning clear — all {loops.length} open loops settled
                  </p>
                  <p className="max-w-sm text-xs text-muted-foreground">
                    Mayer is executing your delegations and updating linked tasks. You can undo any
                    decision below or select a loop in the queue.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-1 h-8 text-xs"
                    onClick={() => {
                      setResolutions({});
                      setShowingSummary(false);
                      setActiveIndex(0);
                    }}
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    Reset demo deck
                  </Button>
                </div>
                <div className="space-y-1.5">
                  {loops.map((loop) => {
                    const res = resolutions[loop.id];
                    if (!res) return null;
                    return (
                      <ResolvedLoopReceipt
                        key={loop.id}
                        loop={loop}
                        resolution={res}
                        onUndo={() => handleUndo(loop.id)}
                      />
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <LoopTierDot dotVar={TIER_META[currentLoop.tier].dotVar} />
                      <span className="text-xs font-medium text-muted-foreground">
                        {TIER_META[currentLoop.tier].label}
                      </span>
                      <LoopCategoryChip category={currentLoop.category} />
                    </div>
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      <Link
                        to={currentLoop.href}
                        className="underline-offset-4 hover:underline"
                      >
                        {currentLoop.title}
                      </Link>
                    </h2>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <AgentAvatar name={currentLoop.ownerName} size={20} />
                      <span>{currentLoop.ownerName}</span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={handleSkip}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <SkipForward className="size-3" aria-hidden="true" />
                      Skip
                    </Button>
                  </div>
                </div>

                {resolutions[currentLoop.id] ? (
                  <ResolvedLoopReceipt
                    loop={currentLoop}
                    resolution={resolutions[currentLoop.id]}
                    onUndo={() => handleUndo(currentLoop.id)}
                  />
                ) : (
                  <LoopInteractiveBody
                    key={currentLoop.id}
                    loop={currentLoop}
                    draft={drafts[currentLoop.id]}
                    onDraftChange={(patch) => updateDraft(currentLoop.id, patch)}
                    onResolve={(summary) => handleResolve(currentLoop.id, summary)}
                  />
                )}
              </div>
            )}

            <div className="border-t border-border/70 bg-muted/15 px-3 py-2.5 sm:px-4">
              <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-medium uppercase tracking-wide">Queue</span>
                <span className="hidden font-mono sm:inline">
                  ←/→ navigate · tap to jump
                </span>
              </div>
              <div className="flex gap-1.5 overflow-x-auto pb-0.5">
                {loops.map((loop, idx) => {
                  const isDone = Boolean(resolutions[loop.id]);
                  const isActive = idx === activeIndex && !(allDone && showingSummary);
                  return (
                    <button
                      key={loop.id}
                      type="button"
                      onClick={() => {
                        setShowingSummary(false);
                        setActiveIndex(idx);
                      }}
                      className={cn(
                        "inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors",
                        isActive
                          ? "border-foreground/40 bg-selected font-semibold text-foreground"
                          : isDone
                            ? "border-border/50 bg-muted/40 text-muted-foreground line-through"
                            : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      {isDone ? (
                        <CheckCircle2
                          className="size-3 shrink-0 text-success"
                          aria-hidden="true"
                        />
                      ) : (
                        <LoopTierDot dotVar={TIER_META[loop.tier].dotVar} />
                      )}
                      <span className="truncate">{loop.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </ChatRecordCardShell>
        </div>
      </AgentMessage>
    </ChatThreadFrame>
  );
}
