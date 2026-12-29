import { ChevronLeft, ChevronRight } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
import { cn } from "@/lib/utils";
import { ThreadItem } from "../chat-task-events/ChatFrame";
import { HISTORY, MIX_ITEMS, MIX_TASKS, NEEDS_YOU, mixTask, type MixItem } from "./fixtures";
import { AskActions, Eyebrow, ItemIcon, OptionPills, QuietLine, TaskGlyph, TaskId, taskHref } from "./parts";

/** 03 · The thread keeps only history, as quiet lines. */
export function QuietHistory() {
  return (
    <ThreadItem tight>
      <div className="flex flex-col">
        {HISTORY.map((item) => <QuietLine key={item.id} item={item} />)}
      </div>
    </ThreadItem>
  );
}

/** 03 · Everything that needs the viewer waits above the composer, one at a time. */
export function ActionDock() {
  const item = NEEDS_YOU[0]!;
  const task = mixTask(item);
  return (
    <div className="relative pt-2">
      <span className="absolute inset-x-4 top-0 h-3 rounded-t-lg border border-b-0 border-border bg-muted/40" aria-hidden="true" />
      <span className="absolute inset-x-2 top-1 h-3 rounded-t-lg border border-b-0 border-border bg-muted/60" aria-hidden="true" />
      <div className="relative rounded-lg border border-interactive/50 bg-card px-3 py-2.5">
        <div className="flex items-center gap-2">
          <ItemIcon item={item} className="text-info" />
          <Eyebrow tone="info">Needs you</Eyebrow>
          <span className="text-xs text-muted-foreground">1 of {NEEDS_YOU.length}</span>
          <span className="ml-auto flex items-center gap-1 text-muted-foreground">
            <ChevronLeft className="size-4 opacity-40" aria-hidden="true" />
            <ChevronRight className="size-4" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-center gap-3">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">{item.title}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <TaskGlyph task={task} size="sm" />
              <TaskId task={task} />
              <span className="min-w-0 truncate">· {task.title} · {item.actorName} · {item.ago}</span>
            </span>
          </span>
          <AskActions item={item} />
        </div>
      </div>
    </div>
  );
}

const LANES = [
  { taskId: "task-social", line: "bg-info", dot: "bg-info", ring: "border-info" },
  { taskId: "task-model", line: "bg-review", dot: "bg-review", ring: "border-review" },
  { taskId: "task-private", line: "bg-success", dot: "bg-success", ring: "border-success" },
  { taskId: "task-audit", line: "bg-muted-foreground", dot: "bg-muted-foreground", ring: "border-muted-foreground" },
] as const;

function laneRange(taskId: string) {
  const rows = MIX_ITEMS.map((item, index) => (item.taskId === taskId ? index : -1)).filter((index) => index >= 0);
  const task = MIX_TASKS.find((candidate) => candidate.id === taskId)!;
  const open = task.status !== "done" && task.origin !== "suggested";
  return { first: rows[0]!, last: open ? MIX_ITEMS.length - 1 : rows.at(-1)!, open };
}

function LaneCell({ lane, row, item }: { lane: (typeof LANES)[number]; row: number; item: MixItem }) {
  const { first, last, open } = laneRange(lane.taskId);
  const alive = row >= first && row <= last;
  const here = item.taskId === lane.taskId;
  const above = alive && row > first;
  const below = alive && (row < last || open);
  return (
    <span className="relative flex items-center justify-center">
      {above ? <span className={cn("absolute left-1/2 top-0 h-1/2 w-px -translate-x-1/2 opacity-50", lane.line)} aria-hidden="true" /> : null}
      {below ? <span className={cn("absolute bottom-0 left-1/2 h-1/2 w-px -translate-x-1/2 opacity-50", lane.line)} aria-hidden="true" /> : null}
      {here ? (
        item.weight === "needs_you" ? (
          <span className="relative size-3 rotate-45 rounded-xs bg-interactive ring-4 ring-interactive/25" aria-hidden="true" />
        ) : item.weight === "milestone" ? (
          <span className={cn("relative size-3 rounded-full", lane.dot)} aria-hidden="true" />
        ) : (
          <span className={cn("relative size-2 rounded-full border bg-background", lane.ring)} aria-hidden="true" />
        )
      ) : null}
    </span>
  );
}

