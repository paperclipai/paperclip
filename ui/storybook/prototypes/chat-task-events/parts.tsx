import type { DecisionHistoryItem } from "@paperclipai/shared";
import { ArrowUpRight, Check, CheckCheck, ListChecks, MessageSquare, RotateCcw, X, type LucideIcon } from "lucide-react";
import { CoordinatorRelativeTime } from "@/components/coordinator/CoordinatorRelativeTime";
import { StatusIcon } from "@/components/StatusIcon";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { ChatTask, ChatTaskEvent, TaskEventKind } from "./fixtures";

export const KIND_ICON: Record<TaskEventKind, LucideIcon> = {
  answered: MessageSquare,
  reviewed: ListChecks,
  approved: Check,
  closed: CheckCheck,
};

export const taskHref = (task: ChatTask) => `/PAP/issues/${task.identifier}`;

export function TaskId({ task, className }: { task: ChatTask; className?: string }) {
  return <span className={cn("shrink-0 font-mono text-xs text-muted-foreground", className)}>{task.identifier}</span>;
}

export function TaskStatus({ task, size = "md" }: { task: ChatTask; size?: "sm" | "md" | "lg" }) {
  return <StatusIcon status={task.status} size={size} />;
}

export function EventIcon({ event, className }: { event: ChatTaskEvent; className?: string }) {
  const Icon = KIND_ICON[event.kind];
  return <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden="true" />;
}

export function eventSentence(event: ChatTaskEvent) {
  return event.byViewer ? `You ${event.verb.toLowerCase()}` : event.verb;
}

/**
 * The receipt card the chat showed before a closed request became a quiet
 * line. The baseline frames use this frozen copy, so they keep the card look
 * when the shipped component changes.
 */
export function ReceiptCardBaseline({ receipt }: { receipt: DecisionHistoryItem }) {
  const Icon = receipt.outcome === "answered" ? MessageSquare : receipt.outcome === "changes_requested" ? RotateCcw : receipt.outcome === "rejected" ? X : Check;
  return (
    <Link to={receipt.href} className="coordinator-decision-receipt">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{receipt.label}</span>
        <span className="block truncate text-xs text-muted-foreground"><span className="font-mono">{receipt.issueIdentifier ?? receipt.issueId}</span> · {receipt.title}</span>
      </span>
      <CoordinatorRelativeTime value={receipt.resolvedAt} className="shrink-0 text-xs text-muted-foreground" />
      <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </Link>
  );
}
