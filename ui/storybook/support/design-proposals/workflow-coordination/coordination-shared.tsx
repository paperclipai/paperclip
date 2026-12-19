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
import {
  ArrowLeft,
  Clock,
  Database,
  FileText,
  Link2,
  Maximize2,
  MessageSquare,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
import { MarkdownEditor, type MentionOption } from "@/components/MarkdownEditor";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  companySkillCatalog,
  coordinationAgents,
  primaryCoordinationAgent,
  type PrimaryAgentChatMessage,
  type RecordChecklistAttachment,
  type RuleSegment,
  type StructuredHumanRule,
} from "./coordination-data";

export const COORDINATION_EDITOR_MENTIONS: MentionOption[] = [
  ...coordinationAgents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    kind: "agent" as const,
    agentId: agent.id,
  })),
  ...companySkillCatalog.map((skill) => ({
    id: skill.id,
    name: `/${skill.slug}`,
    kind: "project" as const,
  })),
];

/**
 * Colored semantic status glyph for Plan & requirements checklist items,
 * reusing Paperclip's AA-tuned `--status-task-icon-*` token palette.
 */
export function ChecklistStatusGlyph({
  item,
  className,
}: {
  item: Pick<RecordChecklistAttachment, "outcome" | "reviewPhase" | "linkedTaskIdentifier" | "horizonLabel">;
  className?: string;
}) {
  if (item.outcome === "met") {
    return <StatusGlyph status="done" size="md" className={className} title="Met" />;
  }
  if (item.outcome === "waived" || item.outcome === "not_applicable") {
    return <StatusGlyph status="cancelled" size="md" className={className} title="Skipped or waived" />;
  }
  if (item.reviewPhase === "stale" || item.reviewPhase === "changes_requested") {
    return <StatusGlyph status="blocked" size="md" className={className} title="Needs revision or re-approval" />;
  }
  if (item.reviewPhase === "pending_review") {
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
  if (item.linkedTaskIdentifier) {
    return <StatusGlyph status="in_progress" size="md" className={className} title="Task in progress" />;
  }
  if (item.horizonLabel) {
    return <StatusGlyph status="backlog" size="md" className={className} title="Planned future milestone" />;
  }
  return <StatusGlyph status="in_review" size="md" className={className} title="Pending" />;
}

function stageToneStatus(tone: NonNullable<Extract<RuleSegment, { kind: "stage" }>["tone"]>): string {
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

export function RuleSegmentsLine({ segments }: { segments: readonly RuleSegment[] }) {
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
 * Structured visual explanation of an enforced CEL rule — highlights Records,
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

        {rule.recheckLine ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
            <RuleSegmentsLine segments={rule.recheckLine} />
          </div>
        ) : null}
      </div>

      {children}
    </div>
  );
}

export interface PrimaryAgentPromptTarget {
  /** Short badge shown to the user, e.g. "requirement:req-visuals-approved · db:marketing/deliverables" */
  targetBadge: string;
  /** Exact structured context block sent ahead of the user's message to Primary Agent chat. */
  contextLines: string[];
}

export function AskPrimaryAgentInput({
  target,
  placeholder,
  ariaLabel,
  onSendToPrimaryChat,
  compact = false,
}: {
  target: PrimaryAgentPromptTarget;
  placeholder: string;
  ariaLabel: string;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
  compact?: boolean;
}) {
  const [text, setText] = useState("");

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    onSendToPrimaryChat({
      id: `chat-msg-${Date.now()}`,
      sentAt: "Just now",
      targetBadge: target.targetBadge,
      contextHeader: target.contextLines.join("\n"),
      userRequest: trimmed,
      agentReply: `Got it — I have the context (${target.targetBadge}) and will update the configuration now.`,
    });
    setText("");
  };

  return (
    <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Sparkles
          className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          className={cn("pl-8 text-base", compact ? "h-8 md:text-xs" : "md:text-sm")}
        />
      </div>
      <Button
        type="submit"
        size={compact ? "xs" : "sm"}
        variant={text.trim() ? "default" : "outline"}
        disabled={!text.trim()}
      >
        <Send className="h-3 w-3" />
        <span>Send to {primaryCoordinationAgent.name}</span>
      </Button>
    </form>
  );
}

/**
 * Compact skill chip showing only the short skill name, with a hover tooltip
 * for its description (and optional routine provenance).
 */
