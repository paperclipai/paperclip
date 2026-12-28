import { ArrowUpRight, Check, Hand, MessageSquare } from "lucide-react";
import { type Agent, type AttentionItem, type AttentionReceipt, type AttentionSubject } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials } from "@/components/Identity";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { StatusIcon } from "@/components/StatusIcon";
import { Button } from "@/components/ui/button";
import {
  ATTENTION_NO_CLAIM_TEXT,
  attentionClaimAlternative,
  attentionReceiptLine,
  attentionResponderText,
  describeAttentionAudience,
} from "@/lib/attention-views";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { timeAgo } from "@/lib/timeAgo";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { NeedsYouAnchor, NeedsYouPanel, NeedsYouPanelRow, needsYouCardLabel } from "./NeedsYouCardKit";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";

/**
 * Who is asking (PAP-775, UI2): the requester's avatar and name, agent or
 * person. A system alert nobody asked for shows nothing.
 */
export function NeedsYouRequester({ item, agentMap, userLabelMap, currentUserId }: {
  item: AttentionItem;
  agentMap: ReadonlyMap<string, Agent>;
  userLabelMap?: ReadonlyMap<string, string> | null;
  currentUserId?: string | null;
}) {
  const requester = item.requester;
  const base = "inline-flex min-w-0 items-center gap-2 border-s border-border ps-2 text-xs leading-4.5 text-muted-foreground";
  if (requester?.kind === "user") {
    if (requester.id === currentUserId) return null;
    const name = userLabelMap?.get(requester.id) ?? requester.name ?? "A teammate";
    return <span data-attention-requester="user" className={base} title={name}>
      <Avatar size="xs" aria-hidden="true"><AvatarFallback>{deriveInitials(name)}</AvatarFallback></Avatar><span className="truncate">from {name}</span>
    </span>;
  }
  const agent = requester?.kind === "agent" ? agentMap.get(requester.id) : undefined;
  const name = requester?.name ?? agent?.name ?? item.originAgentName;
  if (!name) return null;
  return <span data-attention-requester="agent" className={base} title={name}>
    <AgentAvatar agent={agent ?? { id: requester?.id, name }} name={name} size={20} />
    <span className="truncate">from {name}</span>
  </span>;
}

export function NeedsYouTypeLabel({ item }: { item: AttentionItem }) {
  return <span data-attention-type-label className="shrink-0 text-xs leading-4.5 text-muted-foreground">
    {needsYouCardLabel(item)}
  </span>;
}

export function NeedsYouAudience({ item, currentUserId, userLabelMap, onClaim, claiming = false, compact = false }: {
  item: AttentionItem;
  currentUserId: string | null | undefined;
  userLabelMap?: ReadonlyMap<string, string> | null;
  onClaim?: (item: AttentionItem) => void;
  claiming?: boolean;
  compact?: boolean;
}) {
  if (!currentUserId) return null;
  const description = describeAttentionAudience(item, currentUserId);
  const audience = item.audience;
  if (audience?.kind === "user" && audience.userId) {
    const mine = audience.userId === currentUserId;
    const name = userLabelMap?.get(audience.userId) ?? "a teammate";
    const why = description?.kind === "mine"
      ? `Why me? ${description.text}${description.transferredByUserId ? ` @${userLabelMap?.get(description.transferredByUserId) ?? "someone"}` : ""}`
      : undefined;
    return <span data-attention-audience={mine ? "mine" : "other"} data-attention-for-user={mine ? undefined : audience.userId}
      className="min-w-0 truncate text-xs leading-4.5 text-muted-foreground" title={mine ? why : `For ${name}`}>
      {mine ? "For you" : `For ${name}`}
    </span>;
  }
  if (!description || description.kind === "mine" || description.kind === "other") return null;
  if (description.kind === "company" && !description.claimable) return null;
  const responders = attentionResponderText(item, description, userLabelMap);
  const alternative = onClaim ? attentionClaimAlternative(item) : null;
  return <div className={cn("flex items-center gap-x-2 text-xs leading-4.5 text-muted-foreground", compact ? "min-w-0 flex-wrap gap-y-1" : "shrink-0")} data-attention-audience={description.kind} title={responders ?? undefined}>
    {description.claimable && onClaim ? <Button type="button" variant="outline" size="xs" disabled={claiming} onClick={(event) => { event.stopPropagation(); onClaim(item); }}>
      <Hand className="h-3 w-3" />{claiming ? "Claiming…" : "Claim"}
    </Button> : null}
    {alternative?.kind === "assign" ? <Button asChild variant="outline" size="xs">
      <Link to={alternative.href} disableIssueQuicklook data-attention-open-to-assign onClick={(event) => event.stopPropagation()}>Open to assign</Link>
    </Button> : null}
    {description.kind === "pool" ? <span className={cn("whitespace-nowrap", compact && "order-first")}>No owner yet</span> : null}
    {alternative?.kind === "none" ? <span data-attention-no-claim className="sr-only">{ATTENTION_NO_CLAIM_TEXT}</span> : null}
  </div>;
}

/** The task a card belongs to, whichever field the feed put it in. */
export function needsYouTaskRef(item: AttentionItem): AttentionSubject | null {
  return item.relatedIssue ?? (item.subject.kind === "issue" ? item.subject : null);
}

/** The agent of the 1:1 chat a card came from, when it came from one (PAP-15194). */
function chatOfTask(task: AttentionSubject): { agentId: string; agentName: string | null } | null {
  const agentId = task.metadata?.conversationAgentId;
  if (typeof agentId !== "string" || !agentId) return null;
  const agentName = task.metadata?.conversationAgentName;
  return { agentId, agentName: typeof agentName === "string" && agentName ? agentName : null };
}

