import { useState } from "react";
import {
  ArrowUp,
  CheckCircle2,
  MessageSquare,
  Paperclip,
  RotateCcw,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  AgentMessage,
  ChatThreadFrame,
  ViewerMessage,
} from "../chat-record-cards/ChatThreadFrame";
import {
  LoopCategoryChip,
  LoopInteractiveBody,
  LoopTierDot,
} from "./LoopActionControls";
import { REAL_OPEN_LOOPS } from "./fixtures";
import { TIER_META, type LoopDraft, type LoopResolution, type OpenLoopItem } from "./types";

type FilterBucket = "all" | "needs_you" | "delegations" | "sweep";

export function VariantDockedCopilot({
  loops = REAL_OPEN_LOOPS,
  narrow = false,
  initialSelectedId = "mobile-sheet-dismissal",
  initialQuotedId = "discord-briefing-routine",
}: {
  loops?: OpenLoopItem[];
  narrow?: boolean;
  initialSelectedId?: string;
  initialQuotedId?: string | null;
}) {
  const [filter, setFilter] = useState<FilterBucket>("all");
  const [selectedId, setSelectedId] = useState<string>(initialSelectedId);
  const [quotedLoopId, setQuotedLoopId] = useState<string | null>(initialQuotedId);
  const [composerText, setComposerText] = useState("");
  const [sentMessages, setSentMessages] = useState<Array<{ loopTitle?: string; text: string }>>(
    [],
  );
  const [resolutions, setResolutions] = useState<Record<string, LoopResolution>>({});
  const [drafts, setDrafts] = useState<Record<string, LoopDraft>>({});

  const updateDraft = (id: string, patch: Partial<LoopDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [id]: { ...prev[id], ...patch },
    }));
  };

  const filteredLoops = loops.filter((loop) => {
    if (filter === "all") return true;
    if (filter === "needs_you") {
      return loop.tier === "unblocker" || loop.tier === "leverage";
    }
    if (filter === "delegations") {
      return loop.category === "agent_delegation" || loop.category === "external_handoff";
    }
    return loop.category === "batch_sweep";
  });

  const activeLoop =
    filteredLoops.find((l) => l.id === selectedId) ?? filteredLoops[0] ?? loops[0];
  const quotedLoop = loops.find((l) => l.id === quotedLoopId) ?? null;
  const resolvedCount = Object.keys(resolutions).length;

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

  const sendComposer = () => {
    const trimmed = composerText.trim();
    if (!trimmed) return;
    setSentMessages((prev) => [
      ...prev,
      { loopTitle: quotedLoop?.title, text: trimmed },
    ]);
    setComposerText("");
    setQuotedLoopId(null);
  };

  const buckets: Array<{ id: FilterBucket; label: string; count: number }> = [
    { id: "all", label: "All", count: loops.length },
    {
      id: "needs_you",
      label: "Needs you",
      count: loops.filter((l) => l.tier === "unblocker" || l.tier === "leverage").length,
    },
    {
      id: "delegations",
      label: "1-tap Go",
      count: loops.filter(
        (l) => l.category === "agent_delegation" || l.category === "external_handoff",
      ).length,
    },
    {
      id: "sweep",
      label: "Sweep",
      count: loops.filter((l) => l.category === "batch_sweep").length,
    },
  ];

  return (
    <ChatThreadFrame title="Chat with Mayer" identifier="Agent chat" narrow={narrow}>
      <AgentMessage
        name="Mayer"
        timestamp="5:00 AM"
        prose={
          <p>
            Your morning briefing is docked below — resolve items with one tap, or click{" "}
            <strong className="font-semibold text-foreground">Ask Mayer</strong> on any loop to
            quote it straight into the composer.
          </p>
        }
      />

      {sentMessages.map((msg, idx) => (
        <ViewerMessage key={`${msg.text}-${idx}`}>
          {msg.loopTitle ? (
            <div className="mb-1 text-xs opacity-80">Re: {msg.loopTitle}</div>
          ) : null}
          {msg.text}
        </ViewerMessage>
      ))}

      <div className="space-y-2.5" data-testid="variant-docked-copilot">
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/25 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <AgentAvatar name="Mayer" size={20} />
              <span className="text-xs font-semibold text-foreground">
                Morning Open Loops
              </span>
              <Badge variant="secondary" className="font-mono text-xs">
                {resolvedCount}/{loops.length}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {buckets.map((bucket) => (
                <button
                  key={bucket.id}
                  type="button"
                  onClick={() => setFilter(bucket.id)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors",
                    filter === bucket.id
                      ? "bg-selected font-semibold text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <span>{bucket.label}</span>
                  <span className="font-mono text-xs opacity-75">{bucket.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid divide-y divide-border/70 md:grid-cols-12 md:divide-x md:divide-y-0">
            <div className="divide-y divide-border/60 md:col-span-5">
              {filteredLoops.map((loop) => {
                const isSelected = activeLoop?.id === loop.id;
                const isDone = Boolean(resolutions[loop.id]);
                return (
                  <button
                    key={loop.id}
                    type="button"
                    onClick={() => setSelectedId(loop.id)}
                    className={cn(
                      "flex w-full items-start gap-2 px-3 py-2.5 text-left transition-colors",
                      isSelected ? "bg-selected" : "hover:bg-muted/40",
                    )}
                  >
                    <span className="mt-1.5 shrink-0">
                      {isDone ? (
                        <CheckCircle2
                          className="size-3.5 text-success"
                          aria-hidden="true"
                        />
                      ) : (
                        <LoopTierDot dotVar={TIER_META[loop.tier].dotVar} />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block truncate text-xs font-semibold",
                          isDone
                            ? "text-muted-foreground line-through"
                            : "text-foreground",
                        )}
                      >
                        {loop.title}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {isDone ? resolutions[loop.id].summary : loop.ownerName}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="p-3.5 md:col-span-7">
              {activeLoop ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <LoopCategoryChip category={activeLoop.category} />
                      <span className="text-xs text-muted-foreground">
                        {activeLoop.ownerName}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setQuotedLoopId(activeLoop.id)}
                      className="text-info hover:text-info"
                    >
                      <MessageSquare className="size-3" aria-hidden="true" />
                      Quote in composer
                    </Button>
                  </div>
                  <h3 className="text-sm font-semibold text-foreground">
                    {activeLoop.title}
                  </h3>
                  {resolutions[activeLoop.id] ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                      <span className="flex items-center gap-1.5 font-medium text-success">
                        <CheckCircle2 className="size-3.5" aria-hidden="true" />
                        {resolutions[activeLoop.id].summary}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => undoLoop(activeLoop.id)}
                      >
                        <RotateCcw className="size-3" aria-hidden="true" />
                        Undo
                      </Button>
                    </div>
                  ) : (
                    <LoopInteractiveBody
                      key={activeLoop.id}
                      loop={activeLoop}
                      compact
                      draft={drafts[activeLoop.id]}
                      onDraftChange={(patch) => updateDraft(activeLoop.id, patch)}
                      onResolve={(summary) => resolveLoop(activeLoop.id, summary)}
                      onAsk={(question) => {
                        setQuotedLoopId(activeLoop.id);
                        setComposerText(question);
                      }}
                    />
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-background p-2.5 shadow-xs">
          {quotedLoop ? (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs">
              <span className="flex min-w-0 items-center gap-1.5">
                <LoopTierDot dotVar={TIER_META[quotedLoop.tier].dotVar} />
                <span className="text-muted-foreground">Re:</span>
                <span className="truncate font-semibold text-foreground">
                  {quotedLoop.title}
                </span>
              </span>
              <button
                type="button"
                aria-label="Clear quoted loop"
                onClick={() => setQuotedLoopId(null)}
                className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0 text-muted-foreground"
              aria-label="Attach clip or file"
            >
              <Paperclip className="size-4" aria-hidden="true" />
            </Button>
            <input
              type="text"
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") sendComposer();
              }}
              placeholder={
                quotedLoop
                  ? `Ask Mayer about "${quotedLoop.title}"...`
                  : "Message Mayer or pick a loop above..."
              }
              className="h-9 min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none sm:h-8 sm:text-sm"
            />
            <Button
              type="button"
              size="icon-sm"
              className="size-8 shrink-0 rounded-full"
              disabled={!composerText.trim()}
              aria-label="Send message"
              onClick={sendComposer}
            >
              <ArrowUp className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>
    </ChatThreadFrame>
  );
}
