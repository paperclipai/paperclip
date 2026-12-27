import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  Clock,
  Database,
  FileText,
  Link2,
  Maximize2,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import type {
  CoordinationRuleSegment,
  RecordReviewPhase,
  RequirementOutcome,
  StructuredHumanRule,
} from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { MarkdownBody } from "@/components/MarkdownBody";
import { LazyMarkdownEditor as MarkdownEditor, type MentionOption } from "@/components/LazyMarkdownEditor";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate } from "@/lib/router";
import { agentRouteRef, cn } from "@/lib/utils";

/**
 * Colored semantic status glyph for Plan & requirements checklist items,
 * reusing Paperclip's AA-tuned `--status-task-icon-*` token palette.
 */
export function ChecklistStatusGlyph({
  outcome,
  reviewPhase,
  hasActiveTask,
  className,
}: {
  outcome: RequirementOutcome;
  reviewPhase?: RecordReviewPhase | null;
  hasActiveTask?: boolean;
  className?: string;
}) {
  if (outcome === "met") {
    return <StatusGlyph status="done" size="md" className={className} title="Met" />;
  }
  if (outcome === "waived" || outcome === "not_applicable") {
    return <StatusGlyph status="cancelled" size="md" className={className} title="Skipped or waived" />;
  }
  if (reviewPhase === "stale" || reviewPhase === "changes_requested") {
    return <StatusGlyph status="blocked" size="md" className={className} title="Needs revision or re-approval" />;
  }
  if (reviewPhase === "pending_review") {
    return (
      <Clock
        size={16}
        role="img"
        aria-label="Waiting on review"
        className={cn("inline-block shrink-0 align-middle", className)}
        style={{ color: "var(--status-task-icon-todo)" }}
      />
    );
  }
  if (hasActiveTask) {
    return <StatusGlyph status="in_progress" size="md" className={className} title="Task in progress" />;
  }
  return <StatusGlyph status="in_review" size="md" className={className} title="Pending" />;
}

function stageToneStatus(tone: NonNullable<Extract<CoordinationRuleSegment, { kind: "stage" }>["tone"]>): string {
  switch (tone) {
    case "done":
      return "done";
    case "active":
      return "in_progress";
    case "review":
      return "monitoring";
    case "blocked":
      return "blocked";
    default:
      return "cancelled";
  }
}

export function RuleSegmentsLine({ segments }: { segments: readonly CoordinationRuleSegment[] }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-5 text-muted-foreground">
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return <span key={idx}>{seg.text}</span>;
        }
        if (seg.kind === "emphasis") {
          return (
            <strong key={idx} className="font-semibold text-foreground">
              {seg.text}
            </strong>
          );
        }
        if (seg.kind === "record") {
          return (
            <span
              key={idx}
              title={seg.path}
              className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-medium text-foreground"
            >
              <Database className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{seg.label}</span>
            </span>
          );
        }
        if (seg.kind === "stage") {
          return (
            <span
              key={idx}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-medium text-foreground"
            >
              <StatusGlyph status={stageToneStatus(seg.tone ?? "active")} size="sm" />
              <span>{seg.label}</span>
            </span>
          );
        }
        if (seg.kind === "relation") {
          return (
            <span
              key={idx}
              className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-medium text-foreground"
            >
              <Link2 className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{seg.label}</span>
            </span>
          );
        }
        return (
          <span
            key={idx}
            className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs text-foreground"
          >
            <FileText className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{seg.label}</span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * Structured visual explanation of an enforced rule — highlights Records,
 * Stages, Relations, and Fields clearly without showing raw CEL code.
 */
export function VisualRuleCard({
  rule,
  title = "Enforced rule",
  children,
}: {
  rule: StructuredHumanRule;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/80 bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <RuleSegmentsLine segments={rule.gateLine} />
        </div>

        {rule.conditionLines.length > 0 ? (
          <ul className="flex flex-col gap-1.5 border-l-2 border-border pl-3">
            {rule.conditionLines.map((line, index) => (
              <li key={index} className="flex flex-wrap items-center">
                <RuleSegmentsLine segments={line} />
              </li>
            ))}
          </ul>
        ) : null}

        {rule.recheckLine && rule.recheckLine.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
            <RuleSegmentsLine segments={rule.recheckLine} />
          </div>
        ) : null}
      </div>

      {children}
    </div>
  );
}

/**
 * Compact skill chip showing only the short skill name, with a hover tooltip
 * for its description and routine provenance.
 */
