import { CornerUpLeft, MessageCircleQuestion, Paperclip, Users } from "lucide-react";
import { memo, useMemo } from "react";
import type { ProjectChatTimelineEntry } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CoordinatorRelativeTime } from "@/components/coordinator/CoordinatorRelativeTime";
import { Identity } from "@/components/Identity";
import { TaskChatMessageBody } from "@/components/task-chat/TaskChatBubble";
import type { TaskChatMessageItem } from "@/components/task-chat/task-chat-model";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  PROJECT_CHAT_PEOPLE,
  projectChatQuote,
  useProjectChatIdentity,
  useProjectChatRecipient,
  useProjectChatTimeline,
  type ProjectChatRecipientValue,
} from "./project-chat-room";

function replyRecipient(entry: ProjectChatTimelineEntry): ProjectChatRecipientValue {
  const party = entry.author.type === "agent" ? entry.author : entry.recipient;
  return party.type === "agent" && party.id ? `agent:${party.id}` : PROJECT_CHAT_PEOPLE;
}

function QuestionEntry({ entry }: { entry: ProjectChatTimelineEntry }) {
  const identity = useProjectChatIdentity();
  const recipient = useProjectChatRecipient();
  const mine = entry.recipient.id === identity?.currentUserId;
  const pending = entry.questionStatus === "pending";
  const agent = entry.author.name ?? "The agent";
  const person = mine ? "you" : entry.recipient.name ?? "the board user";
  return (
    <div
      data-testid="project-chat-question"
      data-lane={entry.laneId ?? undefined}
      className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"
    >
      <MessageCircleQuestion aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-foreground">
        <span className="font-medium">{agent}</span> asked {person}: {entry.body}
      </span>
      {pending && mine && entry.author.id ? (
        <Button type="button" size="sm" variant="outline" onClick={() => recipient?.select(`agent:${entry.author.id}`)}>
          Answer
        </Button>
      ) : (
        <span className="shrink-0 text-xs text-muted-foreground">
          {pending ? `Waiting for ${person}` : "Closed"}
        </span>
      )}
    </div>
  );
}

export const ProjectChatEntry = memo(function ProjectChatEntry({ entry }: { entry: ProjectChatTimelineEntry }) {
  const identity = useProjectChatIdentity();
  const recipient = useProjectChatRecipient();
  const own = entry.author.type === "user" && entry.author.id === identity?.currentUserId;
  const item = useMemo<TaskChatMessageItem>(() => ({
    id: entry.id,
    kind: "message",
    author: entry.author.type === "agent" ? "agent" : "human",
    isCurrentUser: own,
    origin: "comment",
    channel: entry.author.type === "agent" ? "final" : undefined,
    text: entry.body,
  }), [entry, own]);
  if (entry.kind === "question") return <QuestionEntry entry={entry} />;
  const name = own ? "You" : entry.author.name ?? "Board";
  const target = entry.recipient.type === "people"
    ? "people only"
    : entry.recipient.type === "user" && entry.recipient.id === identity?.currentUserId
      ? "you"
      : entry.recipient.name ?? "Board";
  return (
    <div
      data-testid="project-chat-entry"
      data-lane={entry.laneId ?? undefined}
      className={cn("group/entry flex w-full min-w-0 flex-col gap-1", own && "items-end")}
    >
      <div className={cn("flex max-w-full items-center gap-2 text-xs text-muted-foreground", own && "flex-row-reverse px-1")}>
        {own ? null : entry.author.type === "agent" ? (
          <AgentAvatar agent={identity?.agentById.get(entry.author.id) ?? { id: entry.author.id }} name={name} size={20} />
        ) : (
          <Identity name={name} size="sm" className="font-label text-foreground" />
        )}
        <span className="min-w-0 truncate">
          {entry.author.type === "agent" ? <span className="mr-1 text-label font-label text-foreground">{name}</span> : null}
          <span data-testid="project-chat-recipient-label">{own ? "To" : "to"} {target}</span>
        </span>
        {entry.recipient.type === "people" ? <Users aria-hidden className="size-3.5 shrink-0" /> : null}
        <span className="opacity-0 transition-opacity group-hover/entry:opacity-100 pointer-coarse:opacity-100">
          <CoordinatorRelativeTime value={entry.createdAt} />
        </span>
        {recipient ? (
          <button
            type="button"
            title="Reply"
            aria-label={`Reply to ${name}`}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/entry:opacity-100 pointer-coarse:opacity-100"
            onClick={() => recipient.select(replyRecipient(entry), projectChatQuote(entry.author.name, entry.body))}
          >
            <CornerUpLeft aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      {entry.replyTo ? (
        <p className="max-w-full truncate border-l-2 border-border pl-2 text-xs text-muted-foreground">
          {entry.replyTo.authorName ?? "Board"}: {entry.replyTo.excerpt}
        </p>
      ) : null}
      <TaskChatMessageBody item={item} testId="project-chat-entry-body" />
      {entry.attachments.length > 0 ? (
        <div className="flex max-w-full flex-wrap gap-2 px-1">
          {entry.attachments.map((attachment) => (
            <a
              key={attachment.id}
              href={attachment.contentPath}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground underline"
            >
              <Paperclip aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">{attachment.filename ?? "Attachment"}</span>
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
});

export function ProjectChatActivity() {
  const timeline = useProjectChatTimeline();
  const recipient = useProjectChatRecipient();
  if (!timeline || !recipient) return null;
  const selectable = new Set(recipient.agents.map((agent) => agent.id));
  const working = timeline.otherLanes.filter((lane) => lane.working && !timeline.shownLanes.has(lane.issueId));
  const mine = timeline.otherLanes.filter((lane) => lane.mine && selectable.has(lane.agentId));
  const asking = mine.filter((lane) => lane.pendingQuestions > 0);
  const stuck = mine.filter((lane) => lane.needsRetry);
  if (!timeline.failed && stuck.length === 0 && working.length === 0 && asking.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="project-chat-activity"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-background px-3 pb-1 text-xs text-muted-foreground"
    >
      {timeline.failed ? (
        <span className="text-destructive">
          Messages to other agents and people could not be loaded.{" "}
          <button type="button" className="underline" onClick={() => void timeline.retry()}>Try again</button>
        </span>
      ) : null}
      {stuck.map((lane) => (
        <button
          key={`stuck:${lane.issueId}`}
          type="button"
          className="font-label text-destructive underline"
          onClick={() => recipient.select(`agent:${lane.agentId}`)}
        >
          {lane.agentName} couldn't finish your last message
        </button>
      ))}
      {asking.map((lane) => (
        <button
          key={`ask:${lane.issueId}`}
          type="button"
          className="font-medium text-foreground underline"
          onClick={() => recipient.select(`agent:${lane.agentId}`)}
        >
          {lane.agentName} is waiting for your answer
        </button>
      ))}
      {working.slice(0, 3).map((lane) => (
        <span key={lane.issueId}>
          {lane.agentName} is working for {lane.mine ? "you" : lane.userName ?? "the board user"}
        </span>
      ))}
      {working.length > 3 ? <span>and {working.length - 3} more</span> : null}
    </div>
  );
}
