import { ArrowUpRight, Check } from "lucide-react";
import type { DecisionHistoryItem } from "@paperclipai/shared";
import { decisionHistoryContext, decisionHistoryHeadline } from "@/lib/coordinator-attention";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { InteractionSuccessIcon, InteractionSuccessOverlay } from "@/components/InteractionSuccessBurst";
import { useInteractionCelebration } from "@/lib/interaction-celebration";
import { cn } from "@/lib/utils";
import { NeedsYouAnchor } from "./NeedsYouCardKit";

/** A recorded decision links to its context; it is not a second approval form. */
export function CoordinatorDecisionReceipt({ item, onOpen, userLabelMap, showTimestamp = false }: {
  item: DecisionHistoryItem;
  onOpen?: (href: string) => void;
  showTimestamp?: boolean;
  /** Names the person a different person answered for ("for @dotta"; PAP-749 plan §6). */
  userLabelMap?: ReadonlyMap<string, string> | null;
}) {
  const handledFor = item.handledForUserId ? userLabelMap?.get(item.handledForUserId) ?? "someone else" : null;
  const celebrating = useInteractionCelebration(
    item.sourceId,
    item.outcome === "accepted" || item.outcome === "answered",
  );
  return <NeedsYouAnchor href={item.href} onPlainClick={onOpen ? (event) => { event.preventDefault(); onOpen(item.href); } : undefined} data-decision-history-item={item.id} data-celebrating={celebrating ? "true" : undefined} className={cn("coordinator-decision-receipt relative flex w-full items-center gap-3 overflow-hidden rounded-xl border border-border bg-card p-4 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", celebrating && "interaction-celebrate-card")}>
    <InteractionSuccessOverlay celebrating={celebrating} />
    <InteractionSuccessIcon celebrating={celebrating} icon={Check} className="size-4 shrink-0 text-muted-foreground" />
    <span className={cn("min-w-0 flex-1 space-y-1", ANALYTICS_MASK_CLASS)}>
      <span className="block text-sm font-medium">{decisionHistoryHeadline(item, userLabelMap)}{handledFor ? <span className="font-normal text-muted-foreground"> · for @{handledFor}</span> : null}</span>
      <span className="block truncate text-sm text-muted-foreground">{decisionHistoryContext(item)}</span>
      {/* Who withdrew it is in the headline; the reason they gave is here (PAP-749 plan §3). */}
      {item.reason ? <span className="block text-sm text-muted-foreground" data-decision-history-reason>Reason: {item.reason}</span> : null}
      {showTimestamp && <time className="block text-xs tabular-nums text-muted-foreground" dateTime={item.resolvedAt}>{new Date(item.resolvedAt).toLocaleString()}</time>}
    </span>
    <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
  </NeedsYouAnchor>;
}
