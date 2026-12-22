import { uiStyle } from "@/lib/ui-refresh";
import type { ReactNode } from "react";
import { FileText, TriangleAlert } from "lucide-react";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { readIssueReviewPolicyMetadata } from "@/lib/review-policy";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { StalledReviewActions } from "@/components/StalledReviewActions";
import { Button } from "@/components/ui/button";
import { IssueReferencePill } from "@/components/IssueReferencePill";
import { NeedsYouAnchor, NeedsYouPanel, NeedsYouPanelNote, NeedsYouPanelRow } from "./NeedsYouCardKit";
import { UnblockAskNotice } from "./UnblockAskNotice";

/**
 * Bodies of the Needs You cards whose real action lives on the task (PAP-775,
 * Paper "10", "13", "14"): the inset panel and the footer. There is no inline
 * review verdict for a covered review, no inline reassign, and resolving a
 * recovery also sets the task's next status, so their primary action opens the
 * task. A stalled review keeps its three inline review verbs.
 */

export interface NeedsYouCardBodyProps {
  item: AttentionItem;
  companyId: string;
  agentMap?: ReadonlyMap<string, Agent>;
  userLabelMap?: ReadonlyMap<string, string>;
  /** The task link at the left of the footer. */
  leading?: ReactNode;
  footerContext?: ReactNode;
  onResolving?: (optimistic?: { label?: string; outcome?: string }) => void;
  onResolveFailed?: () => void;
  onResolved?: () => void;
  /** In-app navigation (react-router `navigate`); a plain link without it. */
  onOpen?: (href: string) => void;
}

const metadataString = (item: AttentionItem, key: string) => {
  const value = item.subject.metadata?.[key];
  return typeof value === "string" && value ? value : null;
};

/** "NEE-19 · Review pilot consent copy". */
const taskLine = (task: { identifier?: string | null; title?: string | null }) =>
  [task.identifier, task.title].filter(Boolean).join(" · ") || "Task";

/** The assignee's name, from the same agent and people lists the page reads. */
function assigneeName(item: AttentionItem, agentMap?: ReadonlyMap<string, Agent>, userLabelMap?: ReadonlyMap<string, string>): string | null {
  const agentId = metadataString(item, "assigneeAgentId");
  const userId = metadataString(item, "assigneeUserId");
  if (agentId) return agentMap?.get(agentId)?.name ?? null;
  return userId ? userLabelMap?.get(userId) ?? null : null;
}

/** The primary "Open …" action: always a real anchor link so right-click / Cmd-click open in a new tab. */
function OpenButton({ href, onOpen, variant = "default", children }: { href: string; onOpen?: (href: string) => void; variant?: "default" | "outline"; children: ReactNode }) {
  return (
    <Button asChild size="sm" variant={variant}>
      <NeedsYouAnchor href={href} onPlainClick={onOpen ? (event) => { event.preventDefault(); onOpen(href); } : undefined}>
        {children}
      </NeedsYouAnchor>
    </Button>
  );
}

/**
 * 10 "Review a task": a task in review assigned to you. The verdict is given on
 * the task, where the review stage, its policy and the comment live, so the
 * card opens it.
 */
export function ReviewTaskCardBody({ item, companyId, agentMap, userLabelMap, leading, footerContext, onOpen }: NeedsYouCardBodyProps) {
  const assignee = assigneeName(item, agentMap, userLabelMap);
  const href = item.subject.href;
  // The feed carries no acceptance checklist yet, so the panel is the state line.
  return <>
    <NeedsYouPanel>
      <NeedsYouPanelNote>{["In review", assignee ? `Assigned to ${assignee}` : null].filter(Boolean).join(" · ")}</NeedsYouPanelNote>
    </NeedsYouPanel>
    {footerContext}
    <DecisionCardFooter leading={leading}>
      {href ? <OpenButton href={href} onOpen={onOpen}>Open task</OpenButton> : null}
    </DecisionCardFooter>
  </>;
}

const statusLabel = (status: string) => `${status[0]!.toUpperCase()}${status.slice(1).replaceAll("_", " ")}`;

/**
 * A blocked task whose assignee asked a person for something: the ask leads,
 * and the main action opens the task where the reply goes. An open blocker is
 * shown as what the task waits on, and then the action opens that blocker.
 */
function UnblockAskCardBody({ item, agentMap, userLabelMap, leading, footerContext, onOpen }: NeedsYouCardBodyProps) {
  const detail = item.detail?.kind === "blocker" ? item.detail : null;
  if (!detail) return null;
  const blocking = detail.blockingIssue;
  const prefix = (item.subject.href ?? "").match(/^\/[^/]+/)?.[0] ?? "";
  const blockingHref = blocking?.identifier || blocking?.id ? `${prefix}/issues/${blocking.identifier ?? blocking.id}` : null;
  const href = blockingHref ?? item.subject.href;
  return <>
    <UnblockAskNotice item={item} detail={detail} askedBy={assigneeName(item, agentMap, userLabelMap)} />
    {blocking?.id ? (
      <div data-unblock-waiting-on className={cn("flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground", ANALYTICS_MASK_CLASS)}>
        <span>Waiting on</span>
        <IssueReferencePill issue={{ id: blocking.id, identifier: blocking.identifier, title: blocking.title ?? blocking.identifier ?? "Task", status: blocking.status ?? undefined }} />
        {blocking.title ? <span className="min-w-0 truncate text-foreground">{blocking.title}</span> : null}
        {blocking.status ? <span>· {statusLabel(blocking.status)}</span> : null}
      </div>
    ) : null}
    {footerContext}
    <DecisionCardFooter leading={leading}>
      {href ? (
        <OpenButton href={href} onOpen={onOpen}>
          {blockingHref ? "Open blocking task" : `Reply in ${item.subject.identifier ?? "task"}`}
        </OpenButton>
      ) : null}
    </DecisionCardFooter>
  </>;
}

