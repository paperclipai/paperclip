import { ChevronDown, ChevronRight, ListTodo, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ThreadItem } from "./ChatFrame";
import { CHAT_TASKS, eventsFor, latestEventFor } from "./fixtures";
import { EventIcon, TaskId, TaskStatus, taskHref } from "./parts";

export function DockedTray({ expanded = true }: { expanded?: boolean }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center gap-2 px-3 py-2">
        <ListTodo className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-sm font-medium text-foreground">Tasks in this chat</span>
        <span className="text-xs text-muted-foreground">3 tasks · 5 decisions</span>
        {expanded ? null : (
          <span className="ml-2 flex shrink-0 items-center gap-1.5">
            {CHAT_TASKS.map((task) => <TaskStatus key={task.id} task={task} />)}
          </span>
        )}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">Latest 51m ago</span>
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", expanded && "rotate-180")} aria-hidden="true" />
      </div>
      {expanded ? (
        <ul className="divide-y divide-border border-t border-border">
          {CHAT_TASKS.map((task) => {
            const latest = latestEventFor(task);
            const count = eventsFor(task).length;
            return (
              <li key={task.id}>
                <a href={taskHref(task)} className="flex h-9 items-center gap-2 px-3 text-label transition-colors hover:bg-accent">
                  <TaskStatus task={task} />
                  <span className="min-w-0 truncate text-foreground">{task.title}</span>
                  <TaskId task={task} />
                  <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-3 text-xs text-muted-foreground">
                    <EventIcon event={latest} className="size-3" />
                    <span>{latest.label}</span>
                    {count > 1 ? <span>+{count - 1}</span> : null}
                    <span className="tabular-nums">· {latest.ago}</span>
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

export function PanelPointer() {
  return (
    <ThreadItem tight>
      <a
        href="#tasks-panel"
        className="flex min-h-8 items-center gap-2 rounded-sm px-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <ListTodo className="size-3.5" aria-hidden="true" />
        </span>
        <span>5 decisions on 3 tasks</span>
        <span className="flex items-center gap-1.5">
          {CHAT_TASKS.map((task) => <TaskStatus key={task.id} task={task} size="sm" />)}
        </span>
        <span>· 51m ago</span>
        <ChevronRight className="size-3.5" aria-hidden="true" />
      </a>
    </ThreadItem>
  );
}

function PanelTab({ label, count, active = false }: { label: string; count?: number; active?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium",
        active ? "bg-(--side-panel-streamlined-tab-active-bg) text-foreground" : "text-muted-foreground",
      )}
    >
      {label}
      {count ? <span className="text-xs text-muted-foreground">{count}</span> : null}
    </span>
  );
}

export function TasksPanel() {
  return (
    <aside id="tasks-panel" className="flex w-96 shrink-0 flex-col border-l border-border bg-(--side-panel-bg) text-(--side-panel-fg)">
      <header className="flex h-(--side-panel-header-height) shrink-0 items-center gap-1 px-2">
        <PanelTab label="Tasks" count={3} active />
        <PanelTab label="Artifacts" />
        <span className="ml-auto flex size-7 items-center justify-center text-muted-foreground">
          <X className="size-4" aria-hidden="true" />
        </span>
      </header>
      <div className="flex flex-col gap-5 px-4 pb-6 pt-3">
        {CHAT_TASKS.map((task) => (
          <section key={task.id} className="flex flex-col gap-2">
            <a href={taskHref(task)} className="group flex items-start gap-2.5">
              <span className="mt-0.5 flex shrink-0">
                <TaskStatus task={task} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground group-hover:underline">{task.title}</span>
                <span className="block text-xs text-muted-foreground">
                  <span className="font-mono">{task.identifier}</span> · {task.statusLabel} · {task.assignee}
                </span>
              </span>
            </a>
            <ol className="ml-2 flex flex-col gap-2 border-l border-border pl-4">
              {eventsFor(task).map((event) => (
                <li key={event.id} className="flex items-start gap-2 text-xs text-muted-foreground">
                  <EventIcon event={event} className="mt-0.5 size-3" />
                  <span className="min-w-0 flex-1">
                    <span className="text-foreground">{event.label}</span>
                    <span className="block truncate">{event.request}</span>
                  </span>
                  <span className="shrink-0 tabular-nums">{event.ago}</span>
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
    </aside>
  );
}
