import type { ReactNode } from "react";
import { ReviewQueueCard } from "../ReviewQueueCard";
import { QuarantinedActionsReview } from "./SetupPanel";
import type { AppDetailSectionProps } from "./types";

export function ReviewPanel({
  connectionId,
  quarantined = [],
  pending = false,
  onReviewQuarantined,
  scopedAction,
  actionsToolbar,
}: Pick<AppDetailSectionProps, "connectionId"> &
  Partial<Pick<AppDetailSectionProps, "quarantined" | "pending">> & {
    onReviewQuarantined?: (enabledIds: string[]) => void;
    scopedAction?: ReactNode;
    actionsToolbar?: ReactNode;
  }) {
  const showsQuarantinedActions = quarantined.length > 0 && !!onReviewQuarantined;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-foreground">{scopedAction ? "Review new actions" : "Review"}</h2>
        {actionsToolbar}
      </div>
      {scopedAction}
      {showsQuarantinedActions ? (
        <QuarantinedActionsReview
          entries={quarantined}
          disabled={pending}
          onSubmit={onReviewQuarantined}
        />
      ) : null}
      <ReviewQueueCard
        connectionId={connectionId}
        heading="Waiting for your OK"
        emptyState={showsQuarantinedActions || scopedAction ? "hidden" : "reassure"}
        plain
      />
    </div>
  );
}
