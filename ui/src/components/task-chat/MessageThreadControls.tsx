import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CommentReaction } from "@paperclipai/shared";
import { Check, CornerUpLeft, Link2, MessageCircle, SmilePlus, X } from "lucide-react";
import { issuesApi } from "@/api/issues";
import { useProjectChatRecipient } from "@/components/project-chat/project-chat-room";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useToastActions } from "@/context/ToastContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { applyCompanyPrefix, extractCompanyPrefixFromPath } from "@/lib/company-routes";
import { loadDraftReplyTarget, saveDraftReplyTarget } from "@/lib/composer-draft";
import { patchCommentReactions, toggleReaction } from "@/lib/message-thread";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { useCopyAction } from "@/lib/use-copy-action";
import { cn } from "@/lib/utils";
import { highlightDeepLinkedMessage } from "./scroll-navigation";
import { MessageConnector } from "./TaskLinkRows";
import { useIsSeenMessage } from "./SeenMessage";
import type { TaskChatReplyTarget } from "./task-chat-model";

const QUICK_REACTIONS = ["👍", "❤️", "🎉", "😄", "👀", "✅", "🙏", "👎"] as const;
const ACTION_BUTTON = "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

export function createReplyDraft(draftKey?: string) {
  let target: TaskChatReplyTarget | null = draftKey ? loadDraftReplyTarget(draftKey) : null;
  const attempts = new Map<string, TaskChatReplyTarget | null>();
  const replayed = new Map<string, string | undefined>();
  const assigned = new Set<string>();
  const listeners = new Set<() => void>();
  const set = (next: TaskChatReplyTarget | null) => {
    target = next;
    if (draftKey) saveDraftReplyTarget(draftKey, next);
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => target,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    take() {
      const taken = target;
      if (taken) set(null);
      return taken;
    },
    restore(taken: TaskChatReplyTarget | null) {
      if (taken && !target) set(taken);
    },
    assign(attemptId: string, taken: TaskChatReplyTarget | null) {
      attempts.set(attemptId, taken);
      assigned.add(attemptId);
    },
    replay(attemptId: string, replyToCommentId: string | undefined) {
      if (!attempts.has(attemptId)) replayed.set(attemptId, replyToCommentId);
    },
    begin(attemptId: string) {
      if (replayed.has(attemptId)) return replayed.get(attemptId);
      if (!attempts.has(attemptId)) {
        attempts.set(attemptId, target);
        if (target) set(null);
      }
      return attempts.get(attemptId)?.id;
    },
    fail(attemptId: string) {
      if (!assigned.has(attemptId)) this.restoreAttempt(attemptId);
    },
    restoreAttempt(attemptId: string) {
      const failed = attempts.get(attemptId);
      if (failed && !target) set(failed);
    },
  };
}

interface MessageThreadControl {
  draft: ReturnType<typeof createReplyDraft>;
  composerRef: RefObject<HTMLDivElement | null>;
  currentUserId: string | null;
  react: (messageId: string, reactions: CommentReaction[], emoji: string) => void;
  nameOf: (actor: CommentReaction["actors"][number]) => string;
  threadHref?: string;
}

const MessageThreadContext = createContext<MessageThreadControl | null>(null);

export function useMessageThreadControl({ issueRefs, currentUserId, agentMap, userLabelMap, scope, threadHref }: {
  issueRefs: readonly [string, ...string[]];
  currentUserId: string | null;
  agentMap?: ReadonlyMap<string, { name: string }>;
  userLabelMap?: ReadonlyMap<string, string> | null;
  scope: string;
  threadHref?: string;
}): MessageThreadControl {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const composerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const draft = useMemo(() => createReplyDraft(scope), [scope]);
  const react = useCallback((messageId: string, reactions: CommentReaction[], emoji: string) => {
    if (!currentUserId) return;
    const remove = reactions.some((entry) => entry.emoji === emoji && entry.actors.some((actor) => actor.id === currentUserId));
    const patch = (next: CommentReaction[]) => {
      for (const ref of issueRefs) {
        queryClient.setQueriesData({ queryKey: queryKeys.issues.comments(ref) }, (data: unknown) => patchCommentReactions(data, messageId, next));
      }
    };
    patch(toggleReaction(reactions, emoji, currentUserId));
    void issuesApi.changeReaction(issueRefs[0], { commentId: messageId, emoji, remove }).then(
      (saved) => patch(saved.reactions),
      (error: unknown) => {
        patch(reactions);
        pushToast({ title: "Reaction not saved", body: error instanceof Error ? error.message : "Try again.", tone: "error" });
      },
    );
  }, [currentUserId, issueRefs, pushToast, queryClient]);
  const nameOf = useCallback((actor: CommentReaction["actors"][number]) => {
    if (actor.type === "agent") return agentMap?.get(actor.id)?.name ?? "Agent";
    return actor.id === currentUserId ? "You" : userLabelMap?.get(actor.id) ?? "Someone";
  }, [agentMap, currentUserId, userLabelMap]);
  return useMemo(() => ({ draft, composerRef, currentUserId, react, nameOf, threadHref }), [draft, currentUserId, react, nameOf, threadHref]);
}

