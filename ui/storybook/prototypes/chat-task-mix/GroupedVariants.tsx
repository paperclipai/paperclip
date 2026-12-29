import { ArrowUpRight, Check, ChevronRight, History, Minus, Sparkles } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { StatusIcon } from "@/components/StatusIcon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ThreadItem } from "../chat-task-events/ChatFrame";
import {
  MILESTONES,
  MIX_ITEMS,
  MIX_TASKS,
  NEEDS_YOU,
  RECEIPTS,
  itemsOf,
  mixTask,
  openAskOf,
  type MixItem,
  type MixTask,
} from "./fixtures";
import { AskActions, Eyebrow, ItemIcon, OptionPills, TaskGlyph, TaskId, agentFor, taskHref } from "./parts";

const STAGES = ["todo", "in_progress", "in_review", "done"] as const;

function StatusTrack({ task }: { task: MixTask }) {
  const reached = STAGES.indexOf(task.status as (typeof STAGES)[number]);
  return (
    <span className="flex shrink-0 items-center gap-2">
      <span className="flex items-center gap-1" aria-hidden="true">
        {STAGES.map((stage, index) => (
          <span
            key={stage}
            className={cn(
              "h-1 w-5 rounded-full",
              index > reached ? "bg-border" : task.status === "done" ? "bg-success" : "bg-foreground/70",
            )}
          />
        ))}
      </span>
      <span className="w-20 text-xs text-muted-foreground">{task.statusLabel}</span>
    </span>
  );
}

function HistoryRow({ item }: { item: MixItem }) {
  return (
    <li className="flex min-h-7 items-center gap-3 text-xs text-muted-foreground">
      <span className="flex size-5 shrink-0 items-center justify-center">
        {item.statusAt ? <StatusIcon status={item.statusAt} size="sm" /> : <ItemIcon item={item} />}
      </span>
      <span className={cn("shrink-0 text-foreground", item.actor === "system" && "italic text-muted-foreground")}>
        {item.detail ?? item.verb}
      </span>
      <span className="min-w-0 truncate">{item.title}</span>
      <span className="ml-auto shrink-0 pl-3 tabular-nums">{item.ago}</span>
    </li>
  );
}

function LivingCard({ task }: { task: MixTask }) {
  const ask = openAskOf(task);
  const history = itemsOf(task).filter((item) => item.weight !== "needs_you");
  const done = task.status === "done";
  if (task.origin === "suggested" && ask) {
    return (
      <article className="rounded-xl border border-dashed border-interactive/60 bg-card">
        <div className="flex items-center gap-3 px-4 py-3">
          <Sparkles className="size-5 shrink-0 text-info" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{task.title}</span>
            <span className="block text-xs text-muted-foreground">Suggested by Mayer · not created yet · {ask.ago}</span>
          </span>
          <AskActions item={ask} />
        </div>
      </article>
    );
  }
  return (
    <article className={cn("overflow-hidden rounded-xl border bg-card", ask ? "border-interactive/50" : "border-border")}>
      <a href={taskHref(task)} className="flex items-center gap-3 px-4 pb-2 pt-3 transition-colors hover:bg-accent">
        <TaskGlyph task={task} size="lg" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{task.title}</span>
          <span className="block text-xs text-muted-foreground">
            <span className="font-mono">{task.identifier}</span> · {task.assignee}
          </span>
        </span>
        <StatusTrack task={task} />
        <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </a>
      {done ? (
        <div className="flex min-h-7 items-center gap-3 px-4 pb-2 text-xs text-muted-foreground">
          <span className="flex size-5 shrink-0 items-center justify-center">
            <History className="size-3.5" aria-hidden="true" />
          </span>
          Finished {history.at(-1)!.ago} · 1 approval from you · 1 request closed with the task
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </div>
      ) : (
        <ul className="px-4 pb-2">
          {history.map((item) => <HistoryRow key={item.id} item={item} />)}
        </ul>
      )}
      {ask ? (
        <footer className="flex flex-wrap items-center gap-3 border-t border-interactive/30 bg-info-surface px-4 py-2.5">
          <ItemIcon item={ask} className="text-info" />
          <span className="min-w-0 text-sm font-medium text-foreground">{ask.title}</span>
          <span className="text-xs text-muted-foreground">{ask.actorName} · {ask.ago}</span>
          <span className="ml-auto flex items-center gap-3">
            <OptionPills item={ask} />
            {ask.ask?.options ? null : <AskActions item={ask} />}
          </span>
        </footer>
      ) : null}
    </article>
  );
}

