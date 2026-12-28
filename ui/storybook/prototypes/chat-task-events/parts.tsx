import { Check, CheckCheck, ListChecks, MessageSquare, type LucideIcon } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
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