export function MessageThreadProvider({ control, children }: { control: MessageThreadControl; children: ReactNode }) {
  return <MessageThreadContext.Provider value={control}>{children}</MessageThreadContext.Provider>;
}

export function useReplyDraft() {
  return useContext(MessageThreadContext)?.draft;
}

export function useThreadComposerRef() {
  return useContext(MessageThreadContext)?.composerRef;
}

function focusComposer(composer: MessageThreadControl["composerRef"]) {
  requestAnimationFrame(() => composer.current?.querySelector<HTMLElement>(':is([contenteditable="true"], textarea)')?.focus());
}

export function MessageReplyButton({ target }: { target: TaskChatReplyTarget }) {
  const control = useContext(MessageThreadContext);
  const recipient = useProjectChatRecipient();
  if (!control) return null;
  const reply = () => {
    if (recipient && !recipient.select(recipient.value)) return;
    control.draft.set(target);
    focusComposer(control.composerRef);
  };
  return (
    <button type="button" className={ACTION_BUTTON} title="Reply" aria-label="Reply" data-testid="task-chat-reply" onClick={reply}>
      <CornerUpLeft className="h-3.5 w-3.5" />
    </button>
  );
}

export function buildMessageDeepLink(
  messageId: string,
  options?: { threadHref?: string; currentHref?: string; projectChatAgentId?: string },
): string {
  const hash = `#comment-${encodeURIComponent(messageId)}`;
  const fallbackHref =
    options?.currentHref ?? (typeof window !== "undefined" ? window.location.href : "");
  if (!fallbackHref) {
    return options?.threadHref ? `${options.threadHref}${hash}` : hash;
  }
  const current = new URL(fallbackHref);
  if (options?.threadHref) {
    const prefix = extractCompanyPrefixFromPath(current.pathname);
    const resolvedPath = applyCompanyPrefix(options.threadHref, prefix);
    const target = new URL(resolvedPath, current.origin);
    target.hash = hash;
    return target.toString();
  }
  if (options?.projectChatAgentId) {
    current.searchParams.set("chat", options.projectChatAgentId);
  }
  current.hash = hash;
  return current.toString();
}