/**
 * 13 "Unblock a task": the task that is in the way (the blocker, or the
 * stalled review itself) and what it blocks. A stalled review is answered here
 * with its review verbs; any other blocker opens the task that is in the way.
 * When the assignee asked a person for something, that ask leads the card.
 */
export function BlockedTaskCardBody(props: NeedsYouCardBodyProps) {
  const { item } = props;
  if (item.sourceKind === "blocker_attention" && item.detail?.kind === "blocker" && item.detail.unblockAction) {
    return <UnblockAskCardBody {...props} />;
  }
  return <StalledBlockerCardBody {...props} />;
}

function StalledBlockerCardBody({ item, companyId, agentMap, userLabelMap, leading, footerContext, onResolving, onResolveFailed, onResolved, onOpen }: NeedsYouCardBodyProps) {
  const assignee = assigneeName(item, agentMap, userLabelMap);
  const stalledReview = item.sourceKind === "review";
  const blocking = item.detail?.kind === "blocker" ? item.detail.blockingIssue : null;
  // "/NEE": the company prefix of the card's own links.
  const prefix = (item.subject.href ?? "").match(/^\/[^/]+/)?.[0] ?? "";
  const blockingHref = blocking?.id || blocking?.identifier ? `${prefix}/issues/${blocking.identifier ?? blocking.id}` : null;
  const href = blockingHref ?? item.subject.href;
  // A human-owned unblock names the blocker and blocks the subject; a stalled
  // blocker chain is the subject itself and blocks its related task.
  const blocked = blocking ? item.subject : item.relatedIssue?.id !== item.subject.id ? item.relatedIssue : null;
  const blockedCount = item.detail?.kind === "blocker" ? item.detail.blockedTaskCount ?? 0 : 0;
  const status = item.subject.status ? `${item.subject.status[0]!.toUpperCase()}${item.subject.status.slice(1).replaceAll("_", " ")}` : null;
  const meta = stalledReview ? ["Review stalled", assignee].filter(Boolean).join(" · ")
    : blocking ? item.whyNow
      : [status, assignee].filter(Boolean).join(" · ") || undefined;
  const note = stalledReview ? "No reviewer, approval or run is moving this review."
    : blocked ? `Blocks ${taskLine(blocked)}${blockedCount > 1 ? ` and ${blockedCount - 1} more` : ""}`
      : blockedCount > 0 ? `Blocks ${blockedCount} ${blockedCount === 1 ? "task" : "tasks"}`
        : null;
  const panel = <NeedsYouPanel>
    {/* Without a separate blocker the task is the footer's, so the row only says its state (IA4). */}
    {blocking ? <NeedsYouPanelRow icon={<FileText />} title={taskLine(blocking)} meta={meta}
      href={href ?? undefined} onOpen={href && onOpen ? () => onOpen(href) : undefined} /> : <NeedsYouPanelRow icon={<FileText />} title={meta ?? "Blocked"} />}
    {note ? <NeedsYouPanelNote>{note}</NeedsYouPanelNote> : null}
  </NeedsYouPanel>;
  if (stalledReview) {
    return <>
      {panel}
      <StalledReviewActions presentation="card" footerSlot={leading} issueId={item.subject.id} companyId={companyId}
        reviewPolicy={readIssueReviewPolicyMetadata(item.subject.metadata)} approveLabel="Mark task done" onResolving={onResolving} onResolveFailed={onResolveFailed} onResolved={() => onResolved?.()} />
    </>;
  }
  return <>
    {panel}
    {footerContext}
    <DecisionCardFooter leading={leading}>
      {href ? <OpenButton href={href} onOpen={onOpen}>{blockingHref ? "Open blocking task" : "Open task"}</OpenButton> : null}
    </DecisionCardFooter>
  </>;
}

const RECOVERY_KIND_LABELS: Record<string, string> = {
  missing_disposition: "No next step chosen",
  deliberate_wait_without_target: "Waiting on nothing",
  stranded_assigned_issue: "Task stranded",
  workspace_validation: "Workspace unavailable",
  configuration_validation: "Configuration missing",
  active_run_watchdog: "Run gone quiet",
  issue_graph_liveness: "Task needs a next step",
};

/**
 * 14 "Recover a run": what stopped and the next step. Resolving a recovery
 * also sets the task's next status, so it is done in the recovery control on
 * the task (PAP-749 Rule 7), which the card opens.
 */
export function RecoveryCardBody({ item, leading, footerContext, onOpen }: NeedsYouCardBodyProps) {
  const kind = metadataString(item, "kind");
  const title = [
    kind ? RECOVERY_KIND_LABELS[kind] ?? `${kind[0]!.toUpperCase()}${kind.slice(1).replaceAll("_", " ")}` : "Recovery",
    item.subject.status === "escalated" ? "Recovery escalated" : "Recovery paused",
  ].join(" · ");
  const href = item.subject.href;
  return <>
    <NeedsYouPanel>
      <NeedsYouPanelRow icon={<TriangleAlert className={uiStyle("text-amber-600 dark:text-amber-300", "text-warning")} />} title={title} />
      {/* The ask above is the recovery's next action; this says where it is done. */}
      <NeedsYouPanelNote>Resolve, reassign or cancel it in the recovery control on the task.</NeedsYouPanelNote>
    </NeedsYouPanel>
    {footerContext}
    <DecisionCardFooter leading={leading}>
      {href ? <OpenButton href={href} onOpen={onOpen}>Open recovery</OpenButton> : null}
    </DecisionCardFooter>
  </>;
}
