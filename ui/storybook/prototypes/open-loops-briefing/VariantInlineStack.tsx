import { useState } from "react";
import { CheckCheck, Sparkles } from "lucide-react";
import { Link } from "@/lib/router";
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
import { TIER_META, type LoopResolution, type OpenLoopItem } from "./types";

export function VariantInlineStack({
  loops = REAL_OPEN_LOOPS,
  narrow = false,
  initialResolvedIds = [],
}: {
  loops?: OpenLoopItem[];
  narrow?: boolean;
  initialResolvedIds?: string[];
}) {
  const [resolutions, setResolutions] = useState<Record<string, LoopResolution>>(() => {
    const map: Record<string, LoopResolution> = {};
    for (const id of initialResolvedIds) {
      const loop = loops.find((l) => l.id === id);
      if (loop) {
        map[id] = {
          status: "resolved",
          summary: `${loop.primaryActionLabel} · queued`,
          timestamp: "5:02 AM",
        };
      }
    }
    return map;
  });

  const resolvedCount = Object.keys(resolutions).length;
  const remainingTwoWay = loops.filter(
    (l) =>
      !resolutions[l.id] &&
      (l.category === "agent_delegation" || l.category === "batch_sweep"),
  );

  const resolveLoop = (id: string, summary: string) => {
    setResolutions((prev) => ({
      ...prev,
      [id]: { status: "resolved", summary, timestamp: "Just now" },
    }));
  };

  const undoLoop = (id: string) => {
    setResolutions((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const runSafeDelegations = () => {
    const next: Record<string, LoopResolution> = { ...resolutions };
    for (const loop of remainingTwoWay) {
      next[loop.id] = {
        status: "resolved",
        summary:
          loop.category === "batch_sweep"
            ? "Swept 4 default items via Mayer"
            : `${loop.primaryActionLabel} · queued`,
        timestamp: "Just now",
      };
    }
    setResolutions(next);
  };

  return (
    <ChatThreadFrame title="Chat with Mayer" identifier="Agent chat" narrow={narrow}>
      <AgentMessage
        name="Mayer"
        timestamp="5:00 AM"
        prose={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-semibold text-foreground">
                Morning Open Loops · {loops.length - resolvedCount} open
              </p>
              <p className="text-xs text-muted-foreground">
                Ordered by managerial leverage &amp; cost of delay ·{" "}
                <Link to="/PAP/inbox/mine" className="text-info hover:underline">
                  Mine inbox
                </Link>
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className="font-mono text-xs">
                {resolvedCount}/{loops.length} handled
              </Badge>
              {remainingTwoWay.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 text-xs"
                  onClick={runSafeDelegations}
                >
                  <Sparkles className="size-3" aria-hidden="true" />
                  Run {remainingTwoWay.length} safe defaults
                </Button>
              ) : (
                <Badge variant="outline" className="gap-1 text-xs text-success">
                  <CheckCheck className="size-3" aria-hidden="true" />
                  Safe defaults done
                </Badge>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-3" data-testid="variant-inline-stack">
          {loops.map((loop) => {
            const resolution = resolutions[loop.id];
            if (resolution) {
              return (
                <ResolvedLoopReceipt
                  key={loop.id}
                  loop={loop}
                  resolution={resolution}
                  onUndo={() => undoLoop(loop.id)}
                />
              );
            }

            const tier = TIER_META[loop.tier];
            return (
              <ChatRecordCardShell
                key={loop.id}
                testId={`loop-card-${loop.id}`}
                ariaLabel={loop.title}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5 sm:px-4">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <LoopTierDot dotVar={tier.dotVar} />
                    <Link
                      to={loop.href}
                      className="truncate text-sm font-semibold text-foreground underline-offset-4 hover:underline"
                    >
                      {loop.title}
                    </Link>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <LoopCategoryChip category={loop.category} />
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <AgentAvatar name={loop.ownerName} size={20} />
                      <span>{loop.ownerName}</span>
                    </span>
                  </div>
                </div>
                <div className="px-3.5 py-3 sm:px-4">
                  <LoopInteractiveBody
                    loop={loop}
                    onResolve={(summary) => resolveLoop(loop.id, summary)}
                  />
                </div>
              </ChatRecordCardShell>
            );
          })}
        </div>
      </AgentMessage>
    </ChatThreadFrame>
  );
}
