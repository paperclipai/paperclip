import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { ChatRecordCardShell } from "@/components/task-chat/ChatRecordTable";
import {
  LoopCategoryChip,
  LoopInteractiveBody,
  ResolvedLoopReceipt,
} from "./LoopActionControls";
import { REAL_OPEN_LOOPS } from "./fixtures";
import { CATEGORY_META, type LoopResolution } from "./types";

export function TaxonomyCatalog() {
  const [resolutions, setResolutions] = useState<Record<string, LoopResolution>>({});

  return (
    <div
      className="mx-auto max-w-5xl space-y-6 bg-background p-6 text-foreground"
      data-testid="open-loops-taxonomy-catalog"
    >
      <header className="space-y-1.5 border-b border-border pb-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="font-mono text-xs">
            7 agent tool primitives
          </Badge>
          <span className="text-xs text-muted-foreground">
            Derived from Mayer&apos;s real morning open-loops briefings (Dec 24–27)
          </span>
        </div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          Open Loops Request Taxonomy &amp; Agent Interaction Tools
        </h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Instead of emitting 10 prose bullets that say &ldquo;reply go&rdquo; or &ldquo;reply
          sweep&rdquo; into a single chat text box, Mayer calls one of seven typed interaction
          primitives matching the exact decision shape of each loop.
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-2">
        {REAL_OPEN_LOOPS.map((loop, idx) => {
          const meta = CATEGORY_META[loop.category];
          const resolution = resolutions[loop.id];
          return (
            <ChatRecordCardShell
              key={loop.id}
              testId={`taxonomy-card-${loop.category}`}
              ariaLabel={meta.label}
              className="flex flex-col"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">
                    0{idx + 1}
                  </span>
                  <LoopCategoryChip category={loop.category} />
                  <Badge variant="outline" className="text-[11px]">
                    {meta.doorType}
                  </Badge>
                </div>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {meta.toolName}()
                </code>
              </div>

              <div className="flex-1 space-y-3 p-4">
                <p className="text-xs text-muted-foreground">{meta.shortDescription}</p>
                <div className="border-t border-border/60 pt-3">
                  <h2 className="mb-2 text-sm font-semibold text-foreground">
                    {loop.title}
                  </h2>
                  {resolution ? (
                    <ResolvedLoopReceipt
                      loop={loop}
                      resolution={resolution}
                      onUndo={() =>
                        setResolutions((prev) => {
                          const next = { ...prev };
                          delete next[loop.id];
                          return next;
                        })
                      }
                    />
                  ) : (
                    <LoopInteractiveBody
                      loop={loop}
                      compact
                      onResolve={(summary) =>
                        setResolutions((prev) => ({
                          ...prev,
                          [loop.id]: {
                            status: "resolved",
                            summary,
                            timestamp: "Just now",
                          },
                        }))
                      }
                    />
                  )}
                </div>
              </div>
            </ChatRecordCardShell>
          );
        })}
      </div>
    </div>
  );
}