/** 02 · The task is the unit. Its history lives inside it and an open request is its footer. */
export function LivingTaskCards() {
  const order = ["task-private", "task-model", "task-social", "task-audit"];
  return (
    <ThreadItem>
      <div className="flex flex-col gap-2">
        {order.map((id) => <LivingCard key={id} task={MIX_TASKS.find((task) => task.id === id)!} />)}
      </div>
    </ThreadItem>
  );
}

function Stat({ count, label, active = false }: { count: number; label: string; active?: boolean }) {
  return (
    <div className={cn("flex items-baseline gap-2 px-4 py-3", active ? "bg-info-surface" : "bg-card")}>
      <span className={cn("text-2xl font-semibold tabular-nums", active ? "text-info" : "text-foreground")}>{count}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

/** 05 · One card that answers "what changed and what do you need from me". */
export function Briefing() {
  return (
    <ThreadItem>
      <article className="overflow-hidden rounded-xl border border-border bg-card">
        <header className="flex items-baseline gap-2 px-4 py-3">
          <span className="text-sm font-medium">Since your last message</span>
          <span className="text-xs text-muted-foreground">4 hours · 4 tasks</span>
        </header>
        <div className="grid grid-cols-3 gap-px border-y border-border bg-border">
          <Stat count={NEEDS_YOU.length} label="need you" active />
          <Stat count={MILESTONES.length} label="task updates" />
          <Stat count={RECEIPTS.length} label="requests closed" />
        </div>
        <ul className="divide-y divide-border">
          {NEEDS_YOU.map((item) => {
            const task = mixTask(item);
            return (
              <li key={item.id} className="flex items-center gap-3 px-4 py-2.5">
                <ItemIcon item={item} className="text-info" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {item.verb} · {task.identifier ? <span className="font-mono">{task.identifier}</span> : "not created yet"} · {item.actorName} · {item.ago}
                  </span>
                </span>
                <AskActions item={item} size="xs" />
              </li>
            );
          })}
        </ul>
        <div className="border-t border-border px-4 pb-1 pt-3">
          <Eyebrow>Task updates</Eyebrow>
        </div>
        <ul className="px-4 pb-2">
          {MILESTONES.map((item) => {
            const task = mixTask(item);
            return (
              <li key={item.id} className="flex min-h-8 items-center gap-3 text-label">
                <StatusIcon status={item.statusAt ?? task.status} />
                <span className="min-w-0 truncate text-foreground">{task.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{item.verb} · {item.actorName}</span>
                <TaskId task={task} />
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{item.ago}</span>
              </li>
            );
          })}
        </ul>
        <div className="flex h-10 items-center gap-2 border-t border-border px-4 text-xs text-muted-foreground">
          <Check className="size-3.5" aria-hidden="true" />
          <span className="text-foreground">5 requests closed</span>
          <span>· 4 by you · 1 closed with its task</span>
          <ChevronRight className="ml-auto size-4" aria-hidden="true" />
        </div>
      </article>
    </ThreadItem>
  );
}

const COLUMNS: { status: MixTask["status"]; label: string }[] = [
  { status: "backlog", label: "Suggested" },
  { status: "in_progress", label: "In progress" },
  { status: "in_review", label: "In review" },
  { status: "done", label: "Done" },
];

function BoardTile({ task }: { task: MixTask }) {
  const ask = openAskOf(task);
  const past = itemsOf(task).filter((item) => item.weight !== "needs_you");
  const latest = past.findLast((item) => item.kind === "task_moved" || item.kind === "task_finished")
    ?? past.findLast((item) => item.weight === "receipt");
  return (
    <a
      href={taskHref(task)}
      className={cn(
        "flex flex-col gap-2 rounded-lg border bg-card p-3 transition-colors hover:bg-accent",
        task.origin === "suggested" ? "border-dashed border-interactive/60" : "border-border",
      )}
    >
      <span className="text-label font-medium leading-snug text-foreground">{task.title}</span>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <AgentAvatar agent={agentFor(task.assignee)} size={16} />
        {task.identifier ? <span className="font-mono">{task.identifier}</span> : <span>Not created yet</span>}
      </span>
      {latest ? (
        <span className="text-xs text-muted-foreground">
          {latest.detail ?? latest.verb} · {latest.ago}
        </span>
      ) : null}
      {ask ? (
        <span className="mt-1 flex flex-col items-start gap-2 rounded-md bg-info-surface p-2">
          <span className="flex items-start gap-1.5 text-xs font-medium text-foreground">
            <ItemIcon item={ask} className="mt-0.5 text-info" />
            {ask.ask?.prompt}
          </span>
          <Button type="button" variant="cta" size="xs" className="shadow-none">{ask.ask?.primary}</Button>
        </span>
      ) : null}
    </a>
  );
}

/** 06 · Where every task is, at a glance. Requests ride on the task tile. */
export function MiniBoard() {
  return (
    <>
      <ThreadItem>
        <div className="grid grid-cols-4 gap-2 rounded-xl border border-border bg-muted/30 p-2">
          {COLUMNS.map((column) => {
            const tasks = MIX_TASKS.filter((task) => task.status === column.status);
            return (
              <section key={column.status} className="flex min-w-0 flex-col gap-2">
                <header className="flex items-center gap-1.5 px-1 pt-1 text-xs text-muted-foreground">
                  <StatusIcon status={column.status} size="sm" />
                  <span className="text-foreground">{column.label}</span>
                  <span>{tasks.length}</span>
                </header>
                {tasks.map((task) => <BoardTile key={task.id} task={task} />)}
              </section>
            );
          })}
        </div>
      </ThreadItem>
      <ThreadItem tight>
        <span className="flex min-h-8 items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="flex size-5 shrink-0 items-center justify-center">
            <History className="size-3.5" aria-hidden="true" />
          </span>
          8 updates and closed requests today
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </span>
      </ThreadItem>
    </>
  );
}

function Checkbox({ state }: { state: "open" | "done" | "auto" }) {
  return (
    <span
      className={cn(
        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border",
        state === "open" ? "border-interactive" : "border-transparent bg-foreground/15 text-muted-foreground",
      )}
      aria-hidden="true"
    >
      {state === "done" ? <Check className="size-3" /> : state === "auto" ? <Minus className="size-3" /> : null}
    </span>
  );
}

/** 10 · Two to-do lists: requests are yours, tasks are the agents'. */
export function TwoLists() {
  const closed = MIX_ITEMS.filter((item) => item.weight === "receipt");
  return (
    <ThreadItem>
      <div className="grid grid-cols-2 gap-3">
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="flex items-baseline gap-2 text-sm font-medium">
            Your queue
            <span className="text-xs font-normal text-muted-foreground">3 open · 5 closed</span>
          </h3>
          <ul className="mt-3 flex flex-col gap-3">
            {NEEDS_YOU.map((item) => {
              const task = mixTask(item);
              return (
                <li key={item.id} className="flex items-start gap-2.5">
                  <Checkbox state="open" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-label text-foreground">{item.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {task.identifier ? <span className="font-mono">{task.identifier}</span> : "Suggested task"} · {item.actorName} · {item.ago}
                    </span>
                  </span>
                  <Button type="button" variant="outline" size="xs" className="shadow-none">{item.ask?.primary}</Button>
                </li>
              );
            })}
          </ul>
          <ul className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
            {closed.map((item) => (
              <li key={item.id} className="flex items-start gap-2.5 text-xs text-muted-foreground">
                <Checkbox state={item.actor === "you" ? "done" : "auto"} />
                <span className="min-w-0 flex-1 truncate line-through">{item.title}</span>
                <span className={cn("shrink-0", item.actor === "system" && "italic")}>{item.detail ?? item.verb}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="flex items-baseline gap-2 text-sm font-medium">
            Tasks in this chat
            <span className="text-xs font-normal text-muted-foreground">3 created · 1 suggested</span>
          </h3>
          <ul className="mt-3 flex flex-col gap-3">
            {MIX_TASKS.map((task) => {
              const latest = itemsOf(task).filter((item) => item.weight === "milestone").at(-1);
              return (
                <li key={task.id}>
                  <a href={taskHref(task)} className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex shrink-0"><TaskGlyph task={task} /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-label text-foreground">{task.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {task.identifier ? <span className="font-mono">{task.identifier}</span> : "Not created yet"} · {task.assignee} ·{" "}
                        {task.statusLabel}
                        {latest && latest.kind !== "task_created" ? ` · ${latest.ago}` : ""}
                      </span>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </ThreadItem>
  );
}
