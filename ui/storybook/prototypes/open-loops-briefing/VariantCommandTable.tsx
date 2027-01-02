import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  RotateCcw,
} from "lucide-react";
import { cn } from "@/lib/utils";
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
} from "./LoopActionControls";
import { REAL_OPEN_LOOPS } from "./fixtures";
import { TIER_META, type LoopDraft, type LoopResolution, type OpenLoopItem } from "./types";

export function VariantCommandTable({
  loops = REAL_OPEN_LOOPS,
  narrow = false,
  defaultExpandedId = "readme-intro-video",
}: {
  loops?: OpenLoopItem[];
  narrow?: boolean;
  defaultExpandedId?: string | null;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(defaultExpandedId);
  const [resolutions, setResolutions] = useState<Record<string, LoopResolution>>({});
  const [drafts, setDrafts] = useState<Record<string, LoopDraft>>({});

  const updateDraft = (id: string, patch: Partial<LoopDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [id]: { ...prev[id], ...patch },
    }));
  };

  const resolvedCount = Object.keys(resolutions).length;

  const resolveLoop = (id: string, summary: string) => {
    setResolutions((prev) => ({
      ...prev,
      [id]: { status: "resolved", summary, timestamp: "Just now" },
    }));
    if (expandedId === id) {
      setExpandedId(null);
    }
  };

  const undoLoop = (id: string) => {
    setResolutions((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const canQuickFire = (loop: OpenLoopItem) =>
    loop.category === "approval_proxy" || loop.category === "agent_delegation";

  return (
    <ChatThreadFrame title="Chat with Mayer" identifier="Agent chat" narrow={narrow}>
      <AgentMessage
        name="Mayer"
        timestamp="5:00 AM"
        prose={
          <p>
            Morning open loops — tap a row&apos;s quick action to fire immediately, or expand any
            row for media preview, file upload, or selective sweep.
          </p>
        }
      >
        <ChatRecordCardShell
          testId="variant-command-table"
          ariaLabel="Executive open loops command table"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-3.5 py-2.5 sm:px-4">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-foreground">
                Morning Open Loops
              </span>
              <span className="font-mono text-xs text-muted-foreground">5:00 AM CT</span>
            </div>
            <Badge variant="secondary" className="font-mono text-xs">
              {resolvedCount}/{loops.length} resolved
            </Badge>
          </div>

          <div className="divide-y divide-border/70">
            {loops.map((loop) => {
              const resolution = resolutions[loop.id];
              const isExpanded = expandedId === loop.id && !resolution;
              const tier = TIER_META[loop.tier];

              return (
                <div key={loop.id} data-testid={`command-row-${loop.id}`}>
                  <div
                    className={cn(
                      "flex flex-col gap-2 px-3.5 py-2.5 transition-colors sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4",
                      isExpanded ? "bg-selected/70" : "hover:bg-muted/40",
                      resolution && "bg-muted/20",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedId((curr) => (curr === loop.id ? null : loop.id))
                      }
                      aria-expanded={isExpanded}
                      className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                    >
                      <span className="mt-1 shrink-0 text-muted-foreground">
                        {resolution ? (
                          <CheckCircle2
                            className="size-3.5 text-success"
                            aria-hidden="true"
                          />
                        ) : isExpanded ? (
                          <ChevronDown className="size-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-3.5" aria-hidden="true" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          {!resolution ? <LoopTierDot dotVar={tier.dotVar} /> : null}
                          <span
                            className={cn(
                              "truncate text-sm font-medium",
                              resolution
                                ? "text-muted-foreground line-through"
                                : "text-foreground",
                            )}
                          >
                            {loop.title}
                          </span>
                          <LoopCategoryChip category={loop.category} />
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {resolution ? resolution.summary : loop.recommendation}
                        </span>
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center justify-end gap-1.5 pl-6 sm:pl-0">
                      {resolution ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => undoLoop(loop.id)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <RotateCcw className="size-3" aria-hidden="true" />
                          Undo
                        </Button>
                      ) : canQuickFire(loop) ? (
                        <Button
                          type="button"
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          onClick={() =>
                            resolveLoop(loop.id, `${loop.primaryActionLabel} · queued`)
                          }
                        >
                          {loop.primaryActionLabel}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant={isExpanded ? "secondary" : "outline"}
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          onClick={() =>
                            setExpandedId((curr) => (curr === loop.id ? null : loop.id))
                          }
                        >
                          {isExpanded ? "Close" : "Review"}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isExpanded ? (
                    <div className="border-t border-border/60 bg-muted/20 px-4 py-3.5 sm:pl-10">
                      <LoopInteractiveBody
                        loop={loop}
                        compact
                        draft={drafts[loop.id]}
                        onDraftChange={(patch) => updateDraft(loop.id, patch)}
                        onResolve={(summary) => resolveLoop(loop.id, summary)}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </ChatRecordCardShell>
      </AgentMessage>
    </ChatThreadFrame>
  );
}