export function SkillNameChip({
  slug,
  tooltip,
}: {
  slug: string;
  tooltip?: string;
}) {
  const catalogEntry = companySkillCatalog.find((entry) => entry.slug === slug);
  const tooltipText = tooltip ?? catalogEntry?.tagline;
  const chip = (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-1 font-mono text-xs text-foreground">
      <Wrench className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>{slug}</span>
    </span>
  );

  if (!tooltipText) return chip;

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-64">
          {tooltipText}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function PrimaryAgentChatBanner({
  latestMessage,
  onOpenChat,
  onDismiss,
}: {
  latestMessage: PrimaryAgentChatMessage | null;
  onOpenChat: () => void;
  onDismiss: () => void;
}) {
  if (!latestMessage) return null;
  return (
    <div
      role="status"
      data-testid="primary-agent-chat-receipt"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentAvatar agent={primaryCoordinationAgent} size={16} />
        <span className="truncate text-foreground">
          Sent to <strong>{primaryCoordinationAgent.name}</strong>: “{latestMessage.userRequest}”
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button type="button" variant="outline" size="xs" onClick={onOpenChat}>
          <MessageSquare className="h-3 w-3" />
          Open {primaryCoordinationAgent.name}’s chat
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

let sharedDrawerWidthPx: number | null = null;

/**
 * Shared Resizable Slide-Over Drawer used across Routines, Databases, Records,
 * and Primary Agent chat previews. Preserves user-resized width across all
 * drawer navigations and supports pointer drag, keyboard ArrowLeft/ArrowRight,
 * double-click reset, and an optional "Expand to full page" button beside Close.
 */
export function ResizableSlideOverDrawer({
  open,
  onOpenChange,
  title,
  subtitle,
  defaultWidth = 680,
  width: controlledWidth,
  onWidthChange,
  persistSharedWidth = true,
  minWidth = 420,
  onBack,
  backLabel,
  onExpandFullPage,
  expandLabel = "Open full page",
  headerActions,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  defaultWidth?: number;
  width?: number;
  onWidthChange?: (width: number) => void;
  persistSharedWidth?: boolean;
  minWidth?: number;
  onBack?: () => void;
  backLabel?: string;
  onExpandFullPage?: () => void;
  expandLabel?: string;
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  const [uncontrolledWidth, setUncontrolledWidth] = useState(() =>
    persistSharedWidth && sharedDrawerWidthPx != null ? sharedDrawerWidthPx : defaultWidth,
  );
  const width = controlledWidth ?? uncontrolledWidth;

  const updateWidth = useCallback(
    (next: number | ((prev: number) => number)) => {
      const resolved = typeof next === "function" ? next(clampedRef.current) : next;
      if (persistSharedWidth) {
        sharedDrawerWidthPx = resolved;
      }
      if (onWidthChange) {
        onWidthChange(resolved);
      } else {
        setUncontrolledWidth(resolved);
      }
    },
    [onWidthChange, persistSharedWidth],
  );
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const maxWidth = Math.max(minWidth, viewportWidth - 48);
  const clampedWidth = Math.min(Math.max(Math.round(width), minWidth), maxWidth);
  const clampedRef = useRef(clampedWidth);
  clampedRef.current = clampedWidth;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const stopDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    if (typeof document !== "undefined") {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    }
  }, []);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic event capture errors in tests.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: clampedRef.current,
    };
    if (typeof document !== "undefined") {
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    }
    setDragging(true);
  }, []);

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const next = Math.min(Math.max(drag.startWidth + (drag.startX - event.clientX), minWidth), maxWidth);
      updateWidth(next);
    },
    [maxWidth, minWidth, updateWidth],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 64 : 24;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        updateWidth((w) => Math.min(w + step, maxWidth));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        updateWidth((w) => Math.max(w - step, minWidth));
      } else if (event.key === "Home") {
        event.preventDefault();
        updateWidth(minWidth);
      } else if (event.key === "End") {
        event.preventDefault();
        updateWidth(maxWidth);
      }
    },
    [maxWidth, minWidth, updateWidth],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn("w-full gap-0 p-0 sm:max-w-none", dragging && "transition-none")}
        style={{ width: `${clampedWidth}px`, maxWidth: "100vw" }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize drawer"
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          aria-valuenow={clampedWidth}
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          onLostPointerCapture={stopDrag}
          onDoubleClick={() => updateWidth(defaultWidth)}
          onKeyDown={handleKeyDown}
          className="group absolute inset-y-0 -left-1 z-20 hidden w-2.5 cursor-col-resize touch-none outline-none sm:block"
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

        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            {onBack ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="-ml-1.5 text-muted-foreground"
                onClick={onBack}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{backLabel ?? "Back"}</span>
              </Button>
            ) : null}
            {subtitle ? (
              <span className="truncate font-mono text-xs text-muted-foreground">{subtitle}</span>
            ) : (
              <span className="truncate text-xs text-muted-foreground">{title}</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {headerActions}
            {onExpandFullPage ? (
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
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">{children}</div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * Slide-over view of the Primary Agent's chat thread showing the exact
 * structured context block + IDs + user prompt sent from any workflow surface.
 */
export function PrimaryAgentChatDrawer({
  open,
  onOpenChange,
  messages,
  onSendFollowUp,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  messages: readonly PrimaryAgentChatMessage[];
  onSendFollowUp: (text: string) => void;
}) {
  const [draft, setDraft] = useState("");
  return (
    <ResizableSlideOverDrawer
      open={open}
      onOpenChange={onOpenChange}
      title={`${primaryCoordinationAgent.name} · Primary agent chat`}
      subtitle={`Chat with ${primaryCoordinationAgent.name} (Primary agent)`}
      defaultWidth={520}
      persistSharedWidth={false}
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <AgentAvatar agent={primaryCoordinationAgent} size={24} />
          <div className="flex flex-col">
            <span className="text-sm font-semibold">{primaryCoordinationAgent.name}</span>
            <span className="text-xs text-muted-foreground">{primaryCoordinationAgent.role}</span>
          </div>
        </div>

        {messages.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Requests to update routines, triggers, or requirement rules arrive here with full context IDs attached.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((msg) => (
              <div key={msg.id} className="flex flex-col gap-2">
                <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>You</span>
                    <span>{msg.sentAt}</span>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-background/80 p-2 font-mono text-xs text-muted-foreground">
                    {msg.contextHeader}
                  </pre>
                  <p className="text-sm text-foreground">{msg.userRequest}</p>
                </div>

                <div className="flex items-start gap-2 rounded-lg bg-card p-2.5 text-sm">
                  <AgentAvatar agent={primaryCoordinationAgent} size={20} className="mt-0.5 shrink-0" />
                  <p className="text-sm text-muted-foreground">{msg.agentReply}</p>
                </div>
              </div>
            ))}
          </div>
        )}

        <form
          className="flex items-center gap-2 border-t border-border/60 pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.trim()) return;
            onSendFollowUp(draft.trim());
            setDraft("");
          }}
        >
          <Input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={`Message ${primaryCoordinationAgent.name}…`}
            aria-label={`Message ${primaryCoordinationAgent.name}`}
            className="text-base md:text-sm"
          />
          <Button type="submit" size="sm" disabled={!draft.trim()}>
            Send
          </Button>
        </form>
      </div>
    </ResizableSlideOverDrawer>
  );
}

