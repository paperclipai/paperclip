import { useState, type CSSProperties } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ExternalLink,
  Film,
  ListChecks,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Upload,
  Zap,
} from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { ChatRecordSemanticChip } from "@/components/task-chat/ChatRecordTable";
import {
  CATEGORY_META,
  type LoopCategory,
  type LoopDraft,
  type LoopResolution,
  type OpenLoopItem,
} from "./types";

export function categoryIcon(category: LoopCategory) {
  switch (category) {
    case "approval_proxy":
      return <ShieldCheck className="size-3" aria-hidden="true" />;
    case "agent_delegation":
      return <Zap className="size-3" aria-hidden="true" />;
    case "media_review":
      return <Film className="size-3" aria-hidden="true" />;
    case "missing_input":
      return <Upload className="size-3" aria-hidden="true" />;
    case "external_handoff":
      return <ExternalLink className="size-3" aria-hidden="true" />;
    case "decision_fork":
      return <Sparkles className="size-3" aria-hidden="true" />;
    case "batch_sweep":
      return <ListChecks className="size-3" aria-hidden="true" />;
  }
}

export function LoopCategoryChip({ category }: { category: LoopCategory }) {
  const meta = CATEGORY_META[category];
  return (
    <ChatRecordSemanticChip
      label={meta.label}
      cssVar={meta.cssVar}
      icon={categoryIcon(category)}
    />
  );
}

export function LoopTierDot({ dotVar }: { dotVar: string }) {
  return (
    <span
      className="inline-block size-2 shrink-0 rounded-full"
      style={{ backgroundColor: `var(${dotVar})` } as CSSProperties}
      aria-hidden="true"
    />
  );
}