/** 07 · A lane per task. Read down a lane for one task, across a row for one moment. */
export function TaskLanes() {
  return (
    <ThreadItem>
      <div className="rounded-xl border border-border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-3 text-xs text-muted-foreground">
          {LANES.map((lane) => {
            const task = MIX_TASKS.find((candidate) => candidate.id === lane.taskId)!;
            return (
              <a key={lane.taskId} href={taskHref(task)} className="flex items-center gap-1.5 hover:text-foreground">
                <span className={cn("size-2 rounded-full", lane.dot)} aria-hidden="true" />
                <span className="text-foreground">{task.short}</span>
                <span className="font-mono">{task.identifier ?? "suggested"}</span>
              </a>
            );
          })}
          <span className="ml-auto flex items-center gap-3">
            <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-full bg-muted-foreground" aria-hidden="true" />task</span>
            <span className="flex items-center gap-1.5"><span className="size-2 rounded-full border border-muted-foreground" aria-hidden="true" />closed request</span>
            <span className="flex items-center gap-1.5"><span className="size-2 rotate-45 rounded-xs bg-interactive" aria-hidden="true" />needs you</span>
          </span>
        </div>
        <ol className="flex flex-col border-t border-border pt-1">
          {MIX_ITEMS.map((item, row) => {
            const task = mixTask(item);
            const needsYou = item.weight === "needs_you";
            return (
              <li
                key={item.id}
                className={cn(
                  "grid grid-cols-[4rem_repeat(4,1.25rem)_minmax(0,1fr)] items-stretch gap-x-1",
                  needsYou ? "min-h-11" : "min-h-8",
                )}
              >
                <time className="flex items-center justify-end pr-2 text-(length:--text-micro) tabular-nums text-muted-foreground">
                  {item.clock}
                </time>
                {LANES.map((lane) => <LaneCell key={lane.taskId} lane={lane} row={row} item={item} />)}
                <span className="flex min-w-0 items-center gap-2 pl-2 text-label">
                  {needsYou ? (
                    <>
                      <span className="min-w-0 truncate font-medium text-foreground">{item.title}</span>
                      <span className="shrink-0 text-xs text-info">{item.verb}</span>
                      <AskActions item={item} size="xs" className="ml-auto" />
                    </>
                  ) : (
                    <>
                      <span className={cn("shrink-0 text-foreground", item.actor === "system" && "italic text-muted-foreground")}>
                        {item.detail ?? item.verb}
                      </span>
                      <span className="min-w-0 truncate text-muted-foreground">
                        {item.weight === "milestone" ? `${task.title} · ${item.actorName}` : item.title}
                      </span>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </ThreadItem>
  );
}

/** 09 · Only requests enter the conversation column. */
export function ColumnAsks() {
  return (
    <ThreadItem>
      <div className="flex flex-col gap-4">
        {NEEDS_YOU.map((item) => {
          const task = mixTask(item);
          return (
            <div key={item.id} className="flex items-center gap-3 border-l-2 border-interactive pl-3">
              <span className="min-w-0 flex-1">
                <span className="block text-(length:--text-micro) text-info">
                  {item.verb} · {item.actorName} · {item.ago}
                </span>
                <span className="block truncate text-sm font-medium text-foreground">{item.title}</span>
                {item.ask?.options ? (
                  <OptionPills item={item} className="mt-2" />
                ) : (
                  <span className="block truncate text-xs text-muted-foreground">
                    {task.identifier ? <><span className="font-mono">{task.identifier}</span> · </> : null}
                    {item.kind === "task_suggested" ? "Not created yet" : task.title}
                  </span>
                )}
              </span>
              {item.ask?.options ? null : <AskActions item={item} />}
            </div>
          );
        })}
      </div>
    </ThreadItem>
  );
}

/** 09 · Everything that already happened sits in the margin, beside the conversation. */
export function MarginNotes() {
  return (
    <aside className="w-72 shrink-0 border-l border-border px-5 pb-6 pt-6">
      <div className="flex items-baseline gap-2">
        <span className="text-xs font-medium text-foreground">Today</span>
        <span className="text-xs text-muted-foreground">3 task updates · 5 closed requests</span>
      </div>
      <ol className="mt-4 flex flex-col gap-4">
        {HISTORY.map((item) => {
          const task = mixTask(item);
          const milestone = item.weight === "milestone";
          return (
            <li key={item.id}>
              <a href={taskHref(task)} className="group flex items-start gap-2.5 text-xs text-muted-foreground">
                <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                  {milestone ? <StatusIcon status={item.statusAt ?? task.status} size="sm" /> : <ItemIcon item={item} className="size-3" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn("block", milestone ? "font-medium text-foreground" : "text-foreground", item.actor === "system" && "italic text-muted-foreground")}>
                    {milestone ? `${item.verb} · ${task.short}` : item.detail ?? item.verb}
                  </span>
                  {milestone ? null : <span className="block truncate group-hover:text-foreground">{item.title}</span>}
                  <span className="block">
                    <span className="font-mono">{task.identifier}</span> · {item.clock}
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