/**
 * Shared Document / Markdown section using Paperclip's production `MarkdownEditor`
 * (`.paperclip-mdxeditor`) with formatting toolbar, `/` skill mentions, and Save/Cancel footer.
 */
export function ProductionMarkdownEditorSection({
  value,
  ariaLabel,
  saveLabel = "Save",
  editing,
  onEditingChange,
  onSave,
  minHeightClass = "min-h-(--sz-220px)",
  renderDisplay,
}: {
  value: string;
  ariaLabel: string;
  saveLabel?: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onSave: (nextMarkdown: string) => void;
  minHeightClass?: string;
  renderDisplay?: (markdown: string) => ReactNode;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value, editing]);

  if (!editing) {
    return renderDisplay ? (
      <>{renderDisplay(value)}</>
    ) : (
      <MarkdownBody className="text-sm text-foreground" linkIssueReferences>
        {value}
      </MarkdownBody>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <MarkdownEditor
        value={draft}
        onChange={setDraft}
        ariaLabel={ariaLabel}
        placeholder="Write Markdown, or type / to reference a skill…"
        bordered
        formattingToolbar
        mentions={COORDINATION_EDITOR_MENTIONS}
        contentClassName={cn("paperclip-edit-in-place-content text-sm leading-7", minHeightClass)}
        onSubmit={() => {
          onSave(draft);
          onEditingChange(false);
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setDraft(value);
            onEditingChange(false);
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => {
            onSave(draft);
            onEditingChange(false);
          }}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}
