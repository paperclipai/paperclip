import { useEffect, useRef, useState } from "react";
import {
  DOCUMENT_ANNOTATION_COMMENT_REACTIONS,
  type DocumentAnnotationComment,
  type DocumentAnnotationThreadWithComments,
} from "@paperclipai/shared";
import { Check, Link2, Loader2, MoreHorizontal, RotateCcw, SmilePlus, Undo2, X } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials } from "@/components/Identity";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Link } from "@/lib/router";
import { cn, relativeTime } from "@/lib/utils";
import { REACTION_DISPLAY } from "../review/reactions";
import { openQuestions, questionText, summarizeSuggestion, threadQuote, type OpenQuestion } from "../review/thread-text";
import { isOwnThread, threadKind, type DocumentAuthor, type DocumentReviewController } from "../review/types";
import { CommentComposer } from "./CommentComposer";
import { isEmojiOnly } from "./emoji";

function AuthorAvatar({ author }: { author: DocumentAuthor }) {
  if (author.kind === "agent" && author.agent) return <AgentAvatar agent={author.agent} size={20} />;
  return (
    <Avatar size="xs" className="shrink-0">
      {author.imageUrl ? <AvatarImage src={author.imageUrl} alt="" /> : null}
      <AvatarFallback>{deriveInitials(author.name)}</AvatarFallback>
    </Avatar>
  );
}

function AuthorLine({ author, date, children }: { author: DocumentAuthor; date: Date | string; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs">
      <AuthorAvatar author={author} />
      <span className="truncate font-medium text-foreground">{author.name}</span>
      <span className="shrink-0 text-muted-foreground">{relativeTime(date)}</span>
      {children ? <span className="ml-auto flex shrink-0 items-center gap-0.5">{children}</span> : null}
    </div>
  );
}

