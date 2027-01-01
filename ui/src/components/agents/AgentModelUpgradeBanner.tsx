import { CircleArrowUp } from "lucide-react";
import type { ModelUpgradeRecommendation } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";

export interface AgentModelUpgradeBannerProps {
  upgrade: ModelUpgradeRecommendation;
  onUpgrade: (recommendedModel: string) => void;
  disabled?: boolean;
}

export function AgentModelUpgradeBanner({
  upgrade,
  onUpgrade,
  disabled = false,
}: AgentModelUpgradeBannerProps) {
  return (
    <div
      role="status"
      data-testid="agent-model-upgrade-banner"
      className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-info-surface px-3 py-2.5 text-xs"
    >
      <div className="flex min-w-0 items-start gap-2">
        <CircleArrowUp className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-foreground">
            {upgrade.recommendedLabel} is available
          </p>
          <p className="text-muted-foreground">
            {upgrade.reason === "retired_replacement"
              ? `${upgrade.currentModel} is retired. Upgrade to ${upgrade.recommendedLabel} for future runs.`
              : `A newer version in the same model class is available (${upgrade.currentModel} → ${upgrade.recommendedModel}).`}
          </p>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => onUpgrade(upgrade.recommendedModel)}
      >
        Upgrade to {upgrade.recommendedLabel}
      </Button>
    </div>
  );
}
