import { ArrowUpRight, ChevronDown } from "lucide-react";
import { CoordinatorChatDecisionReceipt } from "@/components/coordinator/CoordinatorChatDecisionReceipts";
import { cn } from "@/lib/utils";
import { ThreadItem } from "./ChatFrame";
import { CHAT_TASKS, CHAT_TASK_EVENTS, eventsFor, taskFor, toDecisionReceipt } from "./fixtures";
import { EventIcon, TaskId, TaskStatus, taskHref } from "./parts";

export function TodayEvents() {
  return (
    <>
      {CHAT_TASK_EVENTS.map((event) => (
        <ThreadItem key={event.id}>
          <CoordinatorChatDecisionReceipt receipt={toDecisionReceipt(event)} />
        </ThreadItem>
      ))}
    </>
  );
}

function LogLine({ eventId, inset = false }: { eventId: string; inset?: boolean }) {
  const event = CHAT_TASK_EVENTS.find((candidate) => candidate.id === eventId)!;
  const task = taskFor(event);
  return (
    <li>
      <a
        href={taskHref(task)}
        className={cn(
          "flex min-h-8 items-center gap-2 rounded-sm text-label text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
          inset ? "px-4" : "px-1",
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <EventIcon event={event} />
        </span>
        <span className="shrink-0">{event.verb}</span>
        <span className="min-w-0 truncate text-foreground">{event.request}</span>
        {event.detail ? <span className="shrink-0">· {event.detail}</span> : null}
        <TaskId task={task} />
        <span className="ml-auto shrink-0 pl-3 text-(length:--text-micro) tabular-nums">{event.ago}</span>
      </a>
    </li>
  );
}

export function LogLines() {
  return (
    <ThreadItem tight>
      <ul className="flex flex-col">
        {CHAT_TASK_EVENTS.map((event) => <LogLine key={event.id} eventId={event.id} />)}
      </ul>
    </ThreadItem>
  );
}

export function TaskCards() {
  return (
    <ThreadItem>
      <div className="flex flex-col gap-2">
        {CHAT_TASKS.map((task) => (
          <article key={task.id} className="overflow-hidden rounded-xl border border-border bg-card pb-2">
            <a href={taskHref(task)} className="flex items-center gap-3 px-4 pb-1.5 pt-3 transition-colors hover:bg-accent">
              <TaskStatus task={task} size="lg" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{task.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                <span className="font-mono">{task.identifier}</span> · {task.statusLabel}
              </span>
              <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </a>
            <ul className="px-4">
              {eventsFor(task).map((event) => (
                <li key={event.id} className="flex min-h-7 items-center gap-3 text-xs text-muted-foreground">
                  <span className="flex size-5 shrink-0 items-center justify-center">
                    <EventIcon event={event} />
                  </span>
                  <span className="shrink-0 text-foreground">{event.label}</span>
                  <span className="min-w-0 truncate">{event.request}</span>
                  <span className="ml-auto shrink-0 pl-3 pr-7 tabular-nums">{event.ago}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </ThreadItem>
  );
}

export function Digest({ expanded = false }: { expanded?: boolean }) {
  return (
    <ThreadItem>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center gap-3 px-4 py-3">
          <span className="flex shrink-0 items-center -space-x-1">
            {CHAT_TASKS.map((task) => (
              <span key={task.id} className="flex size-6 items-center justify-center rounded-full bg-card">
                <TaskStatus task={task} size="lg" />
              </span>
            ))}
          </span>
          <span className="shrink-0 text-sm font-medium">5 decisions on 3 tasks</span>
          <span className="flex min-w-0 items-center gap-2 truncate">
            {CHAT_TASKS.map((task) => <TaskId key={task.id} task={task} />)}
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">51m ago</span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", expanded && "rotate-180")} aria-hidden="true" />
        </div>
        {expanded ? (
          <ul className="flex flex-col border-t border-border py-1">
            {CHAT_TASK_EVENTS.map((event) => <LogLine key={event.id} eventId={event.id} inset />)}
          </ul>
        ) : null}
      </div>
    </ThreadItem>
  );
}

export function TaskChips() {
  return (
    <ThreadItem tight>
      <div className="flex flex-wrap gap-2 px-1">
        {CHAT_TASKS.map((task) => {
          const events = eventsFor(task);
          const summary = events.length > 1 ? `${events.length} decisions` : events[0]!.label;
          return (
            <a
              key={task.id}
              href={taskHref(task)}
              className="inline-flex h-8 max-w-full items-center gap-2 rounded-md border border-border bg-card pl-2 pr-2.5 text-label transition-colors hover:bg-accent"
            >
              <TaskStatus task={task} />
              <TaskId task={task} />
              <span className="min-w-0 truncate text-foreground">{task.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">· {summary}</span>
            </a>
          );
        })}
      </div>
    </ThreadItem>
  );
}

export function TimelineRail() {
  return (
    <ThreadItem>
      <ol className="flex flex-col px-1">
        {CHAT_TASK_EVENTS.map((event, index) => {
          const task = taskFor(event);
          const last = index === CHAT_TASK_EVENTS.length - 1;
          return (
            <li key={event.id} className="grid grid-cols-[4rem_1.25rem_minmax(0,1fr)] gap-x-3">
              <time className="pt-0.5 text-right text-xs tabular-nums text-muted-foreground">{event.clock}</time>
              <span className="relative flex justify-center">
                {last ? null : <span className="absolute inset-y-0 w-px bg-border" aria-hidden="true" />}
                <span className="relative flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground">
                  <EventIcon event={event} className="size-3" />
                </span>
              </span>
              <a href={taskHref(task)} className={cn("group min-w-0", last ? "pb-0" : "pb-4")}>
                <span className="block truncate text-sm">
                  <span className="font-medium group-hover:underline">{event.label}</span>
                  <span className="text-muted-foreground"> · {event.request}</span>
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  <span className="font-mono">{task.identifier}</span> · {task.title}
                </span>
              </a>
            </li>
          );
        })}
      </ol>
    </ThreadItem>
  );
}
