import type { DecisionHistoryItem } from "@paperclipai/shared";
import { ArrowUpRight, ChevronRight, Copy, History, ThumbsDown, ThumbsUp } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CoordinatorChatDecisionReceipt } from "@/components/coordinator/CoordinatorChatDecisionReceipts";
import { CoordinatorCreatedTaskLink } from "@/components/coordinator/CoordinatorTaskCommitment";
import { StatusIcon } from "@/components/StatusIcon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ThreadItem } from "../chat-task-events/ChatFrame";
import { MIX_ITEMS, MIX_TASKS, mixTask, type MixItem } from "./fixtures";
import {
  AgentName,
  AskActions,
  Eyebrow,
  ItemIcon,
  OptionPills,
  QuietLine,
  TaskChip,
  TaskGlyph,
  TaskId,
  agentFor,
  mayer,
  taskHref,
} from "./parts";

const isoAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function toReceipt(item: MixItem): DecisionHistoryItem {
  const task = mixTask(item);
  return {
    id: `issue_thread_interaction:${item.id}`,
    sourceKind: "issue_thread_interaction",
    sourceId: item.id,
    issueId: task.id,
    issueIdentifier: task.identifier,
    issueTitle: task.title,
    agentId: "agent-mayer",
    agentName: "Mayer",
    projectId: null,
    projectName: null,
    title: item.title,
    outcome: item.outcome === "approved" || item.outcome === "closed" ? "accepted" : "answered",
    label: item.label ?? item.verb,
    resolvedAt: isoAgo(item.minutes),
    resolvedByUserId: item.actor === "you" ? "user-board" : null,
    resolvedByAgentId: null,
    href: taskHref(task),
    target: null,
  } as DecisionHistoryItem;
}

export function PlainMayerReply({ children, ago }: { children: React.ReactNode; ago: string }) {
  return (
    <div data-conversation-message="agent" className="flex w-full min-w-0 flex-col items-start gap-1">
      <span className="flex items-center gap-2">
        <span className="flex size-5 shrink-0 items-center justify-center">
          <AgentAvatar agent={mayer} size={24} />
        </span>
        <span className="text-label font-label text-foreground">Mayer</span>
      </span>
      <div data-conversation-text="final" className="w-full min-w-0 px-1 py-2 text-copy text-foreground">{children}</div>
      <div className="flex w-full items-center justify-between gap-2 px-1">
        <span className="text-(length:--text-micro) text-muted-foreground">{ago}</span>
        <span className="flex items-center gap-2 text-muted-foreground">
          <Copy className="size-3.5" aria-hidden="true" />
          <ThumbsUp className="size-3.5" aria-hidden="true" />
          <ThumbsDown className="size-3.5" aria-hidden="true" />
        </span>
      </div>
    </div>
  );
}

/** Mayer's ordinary reply when a task it handed off finishes. This is all the chat shows for a finish today. */
export function FinishedReply({ item }: { item: MixItem }) {
  return (
    <PlainMayerReply ago={item.ago}>
      PAP-15381 is done. CodexCoder shipped private visibility for routines and the review you approved is merged.
    </PlainMayerReply>
  );
}

/**
 * An open request in the shipped card language. With options it approximates
 * the question form the chat shows today; without options it is the same card
 * for an approval, which the chat does not show today.
 */
