import { ArrowUpRight, Check, ChevronRight, MessageSquare, X } from "lucide-react";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import type { IssueThreadInteraction } from "@/lib/issue-thread-interactions";
import { Link } from "@/lib/router";
import { CoordinatorRelativeTime } from "./CoordinatorRelativeTime";
import { decisionReceiptHref } from "@/lib/decision-receipt-navigation";
import { InteractionSuccessIcon, InteractionSuccessOverlay } from "@/components/InteractionSuccessBurst";
import { useInteractionCelebration } from "@/lib/interaction-celebration";
import { cn } from "@/lib/utils";

/** Compact notification; the original request and its full result stay in the task. */
export function CoordinatorInteractionReceipt({ interaction }: { interaction: IssueThreadInteraction }) {
  const peek = useTaskPanelPeek();
  const target = "target" in interaction.payload ? interaction.payload.target : null;
  const accepted = interaction.status === "accepted";
  const answered = interaction.status === "answered";
  const celebrating = useInteractionCelebration(interaction.id, accepted || answered);
  const label = answered ? "Answers recorded" : accepted ? "Approved" : interaction.status === "rejected" ? "Changes requested" : interaction.status.replaceAll("_", " ");
  const Icon = answered ? MessageSquare : accepted ? Check : X;
  const answerAnchor = `comment-interaction-response:${interaction.id}`;
  const href = answered ? `#${answerAnchor}` : decisionReceiptHref({ issueHref: `/issues/${interaction.issueId}`, interactionId: interaction.id, target });
  const opensInSidePanel = !answered && Boolean(peek?.opensOnClick && !peek.currentTaskRefs.includes(interaction.issueId));
  const OpenIcon = opensInSidePanel ? ChevronRight : ArrowUpRight;
  return <Link to={href} disableIssueQuicklook onClick={answered ? (event) => {
    const answer = document.getElementById(answerAnchor);
    if (answer) {
      event.preventDefault();
      answer.scrollIntoView({ block: "start", behavior: "auto" });
    }
  } : undefined} className={cn("coordinator-decision-receipt relative overflow-hidden", celebrating && "interaction-celebrate-card")} data-testid="coordinator-decision-receipt" data-celebrating={celebrating ? "true" : undefined}>
    <InteractionSuccessOverlay celebrating={celebrating} />
    <InteractionSuccessIcon celebrating={celebrating} icon={Icon} className="size-4 shrink-0 text-muted-foreground" />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{label}{target?.type === "issue_document" && target.revisionNumber ? ` · v${target.revisionNumber}` : ""}</span>
      <span className="block truncate text-xs text-muted-foreground">{interaction.title ?? target?.label ?? "View decision in task"}</span>
    </span>
    {interaction.resolvedAt ? <CoordinatorRelativeTime value={interaction.resolvedAt} className="shrink-0 text-xs text-muted-foreground" /> : null}
    <OpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  </Link>;
}
