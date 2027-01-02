import { useEffect, useRef, useState } from "react";
import type { MinichatContextKind, MinichatPageContextPayload } from "@paperclipai/shared";
import {
  Database,
  FileText,
  Folder,
  Info,
  Link2,
  Repeat,
  Sliders,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export function ContextKindIcon({
  kind,
  className,
}: {
  kind: MinichatContextKind;
  className?: string;
}) {
  switch (kind) {
    case "document":
    case "record":
      return <FileText className={className} aria-hidden="true" />;
    case "database":
      return <Database className={className} aria-hidden="true" />;
    case "agent_config":
      return <Sliders className={className} aria-hidden="true" />;
    case "routine":
      return <Repeat className={className} aria-hidden="true" />;
    case "skill":
      return <Wrench className={className} aria-hidden="true" />;
    case "project":
      return <Folder className={className} aria-hidden="true" />;
    default:
      return <Sparkles className={className} aria-hidden="true" />;
  }
}

export function MinichatContextDetailsCard({
  context,
  heading = "Context sent to agent",
}: {
  context: MinichatPageContextPayload;
  heading?: string;
}) {
  return (
    <div className="space-y-2.5 text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <ContextKindIcon kind={context.kind} className="size-3.5 text-muted-foreground" />
          <span>{heading}</span>
        </span>
        <Badge variant="secondary" className="px-1.5 py-0 text-(length:--text-micro) font-medium">
          {context.kindLabel}
        </Badge>
      </div>

      <dl className="space-y-1.5 border-t border-border pt-2 text-xs">
        {context.params.map((param) => (
          <div key={param.label} className="flex items-baseline justify-between gap-3">
            <dt className="shrink-0 text-muted-foreground">{param.label}</dt>
            <dd
              className={cn(
                "min-w-0 truncate text-right text-foreground",
                param.mono && "font-mono text-(length:--text-micro)",
              )}
              title={param.value}
            >
              {param.value}
            </dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-3 border-t border-border/70 pt-1.5">
          <dt className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
            <Link2 className="size-3" aria-hidden="true" />
            <span>Page URL</span>
          </dt>
          <dd
            className="min-w-0 truncate font-mono text-(length:--text-micro) text-(--info)"
            title={context.pageUrl}
          >
            {context.pageUrl}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * Quiet "Sent from <kind>" indicator displayed beneath messages sent via Minichat,
 * revealing the structured page context and URL on hover or focus. Used in both
 * MinichatWindow and full `/chats/:agentRef` threads (`TaskChatBubble`).
 */
export function SentFromContextBadge({
  context,
  defaultOpen = false,
  side = "left",
}: {
  context: MinichatPageContextPayload;
  defaultOpen?: boolean;
  side?: "top" | "bottom" | "left" | "right";
}) {
  const [open, setOpen] = useState(defaultOpen);
  const closeTimerRef = useRef<number | null>(null);

  const openNow = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen(true);
  };

  const scheduleClose = () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 140);
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="sent-from-context-badge"
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          className={cn(
            "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-(length:--text-micro) text-muted-foreground transition-colors",
            "hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            open && "bg-muted text-foreground",
          )}
        >
          <ContextKindIcon kind={context.kind} className="size-3 shrink-0" />
          <span>Sent from {context.kindLabel.toLowerCase()}</span>
          <Info className="size-2.5 opacity-60" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={8}
        onMouseEnter={openNow}
        onMouseLeave={scheduleClose}
        className="w-72 rounded-xl border border-border bg-popover p-3 shadow-(--shadow-menu)"
      >
        <MinichatContextDetailsCard context={context} />
      </PopoverContent>
    </Popover>
  );
}