export function MessageCopyLinkButton({ messageId }: { messageId: string }) {
  const threadHref = useContext(MessageThreadContext)?.threadHref;
  const projectRecipient = useProjectChatRecipient();
  const projectChatAgentId = projectRecipient?.value.startsWith("agent:")
    ? projectRecipient.value.slice("agent:".length)
    : undefined;
  const { copied, failed, copy } = useCopyAction(2000);
  const label = copied ? "Copied link" : failed ? "Couldn’t copy link" : "Copy link";
  return (
    <button
      type="button"
      className={ACTION_BUTTON}
      title={label}
      aria-label={label}
      data-testid="task-chat-copy-link"
      onClick={() => {
        void copy(buildMessageDeepLink(messageId, { threadHref, projectChatAgentId }));
      }}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" />
      ) : failed ? (
        <X className="h-3.5 w-3.5 text-destructive" />
      ) : (
        <Link2 className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

export function MessageReactButton({ messageId, reactions }: { messageId: string; reactions: CommentReaction[] }) {
  const control = useContext(MessageThreadContext);
  const [open, setOpen] = useState(false);
  if (!control?.currentUserId) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={ACTION_BUTTON} title="Add reaction" aria-label="Add reaction" data-testid="task-chat-react">
          <SmilePlus className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="flex w-auto gap-0.5 p-1" side="top" align="start" collisionPadding={8} aria-label="Choose a reaction">
        {QUICK_REACTIONS.map((emoji) => (
          <button key={emoji} type="button" aria-label={`React with ${emoji}`}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-base hover:bg-accent focus-visible:bg-accent"
            onClick={() => { setOpen(false); control.react(messageId, reactions, emoji); }}>
            {emoji}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function MessageReactions({
  messageId,
  reactions,
  className,
  overlapBubble = false,
}: {
  messageId: string;
  reactions?: CommentReaction[];
  className?: string;
  overlapBubble?: boolean;
}) {
  const control = useContext(MessageThreadContext);
  const seen = useIsSeenMessage(messageId);
  if (!reactions?.length && !seen) return null;
  return (
    <div
      className={cn(
        "flex flex-wrap gap-1.5 px-1",
        overlapBubble && "relative z-10 -translate-y-3.5 justify-end pr-2",
        className,
      )}
      data-testid="task-chat-reactions"
      data-overlap-bubble={overlapBubble ? "true" : undefined}
    >
      {seen ? (
        <span role="img" aria-label="Seen, the answer is on its way" title="Seen, the answer is on its way" data-testid="task-chat-seen"
          className={cn("inline-flex h-7 items-center rounded-full border border-border bg-background px-2.5 text-base leading-none", overlapBubble && "shadow-xs ring-2 ring-background")}>
          👀
        </span>
      ) : null}
      {reactions?.map(({ emoji, actors }) => {
        const mine = actors.some((actor) => actor.id === control?.currentUserId);
        const names = control ? actors.map(control.nameOf).join(", ") : "";
        return (
          <button
            key={emoji}
            type="button"
            aria-pressed={mine}
            disabled={!control?.currentUserId}
            title={names}
            aria-label={`${emoji} ${names}`}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 transition-colors hover:bg-accent",
              mine
                ? "border-primary/40 bg-accent text-foreground"
                : "border-border bg-background text-muted-foreground hover:text-foreground",
              overlapBubble && "ring-2 ring-background shadow-xs",
            )}
            onClick={() => control?.react(messageId, reactions, emoji)}
          >
            <span className="text-base leading-none">{emoji}</span>
            {actors.length > 1 ? (
              <span className="text-xs font-medium leading-none tabular-nums">{actors.length}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function MessageReplyLine({ target, side = "left" }: { target: TaskChatReplyTarget; side?: "left" | "right" }) {
  const threadHref = useContext(MessageThreadContext)?.threadHref;
  const anchor = `#comment-${target.id}`;
  const isCurrentUser = Boolean(target.isCurrentUser);
  const props = {
    "data-testid": "task-chat-reply-line",
    ...(isCurrentUser ? { "aria-label": `Reply to your message: ${target.excerpt}` } : {}),
    className: "flex h-7 min-w-0 items-center gap-1.5 rounded-sm text-sm text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      const message = document.getElementById(`comment-${target.id}`);
      if (!message) return;
      event.preventDefault();
      message.scrollIntoView({ block: "center", behavior: "smooth" });
      highlightDeepLinkedMessage(message);
    },
  };
  const content = (
    <>
      {isCurrentUser ? (
        <MessageCircle className="size-3.5 shrink-0" aria-hidden="true" data-testid="task-chat-reply-author-icon" />
      ) : target.authorName ? (
        <span className="shrink-0 whitespace-nowrap font-medium">{target.authorName}</span>
      ) : null}
      <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{target.excerpt}</span>
    </>
  );
  const line = threadHref
    ? <Link to={`${threadHref}${anchor}`} disableIssueQuicklook {...props}>{content}</Link>
    : <a href={anchor} {...props}>{content}</a>;
  return (
    <div className={cn("relative flex max-w-(--pct-85) min-w-0", side === "left" ? "pl-7" : "pr-9")}>
      <MessageConnector direction="down" side={side} />
      {target.preview ? (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>{line}</TooltipTrigger>
            <TooltipContent side="top" align={side === "left" ? "start" : "end"} sideOffset={4} className="max-w-sm">
              <span className={cn("line-clamp-6 text-left", ANALYTICS_WORK_CONTENT_CLASS)}>{target.preview}</span>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : line}
    </div>
  );
}

export function ComposerReplyTarget() {
  const control = useContext(MessageThreadContext);
  return control ? <ReplyTargetBar draft={control.draft} /> : null;
}

function ReplyTargetBar({ draft }: { draft: MessageThreadControl["draft"] }) {
  const target = useSyncExternalStore(draft.subscribe, draft.get);
  if (!target) return null;
  return (
    <div className="-mb-3 flex min-w-0 items-center gap-2 rounded-t-2xl border border-b-0 border-border bg-background px-4 pt-1 pb-4 text-xs text-muted-foreground" data-testid="composer-reply-target">
      <CornerUpLeft className="size-3 shrink-0" aria-hidden />
      <span className="shrink-0">Replying to {target.authorName}</span>
      <span className={cn("min-w-0 flex-1 truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{target.excerpt}</span>
      <button type="button" className={ACTION_BUTTON} aria-label="Cancel reply" title="Cancel reply" onClick={() => draft.set(null)}>
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
