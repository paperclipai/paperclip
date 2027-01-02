import { ThreadItem } from "./ChatFrame";
import { CHAT_TASK_EVENTS, taskFor } from "./fixtures";
import { EventIcon, TaskId, eventSentence, taskHref } from "./parts";

export function SystemNotes() {
  return (
    <ThreadItem>
      <div className="flex flex-col items-center gap-1">
        <div className="mb-1 flex w-full items-center gap-3 text-(length:--text-micro) text-muted-foreground">
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
          <span>5 decisions since this reply</span>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </div>
        {CHAT_TASK_EVENTS.map((event) => {
          const task = taskFor(event);
          return (
            <a
              key={event.id}
              href={taskHref(task)}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <EventIcon event={event} className="size-3" />
              <span className="shrink-0">{eventSentence(event)}</span>
              <span className="min-w-0 truncate text-foreground">{event.request}</span>
              {event.detail ? <span className="shrink-0">({event.detail})</span> : null}
              <span className="shrink-0">·</span>
              <TaskId task={task} />
              <span className="shrink-0">· {event.ago}</span>
            </a>
          );
        })}
      </div>
    </ThreadItem>
  );
}

export function ViewerSide() {
  const mine = CHAT_TASK_EVENTS.filter((event) => event.byViewer);
  const system = CHAT_TASK_EVENTS.filter((event) => !event.byViewer);
  return (
    <>
      <ThreadItem>
        <div className="flex flex-col items-end gap-1.5">
          {mine.map((event) => {
            const task = taskFor(event);
            return (
              <div key={event.id} className="flex w-full items-center justify-end gap-2">
                <span className="shrink-0 text-(length:--text-micro) text-muted-foreground">{event.ago}</span>
                <a
                  href={taskHref(task)}
                  className="flex min-w-0 max-w-(--pct-85) items-center gap-2 rounded-2xl rounded-br-tail border border-(--liveness-blue)/40 bg-(--liveness-blue)/10 px-3 py-1.5 text-label transition-colors hover:bg-(--liveness-blue)/20"
                >
                  <EventIcon event={event} className="text-info" />
                  <span className="shrink-0 font-medium text-foreground">{event.verb}</span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {event.request}
                    {event.detail ? ` · ${event.detail}` : ""}
                  </span>
                  <TaskId task={task} />
                </a>
              </div>
            );
          })}
        </div>
      </ThreadItem>
      <ThreadItem tight>
        <div className="flex flex-col items-center">
          {system.map((event) => {
            const task = taskFor(event);
            return (
              <a
                key={event.id}
                href={taskHref(task)}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <EventIcon event={event} className="size-3" />
                <span>{event.verb}</span>
                <span>· {event.request} ·</span>
                <TaskId task={task} />
                <span>· {event.ago}</span>
              </a>
            );
          })}
        </div>
      </ThreadItem>
    </>
  );
}

export function Ledger() {
  return (
    <ThreadItem>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="grid grid-cols-[11rem_minmax(0,1fr)_6rem_4rem] items-center gap-4 border-b border-border px-4 py-2 text-(length:--text-micro) text-muted-foreground">
          <span>Outcome</span>
          <span>Request</span>
          <span>Task</span>
          <span className="text-right">When</span>
        </div>
        <ul className="divide-y divide-border">
          {CHAT_TASK_EVENTS.map((event) => {
            const task = taskFor(event);
            return (
              <li key={event.id}>
                <a
                  href={taskHref(task)}
                  className="grid h-10 grid-cols-[11rem_minmax(0,1fr)_6rem_4rem] items-center gap-4 px-4 text-label transition-colors hover:bg-accent"
                >
                  <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                    <EventIcon event={event} className="text-muted-foreground" />
                    <span className="truncate">{event.label}</span>
                  </span>
                  <span className="truncate text-muted-foreground">{event.request}</span>
                  <TaskId task={task} />
                  <span className="text-right text-xs tabular-nums text-muted-foreground">{event.ago}</span>
                </a>
              </li>
            );
          })}
        </ul>
      </div>
    </ThreadItem>
  );
}