export function TodayAskCard({ item }: { item: MixItem }) {
  const task = mixTask(item);
  if (!item.ask) return null;
  const options = item.ask.options;
  return (
    <section className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {item.actorName} needs your {options ? "input" : "approval"} on {task.title}.
      </p>
      <article className="coordinator-decision-card space-y-4 rounded-xl border border-border bg-card p-6">
        <h3 className="text-sm font-medium text-foreground">{item.ask.prompt}</h3>
        {options ? (
          <ul className="flex flex-col gap-2">
            {options.map((option) => (
              <li key={option} className="flex h-10 items-center gap-3 rounded-lg border border-border px-3 text-sm">
                <span className="size-4 shrink-0 rounded-full border border-muted-foreground" aria-hidden="true" />
                {option}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-center justify-between gap-3">
          <a href={taskHref(task)} className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <span className="shrink-0">{task.identifier}</span>
            <span className="truncate">{task.title}</span>
            <ArrowUpRight className="size-4 shrink-0" aria-hidden="true" />
          </a>
          {options ? (
            <Button type="button" variant="cta" size="sm" className="shadow-none">Submit answer</Button>
          ) : (
            <AskActions item={item} />
          )}
        </div>
      </article>
    </section>
  );
}

/** Approximation of the suggested-task card the chat shows today. */
export function TodaySuggestionCard({ item }: { item: MixItem }) {
  const task = mixTask(item);
  return (
    <div className="coordinator-task-commitment" data-phase="suggested">
      <div className="coordinator-task-commitment-content space-y-3 p-4">
        <h3 className="text-sm font-medium text-foreground">Suggested Task</h3>
        <div className="rounded-lg border border-border px-3 py-2.5">
          <div className="text-sm font-medium">{task.title}</div>
          <div className="text-xs text-muted-foreground">Assignee: Mayer</div>
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className="shadow-none">Reject</Button>
          <Button type="button" variant="cta" size="sm" className="shadow-none">Create task</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * What the shipped chat shows for this thread. The receipt and created-task
 * rows are the production components; the question form and the suggestion are
 * approximations. Three of the eleven events have no card at all.
 */
export function TodayMix() {
  return (
    <>
      {MIX_ITEMS.map((item) => {
        const task = mixTask(item);
        switch (item.kind) {
          case "task_created":
            return (
              <ThreadItem key={item.id}>
                <div className="coordinator-task-commitment" data-phase="created">
                  <div className="coordinator-task-commitment-content">
                    <CoordinatorCreatedTaskLink
                      createdAt={isoAgo(item.minutes)}
                      task={{ issueId: task.id, identifier: task.identifier, title: task.title, status: task.status }}
                    />
                  </div>
                </div>
              </ThreadItem>
            );
          case "request_resolved":
          case "request_closed":
            return (
              <ThreadItem key={item.id}>
                <CoordinatorChatDecisionReceipt receipt={toReceipt(item)} />
              </ThreadItem>
            );
          case "task_finished":
            return <ThreadItem key={item.id}><FinishedReply item={item} /></ThreadItem>;
          case "task_moved":
            return null;
          case "request_open":
            // Only question forms reach the chat today; an open approval has no card.
            if (!item.ask?.options) return null;
            return <ThreadItem key={item.id}><TodayAskCard item={item} /></ThreadItem>;
          case "task_suggested":
            return <ThreadItem key={item.id}><TodaySuggestionCard item={item} /></ThreadItem>;
        }
      })}
    </>
  );
}

function MomentGlyph({ item, size = "lg" }: { item: MixItem; size?: "sm" | "md" | "lg" }) {
  return <StatusIcon status={item.statusAt ?? mixTask(item).status} size={size} />;
}

function MilestoneRow({ item }: { item: MixItem }) {
  const task = mixTask(item);
  return (
    <a
      href={taskHref(task)}
      className="my-1 flex h-10 items-center gap-3 rounded-lg bg-muted/50 px-3 transition-colors hover:bg-accent"
    >
      <MomentGlyph item={item} />
      <span className="min-w-0 truncate text-sm font-medium text-foreground">{task.title}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{item.verb} · {item.actorName}</span>
      <TaskId task={task} />
      <span className="ml-auto shrink-0 pl-3 text-(length:--text-micro) tabular-nums text-muted-foreground">{item.ago}</span>
    </a>
  );
}

export function NeedsYouCard({ item, className }: { item: MixItem; className?: string }) {
  const task = mixTask(item);
  const suggestion = item.kind === "task_suggested";
  return (
    <article className={cn("rounded-xl border border-interactive/50 bg-card p-4", className)}>
      <div className="flex items-center gap-2">
        <ItemIcon item={item} className="text-info" />
        <Eyebrow tone="info">{suggestion ? "Suggested task" : "Needs you"}</Eyebrow>
        <span className="text-xs text-muted-foreground">· {item.actorName} · {item.ago}</span>
      </div>
      <div className="mt-2 text-sm font-medium text-foreground">{item.title}</div>
      <OptionPills item={item} className="mt-3" />
      <div className="mt-3 flex items-center gap-3">
        {suggestion ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">Not created yet · would go to Mayer</span>
        ) : (
          <a href={taskHref(task)} className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
            <TaskGlyph task={task} size="sm" />
            <TaskId task={task} />
            <span className="min-w-0 truncate">{task.title}</span>
          </a>
        )}
        <AskActions item={item} className="ml-auto" />
      </div>
    </article>
  );
}

/** 01 · One chronological stream; the weight of each row says what kind of thing it is. */
export function ThreeWeights() {
  return (
    <ThreadItem>
      <div className="flex flex-col">
        {MIX_ITEMS.map((item) =>
          item.weight === "needs_you" ? (
            <NeedsYouCard key={item.id} item={item} className="my-1.5" />
          ) : item.weight === "milestone" ? (
            <MilestoneRow key={item.id} item={item} />
          ) : (
            <QuietLine key={item.id} item={item} />
          ),
        )}
      </div>
    </ThreadItem>
  );
}

function AskBubble({ item, open = false }: { item: MixItem; open?: boolean }) {
  const task = mixTask(item);
  const asker = item.askedBy ?? item.actorName;
  const closed = item.kind === "request_closed";
  return (
    <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
      <span className="flex items-center gap-1.5 text-(length:--text-micro) text-muted-foreground">
        <AgentAvatar agent={agentFor(asker)} size={16} />
        {asker} {item.kind === "task_suggested" ? "suggests a task" : "asked"}
        {task.identifier ? <>· <span className="font-mono">{task.identifier}</span></> : null}
      </span>
      <span
        className={cn(
          "max-w-full truncate rounded-2xl rounded-bl-sm border px-3 py-1.5 text-label",
          open ? "border-interactive/60 bg-card text-foreground" : "border-border bg-card text-foreground",
          closed && "text-muted-foreground line-through",
        )}
      >
        {item.title}
      </span>
    </div>
  );
}

/** 04 · Requests read as a call and a response; task milestones are dividers. */
export function AsksAndAnswers() {
  return (
    <ThreadItem>
      <div className="flex flex-col gap-3">
        {MIX_ITEMS.map((item) => {
          const task = mixTask(item);
          if (item.weight === "milestone") {
            return (
              <div key={item.id} className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" aria-hidden="true" />
                <MomentGlyph item={item} size="sm" />
                <span>
                  <span className="text-foreground">{task.title}</span> · {item.verb.toLowerCase()} · {item.ago}
                </span>
                <span className="h-px flex-1 bg-border" aria-hidden="true" />
              </div>
            );
          }
          if (item.weight === "needs_you") {
            return (
              <div key={item.id} className="flex items-end justify-between gap-6">
                <AskBubble item={item} open />
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span className="flex items-center gap-1.5">
                    {item.ask?.options ? (
                      item.ask.options.map((option) => (
                        <span
                          key={option}
                          className="inline-flex h-8 items-center rounded-2xl border border-(--liveness-blue) px-3 text-label text-foreground"
                        >
                          {option}
                        </span>
                      ))
                    ) : (
                      <>
                        <span className="inline-flex h-8 items-center rounded-2xl border border-border px-3 text-label text-foreground">
                          {item.ask?.secondary}
                        </span>
                        <span className="inline-flex h-8 items-center rounded-2xl bg-(--liveness-blue) px-3 text-label text-white">
                          {item.ask?.primary}
                        </span>
                      </>
                    )}
                  </span>
                  <span className="text-(length:--text-micro) text-info">Waiting for you · {item.ago}</span>
                </span>
              </div>
            );
          }
          const mine = item.actor === "you";
          return (
            <div key={item.id} className="flex items-end justify-between gap-6">
              <AskBubble item={item} />
              <span className="flex shrink-0 flex-col items-end gap-1">
                <span
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 px-3 text-label",
                    mine
                      ? "rounded-2xl rounded-br-tail bg-(--liveness-blue) text-white"
                      : "rounded-2xl border border-dashed border-border text-muted-foreground",
                  )}
                >
                  <ItemIcon item={item} />
                  {item.detail ?? item.verb}
                </span>
                <span className="text-(length:--text-micro) text-muted-foreground">
                  {mine ? "You" : "No answer needed"} · {item.ago}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </ThreadItem>
  );
}

function InlineAsk({ index, item }: { index: number; item: MixItem }) {
  const task = mixTask(item);
  return (
    <li className="flex items-center gap-3">
      <span className="w-4 shrink-0 text-right tabular-nums text-muted-foreground">{index}.</span>
      <span className="min-w-0 flex-1">
        <span className="block">{item.kind === "task_suggested" ? `Should I create a task to ${task.title.toLowerCase()}?` : item.title}</span>
        {item.kind === "task_suggested" ? null : (
          <span className="block text-xs text-muted-foreground">
            <span className="font-mono">{task.identifier}</span> · {task.title}
          </span>
        )}
      </span>
      {item.ask?.options ? <OptionPills item={item} className="shrink-0" /> : <AskActions item={item} size="xs" />}
    </li>
  );
}

/** 08 · No system cards. Mayer reports the tasks and asks in its own message. */
export function MayerTellsYou() {
  const [social, model, shipped] = MIX_TASKS;
  const asks = MIX_ITEMS.filter((item) => item.weight === "needs_you");
  return (
    <>
      <ThreadItem>
        <div data-conversation-message="agent" className="flex w-full min-w-0 flex-col items-start gap-1">
          <AgentName name="Mayer" size={24} />
          <div data-conversation-text="final" className="flex w-full min-w-0 flex-col gap-3 px-1 py-2 text-copy text-foreground">
            <p>Here is where your tasks stand since this morning.</p>
            <p className="leading-8">
              <strong>Done.</strong> <TaskChip task={shipped!} /> finished 51 minutes ago, after you approved the review.
            </p>
            <p className="leading-8">
              <strong>Moving.</strong> <TaskChip task={model!} /> went to review 2 hours ago.{" "}
              <TaskChip task={social!} /> is in progress: you approved 3 posts and held 2.
            </p>
            <p>
              <strong>I need three things from you.</strong>
            </p>
            <ol className="flex flex-col gap-3">
              {asks.map((item, index) => <InlineAsk key={item.id} index={index + 1} item={item} />)}
            </ol>
          </div>
          <div className="flex w-full items-center justify-between gap-2 px-1">
            <span className="text-(length:--text-micro) text-muted-foreground">5m ago</span>
            <span className="flex items-center gap-2 text-muted-foreground">
              <Copy className="size-3.5" aria-hidden="true" />
              <ThumbsUp className="size-3.5" aria-hidden="true" />
              <ThumbsDown className="size-3.5" aria-hidden="true" />
            </span>
          </div>
        </div>
      </ThreadItem>
      <ThreadItem tight>
        <span className="flex min-h-8 items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="flex size-5 shrink-0 items-center justify-center">
            <History className="size-3.5" aria-hidden="true" />
          </span>
          5 decisions and 3 task updates behind this report
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </span>
      </ThreadItem>
    </>
  );
}