export function ResolvedLoopReceipt({
  loop,
  resolution,
  onUndo,
}: {
  loop: OpenLoopItem;
  resolution: LoopResolution;
  onUndo: () => void;
}) {
  return (
    <div
      data-testid={`loop-receipt-${loop.id}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
        <Link
          to={loop.href}
          className="truncate font-medium text-foreground underline-offset-4 hover:underline"
        >
          {loop.title}
        </Link>
        <span aria-hidden="true" className="text-muted-foreground">
          ·
        </span>
        <span className="truncate text-muted-foreground">{resolution.summary}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className="font-mono text-muted-foreground">{resolution.timestamp}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onUndo}
          className="text-muted-foreground hover:text-foreground"
        >
          <RotateCcw className="size-3" aria-hidden="true" />
          Undo
        </Button>
      </div>
    </div>
  );
}

function defaultSweepMap(loop: OpenLoopItem): Record<string, boolean> {
  const initial: Record<string, boolean> = {};
  for (const item of loop.sweepItems ?? []) {
    initial[item.id] = item.defaultChecked;
  }
  return initial;
}

export function LoopInteractiveBody({
  loop,
  compact = false,
  draft,
  onDraftChange,
  onResolve,
  onAsk,
}: {
  loop: OpenLoopItem;
  compact?: boolean;
  draft?: LoopDraft;
  onDraftChange?: (patch: Partial<LoopDraft>) => void;
  onResolve: (summary: string) => void;
  onAsk?: (question: string) => void;
}) {
  const [localDraft, setLocalDraft] = useState<LoopDraft>({});
  const state = draft ?? localDraft;

  const updateDraft = (patch: Partial<LoopDraft>) => {
    if (onDraftChange) {
      onDraftChange(patch);
    } else {
      setLocalDraft((prev) => ({ ...prev, ...patch }));
    }
  };

  const selectedInput = state.selectedInput ?? loop.inputOptions?.[0]?.id ?? "";
  const attachedFile = state.attachedFile ?? null;
  const selectedFork =
    state.selectedFork ??
    loop.decisionOptions?.find((o) => o.recommended)?.id ??
    loop.decisionOptions?.[0]?.id ??
    "";
  const checkedSweepIds = state.checkedSweepIds ?? defaultSweepMap(loop);
  const editingNotesOpen = Boolean(state.editingNotesOpen);
  const editNotes = state.editNotes ?? "";
  const askOpen = Boolean(state.askOpen);
  const askDraft = state.askDraft ?? "";
  const askedQuestions = state.askedQuestions ?? [];
  const activeFrameIdx = state.activeFrameIdx ?? 0;

  const selectedSweepCount = (loop.sweepItems ?? []).filter(
    (item) => checkedSweepIds[item.id],
  ).length;

  const submitAsk = (question: string) => {
    const trimmed = question.trim();
    if (!trimmed) return;
    if (onAsk) {
      onAsk(trimmed);
    }
    updateDraft({
      askedQuestions: [...askedQuestions, trimmed],
      askDraft: "",
      askOpen: false,
    });
  };

  return (
    <div className={cn("space-y-3", compact && "space-y-2.5")}>
      <p className="text-sm leading-relaxed text-foreground/90">{loop.summary}</p>

      {askedQuestions.length > 0 ? (
        <div
          className="space-y-1 rounded-md border border-border/80 bg-muted/35 px-2.5 py-2 text-xs"
          data-testid={`loop-asked-${loop.id}`}
        >
          {askedQuestions.map((q, idx) => (
            <div key={`${q}-${idx}`} className="flex items-start gap-1.5 text-foreground">
              <MessageSquare
                className="mt-0.5 size-3.5 shrink-0 text-info"
                aria-hidden="true"
              />
              <span className="min-w-0">
                <span className="font-medium text-muted-foreground">Asked Mayer: </span>
                <span>{q}</span>
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {loop.guardrailNote ? (
        <div className="flex items-start gap-2 rounded-md border border-border/80 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-info" aria-hidden="true" />
          <span>{loop.guardrailNote}</span>
        </div>
      ) : null}

      {loop.mediaPreview ? (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
          <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-3 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() =>
                  updateDraft({
                    activeFrameIdx:
                      (activeFrameIdx + 1) % (loop.mediaPreview?.frames.length ?? 1),
                  })
                }
                className="flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90"
                aria-label="Play rough cut preview"
              >
                <Play className="ml-0.5 size-4 fill-current" aria-hidden="true" />
              </button>
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-foreground">
                  {loop.mediaPreview.frames[activeFrameIdx]?.label}
                </p>
                <p className="font-mono text-xs text-muted-foreground">
                  {loop.mediaPreview.frames[activeFrameIdx]?.time} /{" "}
                  {loop.mediaPreview.durationLabel} · {loop.mediaPreview.beatsLabel}
                </p>
              </div>
            </div>
            <Badge variant="outline" className="font-mono text-xs">
              Checkpoint 2
            </Badge>
          </div>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {loop.mediaPreview.frames.map((frame, idx) => (
              <button
                key={frame.time}
                type="button"
                onClick={() => updateDraft({ activeFrameIdx: idx })}
                className={cn(
                  "rounded-md border px-2 py-1.5 text-left transition-colors",
                  idx === activeFrameIdx
                    ? "border-foreground/40 bg-selected text-foreground"
                    : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted",
                )}
              >
                <div className="font-mono text-xs">{frame.time}</div>
                <div className="truncate text-xs font-medium">{frame.label}</div>
              </button>
            ))}
          </div>
          <div className="flex items-start gap-1.5 text-xs text-warning">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{loop.mediaPreview.caveat}</span>
          </div>
        </div>
      ) : null}

      {loop.category === "missing_input" ? (
        <div className="space-y-2">
          {loop.inputOptions && loop.inputOptions.length > 0 ? (
            <div className="grid gap-1.5 sm:grid-cols-2">
              {loop.inputOptions.map((option) => {
                const selected = selectedInput === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => updateDraft({ selectedInput: option.id })}
                    className={cn(
                      "flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors",
                      selected
                        ? "border-foreground/40 bg-selected text-foreground"
                        : "border-border bg-background hover:bg-muted/60",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                        selected
                          ? "border-foreground bg-foreground text-background"
                          : "border-muted-foreground/50",
                      )}
                    >
                      {selected ? <Check className="size-2.5" aria-hidden="true" /> : null}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-foreground">
                        {option.label}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {option.hint}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {loop.allowFileDrop ? (
            <button
              type="button"
              onClick={() =>
                updateDraft({
                  attachedFile: attachedFile
                    ? null
                    : "ios-bottom-sheet-repro.mov (4.2 MB)",
                })
              }
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-md border border-dashed px-3 py-2 text-xs transition-colors",
                attachedFile
                  ? "border-success/60 bg-muted/40 text-foreground"
                  : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
            >
              <span className="flex items-center gap-2 truncate">
                <Upload className="size-3.5 shrink-0" aria-hidden="true" />
                {attachedFile
                  ? `Attached: ${attachedFile}`
                  : "Attach or drop screen recording (.mov / .mp4)"}
              </span>
              <span className="shrink-0 font-medium text-info">
                {attachedFile ? "Remove" : "Simulate attach"}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {loop.decisionOptions && loop.decisionOptions.length > 0 ? (
        <div className="space-y-1.5">
          {loop.decisionOptions.map((opt) => {
            const selected = selectedFork === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => updateDraft({ selectedFork: opt.id })}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-md border px-3 py-2 text-left transition-colors",
                  selected
                    ? "border-foreground/40 bg-selected text-foreground"
                    : "border-border bg-background hover:bg-muted/60",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    selected
                      ? "border-foreground bg-foreground text-background"
                      : "border-muted-foreground/50",
                  )}
                >
                  {selected ? <Check className="size-2.5" aria-hidden="true" /> : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      {opt.label}
                    </span>
                    {opt.recommended ? (
                      <Badge variant="secondary" className="text-xs">
                        Recommended
                      </Badge>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {opt.detail}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {loop.sweepItems && loop.sweepItems.length > 0 ? (
        <div className="divide-y divide-border/70 rounded-md border border-border bg-background">
          {loop.sweepItems.map((item) => {
            const checked = Boolean(checkedSweepIds[item.id]);
            return (
              <label
                key={item.id}
                className="flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2 text-xs hover:bg-muted/40"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(val) =>
                      updateDraft({
                        checkedSweepIds: {
                          ...checkedSweepIds,
                          [item.id]: Boolean(val),
                        },
                      })
                    }
                  />
                  <span
                    className={cn(
                      "truncate font-medium",
                      checked ? "text-foreground" : "text-muted-foreground line-through",
                    )}
                  >
                    {item.title}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">
                    {item.ageLabel}
                  </span>
                  <Badge variant="outline" className="text-xs">
                    {item.actionLabel}
                  </Badge>
                </span>
              </label>
            );
          })}
        </div>
      ) : null}

      {editingNotesOpen ? (
        <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
          <textarea
            value={editNotes}
            onChange={(e) => updateDraft({ editNotes: e.target.value })}
            rows={2}
            placeholder="e.g. Trim 0:34–0:48 by 4 seconds and run Safari playback check before PR..."
            className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:text-xs"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => updateDraft({ editingNotesOpen: false })}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={() =>
                onResolve(
                  editNotes.trim()
                    ? `Requested edits: "${editNotes.trim()}"`
                    : "Requested edits from Winston",
                )
              }
            >
              Send edit notes
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => updateDraft({ askOpen: !askOpen })}
          >
            <MessageSquare className="size-3.5" aria-hidden="true" />
            Ask Mayer
          </Button>
          <Link
            to={loop.href}
            className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            Open task
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {loop.externalUrl && loop.externalLabel ? (
            <Button variant="outline" size="sm" className="h-8 text-xs" asChild>
              <a href={loop.externalUrl} target="_blank" rel="noreferrer">
                {loop.externalLabel}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </Button>
          ) : null}

          {loop.secondaryActionLabel ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={() => {
                if (loop.category === "media_review") {
                  updateDraft({ editingNotesOpen: !editingNotesOpen });
                  return;
                }
                onResolve(`${loop.secondaryActionLabel} · recorded`);
              }}
            >
              {loop.secondaryActionLabel}
            </Button>
          ) : null}

          <Button
            type="button"
            size="sm"
            className="h-8 text-xs"
            disabled={loop.category === "batch_sweep" && selectedSweepCount === 0}
            onClick={() => {
              if (loop.category === "batch_sweep") {
                onResolve(`Swept ${selectedSweepCount} items via Mayer`);
                return;
              }
              if (loop.category === "decision_fork") {
                const chosen = loop.decisionOptions?.find((o) => o.id === selectedFork);
                onResolve(`Direction set: ${chosen?.label ?? loop.primaryActionLabel}`);
                return;
              }
              if (loop.category === "missing_input") {
                const chosen = loop.inputOptions?.find((o) => o.id === selectedInput);
                const detail = attachedFile
                  ? `${chosen?.label ?? "Selected"} + ${attachedFile}`
                  : chosen?.label ?? "Sent details";
                onResolve(`Resumed Mayer (${detail})`);
                return;
              }
              onResolve(`${loop.primaryActionLabel} · queued`);
            }}
          >
            {loop.category === "batch_sweep"
              ? `Sweep ${selectedSweepCount} selected`
              : loop.primaryActionLabel}
          </Button>
        </div>
      </div>

      {askOpen ? (
        <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
          {loop.quickQuestions.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {loop.quickQuestions.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => submitAsk(q)}
                  className="rounded-full border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-selected"
                >
                  {q}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={askDraft}
              onChange={(e) => updateDraft({ askDraft: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitAsk(askDraft);
              }}
              placeholder={`Ask Mayer about ${loop.title}...`}
              className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:h-8 sm:text-xs"
            />
            <Button
              type="button"
              size="sm"
              className="h-9 px-2.5 text-xs sm:h-8"
              disabled={!askDraft.trim()}
              onClick={() => submitAsk(askDraft)}
            >
              <Send className="size-3" aria-hidden="true" />
              Ask
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
