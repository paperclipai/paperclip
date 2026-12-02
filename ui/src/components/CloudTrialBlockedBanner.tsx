import { ArrowRight, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  CloudTrialGateReason,
  CloudTrialHeldIssueSummaryCompat,
} from "@/lib/cloud-trial-gate";
import { cn } from "@/lib/utils";

export interface CloudTrialBlockedBannerProps {
  gateReason: CloudTrialGateReason | null;
  heldIssues?: CloudTrialHeldIssueSummaryCompat[];
  canMigrate?: boolean;
  onConnect: () => void;
  className?: string;
}

/**
 * Inline composer banner shown when the user dismissed the connect-a-model
 * modal while starter inference is gated (`exhausted` or `work_requires_model`).
 * Keeps chat sending disabled and gives a direct CTA to re-open the modal.
 */
export function CloudTrialBlockedBanner({
  gateReason,
  heldIssues = [],
  canMigrate = true,
  onConnect,
  className,
}: CloudTrialBlockedBannerProps) {
  const isWorkRequiresModel = gateReason === "work_requires_model";
  const heldCount = heldIssues.length;

  const title = isWorkRequiresModel
    ? "Connect a model to run tasks and keep chatting"
    : "Connect a model to keep chatting";

  const description = !canMigrate
    ? "Ask a company administrator to connect a model provider before agents can continue."
    : isWorkRequiresModel
      ? heldCount === 1
        ? `${heldIssues[0]?.identifier ? `${heldIssues[0].identifier} (${heldIssues[0].title})` : heldIssues[0]?.title || "Your subtask"} is waiting to run once you connect a model provider.`
        : heldCount > 1
          ? `${heldCount} tasks are waiting to run once you connect a model provider.`
          : "Connect a model provider to run waiting tasks and resume chatting."
      : "Connect a model provider to continue chatting with your agents.";

  return (
    <div
      role="status"
      data-testid="cloud-trial-blocked-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-foreground">
          <Sparkles className="size-3.5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      {canMigrate && (
        <Button
          type="button"
          size="sm"
          onClick={onConnect}
          className="shrink-0"
        >
          Connect a model
          <ArrowRight className="ml-1.5 size-3.5" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