export function SkillNameChip({
  slug,
  tooltip,
}: {
  slug: string;
  tooltip?: string | null;
}) {
  const chip = (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-1 font-mono text-xs text-foreground">
      <Wrench className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>{slug}</span>
    </span>
  );

  if (!tooltip) return chip;

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-64">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Sends a contextual request directly to the user's primary agent chat and opens
 * the chat thread. Never renders technical context subtext below the input.
 */
export function AskPrimaryAgentInput({
  companyId,
  contextLines,
  placeholder,
  ariaLabel,
  compact = false,
  onSent,
}: {
  companyId: string;
  contextLines: string[];
  placeholder?: string;
  ariaLabel: string;
  compact?: boolean;
  onSent?: () => void;
}) {
  const [text, setText] = useState("");
  const navigate = useNavigate();
  const primary = usePrimaryAgentPresentation(companyId);
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId && !primary?.primaryAgent),
  });

  const targetAgent =
    primary?.primaryAgent ??
    agentsQuery.data?.find((agent) => agent.status !== "terminated") ??
    null;

  const sendMutation = useMutation({
    mutationFn: async (userMessage: string) => {
      if (!targetAgent) throw new Error("No active agent available in this company");
      const ref = agentRouteRef(targetAgent);
      const chatIssue = await agentChatsApi.ensure(companyId, ref);
      const body =
        contextLines.length > 0
          ? `${userMessage}\n\n---\nContext:\n${contextLines.map((line) => `- ${line}`).join("\n")}`
          : userMessage;
      await issuesApi.addComment(chatIssue.id, body, true);
      return ref;
    },
    onSuccess: (ref) => {
      setText("");
      onSent?.();
      navigate(`/chats/${encodeURIComponent(ref)}`);
    },
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || !targetAgent || sendMutation.isPending) return;
    sendMutation.mutate(trimmed);
  };

  const agentName = targetAgent?.name ?? "agent";

  return (
    <div className="flex flex-col gap-1">
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Sparkles
            className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={placeholder ?? `Ask ${agentName} to update rules, triggers, or setup…`}
            aria-label={ariaLabel}
            disabled={!targetAgent || sendMutation.isPending}
            className={cn("pl-8 text-base", compact ? "h-8 md:text-xs" : "md:text-sm")}
          />
        </div>
        <Button
          type="submit"
          size={compact ? "xs" : "sm"}
          variant={text.trim() ? "default" : "outline"}
          disabled={!text.trim() || !targetAgent || sendMutation.isPending}
        >
          <Send className="h-3 w-3" />
          <span>{sendMutation.isPending ? "Sending…" : `Send to ${agentName}`}</span>
        </Button>
      </form>
      {sendMutation.error ? (
        <p role="alert" className="text-xs text-destructive">
          {describeError(sendMutation.error).body}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Editable Markdown block using Paperclip's shared `MarkdownEditor` and `MarkdownBody`.
 */
export function CoordinationMarkdownSection({
  value,
  placeholder,
  ariaLabel,
  saveLabel = "Save",
  editing,
  onEditingChange,
  onSave,
  saving = false,
  mentions,
  minHeightClass = "min-h-36",
  emptyLabel = "Nothing written yet.",
}: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  saveLabel?: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onSave: (next: string) => void | Promise<unknown>;
  saving?: boolean;
  mentions?: MentionOption[];
  minHeightClass?: string;
  emptyLabel?: string;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  if (!editing) {
    return value.trim() ? (
      <div className="rounded-lg border border-border/60 bg-background px-4 py-3">
        <MarkdownBody>{value}</MarkdownBody>
      </div>
    ) : (
      <p className="rounded-lg border border-dashed border-border/70 px-4 py-3 text-sm text-muted-foreground">
        {emptyLabel}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2" aria-label={ariaLabel}>
      <MarkdownEditor
        value={draft}
        onChange={setDraft}
        placeholder={placeholder}
        mentions={mentions}
        bordered
        contentClassName={minHeightClass}
        onSubmit={() => {
          void Promise.resolve(onSave(draft)).then(() => onEditingChange(false));
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={saving}
          onClick={() => {
            setDraft(value);
            onEditingChange(false);
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="xs"
          disabled={saving}
          onClick={() => {
            void Promise.resolve(onSave(draft)).then(() => onEditingChange(false));
          }}
        >
          {saving ? "Saving…" : saveLabel}
        </Button>
      </div>
    </div>
  );
}

const COORDINATION_DRAWER_STORAGE_KEY = "paperclip:coordination-drawer-width";
const DRAWER_DEFAULT_WIDTH_TOKEN = "--sz-record-drawer-default";
const DRAWER_MIN_WIDTH_TOKEN = "--sz-record-drawer-min";
const DRAWER_VIEWPORT_MARGIN_TOKEN = "--sz-record-drawer-viewport-margin";
const DEFAULT_DRAWER_WIDTH_FALLBACK = 672;
const MIN_DRAWER_WIDTH_FALLBACK = 400;
const VIEWPORT_MARGIN_FALLBACK = 48;

function readCssPxToken(tokenName: string, fallback: number): number {
  if (typeof window === "undefined") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getDefaultDrawerWidth(): number {
  return readCssPxToken(DRAWER_DEFAULT_WIDTH_TOKEN, DEFAULT_DRAWER_WIDTH_FALLBACK);
}

function getMinDrawerWidth(): number {
  return readCssPxToken(DRAWER_MIN_WIDTH_TOKEN, MIN_DRAWER_WIDTH_FALLBACK);
}

function getDrawerViewportMargin(): number {
  return readCssPxToken(DRAWER_VIEWPORT_MARGIN_TOKEN, VIEWPORT_MARGIN_FALLBACK);
}

function readInitialDrawerWidth(): number {
  const defaultWidth = getDefaultDrawerWidth();
  const minWidth = getMinDrawerWidth();
  if (typeof window === "undefined") return defaultWidth;
  try {
    const raw = window.localStorage.getItem(COORDINATION_DRAWER_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed >= minWidth ? Math.round(parsed) : defaultWidth;
  } catch {
    return defaultWidth;
  }
}

function clampWidth(width: number, viewportWidth: number): number {
  const minWidth = getMinDrawerWidth();
  const margin = getDrawerViewportMargin();
  const max = Math.max(minWidth, viewportWidth - margin);
  return Math.min(Math.max(Math.round(width), minWidth), max);
}

/**
 * Right slide-over drawer with a draggable resize handle on the left edge,
 * persistent width across drawer navigations, a single top header, optional
 * Back navigation, and a full-page expand link beside Close.
 */
export function ResizableSlideOverDrawer({
  open,
  onOpenChange,
  title,
  headerLabel,
  onBack,
  backLabel,
  fullPageHref,
  onExpandFullPage,
  expandLabel = "Open full page",
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  headerLabel: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  fullPageHref?: string;
  onExpandFullPage?: () => void;
  expandLabel?: string;
  children: ReactNode;
}) {
  const [preferredWidth, setPreferredWidth] = useState<number>(() => readInitialDrawerWidth());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  const [dragging, setDragging] = useState(false);

  const minDrawerWidth = getMinDrawerWidth();
  const viewportMargin = getDrawerViewportMargin();
  const displayedWidth = clampWidth(preferredWidth, viewportWidth);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const persistWidth = useCallback((width: number) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(COORDINATION_DRAWER_STORAGE_KEY, String(Math.round(width)));
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic event errors.
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: displayedWidth,
      };
      setDragging(true);
    },
    [displayedWidth],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const next = clampWidth(drag.startWidth + (drag.startX - event.clientX), viewportWidth);
      setPreferredWidth(next);
    },
    [viewportWidth],
  );

  const handlePointerUp = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    persistWidth(preferredWidth);
  }, [persistWidth, preferredWidth]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 64 : 24;
      let next: number | null = null;
      if (event.key === "ArrowLeft") next = clampWidth(displayedWidth + step, viewportWidth);
      if (event.key === "ArrowRight") next = clampWidth(displayedWidth - step, viewportWidth);
      if (next === null) return;
      event.preventDefault();
      setPreferredWidth(next);
      persistWidth(next);
    },
    [displayedWidth, persistWidth, viewportWidth],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn("flex w-full flex-col gap-0 p-0 sm:max-w-none", dragging && "transition-none")}
        style={{ width: `${displayedWidth}px`, maxWidth: "100vw" }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize drawer"
          aria-valuemin={minDrawerWidth}
          aria-valuemax={Math.max(minDrawerWidth, viewportWidth - viewportMargin)}
          aria-valuenow={displayedWidth}
          tabIndex={0}
          className="pane-resize-handle group absolute inset-y-0 -left-1 z-20 hidden w-2 cursor-col-resize touch-none outline-none sm:block"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
          onKeyDown={handleKeyDown}
        >
          <div
            className={cn(
              "mx-auto h-full w-0.5 transition-colors",
              dragging ? "bg-ring" : "bg-transparent group-hover:bg-ring group-focus-visible:bg-ring",
            )}
          />
        </div>

        <SheetHeader className="sr-only">
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>

        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            {onBack ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onBack}
                className="h-7 gap-1 px-2 text-muted-foreground"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{backLabel ?? "Back"}</span>
              </Button>
            ) : null}
            <div className="min-w-0 truncate text-xs text-muted-foreground">{headerLabel}</div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {fullPageHref ? (
              <Button asChild variant="ghost" size="icon-xs">
                <Link
                  to={fullPageHref}
                  aria-label={expandLabel}
                  title={expandLabel}
                  onClick={() => onOpenChange(false)}
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </Link>
              </Button>
            ) : onExpandFullPage ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={expandLabel}
                title={expandLabel}
                onClick={onExpandFullPage}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Close drawer"
              title="Close"
              onClick={() => onOpenChange(false)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
      </SheetContent>
    </Sheet>
  );
}
