import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { attentionCardType, type Agent, type AttentionItem, type ExternalInboxActionKind, type IssueComment } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { externalInboxApi } from "@/api/externalInbox";
import { useOptionalToastActions } from "@/context/ToastContext";
import { isInlineResolvable } from "@/lib/attention";
import { queryKeys } from "@/lib/queryKeys";
import { MarkdownBody } from "@/components/MarkdownBody";
import { BudgetAlertActions, FailedRunActions } from "@/components/AttentionInlineVerbs";
import { AttentionInteractionResolver } from "@/components/AttentionInteractionResolver";
import { ApprovalResolver, JoinRequestResolver } from "@/components/AttentionQueueRow";
import { DecisionResolver } from "@/components/DecisionResolver";
import { BlockedTaskCardBody, RecoveryCardBody, ReviewTaskCardBody } from "@/components/coordinator/NeedsYouCardBodies";
import { InboxActionCard, InboxMessageCard, InboxOptions, InboxReplyBox } from "./InboxThreadView";
import { externalSenderName as senderName } from "./InboxExternalItems";
import { SOURCE_WHERE } from "./inbox-threads";

/**
 * The live parts of an opened thread: the task's messages, what the card asks
 * you to do (the same resolvers the Decisions page uses, so every existing
 * action keeps working), and the replies. Only "Open in …" leaves the Inbox.
 */

const THREAD_COMMENT_LIMIT = 30;

function commentAuthor(comment: IssueComment, agentMap: ReadonlyMap<string, Agent>, userLabelMap: ReadonlyMap<string, string> | null, currentUserId: string | null) {
  const agentId = comment.authorAgentId ?? comment.derivedAuthorAgentId ?? null;
  if (agentId) return { who: agentMap.get(agentId)?.name ?? "Agent", me: false };
  if (comment.authorUserId && comment.authorUserId === currentUserId) return { who: "You", me: true };
  if (comment.authorUserId) return { who: userLabelMap?.get(comment.authorUserId) ?? "Teammate", me: false };
  return { who: "Paperclip", me: false };
}

/** The task's conversation, oldest first: every comment as a message card. */
export function InboxTaskMessages({ issueId, agentMap, userLabelMap, currentUserId }: {
  issueId: string;
  agentMap: ReadonlyMap<string, Agent>;
  userLabelMap: ReadonlyMap<string, string> | null;
  currentUserId: string | null;
}) {
  const comments = useQuery({
    queryKey: [...queryKeys.issues.comments(issueId), "inbox-thread", THREAD_COMMENT_LIMIT] as const,
    queryFn: () => issuesApi.listComments(issueId, { order: "desc", limit: THREAD_COMMENT_LIMIT }),
    staleTime: 10_000,
  });
  const ordered = useMemo(() => [...(comments.data ?? [])].filter((comment) => !comment.deletedAt).reverse(), [comments.data]);
  if (comments.isLoading) return <p className="text-sm text-muted-foreground">Loading the thread…</p>;
  if (comments.isError) return <p className="text-sm text-(--rf-failed)">Could not load this thread. {comments.error instanceof Error ? comments.error.message : ""}</p>;
  if (ordered.length === 0) return null;
  return (
    <>
      {(comments.data?.length ?? 0) >= THREAD_COMMENT_LIMIT ? (
        <p className="text-[13px] text-(--rf-ink-3)">Showing the last {THREAD_COMMENT_LIMIT} messages. Open the task for the rest.</p>
      ) : null}
      {ordered.map((comment) => {
        const { who, me } = commentAuthor(comment, agentMap, userLabelMap, currentUserId);
        return (
          <InboxMessageCard key={comment.id} who={who} me={me} at={String(comment.createdAt)}>
            <MarkdownBody className="text-[15px] leading-[1.6]">{comment.body}</MarkdownBody>
          </InboxMessageCard>
        );
      })}
    </>
  );
}

/** Reply in the task's thread: posts a comment, which wakes its agent as usual. */
export function InboxTaskReply({ issueId, to, focusSignal }: { issueId: string; to: string; focusSignal?: number }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const reply = useMutation({
    mutationFn: (body: string) => issuesApi.addComment(issueId, body),
    onSuccess: () => {
      toasts?.pushToast({ title: "Sent", body: `Replied to ${to}.`, tone: "success" });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId) });
    },
    onError: (error) => toasts?.pushToast({ title: "Could not send", body: error instanceof Error ? error.message : undefined, tone: "error" }),
  });
  return (
    <InboxReplyBox
      compact
      to={to}
      placeholder="Reply to the agent…"
      busy={reply.isPending}
      note="Posts in the task thread"
      autoFocusSignal={focusSignal}
      onSend={(body) => reply.mutateAsync(body)}
    />
  );
}

const EXTERNAL_LABELS: Record<ExternalInboxActionKind, string> = {
  reply: "Reply",
  archive: "Archive",
  mark_read: "Mark read",
  accept: "Accept",
  decline: "Decline",
  tentative: "Maybe",
  comment: "Comment",
};