/**
 * The footer's task link (PAP-775, UI4, UI5): the task's standard status icon,
 * then its ID, then (when there is room) its title. Opens the exact spot in
 * the task (IA5). A card from a chat reads "Chat with <agent>" and opens the
 * chat at the card (PAP-15194).
 */
export function NeedsYouTaskLink({ task, short = false, insideStrictMask = false, onOpen }: {
  task: AttentionSubject | null;
  short?: boolean;
  /** True when rendered for a strict `ph-mask` card (interaction or decision) so the title stays strictly masked even in unmasked loading/unavailable fallback shells. */
  insideStrictMask?: boolean;
  onOpen?: (href: string) => void;
}) {
  if (!task?.href) return null;
  const href = task.href;
  const chat = chatOfTask(task);
  if (chat) {
    const label = chat.agentName ? `Chat with ${chat.agentName}` : "Open chat";
    return <NeedsYouAnchor href={href} data-attention-task-link data-attention-chat-link={chat.agentId} title={label}
      onPlainClick={onOpen ? (event) => { event.preventDefault(); onOpen(href); } : undefined}
      className={cn("flex min-w-0 items-center gap-1.5 text-left text-(length:--text-compact) leading-5 text-muted-foreground hover:text-foreground", short ? "shrink-0" : "max-w-full")}>
      <MessageSquare className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
      <ArrowUpRight className="size-4 shrink-0" aria-hidden="true" />
    </NeedsYouAnchor>;
  }
  return <NeedsYouAnchor href={href} data-attention-task-link title={task.title ?? undefined}
    onPlainClick={onOpen ? (event) => { event.preventDefault(); onOpen(href); } : undefined}
    className={cn("flex min-w-0 items-center gap-1.5 text-left text-(length:--text-compact) leading-5 text-muted-foreground hover:text-foreground", short ? "shrink-0" : "max-w-full")}>
    {task.status ? <StatusIcon status={task.status} size="sm" /> : null}
    <span className="min-w-0 truncate">{task.identifier ?? "Open task"}{short || !task.title ? null : <> · <span className={insideStrictMask ? ANALYTICS_MASK_CLASS : ANALYTICS_WORK_CONTENT_CLASS}>{task.title}</span></>}</span>
    <ArrowUpRight className="size-4 shrink-0" />
  </NeedsYouAnchor>;
}

/**
 * What someone else did with your request (PAP-775, Paper card 15; PAP-749
 * plan §6): an Updates card. It isn't in the badge and has no ⋯ menu; Dismiss
 * hides it for you, and it leaves on its own after 7 days.
 */
export function NeedsYouReceiptCard({ receipt, userLabelMap, onDismiss, onOpen, dismissing = false }: {
  receipt: AttentionReceipt;
  userLabelMap?: ReadonlyMap<string, string> | null;
  onDismiss: (receipt: AttentionReceipt) => void;
  onOpen?: (href: string) => void;
  dismissing?: boolean;
}) {
  const actor = userLabelMap?.get(receipt.actorUserId) ?? "Someone";
  const href = receipt.href ?? receipt.issue?.href ?? null;
  const negative = receipt.outcome === "rejected" || receipt.outcome === "withdrawn";
  return <article className="coordinator-decision-card space-y-3" data-attention-receipt={receipt.outcome} aria-label={attentionReceiptLine(receipt, userLabelMap)}>
    <div className="flex flex-wrap items-center justify-between gap-4">
      <span className="text-xs leading-4.5 text-muted-foreground">View a request update</span>
      <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs leading-4.5 text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1"><Avatar size="xs" aria-hidden="true"><AvatarFallback>{deriveInitials(actor)}</AvatarFallback></Avatar><span>from {actor}</span></span>
        <time dateTime={receipt.createdAt} title={new Date(receipt.createdAt).toLocaleString()}>{timeAgo(receipt.createdAt)}</time>
      </div>
    </div>
    <div className="space-y-1.5">
      <h2 className={ANALYTICS_MASK_CLASS}>{receipt.title ?? "Your request"}</h2>
      {receipt.reason ? <p className={cn("text-sm text-muted-foreground", ANALYTICS_MASK_CLASS)}>{receipt.reason}</p> : null}
    </div>
    <NeedsYouPanel>
      <NeedsYouPanelRow icon={negative ? <StatusIcon status="cancelled" /> : <Check className="text-(--status-task-icon-done)" />}
        title={attentionReceiptLine(receipt, userLabelMap).replace(/@/g, "")} />
    </NeedsYouPanel>
    <DecisionCardFooter leading={receipt.issue?.href ? <NeedsYouTaskLink task={{ kind: "issue", id: receipt.issue.id, companyId: "", title: receipt.issue.title, identifier: receipt.issue.identifier, status: null, href: receipt.issue.href, metadata: {} }} onOpen={onOpen} /> : null}>
      <Button type="button" variant="ghost" disabled={dismissing} onClick={() => onDismiss(receipt)}>Dismiss</Button>
      {href ? (
        <Button asChild variant="outline">
          <NeedsYouAnchor href={href} onPlainClick={onOpen ? (event) => { event.preventDefault(); onOpen(href); } : undefined}>
            View request
          </NeedsYouAnchor>
        </Button>
      ) : null}
    </DecisionCardFooter>
  </article>;
}