function CommentRow({
  comment,
  thread,
  review,
  isFocused,
}: {
  comment: DocumentAnnotationComment;
  thread: DocumentAnnotationThreadWithComments;
  review: DocumentReviewController;
  isFocused: boolean;
}) {
  const author = review.resolveAuthor({ agentId: comment.authorAgentId, userId: comment.authorUserId });
  const reactions = comment.reactions ?? [];
  const isEmoji = isEmojiOnly(comment.body);
  const isAnswerToMe = review.currentUserId !== null && Boolean(comment.authorAgentId)
    && thread.comments.some(({ answerCommentId, authorUserId }) => answerCommentId === comment.id && authorUserId === review.currentUserId);
  return (
    <div data-comment-id={comment.id} className={cn("group/comment space-y-1", isFocused && "rounded-md bg-selected")}>
      <AuthorLine author={author} date={comment.createdAt}>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Add reaction"
              title="Add reaction"
              className="opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
            >
              <SmilePlus aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto" data-document-floating="">
            <div className="grid grid-cols-5">
              {DOCUMENT_ANNOTATION_COMMENT_REACTIONS.map((reaction) => {
                const { emoji, label } = REACTION_DISPLAY[reaction];
                const reacted = reactions.some((entry) => entry.reaction === reaction && entry.reactedByMe);
                return (
                  <DropdownMenuItem
                    key={reaction}
                    aria-label={label}
                    title={label}
                    className="size-8 justify-center p-0"
                    onSelect={() => review.toggleReaction(thread.id, comment.id, reaction, !reacted)}
                  >
                    {emoji}
                  </DropdownMenuItem>
                );
              })}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </AuthorLine>
      {isEmoji ? (
        <p className="text-2xl leading-none">{comment.body}</p>
      ) : (
        <MarkdownBody className="text-sm">{comment.body}</MarkdownBody>
      )}
      {isAnswerToMe && review.askAgent ? (
        <p className="text-xs text-muted-foreground"><ChatLink href={review.askAgent.chatHref(comment.authorAgentId!)} /></p>
      ) : null}
      {reactions.length > 0 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Reactions">
          {reactions.map((entry) => {
            const { emoji, label } = REACTION_DISPLAY[entry.reaction];
            const names = entry.actors.map((actor) => review.resolveAuthor(actor).name);
            return (
              <Button
                key={entry.reaction}
                type="button"
                size="xs"
                variant={entry.reactedByMe ? "secondary" : "outline"}
                aria-pressed={entry.reactedByMe}
                aria-label={`${label}, ${entry.count}`}
                title={names.join(", ")}
                className="tabular-nums"
                onClick={(event) => {
                  event.stopPropagation();
                  review.toggleReaction(thread.id, comment.id, entry.reaction, !entry.reactedByMe);
                }}
              >
                <span aria-hidden>{emoji}</span>
                {entry.count}
              </Button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function ChatLink({ href }: { href: string }) {
  return (
    <Link
      to={href}
      className="shrink-0 rounded-sm underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(event) => event.stopPropagation()}
    >
      Open chat
    </Link>
  );
}

function QuestionRow({
  question,
  review,
  onSendAgain,
}: {
  question: OpenQuestion;
  review: DocumentReviewController;
  onSendAgain: () => Promise<void> | undefined;
}) {
  const [isSending, setIsSending] = useState(false);
  const agent = review.resolveAuthor({ agentId: question.agentId, userId: null });
  const isMine = review.currentUserId !== null && question.comment.authorUserId === review.currentUserId;
  const isPaused = question.state !== "unsent"
    && review.askAgent?.agents.find(({ id }) => id === question.agentId)?.status === "paused";
  const text = isPaused ? "Paused. Answers after someone resumes it" : {
    working: isMine ? "Working on it in your chat" : "Working on it",
    unanswered: "Stopped before answering here",
    unsent: "Did not get this question",
  }[question.state as "working" | "unanswered" | "unsent"];
  return (
    <div role="status" data-testid="document-question-status" data-state={question.state} className="space-y-1">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <AuthorAvatar author={agent} />
        <span className="truncate font-medium text-foreground">{agent.name}</span>
      </div>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
        {question.state === "working" && !isPaused ? <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
        <span>{text}</span>
        {isMine && question.state !== "unsent" && review.askAgent ? <ChatLink href={review.askAgent.chatHref(question.agentId)} /> : null}
        {isMine && !isPaused && question.state !== "working" ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isSending}
            onClick={(event) => {
              event.stopPropagation();
              setIsSending(true);
              void Promise.resolve(onSendAgain()).finally(() => setIsSending(false));
            }}
          >
            {isSending ? "Sending…" : question.state === "unsent" ? "Send again" : "Ask again"}
          </Button>
        ) : null}
      </p>
    </div>
  );
}

function SuggestionText({ thread }: { thread: DocumentAnnotationThreadWithComments }) {
  if (!thread.suggestion) return null;
  const { verb, before, after } = summarizeSuggestion(thread.suggestion);
  return (
    <p className="line-clamp-6 text-sm break-words">
      <span className="text-muted-foreground">{`${verb} `}</span>
      {verb === "Format" ? <span>{after}</span> : null}
      {verb !== "Format" && before ? <del className="document-suggestion-deleted">{before}</del> : null}
      {verb === "Replace" ? " " : null}
      {verb !== "Format" && after ? <ins className="document-suggestion-inserted">{after}</ins> : null}
    </p>
  );
}

const OUTCOME_LABELS = { accepted: "Accepted", rejected: "Rejected", withdrawn: "Withdrawn" } as const;

export interface ThreadCardProps {
  thread: DocumentAnnotationThreadWithComments;
  review: DocumentReviewController;
  isFocused: boolean;
  focusedCommentId?: string | null;
  isDetached?: boolean;
  canDecide: boolean;
  onFocus: () => void;
  onAccept: (threadId: string) => Promise<void>;
  onSend: (thread: DocumentAnnotationThreadWithComments, draft: { body: string; agentId: string | null }) => Promise<void>;
}

export function ThreadCard({
  thread,
  review,
  isFocused,
  focusedCommentId,
  isDetached,
  canDecide,
  onFocus,
  onAccept,
  onSend,
}: ThreadCardProps) {
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  const kind = threadKind(thread);
  const isOpen = thread.status === "open";
  const isSuggestion = kind === "suggestion";
  const isMine = isOwnThread(thread, review.currentUserId);
  const canWithdraw = isOpen && isMine && (canDecide || Boolean(review.changesOwnThreadsOnly && review.decideSuggestion));
  const canChangeStatus = !review.changesOwnThreadsOnly || (isMine && isOpen);
  const quote = threadQuote(thread);
  const author = review.resolveAuthor({ agentId: thread.createdByAgentId, userId: thread.createdByUserId });

  useEffect(() => {
    if (isFocused) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [isFocused]);

  const showFailure = (failure: unknown) =>
    setError(failure instanceof Error && failure.message ? failure.message : "That did not work. Try again.");
  const run = (action: () => Promise<unknown>) => async (event: React.MouseEvent) => {
    event.stopPropagation();
    setIsBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      showFailure(failure);
    } finally {
      setIsBusy(false);
    }
  };

  const moreMenu = review.copyThreadLink ? (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="More comment actions" title="More">
          <MoreHorizontal aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-document-floating="">
        <DropdownMenuItem onSelect={() => review.copyThreadLink!(thread.id)}>
          <Link2 className="size-4" aria-hidden />Copy link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  return (
    <article
      ref={ref}
      tabIndex={0}
      data-thread-id={thread.id}
      data-thread-kind={kind}
      data-testid="document-thread-card"
      aria-label={isSuggestion ? `Suggestion by ${author.name}` : `Comment by ${author.name}`}
      className={cn(
        "space-y-2 rounded-lg border bg-popover p-3 text-popover-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isFocused && "shadow-(--shadow-menu)",
        !isOpen && "opacity-80",
      )}
      onClick={onFocus}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) onFocus();
      }}
    >
      {isSuggestion ? (
        <>
          <AuthorLine author={author} date={thread.createdAt}>
            {canWithdraw ? (
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Withdraw suggestion" title="Withdraw" disabled={isBusy} onClick={run(() => review.decideSuggestion!(thread.id, "withdrawn"))}>
                <Undo2 aria-hidden />
              </Button>
            ) : null}
            {isOpen && canDecide ? (
              <>
                {!isMine ? (
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="Reject suggestion" title="Reject" disabled={isBusy} onClick={run(() => review.decideSuggestion!(thread.id, "rejected"))}>
                    <X aria-hidden />
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" size="icon-xs" aria-label="Accept suggestion" title="Accept" disabled={isBusy || isDetached} onClick={run(() => onAccept(thread.id))}>
                  <Check aria-hidden />
                </Button>
              </>
            ) : null}
            {moreMenu}
            {!isOpen && thread.suggestionOutcome ? <span className="text-muted-foreground">{OUTCOME_LABELS[thread.suggestionOutcome]}</span> : null}
          </AuthorLine>
          <SuggestionText thread={thread} />
        </>
      ) : quote ? (
        <blockquote className="line-clamp-2 border-l-2 border-warning pl-2 text-xs text-muted-foreground break-words">{quote}</blockquote>
      ) : null}
      {isDetached && isOpen ? (
        <p className="text-xs text-muted-foreground">
          {isSuggestion ? "The text this would change is gone." : "The text this was about has changed."}
        </p>
      ) : null}
      {thread.comments.map((comment) => (
        <CommentRow key={comment.id} comment={comment} thread={thread} review={review} isFocused={focusedCommentId === comment.id} />
      ))}
      {openQuestions(thread, review.askAgent?.unsentCommentIds).map((question) => (
        <QuestionRow
          key={question.comment.id}
          question={question}
          review={review}
          onSendAgain={() => question.state === "unsent"
            ? review.askAgent?.send(thread, question.comment)
            : onSend(thread, { body: questionText(question.comment.body), agentId: question.agentId }).catch(showFailure)}
        />
      ))}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      {isFocused ? (
        <>
          {isOpen ? (
            <CommentComposer
              placeholder="Reply"
              submitLabel="Send reply"
              askAgent={review.askAgent}
              initialAgentId={thread.comments.findLast(({ authorType }) => authorType === "user")?.askedAgentId}
              onSubmit={(draft) => onSend(thread, draft)}
            />
          ) : null}
          <div className={cn("flex items-center justify-end gap-1", isSuggestion && "hidden")}>
            {!isSuggestion && canChangeStatus ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                onClick={run(() => review.setStatus(thread.id, isOpen ? "resolved" : "open"))}
              >
                {isOpen ? <Check aria-hidden /> : <RotateCcw aria-hidden />}
                {isOpen ? "Resolve" : "Reopen"}
              </Button>
            ) : null}
            {!isSuggestion ? moreMenu : null}
          </div>
        </>
      ) : null}
    </article>
  );
}