/** An outside item: the message as it was stored, then its own actions. */
export function InboxExternalThread({ item, companyId, focusSignal, onResolved }: { item: AttentionItem; companyId: string; focusSignal?: number; onResolved?: () => void }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const detail = item.detail?.kind === "external" ? item.detail : null;
  const act = useMutation({
    mutationFn: (input: { action: ExternalInboxActionKind; body?: string }) => externalInboxApi.act(companyId, item.subject.id, input),
    onSuccess: (_result, input) => {
      toasts?.pushToast({ title: `${EXTERNAL_LABELS[input.action]} done`, body: item.subject.title ?? undefined, tone: "success" });
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
      onResolved?.();
    },
    onError: (error, input) => toasts?.pushToast({
      title: `Could not ${EXTERNAL_LABELS[input.action].toLowerCase()}`,
      body: error instanceof Error ? error.message : undefined,
      tone: "error",
    }),
  });
  if (!detail) return null;
  const where = SOURCE_WHERE[detail.source];
  const who = senderName(detail.from) ?? detail.account;
  const instant = detail.actions.filter((action) => action !== "reply" && action !== "comment");
  const composer = detail.actions.find((action) => action === "reply" || action === "comment") ?? null;
  return (
    <>
      <InboxMessageCard who={who} at={item.activityAt}>
        <p className="whitespace-pre-line">{detail.snippet?.trim() || item.subject.title || "(no text)"}</p>
        {detail.from && detail.from !== who ? <p className="mt-2 text-[13px] text-(--rf-ink-3)">{detail.from} · to {detail.account}</p> : null}
      </InboxMessageCard>
      {instant.length > 0 ? (
        <InboxActionCard read={`This ${where} item. Each choice runs in ${where} when you pick it.`}>
          <InboxOptions
            busy={act.isPending}
            options={instant.map((action, index) => ({
              label: action === "archive" ? `Archive in ${where}` : EXTERNAL_LABELS[action],
              recommended: index === 0 && (action === "accept" || action === "mark_read"),
            }))}
            onPick={(index) => act.mutate({ action: instant[index]! })}
          />
        </InboxActionCard>
      ) : null}
      {composer ? (
        <InboxReplyBox
          to={who}
          placeholder={composer === "reply" ? `Reply as ${detail.account}…` : "Comment…"}
          sendLabel={composer === "reply" ? "Send" : "Comment"}
          busy={act.isPending}
          note={`Sends from ${detail.account} on ${where}`}
          autoFocusSignal={focusSignal}
          onSend={(body) => act.mutateAsync({ action: composer, body })}
        />
      ) : null}
    </>
  );
}

/**
 * What the card asks of you, answered here with the resolver the Decisions
 * page uses for that kind of card (CoordinatorNeedsYou `renderCard`).
 */
export function InboxAttentionActions({ item, companyId, agentMap, userLabelMap, currentUserId, onOpen, onResolved }: {
  item: AttentionItem;
  companyId: string;
  agentMap: Map<string, Agent>;
  userLabelMap: ReadonlyMap<string, string>;
  currentUserId: string | null;
  onOpen: (href: string) => void;
  onResolved: () => void;
}) {
  const issueId = item.relatedIssue?.id ?? String(item.subject.metadata?.issueId ?? "");
  const inline = isInlineResolvable(item);
  const type = attentionCardType(item);
  // The message card above already says why; the card holds only the answer.
  const read = undefined;
  if (item.sourceKind === "issue_thread_interaction" && inline && issueId) {
    return (
      <InboxActionCard read={read}>
        <AttentionInteractionResolver
          presentation="coordinator-decision"
          companyId={companyId}
          issueId={issueId}
          interactionId={item.subject.id}
          agentMap={agentMap}
          currentUserId={currentUserId}
          onResolved={(resolved) => { if (resolved && resolved.status !== "pending") onResolved(); }}
        />
      </InboxActionCard>
    );
  }
  if (item.sourceKind === "decision" && inline) {
    return <InboxActionCard read={read}><DecisionResolver companyId={companyId} decisionId={item.subject.id} originIssue={item.relatedIssue} agentMap={agentMap} onResolved={onResolved} /></InboxActionCard>;
  }
  if (item.sourceKind === "failed_run" && inline) {
    return <InboxActionCard read={read}><FailedRunActions item={item} companyId={companyId} presentation="card" onResolved={onResolved} /></InboxActionCard>;
  }
  if (item.sourceKind === "budget_alert" && inline) {
    return <InboxActionCard read={read}><BudgetAlertActions item={item} companyId={companyId} presentation="card" onResolved={onResolved} /></InboxActionCard>;
  }
  if (item.sourceKind === "approval" && inline) {
    return <InboxActionCard read={read}><ApprovalResolver item={item} companyId={companyId} toggle={null} presentation="panel" onResolved={onResolved} /></InboxActionCard>;
  }
  if (item.sourceKind === "join_request" && inline) {
    return <InboxActionCard read={read}><JoinRequestResolver item={item} companyId={companyId} toggle={null} presentation="card" onResolved={onResolved} /></InboxActionCard>;
  }
  if (type === "review_task") {
    return <InboxActionCard read={read}><ReviewTaskCardBody item={item} companyId={companyId} agentMap={agentMap} userLabelMap={userLabelMap} onOpen={onOpen} onResolved={onResolved} /></InboxActionCard>;
  }
  if (type === "blocked_task") {
    return <InboxActionCard read={read}><BlockedTaskCardBody item={item} companyId={companyId} agentMap={agentMap} userLabelMap={userLabelMap} onOpen={onOpen} onResolved={onResolved} /></InboxActionCard>;
  }
  if (type === "recovery") {
    return <InboxActionCard read={read}><RecoveryCardBody item={item} companyId={companyId} onOpen={onOpen} onResolved={onResolved} /></InboxActionCard>;
  }
  return null;
}
